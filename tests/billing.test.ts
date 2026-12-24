import { afterEach, describe, expect, it } from "vitest";
import { BILLING, PLANS, nextPlanOf, paidPlans } from "../shared/config.js";
import { createBillingRuntime } from "../server/billing/service.js";
import { planSync } from "../server/billing/catalog.js";
import { quotaState } from "../server/billing/quota.js";
import { keyMode, StripeClient, verifySignature, signPayload } from "../server/billing/stripe.js";
import { readStripeEnv } from "../server/env.js";
import { makeWorld, type Client, type World } from "./helpers/world.js";
import { FakeStripe, signed, WEBHOOK_PATH, WEBHOOK_SECRET } from "./helpers/fake-stripe.js";

// Paid subscriptions. Everything goes through a simulated Stripe (no real call).

const TEST_KEY = "sk_test_cle_simulee_pour_les_tests";
const [FIRST, SECOND, THIRD] = paidPlans();

let world: World;
afterEach(async () => world?.close());

async function setup(opts: { stripe?: boolean } = {}) {
  const fake = new FakeStripe();
  let now = new Date(fake.clock * 1000);
  world = await makeWorld({ deps: { now: () => now } });
  if (opts.stripe !== false) {
    world.services.billing = createBillingRuntime(
      { secretKey: TEST_KEY, publishableKey: "pk_test_x", webhookSecret: WEBHOOK_SECRET, refused: null },
      fake.fetch,
    );
    for (const step of await planSync(new StripeClient(TEST_KEY, fake.fetch))) await step.run?.();
  }
  const owner = world.client();
  const acc = await owner.register("owner@exemple-entreprise.fr", { name: "Exemple SAS" });
  return {
    fake,
    owner,
    orgId: acc.organization.id as string,
    setNow: (d: Date) => (now = d),
    // Makes the server clock follow Stripe's clock.
    sync: () => (now = new Date(fake.clock * 1000)),
  };
}

async function deliver(fake: FakeStripe, event: unknown, secret = WEBHOOK_SECRET, at = fake.clock) {
  const { payload, signature } = signed(event, secret, at);
  return world.app.inject({ method: "POST", url: WEBHOOK_PATH, payload, headers: { "content-type": "application/json", "stripe-signature": signature } });
}

const plan = (orgId: string) => quotaState(world.db, orgId, world.services.deps.now()).plan;

async function subscribe(t: Awaited<ReturnType<typeof setup>>, planId = FIRST.id) {
  const { url } = await t.owner.ok("POST", "/api/billing/checkout", { planId });
  const session = [...t.fake.sessions.values()].at(-1)!;
  expect(url).toBe(session.url);
  const sub = t.fake.completeCheckout(session.id);
  const r = await deliver(t.fake, t.fake.event("checkout.session.completed", { ...session, object: "checkout.session" }));
  expect(r.statusCode).toBe(200);
  return sub;
}

async function member(owner: Client, email: string) {
  const inv = await owner.ok("POST", "/api/team/invitations", { email, role: "member" });
  const m = world.client();
  await m.signUp(email);
  await m.ok("POST", `/api/invitations/${inv.id}/accept`);
  return m;
}

describe("keys and signatures", () => {
  it("mode read from the prefix; a live key is refused outside production", () => {
    expect(keyMode("sk_test_abc")).toBe("test");
    expect(keyMode("rk_live_abc")).toBe("live");
    expect(keyMode("pk_test_abc")).toBeNull();
    expect(readStripeEnv({ STRIPE_SECRET_KEY: "sk_live_x" }).secretKey).toBe("");
    expect(readStripeEnv({ STRIPE_SECRET_KEY: "sk_live_x", NODE_ENV: "production" }).secretKey).toBe("sk_live_x");
    expect(readStripeEnv({}).secretKey).toBe("");
  });

  it("signature: a good one accepted, wrong secret, changed body and too old timestamp refused", () => {
    const t = 1_800_000_000;
    const h = signPayload('{"a":1}', "whsec_x", t);
    expect(verifySignature('{"a":1}', h, "whsec_x", t)).toBe(true);
    expect(verifySignature('{"a":1}', h, "whsec_y", t)).toBe(false);
    expect(verifySignature('{"a":2}', h, "whsec_x", t)).toBe(false);
    expect(verifySignature('{"a":1}', h, "whsec_x", t + BILLING.webhookToleranceSeconds + 1)).toBe(false);
    expect(verifySignature('{"a":1}', undefined, "whsec_x", t)).toBe(false);
  });
});

