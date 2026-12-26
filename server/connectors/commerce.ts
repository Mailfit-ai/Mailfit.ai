import { COMMERCE, SEND, type CommerceBand, TIME } from "../../shared/config.js";
import { CONNECTOR_TEXT, providerHttpError, SOURCE_ERRORS } from "../../shared/messages.js";
import type { Attributes } from "../../shared/types.js";
import { normalizeEmail } from "../cohorts/profiles.js";
import { BlockedHostError } from "../security/hosts.js";
import { BodyTooLargeError, fetchPublic } from "../security/safe-fetch.js";
import { ConnectorError, pace, retryAfterOf, withRetry, type ConnectorDeps, type SourceRecord } from "./types.js";
import { sleep as realSleep } from "../lib/time.js";

// Shared model of online stores (Shopify, WooCommerce, PrestaShop): each connector reads its customers and
// its orders, hands them over here, and the AI finds the same characteristics whatever the store.
// Bands and thresholds: COMMERCE in shared/config/commerce.ts.
// Bounded memory: per customer, a few counters and at most COMMERCE.productsTracked products; never the
// orders themselves.

interface CommerceItem {
  name: string;
  category?: string | null;
  qty: number;
}

export interface CommerceOrder {
  at: string;
  // Amount paid, in currency units (not in cents).
  total: number | null;
  currency?: string | null;
  discount: boolean;
  items: CommerceItem[];
}

// What the store knows about the customer, apart from the orders read.
export interface CommerceCustomer {
  email: string | null | undefined;
  // Lifetime values given by the store (Shopify); otherwise computed on the orders read.
  ordersCount?: number | null;
  totalSpent?: number | null;
  lastOrderAt?: string | null;
  currency?: string | null;
  country?: string | null;
  language?: string | null;
  tags?: string[];
  group?: string | null;
  // true: accepts marketing emails; false: refused or withdrawn; null: the store does not say.
  consent: boolean | null;
  // Recent abandoned cart: date, false, or undefined if the store does not expose it.
  abandonedCartAt?: string | null | false;
}

interface Agg {
  count: number;
  total: number;
  currency: string | null;
  first: string | null;
  last: string | null;
  discount: boolean;
  categories: Map<string, number>;
  products: Map<string, number>;
}

// Orders grouped by customer (store identifier, or email for a guest).
export class OrderBook {
  private byKey = new Map<string, Agg>();
  orders = 0;

  add(key: string, o: CommerceOrder) {
    this.orders++;
    let a = this.byKey.get(key);
    if (!a) {
      a = { count: 0, total: 0, currency: null, first: null, last: null, discount: false, categories: new Map(), products: new Map() };
      this.byKey.set(key, a);
    }
    a.count++;
    if (typeof o.total === "number" && Number.isFinite(o.total)) a.total += o.total;
    if (o.currency) a.currency = String(o.currency).toUpperCase();
    if (!a.first || o.at < a.first) a.first = o.at;
    if (!a.last || o.at > a.last) a.last = o.at;
    if (o.discount) a.discount = true;
    for (const it of o.items) {
      const qty = Math.max(1, Math.round(Number(it.qty) || 1));
      const name = String(it.name ?? "")
        .trim()
        .slice(0, 120);
      if (name && (a.products.has(name) || a.products.size < COMMERCE.productsTracked)) a.products.set(name, (a.products.get(name) ?? 0) + qty);
      const cat = String(it.category ?? "")
        .trim()
        .slice(0, 80);
      if (cat && (a.categories.has(cat) || a.categories.size < COMMERCE.productsTracked)) a.categories.set(cat, (a.categories.get(cat) ?? 0) + qty);
    }
  }

  get(key: string): Agg | undefined {
    return this.byKey.get(key);
  }

  keys() {
    return this.byKey.keys();
  }
}

export function bandOf(value: number | null | undefined, bands: readonly CommerceBand[]): string | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  return bands.find((b) => value >= b.min && (b.max === undefined || value < b.max))?.key ?? null;
}

