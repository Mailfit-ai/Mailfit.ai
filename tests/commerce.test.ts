import http from "node:http";
import dns from "node:dns";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMMERCE } from "../shared/config.js";
import { SOURCE_ERRORS } from "../shared/messages.js";
import { isConnectable, SOURCES } from "../shared/integrations.js";
import { bandOf, commerceRecord, OrderBook, segmentOf } from "../server/connectors/commerce.js";
import { clearShopifyTokens, shopifySource } from "../server/connectors/sources/shopify.js";
import { woocommerceSource } from "../server/connectors/sources/woocommerce.js";
import { prestashopSource } from "../server/connectors/sources/prestashop.js";
import { pullResult, type ConnectorDeps } from "../server/connectors/types.js";
import { invalidateAudience } from "../server/audience/service.js";
import { makeWorld, type World } from "./helpers/world.js";

// E-commerce sources (beta): common model, Shopify (HTTP simulated from shopify.dev), WooCommerce and PrestaShop
// (fake local servers built from their documentation), consent, anti-SSRF. No call to a real provider.

const NOW = new Date("2026-12-22T12:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();
const A = COMMERCE.attrs;

const servers: http.Server[] = [];
let world: World | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  clearShopifyTokens();
  await world?.close();
  world = undefined;
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

function listen(handler: http.RequestListener): Promise<number> {
  const s = http.createServer(handler);
  servers.push(s);
  return new Promise((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));
}

// Fake local server: real dependencies (fetchPublic through node:http), 127.0.0.1 allowed as in development.
const localDeps = (): ConnectorDeps => ({ fetch: globalThis.fetch, now: () => NOW, sleep: async () => {}, allowPrivateHosts: ["127.0.0.1"] });

describe("common shop model", () => {
  it("ranges, segment, customer without an order, loyal customer, currency", () => {
    expect(bandOf(0, COMMERCE.ordersBands)).toBe("none");
    expect(bandOf(1, COMMERCE.ordersBands)).toBe("one");
    expect(bandOf(12, COMMERCE.ordersBands)).toBe("ten_plus");
    expect(bandOf(49.99, COMMERCE.spentBands)).toBe("lt50");
    expect(bandOf(1000, COMMERCE.spentBands)).toBe("1000_plus");
    expect(bandOf(29, COMMERCE.recencyBands)).toBe("lt30");
    expect(bandOf(400, COMMERCE.recencyBands)).toBe("gt365");
    expect(segmentOf(5, 20)).toBe("best");
    expect(segmentOf(2, 100)).toBe("loyal");
    expect(segmentOf(1, 10)).toBe("new");
    expect(segmentOf(1, 100)).toBe("at_risk");
    expect(segmentOf(9, 500)).toBe("lost");
    expect(segmentOf(0, null)).toBeNull();

    // Customer without an order.
    const none = commerceRecord({ email: "Lea@Example.com", consent: null }, undefined, NOW)!;
    expect(none.email).toBe("lea@example.com");
    expect(none.attrs).toMatchObject({
      [A.ordersBand]: "none",
      [A.buyerType]: "none",
      [A.spentBand]: null,
      [A.segment]: null,
      [A.usedDiscount]: false,
      [A.consent]: null,
    });
    expect(A.abandonedCart in none.attrs).toBe(false);

    // Loyal customer: three orders read, most bought categories and products, the shop's currency.
    const book = new OrderBook();
    book.add("c1", { at: daysAgo(200), total: 40, currency: "eur", discount: false, items: [{ name: "Bougie", category: "Maison", qty: 2 }] });
    book.add("c1", {
      at: daysAgo(90),
      total: 60,
      currency: "eur",
      discount: true,
      items: [
        { name: "Bougie", category: "Maison", qty: 1 },
        { name: "Plaid", category: "Textile", qty: 1 },
      ],
    });
    book.add("c1", { at: daysAgo(10), total: 100, currency: "eur", discount: false, items: [{ name: "Tasse", category: "Cuisine", qty: 1 }] });
    const r = commerceRecord({ email: "a@example.com", consent: true, country: "fr", language: "fr-FR", abandonedCartAt: false }, book.get("c1"), NOW)!;
    expect(r.attrs).toMatchObject({
      [A.ordersBand]: "two_three",
      [A.spentBand]: "200_500",
      [A.basketBand]: "50_100",
      [A.recencyBand]: "lt30",
      [A.firstOrderAt]: daysAgo(200),
      [A.buyerType]: "repeat",
      [A.usedDiscount]: true,
      [A.segment]: "loyal",
      [A.currency]: "EUR",
      [A.country]: "FR",
      [A.language]: "fr",
      [A.consent]: true,
      [A.abandonedCart]: false,
    });
    expect(String(r.attrs[A.categories]).split(", ")[0]).toBe("Maison");
    expect(String(r.attrs[A.topProducts]).split(", ")[0]).toBe("Bougie");

    // Lifetime totals given by the shop (Shopify) larger than the orders read: first order unknown.
    const partial = commerceRecord(
      { email: "b@example.com", consent: false, ordersCount: 8, totalSpent: 900, currency: "USD", lastOrderAt: daysAgo(5) },
      book.get("c1"),
      NOW,
    )!;
    expect(partial.attrs).toMatchObject({
      [A.ordersBand]: "four_nine",
      [A.spentBand]: "500_1000",
      [A.firstOrderAt]: null,
      [A.segment]: "best",
      [A.currency]: "USD",
    });
  });

  it("the three shops are connectable, without a label, never tried on a real shop, with a connector", () => {
    for (const id of ["shopify", "woocommerce", "prestashop"]) {
      const spec = SOURCES.find((s) => s.id === id)!;
      expect(spec.availability).toBeUndefined();
      expect(spec.unverified).toBe(true);
      expect(spec.commerce).toBe(true);
      expect(isConnectable(spec)).toBe(true);
    }
  });
});

// ---------- Shopify: simulated GraphQL Admin API ----------

type Gql = { query: string; variables: any };
function shopifyFetch(
  opts: {
    customers?: string[];
    orders?: string[];
    scopes?: string[];
    throttleOnce?: boolean;
    protectedDenied?: boolean;
    abandonedDenied?: boolean;
    badSecret?: boolean;
  } = {},
) {
  const calls: { url: string; body?: any; headers: Record<string, string> }[] = [];
  let throttled = false;
  let polls = 0;
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
  const cost = { requestedQueryCost: 10, actualQueryCost: 10, throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 1990, restoreRate: 100 } };
  const fn = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const headers = (init.headers ?? {}) as Record<string, string>;
    if (url.host === "files.example") {
      calls.push({ url: url.toString(), headers });
      const lines = url.pathname.includes("customers") ? (opts.customers ?? []) : (opts.orders ?? []);
      return new Response(lines.join("\n") + "\n", { status: 200 });
    }
    if (url.host !== "boutique-demo.myshopify.com") return json({}, 404);
    if (url.pathname === "/admin/oauth/access_token") {
      const form = new URLSearchParams(String(init.body));
      calls.push({ url: url.pathname, body: Object.fromEntries(form), headers });
      if (opts.badSecret) return json({ error: "invalid_client" }, 400);
      return json({ access_token: "jeton-de-test", scope: "read_customers", expires_in: 86399 });
    }
    const body = JSON.parse(String(init.body)) as Gql;
    calls.push({ url: url.pathname, body, headers });
    if (headers["X-Shopify-Access-Token"] !== "jeton-de-test") return json({ errors: "[API] Invalid API key or access token" }, 401);
    if (opts.throttleOnce && !throttled) {
      throttled = true;
      return json({
        errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
        extensions: { cost: { ...cost, throttleStatus: { ...cost.throttleStatus, currentlyAvailable: 0 } } },
      });
    }
    const q = body.query;
    if (q.includes("bulkOperationRunQuery")) {
      const kind = String(body.variables.q).includes("orders") ? "orders" : "customers";
      return json({
        data: { bulkOperationRunQuery: { bulkOperation: { id: `gid://shopify/BulkOperation/${kind}`, status: "CREATED" }, userErrors: [] } },
        extensions: { cost },
      });
    }
    if (q.includes("bulkOperation(id")) {
      polls++;
      const kind = String(body.variables.id).split("/").pop();
      const empty = kind === "orders" ? !opts.orders?.length : !opts.customers?.length;
      const done = polls > 2;
      return json({
        data: {
          bulkOperation: {
            id: body.variables.id,
            status: done ? "COMPLETED" : "RUNNING",
            errorCode: null,
            objectCount: "0",
            url: done && !empty ? `https://files.example/${kind}.jsonl` : null,
            partialDataUrl: null,
          },
        },
        extensions: { cost },
      });
    }
    if (q.includes("abandonedCheckouts")) {
      if (opts.abandonedDenied) return json({ errors: [{ message: "Access denied", extensions: { code: "ACCESS_DENIED" } }] });
      return json({
        data: {
          abandonedCheckouts: {
            nodes: [
              { createdAt: daysAgo(3), completedAt: null, customer: { id: "gid://shopify/Customer/1" } },
              { createdAt: daysAgo(2), completedAt: daysAgo(1), customer: { id: "gid://shopify/Customer/2" } },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
        extensions: { cost },
      });
    }
    if (q.includes("customers(first: 1)")) {
      if (opts.protectedDenied)
        return json({ errors: [{ message: "This app is not approved to access the Customer object.", extensions: { code: "ACCESS_DENIED" } }], data: null });
      return json({ data: { customers: { nodes: [{ defaultEmailAddress: { emailAddress: "x@example.com" } }] } }, extensions: { cost } });
    }
    if (q.includes("shop {")) {
      const scopes = opts.scopes ?? ["read_customers", "read_orders", "read_all_orders", "read_products"];
      return json({
        data: {
          shop: { name: "Boutique Démo", currencyCode: "EUR" },
          customersCount: { count: 2 },
          currentAppInstallation: { accessScopes: scopes.map((handle) => ({ handle })) },
        },
        extensions: { cost },
      });
    }
    return json({ errors: [{ message: "unknown", extensions: { code: "UNKNOWN" } }] });
  }) as typeof fetch;
  const deps: ConnectorDeps = { fetch: fn, now: () => NOW, sleep: async () => {} };
  return { deps, calls };
}

const SHOP = { shop: "boutique-demo.myshopify.com", clientId: "id-client", clientSecret: "secret-client" };
const line = (o: unknown) => JSON.stringify(o);
const CUSTOMERS = [
  line({
    id: "gid://shopify/Customer/1",
    defaultEmailAddress: { emailAddress: "Lea@Example.com", marketingState: "SUBSCRIBED" },
    numberOfOrders: "2",
    amountSpent: { amount: "180.00", currencyCode: "EUR" },
    lastOrder: { createdAt: daysAgo(20) },
    tags: ["VIP"],
    locale: "fr",
    defaultAddress: { countryCodeV2: "FR" },
  }),
  line({
    id: "gid://shopify/Customer/2",
    defaultEmailAddress: { emailAddress: "tom@example.com", marketingState: "NOT_SUBSCRIBED" },
    numberOfOrders: "0",
    amountSpent: { amount: "0.0", currencyCode: "USD" },
    lastOrder: null,
    tags: [],
    locale: "en",
    defaultAddress: null,
  }),
  line({
    id: "gid://shopify/Customer/3",
    defaultEmailAddress: null,
    numberOfOrders: "1",
    amountSpent: { amount: "5.0", currencyCode: "EUR" },
    tags: [],
    locale: "fr",
  }),
];
const ORDERS = [
  line({
    id: "gid://shopify/Order/10",
    createdAt: daysAgo(20),
    cancelledAt: null,
    test: false,
    customer: { id: "gid://shopify/Customer/1" },
    totalPriceSet: { shopMoney: { amount: "120.00", currencyCode: "EUR" } },
    discountCodes: ["NOEL"],
  }),
  line({ title: "Bougie", quantity: 2, product: { productType: "Maison" }, __parentId: "gid://shopify/Order/10" }),
  line({ title: "Plaid", quantity: 1, product: null, __parentId: "gid://shopify/Order/10" }),
  line({
    id: "gid://shopify/Order/11",
    createdAt: daysAgo(300),
    cancelledAt: null,
    test: false,
    customer: { id: "gid://shopify/Customer/1" },
    totalPriceSet: { shopMoney: { amount: "60.00", currencyCode: "EUR" } },
    discountCodes: [],
  }),
  line({ title: "Bougie", quantity: 1, product: { productType: "Maison" }, __parentId: "gid://shopify/Order/11" }),
  // Test order: ignored.
  line({
    id: "gid://shopify/Order/12",
    createdAt: daysAgo(1),
    cancelledAt: null,
    test: true,
    customer: { id: "gid://shopify/Customer/2" },
    totalPriceSet: { shopMoney: { amount: "999.00", currencyCode: "USD" } },
    discountCodes: [],
  }),
];

describe("Shopify (GraphQL Admin API simulated from shopify.dev)", () => {
  it("client credentials exchanged for a token, permissions and protected data checked", async () => {
    const { deps, calls } = shopifyFetch({ scopes: ["read_customers", "read_orders"] });
    const facts = await shopifySource.test(SHOP, deps);
    expect(facts.account).toBe("Boutique Démo");
    expect(facts.records).toBe(2);
    expect(calls[0].body).toEqual({ grant_type: "client_credentials", client_id: "id-client", client_secret: "secret-client" });
    expect(calls.every((c) => !JSON.stringify(c.body ?? {}).includes("secret-client") || c.url === "/admin/oauth/access_token")).toBe(true);
    expect(facts.checks).toContainEqual({ id: "permissionMissing", level: "warn", vars: { permission: "read_products" } });
    expect(facts.checks).toContainEqual({ id: "shopifyRecentOrdersOnly", level: "warn" });
    expect(facts.checks).toContainEqual({ id: "shopifyCustomerData", level: "ok" });
    // Pinned API version.
    expect(calls.find((c) => c.url.includes("/graphql.json"))!.url).toBe("/admin/api/2026-10/graphql.json");
  });

  it("insufficient permissions: protected customer data not granted", async () => {
    const { deps } = shopifyFetch({ protectedDenied: true });
    const facts = await shopifySource.test(SHOP, deps);
    expect(facts.checks).toContainEqual({ id: "shopifyProtectedData", level: "error" });
  });

  it("refused credentials, and only a *.myshopify.com host is accepted", async () => {
    const bad = shopifyFetch({ badSecret: true });
    await expect(shopifySource.test(SHOP, bad.deps)).rejects.toMatchObject({ reason: "credentials" });
    const { deps, calls } = shopifyFetch();
    for (const shop of ["boutique.example", "169.254.169.254", "boutique-demo.myshopify.com.evil.example", "localhost"]) {
      await expect(shopifySource.test({ ...SHOP, shop }, deps)).rejects.toThrow(SOURCE_ERRORS.shopifyHost);
    }
    expect(calls).toHaveLength(0);
  });

  it("shpat_ token of an old app: used as is", async () => {
    const legacy = shopifyFetch();
    // The fake server only accepts "jeton-de-test": an unknown shpat_ token is refused (401), without an exchange.
    await expect(shopifySource.test({ shop: SHOP.shop, clientId: "", clientSecret: "shpat_inconnu" }, legacy.deps)).rejects.toMatchObject({
      reason: "credentials",
    });
    expect(legacy.calls.some((c) => c.url === "/admin/oauth/access_token")).toBe(false);
    expect(legacy.calls[0].headers["X-Shopify-Access-Token"]).toBe("shpat_inconnu");
  });

  it("streamed bulk read: customers, orders, abandoned carts, rate limit (THROTTLED), test order ignored", async () => {
    const { deps, calls } = shopifyFetch({ customers: CUSTOMERS, orders: ORDERS, throttleOnce: true });
    const { records, truncated } = pullResult(await shopifySource.pull(SHOP, deps));
    expect(truncated).toBe(false);
    // The customer without an email (protected data missing) is not read.
    expect(records.map((r) => r.email).sort()).toEqual(["lea@example.com", "tom@example.com"]);
    const lea = records.find((r) => r.email === "lea@example.com")!.attrs;
    expect(lea).toMatchObject({
      [A.ordersBand]: "two_three",
      [A.spentBand]: "50_200",
      [A.basketBand]: "50_100",
      [A.recencyBand]: "lt30",
      [A.firstOrderAt]: daysAgo(300),
      [A.buyerType]: "repeat",
      [A.usedDiscount]: true,
      [A.categories]: "Maison",
      [A.tags]: "VIP",
      [A.country]: "FR",
      [A.language]: "fr",
      [A.currency]: "EUR",
      [A.consent]: true,
      [A.abandonedCart]: true,
    });
    expect(String(lea[A.topProducts]).startsWith("Bougie")).toBe(true);
    const tom = records.find((r) => r.email === "tom@example.com")!.attrs;
    // Customer without an order (their test order does not count), account currency, consent refused.
    expect(tom).toMatchObject({ [A.ordersBand]: "none", [A.buyerType]: "none", [A.currency]: "USD", [A.consent]: false, [A.abandonedCart]: false });
    // Two bulk operations (the first request, refused by the rate limit, is redone), and each file read at
    // the address given by Shopify.
    expect(calls.filter((c) => c.body?.query?.includes("bulkOperationRunQuery"))).toHaveLength(3);
    expect(calls.filter((c) => c.url.startsWith("https://files.example/"))).toHaveLength(2);
  });

  it("empty shop, and unreadable abandoned carts (missing permission): trait not produced", async () => {
    const empty = shopifyFetch();
    expect(pullResult(await shopifySource.pull(SHOP, empty.deps)).records).toEqual([]);
    const { deps } = shopifyFetch({ customers: CUSTOMERS.slice(1, 2), abandonedDenied: true });
    const { records } = pullResult(await shopifySource.pull(SHOP, deps));
    expect(records).toHaveLength(1);
    expect(A.abandonedCart in records[0].attrs).toBe(false);
  });
});

// ---------- WooCommerce: fake local server ----------

function wooServer(opts: { orders?: any[][]; customers?: any[]; products?: any[]; rateLimitOnce?: boolean; key?: string } = {}) {
  const hits: string[] = [];
  let limited = false;
  return listen((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    hits.push(url.pathname + url.search);
    const expected = `Basic ${Buffer.from(`${opts.key ?? "ck_test"}:cs_test`).toString("base64")}`;
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== expected) return send(401, { code: "woocommerce_rest_cannot_view", message: "Sorry, you cannot list resources." });
    const page = Number(url.searchParams.get("page") ?? "1");
    const paged = (pages: any[][]) => send(200, pages[page - 1] ?? [], { "X-WP-Total": String(pages.flat().length), "X-WP-TotalPages": String(pages.length) });
    if (url.pathname === "/wp-json/wc/v3/products") return paged([opts.products ?? []]);
    if (url.pathname === "/wp-json/wc/v3/orders") {
      if (opts.rateLimitOnce && page === 2 && !limited) {
        limited = true;
        return send(429, { code: "too_many" }, { "Retry-After": "0" });
      }
      return paged(opts.orders ?? [[]]);
    }
    if (url.pathname === "/wp-json/wc/v3/customers") return paged([opts.customers ?? []]);
    send(404, { code: "rest_no_route" });
  }).then((port) => ({ base: `http://127.0.0.1:${port}`, hits }));
}

