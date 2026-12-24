import crypto from "node:crypto";
import { BILLING, paidPlans, PLAN_ALIASES, PLANS, PRODUCT, type Plan } from "../../shared/config.js";
import { StripeError, type StripeClient } from "./stripe.js";

// Catalog at Stripe, derived from PLANS: one product and one recurring price per paid plan and per open period.
// - Product: stable id "mailfit_plan_<plan>", plan_id metadata.
// - Price: found by its lookup key (lookup_key). A changed amount creates a NEW price that takes over the
//   key (transfer_lookup_key). The old one is archived and existing subscribers keep it.
// - Customer portal: a configuration identified by its metadata, updated only if it changed.

export type Interval = "month" | "year";

function openIntervals(): Interval[] {
  return (Object.keys(BILLING.intervals) as Interval[]).filter((i) => BILLING.intervals[i]);
}

function productIdOf(planId: string) {
  return `${BILLING.productIdPrefix}${planId}`;
}

// Amount in cents of a plan over a period (yearly is not open: the calculation is ready for later).
function amountCents(plan: Pick<Plan, "priceMonthlyEurHT">, interval: Interval): number {
  const monthly = Math.round(plan.priceMonthlyEurHT * 100);
  return interval === "month" ? monthly : monthly * (12 - BILLING.yearlyFreeMonths);
}

// Shown by Stripe (payment page, portal, invoices): the volume of the plan, thousands separated.
function volume(plan: Pick<Plan, "personalizationsPerMonth">) {
  return `${plan.personalizationsPerMonth.toLocaleString("en-US")} personalizations`;
}

function productName(plan: Pick<Plan, "personalizationsPerMonth">) {
  return `${PRODUCT.name} ${volume(plan)}`;
}

// Plan of a Stripe price: plan_id metadata, otherwise the lookup key. Old ids are mapped to new ones.
export function planIdOfPrice(price: { metadata?: Record<string, string> | null; lookup_key?: string | null } | null | undefined): string | null {
  if (!price) return null;
  let id = price.metadata?.[BILLING.metadataPlanKey] ?? null;
  if (!id && price.lookup_key) {
    const m = new RegExp(`^${PRODUCT.slug}_(.+)_(month|year)_eur$`).exec(price.lookup_key);
    id = m ? m[1] : null;
  }
  if (!id) return null;
  if (PLAN_ALIASES[id]) id = PLAN_ALIASES[id];
  return PLANS.some((p) => p.id === id && !p.free) ? id : null;
}

export interface SyncStep {
  kind: "product" | "price" | "archive" | "portal";
  action: "create" | "update" | "none";
  target: string;
  detail: string;
  run?: () => Promise<void>;
}

const sameKey = (...parts: (string | number)[]) => crypto.createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 32);

async function getOrNull<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof StripeError && e.status === 404) return null;
    throw e;
  }
}

// What the sync would do, without writing anything. Each step carries its write function.
export async function planSync(stripe: StripeClient): Promise<SyncStep[]> {
  const steps: SyncStep[] = [];
  const currentPrices: Record<string, { product: string; price: () => string | null }> = {};
  for (const plan of paidPlans()) {
    const pid = productIdOf(plan.id);
    const product = await getOrNull(() => stripe.get(`/products/${pid}`));
    const wanted = { name: productName(plan), metadata: { [BILLING.metadataPlanKey]: plan.id } };
    if (!product) {
      steps.push({
        kind: "product",
        action: "create",
        target: pid,
        detail: wanted.name,
        run: async () => {
          await stripe.post("/products", { id: pid, ...wanted }, `product-${sameKey(pid, wanted.name)}`);
        },
      });
    } else if (product.name !== wanted.name || product.metadata?.[BILLING.metadataPlanKey] !== plan.id || product.active === false) {
      steps.push({
        kind: "product",
        action: "update",
        target: pid,
        detail: wanted.name,
        run: async () => {
          await stripe.post(`/products/${pid}`, { ...wanted, active: true }, `product-upd-${sameKey(pid, wanted.name, plan.id)}`);
        },
      });
    } else steps.push({ kind: "product", action: "none", target: pid, detail: wanted.name });

    for (const interval of openIntervals()) {
      const lookup = BILLING.lookupKey(plan.id, interval);
      const amount = amountCents(plan, interval);
      const list = await stripe.get<{ data: any[] }>("/prices", { lookup_keys: [lookup], active: true, limit: 10 });
      const existing = list.data[0] ?? null;
      const ok =
        existing &&
        existing.unit_amount === amount &&
        existing.currency === BILLING.currency &&
        existing.recurring?.interval === interval &&
        existing.product === pid;
      let createdId: string | null = null;
      if (ok) {
        steps.push({ kind: "price", action: "none", target: lookup, detail: `${amount / 100} ${BILLING.currency} / ${interval}` });
        currentPrices[plan.id] = { product: pid, price: () => existing.id };
      } else {
        steps.push({
          kind: "price",
          action: "create",
          target: lookup,
          detail: `${amount / 100} ${BILLING.currency} / ${interval}${existing ? ` (remplace ${existing.unit_amount / 100})` : ""}`,
          run: async () => {
            const p = await stripe.post(
              "/prices",
              {
                product: pid,
                currency: BILLING.currency,
                unit_amount: amount,
                recurring: { interval },
                lookup_key: lookup,
                transfer_lookup_key: true,
                tax_behavior: BILLING.taxBehavior,
                nickname: `${volume(plan)} / ${interval}`,
                metadata: { [BILLING.metadataPlanKey]: plan.id, interval },
              },
              `price-${sameKey(lookup, amount, BILLING.currency, existing?.id ?? "")}`,
            );
            createdId = p.id;
          },
        });
        currentPrices[plan.id] = { product: pid, price: () => createdId };
        if (existing)
          steps.push({
            kind: "archive",
            action: "update",
            target: existing.id,
            detail: `ancien prix ${lookup} archivé, les abonnés le gardent`,
            run: async () => {
              await stripe.post(`/prices/${existing.id}`, { active: false }, `archive-${sameKey(existing.id)}`);
            },
          });
      }
    }
  }
  steps.push(await planPortal(stripe, currentPrices));
  return steps;
}

