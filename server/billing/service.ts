import { eq } from "drizzle-orm";
import { BILLING, nextPlanOf, planOf, PLANS } from "../../shared/config.js";
import { BILLING_ERR } from "../../shared/messages.js";
import { schema, type Db } from "../db/index.js";
import { UserError, type Ctx } from "../context.js";
import type { StripeEnv } from "../env.js";
import { requirePermission } from "../accounts/service.js";
import { recordAudit } from "../accounts/audit.js";
import { Catalog } from "./catalog.js";
import { graceExpired, graceUntil, quotaState } from "./quota.js";
import { StripeClient, StripeError, type StripeMode } from "./stripe.js";

// Paid subscription of an organization. The plan changes ONLY through a verified webhook (webhooks.ts).
// Here we open the Stripe payment page (Checkout) or the customer portal, and read the copied state.

export interface BillingRuntime {
  stripe: StripeClient;
  catalog: Catalog;
  mode: StripeMode;
  webhookSecret: string;
  publishableKey: string;
}

export function createBillingRuntime(env: StripeEnv, fetchFn: typeof fetch = globalThis.fetch): BillingRuntime | null {
  if (!env.secretKey) return null;
  const stripe = new StripeClient(env.secretKey, fetchFn);
  return { stripe, catalog: new Catalog(stripe), mode: stripe.mode, webhookSecret: env.webhookSecret, publishableKey: env.publishableKey };
}

// Stripe statuses in which the subscription still exists (a new payment would create a second subscription).
export const LIVE_STATUSES = ["active", "trialing", "past_due", "incomplete"];

export type BillingAccount = typeof schema.billingAccounts.$inferSelect;

export function billingAccount(db: Db, orgId: string): BillingAccount | undefined {
  return db.select().from(schema.billingAccounts).where(eq(schema.billingAccounts.orgId, orgId)).get();
}

export function upsertAccount(db: Db, orgId: string, patch: Partial<Omit<BillingAccount, "orgId">>) {
  const now = new Date().toISOString();
  const existing = billingAccount(db, orgId);
  if (existing)
    db.update(schema.billingAccounts)
      .set({ ...patch, updatedAt: now })
      .where(eq(schema.billingAccounts.orgId, orgId))
      .run();
  else
    db.insert(schema.billingAccounts)
      .values({ orgId, ...patch, updatedAt: now })
      .run();
}

function runtimeOf(ctx: Ctx): BillingRuntime {
  if (!ctx.billing) throw new UserError(BILLING_ERR.closed, 409, "billingClosed");
  return ctx.billing;
}

function stripeFailure(e: unknown): never {
  if (e instanceof UserError) throw e;
  if (e instanceof StripeError) {
    if (e.status >= 500 || e.status === 429) throw new UserError(BILLING_ERR.stripeDown, 502, "stripeDown");
    throw new UserError(`${BILLING_ERR.stripeRefused}${e.message}`, 502, "stripeRefused");
  }
  throw e;
}

function returnUrl(ctx: Ctx, state: string) {
  return `${ctx.runtime.publicUrl}${BILLING.returnPath}?paiement=${state}`;
}

// Summary without any network call (app banner, all members).
export function billingSummary(db: Db, orgId: string, now: Date, enabled: boolean) {
  const acc = billingAccount(db, orgId);
  const q = quotaState(db, orgId, now);
  const plan = planOf(q.plan);
  const pastDue = acc?.pastDueSince ? { since: acc.pastDueSince, graceUntil: graceUntil(acc.pastDueSince)!, expired: graceExpired(db, orgId, now) } : null;
  const share = q.limit ? q.used / q.limit : 0;
  const next = nextPlanOf(PLANS, plan.id);
  const suggestion = next && share >= BILLING.quotaWarnShare ? { planId: next.id, over: q.remaining === 0 } : null;
  return { enabled, pastDue, suggestion };
}

