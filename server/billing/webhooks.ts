import { eq } from "drizzle-orm";
import { trackPayment, trackPlan } from "../analytics/events.js";
import { BILLING, DEFAULT_PLAN, TIME } from "../../shared/config.js";
import { schema, type Db } from "../db/index.js";
import type { Services } from "../context.js";
import { recordAudit } from "../accounts/audit.js";
import { planIdOfPrice } from "./catalog.js";
import { billingNotice } from "./notify.js";
import { billingAccount, LIVE_STATUSES, upsertAccount, type BillingRuntime } from "./service.js";
import { StripeError, verifySignature } from "./stripe.js";
import { isoFromSeconds } from "../lib/time.js";

// Stripe billing webhooks.
// - Signature checked on the raw body (STRIPE_WEBHOOK_SECRET secret), timestamp bounded.
// - Idempotent: each processed event is recorded (billing_events). Replayed, it has no effect.
// - Tolerant of out-of-order delivery: we do not trust the object carried by the event, we re-read the
//   subscription from Stripe (latest state). An old event arriving late therefore applies the current state.
// - Isolated: an organization is linked only to ITS Stripe customer (created by us, stored before payment).

const ENDED = ["canceled", "incomplete_expired", "unpaid", "paused"];

export interface WebhookResult {
  status: number;
  outcome: string;
}

function orgOfCustomer(db: Db, customer: unknown): string | null {
  const id = typeof customer === "string" ? customer : (customer as { id?: string } | null)?.id;
  if (!id) return null;
  return db.select().from(schema.billingAccounts).where(eq(schema.billingAccounts.customerId, id)).get()?.orgId ?? null;
}

function setPlan(s: Services, orgId: string, planId: string, why: string) {
  const row = s.db.select().from(schema.orgProfiles).where(eq(schema.orgProfiles.orgId, orgId)).get();
  if (!row || row.plan === planId) return;
  s.db.update(schema.orgProfiles).set({ plan: planId }).where(eq(schema.orgProfiles.orgId, orgId)).run();
  trackPlan(s.db, orgId, row.plan, planId, why, DEFAULT_PLAN);
  recordAudit({ db: s.db, orgId, userId: "stripe" }, "billing.plan", `${row.plan} -> ${planId} (${why})`);
}

// Re-reads the subscription from Stripe and copies its state. Returns the outcome recorded in billing_events.
async function syncSubscription(s: Services, rt: BillingRuntime, subscriptionId: string): Promise<{ orgId: string | null; outcome: string }> {
  const sub = await rt.stripe.get(`/subscriptions/${subscriptionId}`, { expand: ["schedule"] });
  const orgId = orgOfCustomer(s.db, sub.customer);
  if (!orgId) return { orgId: null, outcome: "client inconnu" };
  const metaOrg = sub.metadata?.[BILLING.metadataOrgKey];
  if (metaOrg && metaOrg !== orgId) return { orgId, outcome: "organisation différente refusée" };
  const acc = billingAccount(s.db, orgId);
  const live = LIVE_STATUSES.includes(sub.status);
  // Another subscription, still live, is already tracked: an old ended subscription does not overwrite it.
  if (acc?.subscriptionId && acc.subscriptionId !== sub.id && !live && LIVE_STATUSES.includes(acc.status ?? ""))
    return { orgId, outcome: "ancien abonnement ignoré" };

  const item = sub.items?.data?.[0];
  const planId = planIdOfPrice(item?.price);
  const periodStart = isoFromSeconds(item?.current_period_start ?? sub.current_period_start);
  const periodEnd = isoFromSeconds(item?.current_period_end ?? sub.current_period_end);
  const nowIso = s.deps.now().toISOString();

  // Downgrade scheduled at period end: next phase of the subscription schedule set by the portal.
  let pendingPlanId: string | null = null;
  let pendingAt: string | null = null;
  const schedule = sub.schedule && typeof sub.schedule === "object" ? sub.schedule : null;
  if (schedule?.phases?.length && item?.current_period_end) {
    const next = schedule.phases.find((p: any) => p.start_date >= item.current_period_end);
    const nextPrice = next?.items?.[0]?.price;
    if (nextPrice) {
      const price = typeof nextPrice === "string" ? await rt.stripe.get(`/prices/${nextPrice}`) : nextPrice;
      const id = planIdOfPrice(price);
      if (id && id !== planId) {
        pendingPlanId = id;
        pendingAt = isoFromSeconds(next.start_date);
      }
    }
  }

  const pastDue = sub.status === "past_due" || sub.status === "unpaid";
  upsertAccount(s.db, orgId, {
    subscriptionId: sub.id,
    status: sub.status,
    priceId: item?.price?.id ?? null,
    planId,
    periodStart,
    periodEnd,
    // Recent Stripe API versions schedule cancellation via cancel_at (end date), without cancel_at_period_end.
    cancelAtPeriodEnd: sub.cancel_at_period_end || sub.cancel_at ? 1 : 0,
    cancelAt: isoFromSeconds(sub.cancel_at),
    pendingPlanId,
    pendingAt,
    pastDueSince: pastDue ? (acc?.pastDueSince ?? nowIso) : null,
    ...(ENDED.includes(sub.status) ? { lastPaidPeriodEnd: isoFromSeconds(sub.ended_at) ?? periodEnd ?? nowIso, checkoutSessionId: null } : {}),
    ...(live && sub.status !== "incomplete" ? { checkoutSessionId: null } : {}),
  });

  if (ENDED.includes(sub.status)) {
    if (acc?.planId && acc.planId !== DEFAULT_PLAN && !ENDED.includes(acc.status ?? "")) billingNotice(s, orgId, { kind: "backToFree" });
    setPlan(s, orgId, DEFAULT_PLAN, sub.status);
  }
  // incomplete: first payment not through yet, the plan does not change.
  else if (live && sub.status !== "incomplete" && planId) setPlan(s, orgId, planId, sub.status);
  return { orgId, outcome: `abonnement ${sub.status}${planId ? ` ${planId}` : ""}` };
}

