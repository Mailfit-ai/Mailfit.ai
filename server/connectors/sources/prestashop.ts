import { COMMERCE, COMMERCE_PROVIDERS, TIME } from "../../../shared/config.js";
import { SOURCE_ERRORS } from "../../../shared/messages.js";
import { commerceRecord, consentOf, money, OrderBook, shopBaseUrl, shopGet } from "../commerce.js";
import { ConnectorError, toIso, type Config, type ConnectorDeps, type SourceConnector, type SourceRecord, type TestCheck } from "../types.js";

// PrestaShop, web service (devdocs.prestashop-project.org/9/webservice, read on 22/12/2026: getting-started,
// tutorials/creating-access, tutorials/testing-access, tutorials/advanced-use/additional-list-parameters,
// resources/customers, resources/orders, resources/carts):
// - Key created by the merchant (Advanced Parameters, Webservice, "Add new webservice key"), permissions ticked resource by
//   resource: only "View" (GET). Header "Authorization: Basic base64(key + ':')", empty password.
// - JSON output: output_format=JSON. Lists: display=[fields] or display=full, limit=start,count,
//   sort=[id_DESC]. An empty list can come back as an empty array.
// - Customer: email, newsletter (boolean: subscribed to the store's newsletter), optin (partner offers,
//   not kept), id_lang, id_default_group, date_add, deleted.
// - Order: id_customer, id_cart, id_currency, valid, date_add, total_paid_real, total_discounts, associations
//   order_rows (product_id, product_name, product_quantity).
// - Cart: id, id_customer, date_add: a recent cart of a customer, without an order, is an abandoned cart.
// - Multilingual fields (name of a group, of a category): array [{ id, value }] or text; the first one is taken.
// - No documented rate limit: we space out our calls (paceMs).
// Resources read: customers, orders (required); currencies, languages, groups, addresses, countries,
// products, categories, carts (optional: without the permission, the matching characteristic stays empty).

const P = COMMERCE_PROVIDERS.prestashop;
const PRESTASHOP_OPTIONAL = ["currencies", "languages", "groups", "addresses", "countries", "products", "categories", "carts"] as const;

function auth(config: Config): Record<string, string> {
  if (!config.apiKey) throw new ConnectorError(SOURCE_ERRORS.prestashopKey, "account", undefined, undefined, 401, "credentials");
  return { Authorization: `Basic ${Buffer.from(`${config.apiKey}:`).toString("base64")}` };
}

// Rows of a list response: { customers: [...] }, or [] when the list is empty.
function rowsOf(data: any, resource: string): any[] {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.[resource])) return data[resource];
  const first = Object.values(data ?? {}).find(Array.isArray);
  return (first as any[]) ?? [];
}

function text(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (Array.isArray(v)) return v.length ? text((v[0] as any)?.value ?? v[0]) : null;
  if (typeof v === "object") return text((v as any).value);
  const s = String(v).trim();
  return s || null;
}

// PrestaShop date ("2026-12-01 10:00:00", store time) to ISO.
function psDate(v: unknown): string | null {
  const s = String(v ?? "").trim();
  if (!s || s.startsWith("0000")) return null;
  return toIso(s.replace(" ", "T"));
}