export function overview(ctx: Ctx) {
  requirePermission(ctx.role, "manageBilling");
  const now = ctx.deps.now();
  const acc = billingAccount(ctx.db, ctx.orgId);
  const quota = quotaState(ctx.db, ctx.orgId, now);
  const live = !!acc?.subscriptionId && LIVE_STATUSES.includes(acc.status ?? "");
  const invoices = ctx.db.$client
    .prepare(
      "SELECT id, number, status, total, currency, created, hosted_url AS hostedUrl, pdf_url AS pdfUrl FROM billing_invoices WHERE org_id = ? ORDER BY created DESC LIMIT ?",
    )
    .all(ctx.orgId, BILLING.invoicesShown);
  return {
    mode: ctx.billing?.mode ?? null,
    quota,
    subscription: live
      ? {
          status: acc!.status,
          planId: acc!.planId,
          periodEnd: acc!.periodEnd,
          cancelAtPeriodEnd: !!acc!.cancelAtPeriodEnd,
          cancelAt: acc!.cancelAt,
          pendingPlanId: acc!.pendingPlanId,
          pendingAt: acc!.pendingAt,
        }
      : null,
    hasCustomer: !!acc?.customerId,
    // Simulated subscription, no payment possible (never any call to Stripe).
    demo: !!ctx.demo,
    ...billingSummary(ctx.db, ctx.orgId, now, !!ctx.billing),
    invoices,
  };
}

async function ensureCustomer(ctx: Ctx, rt: BillingRuntime): Promise<string> {
  const acc = billingAccount(ctx.db, ctx.orgId);
  if (acc?.customerId) return acc.customerId;
  const org = ctx.db.$client.prepare('SELECT name FROM "organization" WHERE id = ?').get(ctx.orgId) as { name: string } | undefined;
  const user = ctx.db.$client.prepare('SELECT email FROM "user" WHERE id = ?').get(ctx.userId) as { email: string } | undefined;
  const c = await rt.stripe.post(
    "/customers",
    { name: org?.name ?? "", email: user?.email ?? undefined, metadata: { [BILLING.metadataOrgKey]: ctx.orgId } },
    `customer-${ctx.orgId}`,
  );
  upsertAccount(ctx.db, ctx.orgId, { customerId: c.id });
  return c.id;
}

function paidPlan(planId: string) {
  const plan = PLANS.find((p) => p.id === planId);
  if (!plan) throw new UserError(BILLING_ERR.unknownPlan, 400, "unknownPlan");
  if (plan.free) throw new UserError(BILLING_ERR.freePlan, 400, "freePlan");
  return plan;
}

// Choose a paid plan: Checkout if there is no subscription, otherwise confirmation in the portal.
export async function choosePlan(ctx: Ctx, planId: string): Promise<{ url: string }> {
  requirePermission(ctx.role, "manageBilling");
  const rt = runtimeOf(ctx);
  const plan = paidPlan(planId);
  const acc = billingAccount(ctx.db, ctx.orgId);
  try {
    if (acc?.subscriptionId && LIVE_STATUSES.includes(acc.status ?? "")) return await changeInPortal(ctx, rt, acc, plan.id);
    const customer = await ensureCustomer(ctx, rt);
    // Only one payment page open at a time: the old one is closed (two tabs = two subscriptions).
    if (acc?.checkoutSessionId) await rt.stripe.post(`/checkout/sessions/${acc.checkoutSessionId}/expire`, {}).catch(() => undefined);
    const price = await rt.catalog.priceId(plan.id);
    if (!price) throw new UserError(BILLING_ERR.priceMissing, 409, "priceMissing");
    const meta = { [BILLING.metadataOrgKey]: ctx.orgId, [BILLING.metadataPlanKey]: plan.id };
    const collectsCustomer = BILLING.taxIdCollection || BILLING.automaticTax;
    const session = await rt.stripe.post("/checkout/sessions", {
      mode: "subscription",
      customer,
      client_reference_id: ctx.orgId,
      line_items: [{ price, quantity: 1 }],
      success_url: `${returnUrl(ctx, "ok")}&session={CHECKOUT_SESSION_ID}`,
      cancel_url: returnUrl(ctx, "annule"),
      metadata: meta,
      subscription_data: { metadata: meta },
      allow_promotion_codes: BILLING.allowPromotionCodes ? true : undefined,
      automatic_tax: { enabled: BILLING.automaticTax },
      tax_id_collection: { enabled: BILLING.taxIdCollection },
      ...(collectsCustomer ? { customer_update: { name: "auto", address: "auto" } } : {}),
      billing_address_collection: BILLING.automaticTax ? "required" : "auto",
      locale: "fr",
      expires_at: Math.floor(ctx.deps.now().getTime() / 1000) + BILLING.checkoutExpiresMinutes * 60,
    });
    upsertAccount(ctx.db, ctx.orgId, { checkoutSessionId: session.id });
    recordAudit(ctx, "billing.checkout", plan.id);
    return { url: session.url };
  } catch (e) {
    stripeFailure(e);
  }
}