function storeInvoice(s: Services, orgId: string, inv: any) {
  const row = {
    orgId,
    number: inv.number ?? null,
    status: inv.status ?? null,
    total: Number(inv.total ?? 0),
    currency: inv.currency ?? null,
    created: isoFromSeconds(inv.created) ?? s.deps.now().toISOString(),
    hostedUrl: inv.hosted_invoice_url ?? null,
    pdfUrl: inv.invoice_pdf ?? null,
    updatedAt: s.deps.now().toISOString(),
  };
  s.db
    .insert(schema.billingInvoices)
    .values({ id: inv.id, ...row })
    .onConflictDoUpdate({ target: schema.billingInvoices.id, set: row })
    .run();
}

const subscriptionOfInvoice = (inv: any): string | null => {
  const v = inv.parent?.subscription_details?.subscription ?? inv.subscription ?? null;
  return typeof v === "string" ? v : (v?.id ?? null);
};

async function handle(s: Services, rt: BillingRuntime, event: any): Promise<{ orgId: string | null; outcome: string }> {
  const obj = event.data?.object ?? {};
  switch (event.type) {
    case "checkout.session.completed": {
      if (obj.mode !== "subscription") return { orgId: null, outcome: "ignoré (pas un abonnement)" };
      const orgId = orgOfCustomer(s.db, obj.customer);
      // The session's customer must be the one WE created for the session's organization.
      if (!orgId || (obj.client_reference_id && obj.client_reference_id !== orgId)) return { orgId: null, outcome: "client ou organisation incohérents" };
      if (!obj.subscription) return { orgId, outcome: "session sans abonnement" };
      return syncSubscription(s, rt, typeof obj.subscription === "string" ? obj.subscription : obj.subscription.id);
    }
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
      return syncSubscription(s, rt, obj.id);
    case "invoice.paid":
    case "invoice.payment_succeeded":
    case "invoice.payment_failed": {
      const orgId = orgOfCustomer(s.db, obj.customer);
      if (!orgId) return { orgId: null, outcome: "client inconnu" };
      storeInvoice(s, orgId, obj);
      // invoice.payment_succeeded duplicates invoice.paid: counted once.
      if (event.type !== "invoice.payment_succeeded")
        trackPayment(
          s.db,
          orgId,
          event.type === "invoice.paid",
          Number(event.type === "invoice.paid" ? (obj.amount_paid ?? obj.total ?? 0) : (obj.amount_due ?? obj.total ?? 0)),
          obj.currency ?? null,
        );
      const subId = subscriptionOfInvoice(obj);
      if (event.type === "invoice.payment_failed") {
        const acc = billingAccount(s.db, orgId);
        // The grace period starts at the first failure (not at the time a replay is received).
        if (subId && acc?.subscriptionId === subId && !acc.pastDueSince) {
          const since = isoFromSeconds(event.created) ?? s.deps.now().toISOString();
          upsertAccount(s.db, orgId, { pastDueSince: since });
          billingNotice(s, orgId, { kind: "paymentFailed", graceUntil: new Date(new Date(since).getTime() + BILLING.graceDays * TIME.dayMs).toISOString() });
        }
      }
      if (!subId) return { orgId, outcome: "facture enregistrée" };
      const r = await syncSubscription(s, rt, subId);
      return { orgId, outcome: `facture ${obj.status ?? ""}, ${r.outcome}` };
    }
    default:
      return { orgId: null, outcome: "ignoré" };
  }
}

export async function receiveBillingWebhook(s: Services, raw: string, signature: string | undefined): Promise<WebhookResult> {
  const rt = s.billing;
  if (!rt) return { status: 404, outcome: "paiement fermé" };
  if (!rt.webhookSecret) return { status: 503, outcome: "secret de webhook absent" };
  if (!verifySignature(raw, signature, rt.webhookSecret, Math.floor(s.deps.now().getTime() / 1000))) return { status: 400, outcome: "signature invalide" };
  let event: any;
  try {
    event = JSON.parse(raw);
  } catch {
    return { status: 400, outcome: "corps illisible" };
  }
  if (!event?.id || !event?.type) return { status: 400, outcome: "événement illisible" };
  if (!!event.livemode !== (rt.mode === "live")) return { status: 200, outcome: "autre mode ignoré" };
  const done = s.db.select().from(schema.billingEvents).where(eq(schema.billingEvents.id, event.id)).get();
  if (done) return { status: 200, outcome: "déjà traité" };
  let r: { orgId: string | null; outcome: string };
  try {
    r = await handle(s, rt, event);
  } catch (e) {
    // Nothing is recorded: Stripe will resend the event.
    const status = e instanceof StripeError && e.status === 404 ? 200 : 500;
    if (status === 200) r = { orgId: null, outcome: "objet introuvable chez Stripe" };
    else return { status, outcome: "erreur, à renvoyer" };
  }
  s.db
    .insert(schema.billingEvents)
    .values({
      id: event.id,
      type: event.type,
      orgId: r.orgId,
      created: Number(event.created ?? 0),
      outcome: r.outcome,
      processedAt: s.deps.now().toISOString(),
    })
    .onConflictDoNothing()
    .run();
  return { status: 200, outcome: r.outcome };
}