// Customer portal configuration: plan change between the price grid's prices (immediate upgrade with
// proration invoiced right away, downgrade at period end), payment method, invoices, cancellation at period end.
function portalFeatures(products: { product: string; prices: string[] }[]) {
  return {
    customer_update: { enabled: true, allowed_updates: ["email", "address", "name", "tax_id"] },
    invoice_history: { enabled: true },
    payment_method_update: { enabled: true },
    subscription_cancel: {
      enabled: true,
      mode: "at_period_end",
      proration_behavior: "none",
      cancellation_reason: { enabled: true, options: ["too_expensive", "missing_features", "switched_service", "unused", "other"] },
    },
    subscription_update: {
      enabled: true,
      default_allowed_updates: ["price", "promotion_code"],
      proration_behavior: "always_invoice",
      billing_cycle_anchor: "unchanged",
      products,
      schedule_at_period_end: { conditions: [{ type: "decreasing_item_amount" }] },
    },
  };
}

async function findPortal(stripe: StripeClient): Promise<any | null> {
  const list = await stripe.get<{ data: any[] }>("/billing_portal/configurations", { active: true, limit: 100 });
  return list.data.find((c) => c.metadata?.[BILLING.metadataPortalKey] === "1") ?? null;
}

async function planPortal(stripe: StripeClient, current: Record<string, { product: string; price: () => string | null }>): Promise<SyncStep> {
  const existing = await findPortal(stripe);
  const build = () =>
    Object.values(current)
      .map((c) => ({ product: c.product, prices: [c.price()].filter((x): x is string => !!x) }))
      .filter((p) => p.prices.length);
  // Fingerprint computed on what is known before writing (ids of unchanged prices, amounts of new ones).
  const fingerprint = sameKey(JSON.stringify(portalFeatures([])), ...paidPlans().flatMap((p) => openIntervals().map((i) => `${p.id}:${amountCents(p, i)}`)));
  const unchangedPrices = Object.values(current).every((c) => c.price() !== null);
  if (existing && existing.metadata?.fingerprint === fingerprint && unchangedPrices)
    return { kind: "portal", action: "none", target: existing.id, detail: "portail client à jour" };
  const params = () => ({
    business_profile: { headline: PRODUCT.name },
    features: portalFeatures(build()),
    metadata: { [BILLING.metadataPortalKey]: "1", fingerprint },
    name: `${PRODUCT.name} : offres`,
  });
  return {
    kind: "portal",
    action: existing ? "update" : "create",
    target: existing?.id ?? "nouveau",
    detail: "portail client : changement d'offre, paiement, factures, résiliation à l'échéance",
    run: async () => {
      const p = params();
      if (existing) await stripe.post(`/billing_portal/configurations/${existing.id}`, p, `portal-${sameKey(existing.id, fingerprint)}`);
      else await stripe.post("/billing_portal/configurations", p, `portal-new-${sameKey(fingerprint)}`);
    },
  };
}

// ---------- Runtime reads (prices and portal), cached ----------

export class Catalog {
  private prices = new Map<string, { id: string; at: number }>();
  private portal: { id: string; at: number } | null = null;
  constructor(
    private stripe: StripeClient,
    private now: () => number = Date.now,
  ) {}

  async priceId(planId: string, interval: Interval = "month"): Promise<string | null> {
    const key = BILLING.lookupKey(planId, interval);
    const hit = this.prices.get(key);
    if (hit && this.now() - hit.at < BILLING.cacheMs) return hit.id;
    const list = await this.stripe.get<{ data: any[] }>("/prices", { lookup_keys: [key], active: true, limit: 1 });
    const id = list.data[0]?.id ?? null;
    if (id) this.prices.set(key, { id, at: this.now() });
    return id;
  }

  async portalId(): Promise<string | null> {
    if (this.portal && this.now() - this.portal.at < BILLING.cacheMs) return this.portal.id;
    const p = await findPortal(this.stripe);
    this.portal = p ? { id: p.id, at: this.now() } : null;
    return p?.id ?? null;
  }
}
