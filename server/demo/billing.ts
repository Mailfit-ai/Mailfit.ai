import crypto from "node:crypto";
import { BILLING, PLANS, PRODUCT } from "../../shared/config.js";
import { Catalog } from "../billing/catalog.js";
import type { BillingRuntime } from "../billing/service.js";
import { upsertAccount } from "../billing/service.js";
import { signPayload, StripeClient } from "../billing/stripe.js";
import { receiveBillingWebhook } from "../billing/webhooks.js";
import type { Services } from "../context.js";

// The demo account's subscription, simulated without Stripe. A fake Stripe (in memory,
// no network call) answers the billing service's reads, and its events go through the real
// webhook handling (signature included): the copied state is the one a real subscription would leave.

const SECRET = "whsec_demo_simulation";

export class DemoStripe {
  private subs = new Map<string, any>();
  readonly runtime: BillingRuntime;
  private n = 0;
  constructor() {
    const fetchFn = (async (url: string) => {
      const path = new URL(url).pathname.replace(/^\/v1/, "");
      const m = /^\/subscriptions\/([^/]+)$/.exec(path);
      const sub = m ? this.subs.get(m[1]) : null;
      if (!sub) return new Response(JSON.stringify({ error: { message: "introuvable (simulation)" } }), { status: 404 });
      return new Response(JSON.stringify(sub), { status: 200 });
    }) as typeof fetch;
    const stripe = new StripeClient("sk_test_demo_simulation", fetchFn);
    this.runtime = { stripe, catalog: new Catalog(stripe), mode: stripe.mode, webhookSecret: SECRET, publishableKey: "" };
  }

  private price(planId: string) {
    const plan = PLANS.find((p) => p.id === planId)!;
    return {
      id: `price_demo_${planId}`,
      lookup_key: `${PRODUCT.slug}_${planId}_month_eur`,
      metadata: { [BILLING.metadataPlanKey]: planId },
      unit_amount: plan.priceMonthlyEurHT * 100,
    };
  }

  subscription(id: string, customer: string, planId: string, status: string, periodStart: number, orgId: string) {
    const start = Math.floor(periodStart / 1000);
    const end = start + 30 * 86400;
    const sub = {
      id,
      object: "subscription",
      customer,
      status,
      metadata: { [BILLING.metadataOrgKey]: orgId },
      cancel_at_period_end: false,
      cancel_at: null,
      ended_at: status === "canceled" ? start : null,
      schedule: null,
      items: { data: [{ price: this.price(planId), quantity: 1, current_period_start: start, current_period_end: end }] },
    };
    this.subs.set(id, sub);
    return sub;
  }

  async event(s: Services, type: string, object: unknown) {
    const now = Date.now();
    const raw = JSON.stringify({ id: `evt_demo_${now}_${++this.n}`, type, created: Math.floor(now / 1000), livemode: false, data: { object } });
    const r = await receiveBillingWebhook({ ...s, billing: this.runtime }, raw, signPayload(raw, SECRET, Math.floor(now / 1000)));
    if (r.status !== 200) throw new Error(`Facturation simulée : ${r.outcome}`);
    return r.outcome;
  }

  invoice(customer: string, subscription: string, planId: string, status: "paid" | "open", n: number) {
    const plan = PLANS.find((p) => p.id === planId)!;
    return {
      id: `in_demo_${crypto.randomBytes(6).toString("hex")}`,
      object: "invoice",
      customer,
      subscription,
      number: `NORD-${String(n).padStart(4, "0")}`,
      status,
      total: Math.round(plan.priceMonthlyEurHT * 120),
      currency: "eur",
      created: Math.floor(Date.now() / 1000),
      hosted_invoice_url: null,
      invoice_pdf: null,
    };
  }

  static customerFor(s: Services, orgId: string) {
    const id = `cus_demo_${orgId.slice(-10)}`;
    upsertAccount(s.db, orgId, { customerId: id });
    return id;
  }
}