async function changeInPortal(ctx: Ctx, rt: BillingRuntime, acc: BillingAccount, planId: string) {
  if (acc.planId === planId && !acc.pendingPlanId) throw new UserError(BILLING_ERR.samePlan, 409, "samePlan");
  const sub = await rt.stripe.get(`/subscriptions/${acc.subscriptionId}`);
  const item = sub.items?.data?.[0];
  const price = await rt.catalog.priceId(planId);
  if (!item || !price) throw new UserError(BILLING_ERR.priceMissing, 409, "priceMissing");
  return portalSession(ctx, rt, acc.customerId!, {
    type: "subscription_update_confirm",
    subscription_update_confirm: { subscription: sub.id, items: [{ id: item.id, price, quantity: 1 }] },
    after_completion: { type: "redirect", redirect: { return_url: returnUrl(ctx, "change") } },
  });
}

async function portalSession(ctx: Ctx, rt: BillingRuntime, customer: string, flow?: Record<string, unknown>) {
  const configuration = await rt.catalog.portalId();
  const s = await rt.stripe.post("/billing_portal/sessions", {
    customer,
    return_url: returnUrl(ctx, "portail"),
    locale: "fr",
    ...(configuration ? { configuration } : {}),
    ...(flow ? { flow_data: flow } : {}),
  });
  recordAudit(ctx, "billing.portal", String(flow?.type ?? "portal"));
  return { url: s.url as string };
}

// Customer portal: manage (everything), pay (payment method), cancel (at period end).
export async function openPortal(ctx: Ctx, kind: string): Promise<{ url: string }> {
  requirePermission(ctx.role, "manageBilling");
  const rt = runtimeOf(ctx);
  const acc = billingAccount(ctx.db, ctx.orgId);
  if (!acc?.customerId) throw new UserError(BILLING_ERR.noSubscription, 409, "noSubscription");
  const live = !!acc.subscriptionId && LIVE_STATUSES.includes(acc.status ?? "");
  try {
    if (kind === "cancel") {
      if (!live) throw new UserError(BILLING_ERR.noSubscription, 409, "noSubscription");
      return await portalSession(ctx, rt, acc.customerId, {
        type: "subscription_cancel",
        subscription_cancel: { subscription: acc.subscriptionId },
        after_completion: { type: "redirect", redirect: { return_url: returnUrl(ctx, "resiliation") } },
      });
    }
    if (kind === "payment") return await portalSession(ctx, rt, acc.customerId, { type: "payment_method_update" });
    return await portalSession(ctx, rt, acc.customerId);
  } catch (e) {
    stripeFailure(e);
  }
}

// Deleting an organization: refused while a subscription is running without a scheduled cancellation.
export function assertNoRunningSubscription(db: Db, orgId: string) {
  const acc = billingAccount(db, orgId);
  if (acc?.subscriptionId && LIVE_STATUSES.includes(acc.status ?? "") && !acc.cancelAtPeriodEnd)
    throw new UserError(BILLING_ERR.activeSubscription, 409, "activeSubscription");
}
