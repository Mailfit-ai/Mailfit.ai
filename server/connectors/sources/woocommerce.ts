import { COMMERCE, COMMERCE_PROVIDERS } from "../../../shared/config.js";
import { SOURCE_ERRORS } from "../../../shared/messages.js";
import { normalizeEmail } from "../../cohorts/profiles.js";
import { commerceRecord, consentOf, money, OrderBook, shopBaseUrl, shopGet } from "../commerce.js";
import { ConnectorError, toIso, type Config, type ConnectorDeps, type SourceConnector, type SourceRecord, type TestCheck } from "../types.js";

// WooCommerce, REST API v3 (woocommerce.github.io/woocommerce-rest-api-docs, sources read on 22/12/2026 in the
// woocommerce/woocommerce-rest-api-docs repository, files _introduction.md, _customers.md, _orders.md, _products.md):
// - Key and secret created by the merchant (WooCommerce, Settings, Advanced, REST API), "Read" permission; sent
//   as HTTP Basic over HTTPS. Over HTTP, the plugin requires OAuth 1.0a: we refuse HTTP.
// - Lists paginated by page and per_page (10 by default; at most 100, the WordPress REST API limit),
//   totals in the X-WP-Total and X-WP-TotalPages headers. _fields (WordPress REST API) shrinks the responses.
// - Customer: id, email, role, date_created_gmt, billing.country, meta_data. No total or order count
//   in the customer record: computed from the orders. /customers?role=all for all roles.
// - Order: status (processing, completed counted), customer_id (0 = guest), billing.email, date_created_gmt,
//   total, currency, coupon_lines (code), line_items (name, product_id, quantity).
// - Product: categories (name).
// - Consent to marketing emails does not exist in WooCommerce itself: it is read from a customer meta
//   written by the merchant's newsletter plugin (consentMetaKey setting). Without this setting: unknown.
// - Abandoned carts: not exposed by the API: the characteristic is not produced.
// - No rate limit in the plugin: we space out our calls (paceMs).

const W = COMMERCE_PROVIDERS.woocommerce;

function auth(config: Config): Record<string, string> {
  if (!config.consumerKey || !config.consumerSecret)
    throw new ConnectorError(SOURCE_ERRORS.wooCredentials, "account", undefined, undefined, 401, "credentials");
  return { Authorization: `Basic ${Buffer.from(`${config.consumerKey}:${config.consumerSecret}`).toString("base64")}` };
}

async function get(config: Config, deps: ConnectorDeps, path: string, params: Record<string, string>) {
  const base = shopBaseUrl(config.url, deps);
  const qs = new URLSearchParams(params);
  const r = await shopGet(deps, `${base}${W.apiPath}/${path}?${qs}`, auth(config), `WooCommerce ${path}`, {
    key: `woo:${base}:${String(config.consumerKey).slice(-6)}`,
    ms: W.paceMs,
  }).catch((e) => {
    if (e instanceof ConnectorError && e.status === 404) throw new ConnectorError(SOURCE_ERRORS.wooNotFound, "account", undefined, undefined, 404, "notFound");
    throw e;
  });
  return { rows: Array.isArray(r.data) ? r.data : [], total: Number(r.headers["x-wp-total"] ?? NaN), pages: Number(r.headers["x-wp-totalpages"] ?? NaN) };
}

// All pages of a list, one at a time; onRow receives each item (nothing is kept here).
// Returns true if the limit cut the read short.
async function eachRow(
  config: Config,
  deps: ConnectorDeps,
  path: string,
  params: Record<string, string>,
  max: number,
  onRow: (row: any) => void,
): Promise<boolean> {
  let seen = 0;
  for (let page = 1; ; page++) {
    const r = await get(config, deps, path, { ...params, per_page: String(W.pageSize), page: String(page) });
    for (const row of r.rows) {
      if (seen >= max) return true;
      seen++;
      onRow(row);
    }
    if (r.rows.length === 0 || (Number.isFinite(r.pages) ? page >= r.pages : r.rows.length < W.pageSize)) return false;
  }
}