describe("without a Stripe key", () => {
  it("the application works, the screen says payment is not open, no network call", async () => {
    const calls: string[] = [];
    const t = await setup({ stripe: false });
    world.services.deps.fetch = (async (u: any) => {
      calls.push(String(u));
      throw new Error("aucun appel attendu");
    }) as typeof fetch;
    const o = await t.owner.ok("GET", "/api/billing");
    expect(o.enabled).toBe(false);
    expect(o.quota.plan).toBe("free");
    const r = await t.owner.call("POST", "/api/billing/checkout", { planId: FIRST.id });
    expect(r.status).toBe(409);
    expect((await t.owner.ok("GET", "/api/account")).billing.enabled).toBe(false);
    expect((await world.app.inject({ method: "POST", url: WEBHOOK_PATH, payload: "{}" })).statusCode).toBe(404);
    expect(calls).toEqual([]);
  });
});

describe("catalog sync (stripe:sync)", () => {
  it("creates a product and a price per paid plan, then does nothing more", async () => {
    const fake = new FakeStripe();
    const stripe = new StripeClient(TEST_KEY, fake.fetch);
    const first = await planSync(stripe);
    expect(first.filter((s) => s.kind === "product" && s.action === "create")).toHaveLength(paidPlans().length);
    expect(first.filter((s) => s.kind === "price" && s.action === "create")).toHaveLength(paidPlans().length);
    expect(fake.writes).toHaveLength(0); // read only as long as nothing is started
    for (const s of first) await s.run?.();
    for (const p of paidPlans()) {
      const price = fake.priceFor(BILLING.lookupKey(p.id, "month"));
      expect(price.unit_amount).toBe(p.priceMonthlyEurHT * 100);
      expect(price.metadata.plan_id).toBe(p.id);
      expect(price.tax_behavior).toBe(BILLING.taxBehavior);
    }
    const portal = [...fake.portals.values()][0];
    expect(portal.features.subscription_update.proration_behavior).toBe("always_invoice");
    expect(portal.features.subscription_update.schedule_at_period_end.conditions[0].type).toBe("decreasing_item_amount");
    expect(portal.features.subscription_cancel.mode).toBe("at_period_end");
    expect(portal.features.subscription_update.products).toHaveLength(paidPlans().length);
    const writes = fake.writes.length;
    const second = await planSync(stripe);
    expect(second.every((s) => s.action === "none")).toBe(true);
    expect(fake.writes.length).toBe(writes);
  });

  it("a changed amount: new price that takes over the key, the old one archived", async () => {
    const fake = new FakeStripe();
    const stripe = new StripeClient(TEST_KEY, fake.fetch);
    for (const s of await planSync(stripe)) await s.run?.();
    const lookup = BILLING.lookupKey(FIRST.id, "month");
    const old = fake.priceFor(lookup);
    // Simulates a changed price grid: the price at Stripe no longer matches PLANS.
    old.unit_amount += 100;
    const steps = await planSync(stripe);
    expect(steps.map((s) => `${s.kind}:${s.action}`)).toContain("archive:update");
    for (const s of steps) await s.run?.();
    expect(old.active).toBe(false);
    expect(old.lookup_key).toBeNull();
    expect(fake.priceFor(lookup).unit_amount).toBe(FIRST.priceMonthlyEurHT * 100);
  });
});