async function page(config: Config, deps: ConnectorDeps, resource: string, params: Record<string, string>, offset: number, count: number): Promise<any[]> {
  const base = shopBaseUrl(config.url, deps);
  // Brackets left readable: the web service syntax expects them as is.
  const qs = Object.entries({ output_format: "JSON", ...params, limit: `${offset},${count}` })
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v).replace(/%5B/g, "[").replace(/%5D/g, "]").replace(/%2C/g, ",")}`)
    .join("&");
  const r = await shopGet(deps, `${base}${P.apiPath}/${resource}?${qs}`, auth(config), `PrestaShop ${resource}`, {
    key: `presta:${base}:${String(config.apiKey).slice(-6)}`,
    ms: P.paceMs,
  }).catch((e) => {
    if (e instanceof ConnectorError && e.status === 404)
      throw new ConnectorError(SOURCE_ERRORS.prestashopNotFound, "account", undefined, undefined, 404, "notFound");
    throw e;
  });
  return rowsOf(r.data, resource);
}

// All pages of a resource; onRow returns false to stop. Returns true if the limit cut the read short.
async function eachRow(
  config: Config,
  deps: ConnectorDeps,
  resource: string,
  params: Record<string, string>,
  max: number,
  onRow: (row: any) => boolean | void,
  size: number = P.pageSize,
): Promise<boolean> {
  let seen = 0;
  for (let offset = 0; ; offset += size) {
    const rows = await page(config, deps, resource, params, offset, size);
    for (const row of rows) {
      if (seen >= max) return true;
      seen++;
      if (onRow(row) === false) return false;
    }
    if (rows.length < size) return false;
  }
}

// Optional resource: without the permission (401, 403) or missing (404), it is ignored.
async function optional(fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await fn();
    return true;
  } catch (e) {
    if (e instanceof ConnectorError && [401, 403, 404].includes(e.status ?? 0)) return false;
    throw e;
  }
}

async function idMap(config: Config, deps: ConnectorDeps, resource: string, field: string): Promise<Map<string, string>> {
  const m = new Map<string, string>();
  await optional(() =>
    eachRow(config, deps, resource, { display: `[id,${field}]` }, COMMERCE.maxProducts, (r) => {
      const v = text(r[field]);
      if (v) m.set(String(r.id), v);
    }),
  );
  return m;
}

export const prestashopSource: SourceConnector = {
  kind: "source",
  id: "prestashop",
  async test(config, deps) {
    await page(config, deps, "customers", { display: "[id]" }, 0, 1);
    await page(config, deps, "orders", { display: "[id]" }, 0, 1);
    const checks: TestCheck[] = [
      { id: "permissionOk", level: "ok", vars: { permission: "customers" } },
      { id: "permissionOk", level: "ok", vars: { permission: "orders" } },
    ];
    for (const r of PRESTASHOP_OPTIONAL) {
      const ok = await optional(() => page(config, deps, r, { display: "[id]" }, 0, 1));
      checks.push({ id: ok ? "permissionOk" : "permissionMissing", level: ok ? "ok" : "warn", vars: { permission: r } });
    }
    return { account: new URL(shopBaseUrl(config.url, deps)).host, checks };
  },
  async pull(config, deps) {
    const [currencies, languages, groups, countries, categories] = await Promise.all([
      idMap(config, deps, "currencies", "iso_code"),
      idMap(config, deps, "languages", "iso_code"),
      idMap(config, deps, "groups", "name"),
      idMap(config, deps, "countries", "iso_code"),
      idMap(config, deps, "categories", "name"),
    ]);
    const productCategory = await idMap(config, deps, "products", "id_category_default");
    // Customer's country: the one of their first non-deleted address.
    const countryOf = new Map<string, string>();
    await optional(() =>
      eachRow(config, deps, "addresses", { display: "[id,id_customer,id_country,deleted]" }, COMMERCE.maxCustomers, (a) => {
        const c = String(a.id_customer ?? "0");
        if (c !== "0" && String(a.deleted) !== "1" && !countryOf.has(c)) countryOf.set(c, countries.get(String(a.id_country)) ?? "");
      }),
    );
    // Recent carts of known customers (most recent first); those that become an order are removed.
    const since = deps.now().getTime() - COMMERCE.abandonedDays * TIME.dayMs;
    const carts = new Map<string, { customer: string; at: string }>();
    const cartsReadable = await optional(() =>
      eachRow(config, deps, "carts", { display: "[id,id_customer,date_add]", sort: "[id_DESC]" }, COMMERCE.maxAbandoned, (c) => {
        const at = psDate(c.date_add);
        if (!at || Date.parse(at) < since) return false;
        if (String(c.id_customer ?? "0") !== "0") carts.set(String(c.id), { customer: String(c.id_customer), at });
      }),
    );
    const book = new OrderBook();
    const ordersCut = await eachRow(
      config,
      deps,
      "orders",
      { display: "full", sort: "[id_DESC]" },
      COMMERCE.maxOrders,
      (o) => {
        carts.delete(String(o.id_cart));
        if (String(o.valid) !== "1") return;
        const customer = String(o.id_customer ?? "0");
        if (customer === "0") return;
        const rows: any[] = o.associations?.order_rows ?? [];
        book.add(customer, {
          at: psDate(o.date_add) ?? String(o.date_add),
          total: money(o.total_paid_real ?? o.total_paid),
          currency: currencies.get(String(o.id_currency)) ?? null,
          discount: (money(o.total_discounts) ?? 0) > 0,
          items: rows.map((r) => ({
            name: String(r.product_name ?? ""),
            category: categories.get(productCategory.get(String(r.product_id)) ?? "") ?? null,
            qty: Number(r.product_quantity ?? 1),
          })),
        });
      },
      Math.min(P.pageSize, 100),
    );
    const abandoned = new Map<string, string>();
    for (const c of carts.values()) if (!abandoned.has(c.customer) || c.at > abandoned.get(c.customer)!) abandoned.set(c.customer, c.at);
    const now = deps.now();
    const records: SourceRecord[] = [];
    const customersCut = await eachRow(
      config,
      deps,
      "customers",
      { display: "[id,email,newsletter,id_lang,id_default_group,deleted]" },
      COMMERCE.maxCustomers,
      (c) => {
        if (String(c.deleted) === "1") return;
        const id = String(c.id);
        const r = commerceRecord(
          {
            email: c.email,
            country: countryOf.get(id) || null,
            language: languages.get(String(c.id_lang)) ?? null,
            group: groups.get(String(c.id_default_group)) ?? null,
            // PrestaShop "newsletter" field: 1 subscribed, 0 not subscribed.
            consent: consentOf(c.newsletter) ?? false,
            abandonedCartAt: cartsReadable ? (abandoned.get(id) ?? false) : undefined,
          },
          book.get(id),
          now,
        );
        if (r) records.push(r);
      },
    );
    return { records, truncated: ordersCut || customersCut };
  },
};