function metaValue(meta: unknown, key: string | undefined): unknown {
  if (!key || !Array.isArray(meta)) return undefined;
  return meta.find((m: any) => m?.key === key)?.value;
}

export const woocommerceSource: SourceConnector = {
  kind: "source",
  id: "woocommerce",
  async test(config, deps) {
    const customers = await get(config, deps, "customers", { per_page: "1", role: "all", _fields: "id" });
    const orders = await get(config, deps, "orders", { per_page: "1", _fields: "id" });
    const checks: TestCheck[] = [
      { id: "permissionOk", level: "ok", vars: { permission: "customers" } },
      { id: "permissionOk", level: "ok", vars: { permission: "orders" } },
      { id: "shopOrders", level: "ok", vars: { n: Number.isFinite(orders.total) ? orders.total : orders.rows.length } },
    ];
    // Without a designated consent field, no buyer can become a subscriber through this source.
    checks.push(
      config.consentMetaKey ? { id: "shopConsentField", level: "ok", vars: { field: config.consentMetaKey } } : { id: "shopConsentMissing", level: "warn" },
    );
    return {
      account: new URL(shopBaseUrl(config.url, deps)).host,
      records: Number.isFinite(customers.total) ? customers.total : customers.rows.length,
      checks,
    };
  },
  async pull(config, deps) {
    // 1. Category of each product (the first one), to name what is bought.
    const category = new Map<number, string>();
    const productsCut = await eachRow(config, deps, "products", { _fields: "id,categories" }, COMMERCE.maxProducts, (p) => {
      const name = p?.categories?.[0]?.name;
      if (name) category.set(Number(p.id), String(name));
    });
    // 2. Paid orders, grouped by customer (identifier, or email for a guest).
    const book = new OrderBook();
    const guests = new Map<string, string | null>();
    const ordersCut = await eachRow(
      config,
      deps,
      "orders",
      {
        status: W.paidStatuses.join(","),
        orderby: "date",
        order: "desc",
        _fields: "id,customer_id,billing,date_created_gmt,total,currency,coupon_lines,line_items",
      },
      COMMERCE.maxOrders,
      (o) => {
        const guestEmail = Number(o.customer_id) > 0 ? null : normalizeEmail(o.billing?.email ?? "");
        const key = Number(o.customer_id) > 0 ? `c:${o.customer_id}` : guestEmail ? `e:${guestEmail}` : null;
        if (!key) return;
        if (guestEmail && !guests.has(guestEmail) && guests.size < COMMERCE.maxCustomers) guests.set(guestEmail, o.billing?.country ?? null);
        book.add(key, {
          at: toIso(`${String(o.date_created_gmt ?? "").replace(/Z?$/, "Z")}`) ?? String(o.date_created_gmt),
          total: money(o.total),
          currency: o.currency ?? null,
          discount: Array.isArray(o.coupon_lines) && o.coupon_lines.length > 0,
          items: (o.line_items ?? []).map((li: any) => ({
            name: String(li?.name ?? ""),
            category: category.get(Number(li?.product_id)) ?? null,
            qty: Number(li?.quantity ?? 1),
          })),
        });
      },
    );
    // 3. Registered customers.
    const now = deps.now();
    const records: SourceRecord[] = [];
    const done = new Set<string>();
    const customersCut = await eachRow(
      config,
      deps,
      "customers",
      { role: "all", _fields: "id,email,role,billing,meta_data,date_created_gmt" },
      COMMERCE.maxCustomers,
      (c) => {
        const r = commerceRecord(
          { email: c.email, country: c.billing?.country || null, group: c.role || null, consent: consentOf(metaValue(c.meta_data, config.consentMetaKey)) },
          book.get(`c:${c.id}`),
          now,
        );
        if (r && !done.has(r.email)) {
          done.add(r.email);
          records.push(r);
        }
      },
    );
    // 4. Guests (orders without an account): consent is never known.
    for (const [email, country] of guests) {
      if (done.has(email)) continue;
      const r = commerceRecord({ email, country, consent: null }, book.get(`e:${email}`), now);
      if (r) {
        done.add(email);
        records.push(r);
      }
    }
    return { records, truncated: productsCut || ordersCut || customersCut };
  },
};