export function segmentOf(orders: number, days: number | null): string | null {
  if (orders <= 0 || days === null) return null;
  for (const s of COMMERCE.segments) {
    if (s.minDays !== undefined && days < s.minDays) continue;
    if (s.maxDays !== undefined && days > s.maxDays) continue;
    if (s.minOrders !== undefined && orders < s.minOrders) continue;
    if (s.maxOrders !== undefined && orders > s.maxOrders) continue;
    return s.key;
  }
  return null;
}

function top(m: Map<string, number> | undefined, n: number): string | null {
  if (!m || m.size === 0) return null;
  return [...m.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, n)
    .map(([k]) => k)
    .join(", ");
}

const round2 = (n: number) => Math.round(n * 100) / 100;

// Customer record: shared characteristics, computed at the date `now`.
export function commerceRecord(c: CommerceCustomer, agg: Agg | undefined, now: Date): SourceRecord | null {
  const email = normalizeEmail(c.email ?? "");
  if (!email) return null;
  const A = COMMERCE.attrs;
  const orders = Math.max(0, Number(c.ordersCount ?? agg?.count ?? 0) || 0);
  const spent = typeof c.totalSpent === "number" && Number.isFinite(c.totalSpent) ? c.totalSpent : (agg?.total ?? 0);
  const last = c.lastOrderAt ?? agg?.last ?? null;
  const days = orders > 0 && last ? Math.max(0, Math.floor((now.getTime() - Date.parse(last)) / TIME.dayMs)) : null;
  // First order: known only if all of the customer's orders were read.
  const first = agg && agg.count >= orders ? agg.first : null;
  const attrs: Attributes = {
    [A.ordersBand]: bandOf(orders, COMMERCE.ordersBands),
    [A.spentBand]: orders > 0 ? bandOf(spent, COMMERCE.spentBands) : null,
    [A.basketBand]: orders > 0 ? bandOf(spent / orders, COMMERCE.basketBands) : null,
    [A.recencyBand]: bandOf(days, COMMERCE.recencyBands),
    [A.firstOrderAt]: first,
    [A.lastOrderAt]: orders > 0 ? last : null,
    [A.buyerType]: orders === 0 ? "none" : orders === 1 ? "one_time" : "repeat",
    [A.categories]: top(agg?.categories, COMMERCE.topCategories),
    [A.topProducts]: top(agg?.products, COMMERCE.topProducts),
    [A.usedDiscount]: agg ? agg.discount : orders === 0 ? false : null,
    [A.country]: c.country ? String(c.country).toUpperCase().slice(0, 2) : null,
    [A.language]: c.language ? String(c.language).toLowerCase().split(/[-_]/)[0].slice(0, 3) : null,
    [A.tags]: c.tags?.length
      ? c.tags
          .map((t) => String(t).trim())
          .filter(Boolean)
          .slice(0, 20)
          .join(", ")
      : null,
    [A.group]: c.group ? String(c.group).slice(0, 80) : null,
    [A.segment]: segmentOf(orders, days),
    [A.currency]: (c.currency ?? agg?.currency ?? null)?.toUpperCase() ?? null,
    [A.consent]: c.consent,
  };
  if (c.abandonedCartAt !== undefined) attrs[A.abandonedCart] = !!c.abandonedCartAt;
  return { email, attrs };
}

// An amount given as text by the API ("12.50"): as a number, rounded to the cent.
export function money(v: unknown): number | null {
  const n = typeof v === "number" ? v : Number(String(v ?? "").replace(",", "."));
  return Number.isFinite(n) ? round2(n) : null;
}

// Value of a consent field from a plugin or of a "newsletter" field: yes, no, or unknown.
export function consentOf(v: unknown): boolean | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "boolean") return v;
  const s = String(v).trim().toLowerCase();
  if (["1", "true", "yes", "oui", "on", "subscribed", "opted_in", "opt-in", "optin"].includes(s)) return true;
  if (["0", "false", "no", "non", "off", "unsubscribed", "not_subscribed", "opted_out", "opt-out"].includes(s)) return false;
  return null;
}

