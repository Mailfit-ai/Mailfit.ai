import { PROVIDERS, SOURCE_LIMITS } from "../../../shared/config.js";
import { SOURCE_ERRORS } from "../../../shared/messages.js";
import type { Attributes } from "../../../shared/types.js";
import { normalizeEmail } from "../../cohorts/profiles.js";
import {
  ConnectorError,
  httpJson,
  type Config,
  type ConnectorDeps,
  type SourceConnector,
  type SourceEvent,
  type SourceRecord,
  type TestCheck,
} from "../types.js";
import { isoFromSeconds } from "../../lib/time.js";

// Stripe (docs.stripe.com/api, read on 21/12/2026), read-only restricted key recommended: Customers, Billing >
// Subscriptions and Invoices as read (docs.stripe.com/keys/restricted-api-keys). Products is not
// needed: the product identifier is read on the subscription's price.
// - Pinned API version (Stripe-Version header): the fields we read do not change under our feet.
// - Full pagination (limit 100, starting_after), bounded (maxCustomers, maxInvoices); invoices of the
//   last paymentsDays days only (created[gte]).
// - Rate: 25 reads per second per endpoint: one call every paceMs.
// - Stripe-Should-Retry: false prevents a retry (types.ts).
// What is read per customer: plan, status and amount of the subscription, country, total paid over the period,
// last payment, and each dated payment (events), to measure the results of a send.

const L = SOURCE_LIMITS.stripe;

export function stripeHeaders(config: Config) {
  return { Authorization: `Bearer ${config.apiKey}`, "Stripe-Version": L.apiVersion };
}

function checkKey(config: Config) {
  if (!config.apiKey) throw new ConnectorError("Stripe : clé manquante", "account", undefined, undefined, 401, "credentials");
  if (/^pk_/.test(String(config.apiKey))) throw new ConnectorError(SOURCE_ERRORS.stripeSecretKey, "account", undefined, undefined, 401, "credentials");
}

// Only the fields read below are kept, page by page: a full Stripe subscription weighs 3 to 5 KB, and
// 200,000 whole subscriptions exceeded the server's memory (import benchmark, scripts/bench-import.ts).
const idOf = (v: any) => (typeof v === "string" ? v : v?.id);

export function slimCustomer(c: any) {
  return {
    id: c.id,
    email: c.email,
    created: c.created,
    currency: c.currency ?? null,
    address: { country: c.address?.country ?? null },
    shipping: { address: { country: c.shipping?.address?.country ?? null } },
  };
}

export function slimSubscription(s: any) {
  const item = s.items?.data?.[0];
  const price = item?.price;
  return {
    customer: idOf(s.customer),
    status: s.status,
    created: s.created,
    canceled_at: s.canceled_at ?? null,
    ended_at: s.ended_at ?? null,
    items: {
      data: item
        ? [
            {
              quantity: item.quantity,
              price: price
                ? {
                    id: price.id,
                    product: idOf(price.product),
                    nickname: price.nickname ?? null,
                    lookup_key: price.lookup_key ?? null,
                    unit_amount: price.unit_amount,
                    currency: price.currency,
                    recurring: { interval: price.recurring?.interval ?? null },
                  }
                : undefined,
            },
          ]
        : [],
    },
  };
}

export function slimInvoice(i: any) {
  return {
    id: i.id,
    customer: idOf(i.customer),
    amount_paid: i.amount_paid,
    currency: i.currency,
    created: i.created,
    billing_reason: i.billing_reason,
    status_transitions: { paid_at: i.status_transitions?.paid_at ?? null },
  };
}

async function listAll(config: Config, deps: ConnectorDeps, path: string, params: Record<string, string>, max: number, slim: (o: any) => any) {
  const out: any[] = [];
  let startingAfter: string | null = null;
  let truncated = false;
  for (;;) {
    const qs = new URLSearchParams({ limit: String(PROVIDERS.stripe.pageSize), ...params });
    if (startingAfter) qs.set("starting_after", startingAfter);
    const page = await httpJson(deps, `${PROVIDERS.stripe.apiBase}/${path}?${qs}`, { headers: stripeHeaders(config) }, `Stripe ${path}`, {
      pace: { key: `stripe:${path}:${String(config.apiKey).slice(-6)}`, ms: L.paceMs },
    });
    const data: any[] = page.data ?? [];
    for (const o of data) out.push(slim(o));
    if (!page.has_more || data.length === 0) break;
    if (out.length >= max) {
      truncated = true;
      break;
    }
    startingAfter = data[data.length - 1].id;
  }
  return { rows: out.slice(0, max), truncated };
}

// "prod_123=Start" per line: product → plan name mapping.
export function parseMapping(text: string | undefined): Record<string, string> {
  const map: Record<string, string> = {};
  for (const line of (text ?? "").split("\n")) {
    const [k, ...rest] = line.split("=");
    if (k?.trim() && rest.length) map[k.trim()] = rest.join("=").trim();
  }
  return map;
}

const STATUS_RANK: Record<string, number> = { active: 0, trialing: 1, past_due: 2, unpaid: 3, incomplete: 4, paused: 5, canceled: 6, incomplete_expired: 7 };