const wooOrder = (id: number, customer: number, email: string, days: number, total: string, extra: any = {}) => ({
  id,
  customer_id: customer,
  billing: { email, country: "BE" },
  date_created_gmt: daysAgo(days).slice(0, 19),
  total,
  currency: "EUR",
  coupon_lines: [],
  line_items: [{ name: "Thé vert", product_id: 7, quantity: 3 }],
  ...extra,
});

describe("WooCommerce (fake local server built from the REST API v3)", () => {
  it("pagination, rate limit (429 then resume), guest, consent read from a meta field, currency", async () => {
    const { base, hits } = await wooServer({
      rateLimitOnce: true,
      products: [{ id: 7, categories: [{ name: "Thés" }] }],
      orders: [
        [wooOrder(1, 5, "ana@example.com", 10, "30.00", { coupon_lines: [{ code: "BIENVENUE" }] })],
        [wooOrder(2, 5, "ana@example.com", 400, "20.00")],
        [wooOrder(3, 0, "Invite@Example.com", 5, "12.50")],
      ],
      customers: [
        { id: 5, email: "ana@example.com", role: "customer", billing: { country: "be" }, meta_data: [{ id: 1, key: "_newsletter_optin", value: "yes" }] },
        { id: 6, email: "sans-commande@example.com", role: "subscriber", billing: { country: "" }, meta_data: [] },
      ],
    });
    const config = { url: base, consumerKey: "ck_test", consumerSecret: "cs_test", consentMetaKey: "_newsletter_optin" };
    const { records, truncated } = pullResult(await woocommerceSource.pull(config, localDeps()));
    expect(truncated).toBe(false);
    expect(hits.filter((h) => h.startsWith("/wp-json/wc/v3/orders")).length).toBe(4);
    const by = Object.fromEntries(records.map((r) => [r.email, r.attrs]));
    expect(Object.keys(by).sort()).toEqual(["ana@example.com", "invite@example.com", "sans-commande@example.com"]);
    expect(by["ana@example.com"]).toMatchObject({
      [A.ordersBand]: "two_three",
      [A.spentBand]: "50_200",
      [A.categories]: "Thés",
      [A.usedDiscount]: true,
      [A.consent]: true,
      [A.currency]: "EUR",
      [A.country]: "BE",
      [A.group]: "customer",
      [A.firstOrderAt]: daysAgo(400),
    });
    expect(by["invite@example.com"]).toMatchObject({ [A.ordersBand]: "one", [A.consent]: null, [A.segment]: "new" });
    expect(by["sans-commande@example.com"]).toMatchObject({ [A.ordersBand]: "none", [A.consent]: null });
    // WooCommerce does not expose abandoned carts.
    expect(A.abandonedCart in by["ana@example.com"]).toBe(false);
  });

  it("empty shop, refused key, insufficient permissions", async () => {
    const { base } = await wooServer();
    const ok = { url: base, consumerKey: "ck_test", consumerSecret: "cs_test" };
    expect(pullResult(await woocommerceSource.pull(ok, localDeps())).records).toEqual([]);
    const facts = await woocommerceSource.test(ok, localDeps());
    expect(facts.records).toBe(0);
    expect(facts.checks).toContainEqual({ id: "shopConsentMissing", level: "warn" });
    await expect(woocommerceSource.test({ ...ok, consumerKey: "ck_autre" }, localDeps())).rejects.toMatchObject({ reason: "credentials", status: 401 });
  });
});