// ---------- Calls to a store address given by the client (WooCommerce, PrestaShop) ----------
// Always through fetchPublic (anti-SSRF: public host checked at connection, no redirect followed).

// Store address: https only (http allowed for a local host authorized in development), without
// credentials, without parameters; the installation path (/boutique) is kept.
export function shopBaseUrl(raw: string | undefined, deps: Pick<ConnectorDeps, "allowPrivateHosts">): string {
  let u: URL;
  try {
    u = new URL(String(raw ?? "").trim());
  } catch {
    throw new ConnectorError(SOURCE_ERRORS.shopUrl, "account", undefined, undefined, 400, "invalid");
  }
  const local = (deps.allowPrivateHosts ?? []).includes(u.hostname.toLowerCase());
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local))
    throw new ConnectorError(SOURCE_ERRORS.shopUrlHttps, "account", undefined, undefined, 400, "invalid");
  if (u.username || u.password || u.search || u.hash) throw new ConnectorError(SOURCE_ERRORS.shopUrl, "account", undefined, undefined, 400, "invalid");
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
}

export interface ShopResponse {
  data: any;
  headers: Record<string, string>;
}

// GET JSON to the store: spaced-out rate (pace), retry after 429 or 5xx, errors named by status.
export async function shopGet(
  deps: ConnectorDeps,
  url: string,
  headers: Record<string, string>,
  what: string,
  paceOpt: { key: string; ms: number },
): Promise<ShopResponse> {
  return withRetry(async () => {
    await pace(paceOpt.key, paceOpt.ms, deps);
    let res;
    try {
      res = await fetchPublic(deps.fetch, url, {
        method: "GET",
        headers: { accept: "application/json", ...headers },
        timeoutMs: deps.timeoutMs ?? SEND.requestTimeoutMs,
        maxRedirects: 0,
        allow: deps.allowPrivateHosts ?? [],
        readBody: { maxBytes: COMMERCE.maxBodyBytes },
      });
    } catch (e) {
      if (e instanceof BlockedHostError) throw new ConnectorError(SOURCE_ERRORS.shopUrlBlocked, "account", undefined, undefined, 400, "invalid");
      if (e instanceof BodyTooLargeError)
        throw new ConnectorError(`${what} : ${CONNECTOR_TEXT.unreadable}`, "definite", undefined, undefined, undefined, "unavailable");
      const timeout = (e as Error)?.name === "TimeoutError" || (e as Error)?.name === "AbortError";
      // A cut read can be redone safely.
      throw new ConnectorError(
        `${what} : ${timeout ? CONNECTOR_TEXT.timeout : CONNECTOR_TEXT.network}`,
        "transient",
        undefined,
        undefined,
        undefined,
        timeout ? "timeout" : "network",
      );
    }
    const h = new Headers(res.headers ?? {});
    // A redirect (http to https, other domain) is never followed: the address entered must be the right one.
    if (res.status >= 300 && res.status < 400) throw new ConnectorError(SOURCE_ERRORS.shopUrlRedirect, "account", undefined, undefined, 400, "invalid");
    if (res.status < 200 || res.status >= 300) {
      const kind = res.status === 429 || res.status >= 500 ? "transient" : "definite";
      throw new ConnectorError(`${what} : ${providerHttpError(res.status)}`, kind, retryAfterOf(h), undefined, res.status);
    }
    try {
      return { data: res.body ? JSON.parse(res.body) : {}, headers: res.headers ?? {} };
    } catch {
      throw new ConnectorError(`${what} : ${CONNECTOR_TEXT.unreadable}`, "definite", undefined, undefined, undefined, "unavailable");
    }
  }, deps.sleep ?? realSleep);
}