describe("purchase journey", () => {
  it("hosted Checkout: customer per organization, the plan changes only on the verified webhook", async () => {
    const t = await setup();
    const { url } = await t.owner.ok("POST", "/api/billing/checkout", { planId: SECOND.id });
    expect(url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    const session = [...t.fake.sessions.values()].at(-1)!;
    expect(session.params.mode).toBe("subscription");
    expect(session.params.client_reference_id).toBe(t.orgId);
    expect(session.params.allow_promotion_codes).toBe(String(BILLING.allowPromotionCodes));
    expect(session.params.tax_id_collection.enabled).toBe(String(BILLING.taxIdCollection));
    expect(session.params.automatic_tax.enabled).toBe("false");
    expect(session.params.success_url).toContain("{CHECKOUT_SESSION_ID}");
    const customer = t.fake.customers.get(session.customer)!;
    expect(customer.metadata.org_id).toBe(t.orgId);
    // Browser return without a webhook: nothing changes.
    expect(plan(t.orgId)).toBe("free");
    // Badly signed webhook: refused.
    t.fake.completeCheckout(session.id);
    const ev = t.fake.event("checkout.session.completed", session);
    expect((await deliver(t.fake, ev, "whsec_faux")).statusCode).toBe(400);
    expect(plan(t.orgId)).toBe("free");
    expect((await deliver(t.fake, ev)).statusCode).toBe(200);
    expect(plan(t.orgId)).toBe(SECOND.id);
    // Second click: a single Stripe customer per organization.
    await t.owner.call("POST", "/api/billing/checkout", { planId: THIRD.id });
    expect(t.fake.customers.size).toBe(1);
  });

  it("a replayed event has no effect", async () => {
    const t = await setup();
    const sub = await subscribe(t);
    const ev = t.fake.event("customer.subscription.updated", t.fake.subscriptions.get(sub.id)!);
    await deliver(t.fake, ev);
    const before = t.fake.calls.length;
    t.fake.setStatus(sub.id, "canceled");
    const again = await deliver(t.fake, ev);
    expect(again.statusCode).toBe(200);
    expect(t.fake.calls.length).toBe(before); // not re-read at Stripe
    expect(plan(t.orgId)).toBe(FIRST.id);
  });

  it("out of order: an old event arriving after a recent one applies the current state", async () => {
    const t = await setup();
    const sub = await subscribe(t);
    const older = t.fake.event("customer.subscription.updated", structuredClone(t.fake.subscriptions.get(sub.id)!));
    t.fake.setPrice(sub.id, t.fake.priceFor(BILLING.lookupKey(THIRD.id, "month")).id);
    const newer = t.fake.event("customer.subscription.updated", t.fake.subscriptions.get(sub.id)!);
    await deliver(t.fake, newer);
    await deliver(t.fake, older);
    expect(plan(t.orgId)).toBe(THIRD.id);
  });

  it("upgrade: immediate, same period, versions already sent kept", async () => {
    const t = await setup();
    const sub = await subscribe(t);
    const before = quotaState(world.db, t.orgId, world.services.deps.now());
    world.db.$client
      .prepare("INSERT INTO version_usage (org_id, month, workspace_id, newsletter_id, cohort_id, created_at, free) VALUES (?, ?, 'ws', 'nl', 'c', ?, 0)")
      .run(t.orgId, before.month, world.services.deps.now().toISOString());
    const { url } = await t.owner.ok("POST", "/api/billing/checkout", { planId: THIRD.id });
    expect(url).toMatch(/^https:\/\/billing\.stripe\.com\//);
    const flow = t.fake.portalSessions.at(-1)!.flow_data;
    expect(flow.type).toBe("subscription_update_confirm");
    expect(flow.subscription_update_confirm.items[0].price).toBe(t.fake.priceFor(BILLING.lookupKey(THIRD.id, "month")).id);
    expect(plan(t.orgId)).toBe(FIRST.id);
    t.fake.setPrice(sub.id, flow.subscription_update_confirm.items[0].price);
    await deliver(t.fake, t.fake.event("customer.subscription.updated", t.fake.subscriptions.get(sub.id)!));
    const after = quotaState(world.db, t.orgId, world.services.deps.now());
    expect(after.plan).toBe(THIRD.id);
    expect(after.used).toBe(1);
    expect(after.periodEnd).toBe(before.periodEnd);
    expect(after.limit).toBe(THIRD.personalizationsPerMonth);
  });

  it("downgrade: scheduled at the renewal date, never immediate; the quota restarts in the new period", async () => {
    const t = await setup();
    const sub = await subscribe(t, THIRD.id);
    t.fake.scheduleDowngrade(sub.id, t.fake.priceFor(BILLING.lookupKey(FIRST.id, "month")).id);
    await deliver(t.fake, t.fake.event("customer.subscription.updated", t.fake.subscriptions.get(sub.id)!));
    expect(plan(t.orgId)).toBe(THIRD.id);
    const o = await t.owner.ok("GET", "/api/billing");
    expect(o.subscription.pendingPlanId).toBe(FIRST.id);
    expect(o.subscription.pendingAt).toBe(o.subscription.periodEnd);
    world.db.$client
      .prepare("INSERT INTO version_usage (org_id, month, workspace_id, newsletter_id, cohort_id, created_at, free) VALUES (?, ?, 'ws', 'nl', 'c', ?, 0)")
      .run(t.orgId, o.quota.month, world.services.deps.now().toISOString());
    t.fake.renew(sub.id);
    t.sync();
    await deliver(t.fake, t.fake.event("customer.subscription.updated", t.fake.subscriptions.get(sub.id)!));
    const q = quotaState(world.db, t.orgId, world.services.deps.now());
    expect(q.plan).toBe(FIRST.id);
    expect(q.used).toBe(0);
    expect(q.periodStart).toBe(o.subscription.periodEnd);
  });

  it("cancellation: at the renewal date, then free plan with the notice, data kept", async () => {
    const t = await setup();
    const sub = await subscribe(t);
    const { url } = await t.owner.ok("POST", "/api/billing/portal", { kind: "cancel" });
    expect(url).toMatch(/billing\.stripe\.com/);
    expect(t.fake.portalSessions.at(-1)!.flow_data.type).toBe("subscription_cancel");
    t.fake.cancelAtPeriodEnd(sub.id);
    await deliver(t.fake, t.fake.event("customer.subscription.updated", t.fake.subscriptions.get(sub.id)!));
    expect(plan(t.orgId)).toBe(FIRST.id);
    expect((await t.owner.ok("GET", "/api/billing")).subscription.cancelAtPeriodEnd).toBe(true);
    t.fake.renew(sub.id);
    t.sync();
    await deliver(t.fake, t.fake.event("customer.subscription.deleted", t.fake.subscriptions.get(sub.id)!));
    expect(plan(t.orgId)).toBe("free");
    const q = quotaState(world.db, t.orgId, world.services.deps.now());
    expect(q.periodKind).toBe("month");
    // Payable again through Checkout.
    expect((await t.owner.ok("POST", "/api/billing/checkout", { planId: FIRST.id })).url).toMatch(/checkout\.stripe\.com/);
  });

  it("cancellation scheduled by date only (cancel_at, as the current portal does): seen as a cancellation at the renewal date", async () => {
    const t = await setup();
    const sub = await subscribe(t);
    t.fake.cancelAtPeriodEnd(sub.id, "date");
    await deliver(t.fake, t.fake.event("customer.subscription.updated", t.fake.subscriptions.get(sub.id)!));
    expect(plan(t.orgId)).toBe(FIRST.id);
    const o = await t.owner.ok("GET", "/api/billing");
    expect(o.subscription.cancelAtPeriodEnd).toBe(true);
    expect(o.subscription.cancelAt).toBe(o.subscription.periodEnd);
  });

  it("failed payment: access kept during the grace period, banner, then free; once caught up, the plan comes back", async () => {
    const t = await setup();
    const sub = await subscribe(t, SECOND.id);
    t.fake.setStatus(sub.id, "past_due");
    const failed = t.fake.invoice(sub.id, "open");
    expect((await deliver(t.fake, t.fake.event("invoice.payment_failed", failed))).statusCode).toBe(200);
    expect(plan(t.orgId)).toBe(SECOND.id);
    const acc = await t.owner.ok("GET", "/api/account");
    expect(acc.billing.pastDue.expired).toBe(false);
    const until = new Date(acc.billing.pastDue.graceUntil);
    expect(until.getTime() - new Date(acc.billing.pastDue.since).getTime()).toBe(BILLING.graceDays * 86_400_000);
    // Once the delay is over: free plan, required notice, without deleting anything.
    t.setNow(new Date(until.getTime() + 1000));
    expect(plan(t.orgId)).toBe("free");
    expect((await t.owner.ok("GET", "/api/account")).billing.pastDue.expired).toBe(true);
    expect((await t.owner.ok("GET", "/api/billing")).invoices).toHaveLength(1);
    // Payment caught up.
    t.fake.setStatus(sub.id, "active");
    await deliver(t.fake, t.fake.event("invoice.paid", { ...failed, status: "paid" }), WEBHOOK_SECRET, Math.floor(until.getTime() / 1000) + 1);
    expect(plan(t.orgId)).toBe(SECOND.id);
    expect((await t.owner.ok("GET", "/api/account")).billing.pastDue).toBeNull();
    const inv = (await t.owner.ok("GET", "/api/billing")).invoices;
    expect(inv).toHaveLength(1);
    expect(inv[0].status).toBe("paid");
    expect(inv[0].hostedUrl).toMatch(/^https:\/\/invoice\.stripe\.com/);
  });
});

describe("isolation and roles", () => {
  it("a subscription of another organization never touches mine", async () => {
    const t = await setup();
    const other = world.client();
    const otherAcc = await other.register("autre@autre-entreprise.fr", { name: "Autre SAS" });
    await other.ok("POST", "/api/billing/checkout", { planId: FIRST.id });
    const otherSession = [...t.fake.sessions.values()].at(-1)!;
    // A session of the other organization claiming to be mine: refused.
    const sub = t.fake.completeCheckout(otherSession.id);
    await deliver(t.fake, t.fake.event("checkout.session.completed", { ...otherSession, client_reference_id: t.orgId }));
    expect(plan(t.orgId)).toBe("free");
    expect(plan(otherAcc.organization.id)).toBe("free");
    // Subscription of the other organization's customer, with my identifier in metadata: refused.
    t.fake.subscriptions.get(sub.id)!.metadata.org_id = t.orgId;
    await deliver(t.fake, t.fake.event("customer.subscription.updated", t.fake.subscriptions.get(sub.id)!));
    expect(plan(t.orgId)).toBe("free");
    expect(plan(otherAcc.organization.id)).toBe("free");
    // The real one: only the other organization moves to the paid plan.
    t.fake.subscriptions.get(sub.id)!.metadata.org_id = otherAcc.organization.id;
    await deliver(t.fake, t.fake.event("customer.subscription.updated", t.fake.subscriptions.get(sub.id)!));
    expect(plan(otherAcc.organization.id)).toBe(FIRST.id);
    expect(plan(t.orgId)).toBe("free");
    expect((await t.owner.ok("GET", "/api/billing")).subscription).toBeNull();
  });

  it("a member has access neither to the screen nor to payment", async () => {
    const t = await setup();
    const m = await member(t.owner, "membre@exemple-entreprise.fr");
    expect((await m.call("GET", "/api/billing")).status).toBe(403);
    expect((await m.call("POST", "/api/billing/checkout", { planId: FIRST.id })).status).toBe(403);
    expect((await m.call("POST", "/api/billing/portal", { kind: "manage" })).status).toBe(403);
    expect(t.fake.sessions.size).toBe(0);
  });

  it("an organization with a running subscription cannot be deleted", async () => {
    const t = await setup();
    await subscribe(t);
    const r = await t.owner.call("DELETE", "/api/organization", { confirmName: "Exemple SAS" });
    expect(r.status).toBe(409);
  });
});

describe("quota over the billing period", () => {
  it("counts the subscription period, not the calendar month; offer of the next plan taken from the table", async () => {
    const t = await setup();
    const sub = await subscribe(t);
    const item = t.fake.subscriptions.get(sub.id)!.items.data[0];
    const start = new Date(item.current_period_start * 1000);
    const ins = world.db.$client.prepare(
      "INSERT INTO version_usage (org_id, month, workspace_id, newsletter_id, cohort_id, created_at, free) VALUES (?, ?, 'ws', ?, ?, ?, 0)",
    );
    // A version just before the start of the period: not counted.
    ins.run(t.orgId, start.toISOString().slice(0, 7), "avant", "c", new Date(start.getTime() - 60_000).toISOString());
    const need = Math.ceil(FIRST.personalizationsPerMonth * BILLING.quotaWarnShare);
    for (let i = 0; i < need; i++) ins.run(t.orgId, start.toISOString().slice(0, 7), "nl", `c${i}`, new Date(start.getTime() + 60_000).toISOString());
    const q = quotaState(world.db, t.orgId, world.services.deps.now());
    expect(q.periodKind).toBe("billing");
    expect(q.used).toBe(need);
    const s = (await t.owner.ok("GET", "/api/account")).billing.suggestion;
    expect(s.planId).toBe(nextPlanOf(PLANS, FIRST.id)!.id);
  });

  it("free plan: calendar month, as before", async () => {
    const t = await setup();
    const q = quotaState(world.db, t.orgId, world.services.deps.now());
    expect(q.periodKind).toBe("month");
    expect(q.periodStart).toBe(`${q.month}-01T00:00:00.000Z`);
  });
});