export const stripeSource: SourceConnector = {
  kind: "source",
  id: "stripe",
  async test(config, deps) {
    checkKey(config);
    // The key must read customers; subscriptions and invoices are checked separately, to name the missing permission.
    const page = await httpJson(deps, `${PROVIDERS.stripe.apiBase}/customers?limit=1`, { headers: stripeHeaders(config) }, "Stripe customers");
    const checks: TestCheck[] = [{ id: "permissionOk", level: "ok", vars: { permission: "Customers" } }];
    for (const [path, permission] of [
      ["subscriptions", "Subscriptions"],
      ["invoices", "Invoices"],
    ] as const) {
      try {
        await httpJson(deps, `${PROVIDERS.stripe.apiBase}/${path}?limit=1`, { headers: stripeHeaders(config) }, `Stripe ${path}`);
        checks.push({ id: "permissionOk", level: "ok", vars: { permission } });
      } catch (e) {
        if (!(e instanceof ConnectorError) || e.status !== 403) throw e;
        checks.push({ id: "permissionMissing", level: "warn", vars: { permission } });
      }
    }
    if (/^sk_/.test(String(config.apiKey))) checks.push({ id: "stripeSecretKeyUsed", level: "warn" });
    const account = /^(rk|sk)_test/.test(String(config.apiKey)) ? "Mode test" : "Mode production";
    return { account, records: (page.data ?? []).length > 0 ? undefined : 0, checks };
  },
  async pull(config, deps) {
    checkKey(config);
    const mapping = parseMapping(config.planMapping);
    const since = Math.floor(deps.now().getTime() / 1000) - L.paymentsDays * 86_400;
    const [c, sb, inv] = await Promise.all([
      listAll(config, deps, "customers", {}, L.maxCustomers, slimCustomer),
      listAll(config, deps, "subscriptions", { status: "all" }, L.maxCustomers, slimSubscription),
      listAll(config, deps, "invoices", { status: "paid", "created[gte]": String(since) }, L.maxInvoices, slimInvoice),
    ]);
    const customers = c.rows;
    const subscriptions = sb.rows;
    const invoices = inv.rows;

    const subsByCustomer = new Map<string, any[]>();
    for (const s of subscriptions) {
      const id = typeof s.customer === "string" ? s.customer : s.customer?.id;
      if (!id) continue;
      if (!subsByCustomer.has(id)) subsByCustomer.set(id, []);
      subsByCustomer.get(id)!.push(s);
    }
    const paidByCustomer = new Map<string, { total: number; last: number; events: SourceEvent[] }>();
    for (const inv of invoices) {
      const id = typeof inv.customer === "string" ? inv.customer : inv.customer?.id;
      if (!id) continue;
      const cur = paidByCustomer.get(id) ?? { total: 0, last: 0, events: [] };
      const at = inv.status_transitions?.paid_at ?? inv.created ?? 0;
      cur.total += inv.amount_paid ?? 0;
      cur.last = Math.max(cur.last, at);
      if (at && inv.amount_paid > 0) {
        cur.events.push({
          type: inv.billing_reason === "subscription_cycle" ? "renewal" : "payment",
          at: isoFromSeconds(at)!,
          amount: Math.round(inv.amount_paid) / 100,
          currency: String(inv.currency ?? "").toUpperCase() || undefined,
          ref: String(inv.id),
        });
      }
      paidByCustomer.set(id, cur);
    }

    const records: SourceRecord[] = [];
    for (const c of customers) {
      const email = normalizeEmail(c.email);
      if (!email) continue;
      const subs = (subsByCustomer.get(c.id) ?? []).slice().sort((a, b) => {
        const r = (STATUS_RANK[a.status] ?? 9) - (STATUS_RANK[b.status] ?? 9);
        return r !== 0 ? r : (b.created ?? 0) - (a.created ?? 0);
      });
      const sub = subs[0];
      const price = sub?.items?.data?.[0]?.price;
      const productId = typeof price?.product === "string" ? price.product : price?.product?.id;
      const paid = paidByCustomer.get(c.id);
      const item = sub?.items?.data?.[0];
      const amount = typeof price?.unit_amount === "number" ? (price.unit_amount * (item?.quantity ?? 1)) / 100 : null;
      const attrs: Attributes = {
        plan: sub ? (mapping[productId] ?? mapping[price?.id] ?? price?.nickname ?? price?.lookup_key ?? productId ?? null) : null,
        billing_interval: price?.recurring?.interval ?? null,
        subscription_status: sub ? sub.status : "none",
        // Amount of the subscription per billing period (unit price × quantity).
        subscription_amount: sub ? amount : null,
        canceled_at: sub?.status === "canceled" ? isoFromSeconds(sub.canceled_at ?? sub.ended_at) : null,
        last_payment_at: paid?.last ? isoFromSeconds(paid.last) : null,
        // Total paid over the last paymentsDays days.
        total_paid: paid ? Math.round(paid.total) / 100 : 0,
        currency: (c.currency ?? price?.currency ?? null)?.toUpperCase?.() ?? null,
        country: c.address?.country ?? c.shipping?.address?.country ?? null,
        customer_since: isoFromSeconds(c.created),
      };
      records.push({ email, attrs, events: paid?.events.length ? paid.events : undefined });
    }
    return { records, truncated: c.truncated || sb.truncated || inv.truncated };
  },
};