// ---------- PrestaShop: fake local server ----------

function prestaServer(opts: { orders?: any[]; customers?: any[]; deny?: string[] } = {}) {
  const hits: string[] = [];
  return listen((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    hits.push(decodeURIComponent(url.pathname + url.search));
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Basic ${Buffer.from("CLE32CARACTERESXXXXXXXXXXXXXXXXX:").toString("base64")}`)
      return send(401, { errors: [{ code: 25, message: "Authentication key is empty" }] });
    if (url.searchParams.get("output_format") !== "JSON") return send(400, {});
    const resource = url.pathname.replace(/^\/api\//, "");
    if (opts.deny?.includes(resource)) return send(401, { errors: [{ code: 26, message: "No permission" }] });
    const [start, count] = String(url.searchParams.get("limit")).split(",").map(Number);
    const all: Record<string, any[]> = {
      customers: opts.customers ?? [],
      orders: opts.orders ?? [],
      currencies: [{ id: 1, iso_code: "EUR" }],
      languages: [{ id: 1, iso_code: "fr" }],
      groups: [{ id: 3, name: [{ id: "1", value: "Client" }] }],
      countries: [{ id: 8, iso_code: "FR" }],
      addresses: [{ id: 1, id_customer: 1, id_country: 8, deleted: "0" }],
      categories: [{ id: 12, name: [{ id: "1", value: "Café" }] }],
      products: [{ id: 40, id_category_default: 12 }],
      carts: [
        { id: 91, id_customer: 2, date_add: "2026-12-20 10:00:00" },
        { id: 90, id_customer: 1, date_add: "2026-12-19 10:00:00" },
        { id: 10, id_customer: 1, date_add: "2026-01-01 10:00:00" },
      ],
    };
    const rows = (all[resource] ?? []).slice(start, start + count);
    // Empty list: empty array, like the web service.
    send(200, rows.length ? { [resource]: rows } : []);
  }).then((port) => ({ base: `http://127.0.0.1:${port}`, hits }));
}

const psOrder = (id: number, customer: number, date: string, total: string, extra: any = {}) => ({
  id,
  id_customer: customer,
  id_cart: 0,
  id_currency: 1,
  valid: "1",
  date_add: date,
  total_paid_real: total,
  total_discounts: "0.00",
  associations: { order_rows: [{ product_id: 40, product_name: "Café moulu", product_quantity: 2 }] },
  ...extra,
});
const PS_KEY = { apiKey: "CLE32CARACTERESXXXXXXXXXXXXXXXXX" };

describe("PrestaShop (fake local server built from the web service)", () => {
  it("pagination by limit, newsletter, group, language, country, abandoned cart, invalid order ignored", async () => {
    const orders = [
      psOrder(3, 1, "2026-12-19 11:00:00", "45.00", { id_cart: 90 }),
      ...Array.from({ length: 120 }, (_, i) => psOrder(200 + i, 1, "2026-06-01 10:00:00", "10.00", { valid: "0" })),
      psOrder(2, 1, "2026-03-01 09:00:00", "35.00", { total_discounts: "5.00" }),
    ];
    const { base, hits } = await prestaServer({
      orders,
      customers: [
        { id: 1, email: "Marc@Example.com", newsletter: "1", id_lang: 1, id_default_group: 3, deleted: "0" },
        { id: 2, email: "nina@example.com", newsletter: "0", id_lang: 1, id_default_group: 3, deleted: "0" },
        { id: 3, email: "efface@example.com", newsletter: "1", id_lang: 1, id_default_group: 3, deleted: "1" },
      ],
    });
    const { records } = pullResult(await prestashopSource.pull({ url: base, ...PS_KEY }, localDeps()));
    // Orders read in two pages of 100.
    expect(hits.filter((h) => h.startsWith("/api/orders")).map((h) => new URL(h, "http://x").searchParams.get("limit"))).toEqual(["0,100", "100,100"]);
    const by = Object.fromEntries(records.map((r) => [r.email, r.attrs]));
    expect(Object.keys(by).sort()).toEqual(["marc@example.com", "nina@example.com"]);
    expect(by["marc@example.com"]).toMatchObject({
      [A.ordersBand]: "two_three",
      [A.spentBand]: "50_200",
      [A.usedDiscount]: true,
      [A.categories]: "Café",
      [A.topProducts]: "Café moulu",
      [A.consent]: true,
      [A.group]: "Client",
      [A.language]: "fr",
      [A.country]: "FR",
      [A.currency]: "EUR",
      [A.abandonedCart]: false,
    });
    // Nina: no order, a recent cart never ordered; not subscribed to the newsletter.
    expect(by["nina@example.com"]).toMatchObject({ [A.ordersBand]: "none", [A.consent]: false, [A.abandonedCart]: true });
  });

  it("optional resources refused: read without them; empty shop; refused key", async () => {
    const { base } = await prestaServer({
      customers: [{ id: 2, email: "nina@example.com", newsletter: "1", id_lang: 1, id_default_group: 3, deleted: "0" }],
      deny: ["carts", "groups"],
    });
    const facts = await prestashopSource.test({ url: base, ...PS_KEY }, localDeps());
    expect(facts.checks).toContainEqual({ id: "permissionMissing", level: "warn", vars: { permission: "carts" } });
    const { records } = pullResult(await prestashopSource.pull({ url: base, ...PS_KEY }, localDeps()));
    expect(records[0].attrs[A.group]).toBeNull();
    expect(A.abandonedCart in records[0].attrs).toBe(false);
    const empty = await prestaServer();
    expect(pullResult(await prestashopSource.pull({ url: empty.base, ...PS_KEY }, localDeps())).records).toEqual([]);
    await expect(prestashopSource.test({ url: base, apiKey: "MAUVAISE" }, localDeps())).rejects.toMatchObject({ reason: "credentials" });
  });
});

// ---------- Anti-SSRF: the shop address comes from the client ----------

describe("anti-SSRF for shops with a free-form address", () => {
  it("internal address refused, rebinding refused, redirect never followed, http refused", async () => {
    const hits: string[] = [];
    const internal = await listen((req, res) => {
      hits.push(req.url ?? "");
      res.end("[]");
    });
    const prod: ConnectorDeps = { fetch: globalThis.fetch, now: () => NOW, sleep: async () => {} };
    const woo = (url: string) => ({ url, consumerKey: "ck_test", consumerSecret: "cs_test" });
    // Direct internal address (host metadata, loopback): refused before any connection.
    await expect(woocommerceSource.test(woo("https://169.254.169.254"), prod)).rejects.toThrow(SOURCE_ERRORS.shopUrlBlocked);
    await expect(prestashopSource.test({ url: `https://127.0.0.1:${internal}`, ...PS_KEY }, prod)).rejects.toThrow(SOURCE_ERRORS.shopUrlBlocked);
    // http refused outside development.
    await expect(woocommerceSource.test(woo(`http://127.0.0.1:${internal}`), prod)).rejects.toThrow(SOURCE_ERRORS.shopUrlHttps);
    // Credentials in the address: refused.
    await expect(woocommerceSource.test(woo("https://user:pass@boutique.example"), prod)).rejects.toThrow(SOURCE_ERRORS.shopUrl);
    // Rebinding: the check sees a public address, the connection targets the loopback and stops.
    vi.spyOn(dns.promises, "lookup").mockResolvedValue([{ address: "93.184.216.34", family: 4 }] as any);
    await expect(woocommerceSource.test(woo(`https://localhost:${internal}`), prod)).rejects.toThrow(SOURCE_ERRORS.shopUrlBlocked);
    vi.restoreAllMocks();
    // Redirect to an internal address: never followed.
    const redirector = await listen((_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${internal}/wp-json/wc/v3/customers` });
      res.end();
    });
    await expect(woocommerceSource.test(woo(`http://127.0.0.1:${redirector}`), localDeps())).rejects.toThrow(SOURCE_ERRORS.shopUrlRedirect);
    expect(hits).toEqual([]);
  });
});

// ---------- Consent: a purchase never counts as a subscription ----------

describe("shop consent", () => {
  it("without a list on the software side, only consenting buyers join the audience; the subscriber rule requires consent", async () => {
    const { deps } = shopifyFetch({ customers: CUSTOMERS, orders: ORDERS });
    world = await makeWorld({ deps: { fetch: deps.fetch, now: () => NOW } });
    const c = world.client();
    await c.register("owner@example.com", { name: "Exemple SAS" });
    await c.ok("POST", "/api/onboarding/example");
    // Open to all: connectable without BETA_ORGS.
    expect(world.services.runtime.betaOrgs).toEqual([]);
    expect((await c.ok("GET", "/api/account")).betaOpen).toBe(false);
    const shop = await c.ok("POST", "/api/connections", { provider: "shopify", label: "Boutique", config: SHOP });
    expect(shop.status).toBe("ok");
    // The sending software has no contact (direct send without a list): the base is the union of the sources.
    const acc = await c.ok("GET", "/api/account");
    world.db.$client
      .prepare(
        "DELETE FROM source_records WHERE workspace_id = ? AND connection_id IN (SELECT id FROM connections WHERE workspace_id = ? AND provider != 'shopify')",
      )
      .run(acc.workspace.id, acc.workspace.id);
    invalidateAudience(acc.workspace.id);
    const k = await c.ok("GET", "/api/knowledge");
    // Léa accepts marketing emails; Tom has an account but refuses: he does not enter the audience.
    expect(k.total).toBe(1);
    const contacts = await c.ok("GET", "/api/contacts?q=example.com");
    expect(contacts.items.map((x: any) => x.email)).toEqual(["lea@example.com"]);
    // The whole shop as subscribers: refused; another field: refused; consent: accepted.
    const whole = await c.put("/api/subscribers/rule", { connectionId: shop.id });
    expect(whole.status).toBe(400);
    expect(whole.json.code).toBe("commerceConsentOnly");
    const other = await c.put("/api/subscribers/rule", { connectionId: shop.id, field: A.buyerType, values: ["repeat"] });
    expect(other.status).toBe(400);
    const rule = await c.ok("PUT", "/api/subscribers/rule", { connectionId: shop.id, field: A.consent, values: ["true"] });
    expect(rule.subscribed).toBe(1);
  });
});
