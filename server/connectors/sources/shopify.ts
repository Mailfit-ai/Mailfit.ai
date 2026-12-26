import { COMMERCE, COMMERCE_PROVIDERS, SEND, TIME } from "../../../shared/config.js";
import { SOURCE_ERRORS } from "../../../shared/messages.js";
import { commerceRecord, money, OrderBook, type CommerceCustomer } from "../commerce.js";
import { ConnectorError, httpJson, type Config, type ConnectorDeps, type SourceConnector, type SourceRecord, type TestCheck } from "../types.js";
import { sleep as realSleep, isoDate } from "../../lib/time.js";

// Shopify, Admin GraphQL API (version pinned in COMMERCE_PROVIDERS.shopify.apiVersion). Documentation read on
// 22/12/2026:
// - shopify.dev/docs/apps/build/authentication-authorization/access-tokens/generate-app-access-tokens-admin:
//   "You can no longer create new admin-created custom apps"; a token of such an app already created
//   (X-Shopify-Access-Token header, shpat_…) is still accepted, pasted in place of the client secret.
// - shopify.dev/docs/apps/build/dev-dashboard/get-api-access-tokens and the Shopify/example-auth--client-
//   credentials-grant repository: app created by the merchant in the Dev Dashboard, installed on their store in the
//   same organization; POST https://{store}.myshopify.com/admin/oauth/access_token, form
//   grant_type=client_credentials, client_id, client_secret; response access_token, scope, expires_in = 86399.
// - shopify.dev/docs/api/usage/access-scopes: read_customers, read_orders (last 60 days), read_all_orders
//   (beyond that, without review for an app of a merchant organization), read_products (product type);
//   abandoned carts fall under read_orders.
// - shopify.dev/docs/apps/launch/protected-customer-data: the email is protected customer data, to request
//   in the Dev Dashboard (Settings, Access requests), granted right away for a custom app.
// - shopify.dev/docs/api/usage/pagination-graphql: 250 per page, at most 25,000 objects with pagination; beyond that,
//   bulk operations. shopify.dev/docs/api/usage/bulk-operations/queries: bulkOperationRunQuery, state through
//   bulkOperation(id:), JSONL file (one line per node, __parentId for children, after their parent),
//   address valid for one week, five simultaneous operations since 2026-01, "bulk queries" access to turn on
//   in the Dev Dashboard.
// - shopify.dev/docs/api/admin-graphql/latest (limits): cost bucket, extensions.cost.throttleStatus
//   (maximumAvailable, currentlyAvailable, restoreRate), THROTTLED error; 200 response even on error.
// - Objects read (2026-10): Customer (defaultEmailAddress { emailAddress marketingState }, numberOfOrders,
//   amountSpent, lastOrder, tags, locale, defaultAddress { countryCodeV2 }); email and emailMarketingConsent are
//   deprecated. CustomerEmailAddressMarketingState: SUBSCRIBED, PENDING, NOT_SUBSCRIBED, UNSUBSCRIBED, INVALID.
//   Order (createdAt, cancelledAt, test, customer, totalPriceSet, discountCodes, lineItems), LineItem (title,
//   quantity, product), Product (productType), abandonedCheckouts (createdAt, completedAt, customer).
// Read: customers and orders through two bulk operations read as a stream; recent abandoned carts by pages.

const S = COMMERCE_PROVIDERS.shopify;

function shopHost(config: Config): string {
  const h = String(config.shop ?? "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "");
  if (!S.hostPattern.test(h)) throw new ConnectorError(SOURCE_ERRORS.shopifyHost, "account", undefined, undefined, 400, "invalid");
  return h;
}

// Tokens obtained with the client credentials, kept until one minute before they expire (24 h).
const tokens = new Map<string, { token: string; until: number }>();

async function accessToken(config: Config, deps: ConnectorDeps): Promise<string> {
  const shop = shopHost(config);
  // Without a client identifier, the secret is the token of an app created in the admin before 2026.
  if (!config.clientId && /^shpat_/.test(String(config.clientSecret ?? ""))) return String(config.clientSecret);
  if (!config.clientId || !config.clientSecret) throw new ConnectorError(SOURCE_ERRORS.shopifyCredentials, "account", undefined, undefined, 401, "credentials");
  const key = `${shop}:${config.clientId}:${String(config.clientSecret).slice(-6)}`;
  const hit = tokens.get(key);
  const now = deps.now().getTime();
  if (hit && hit.until > now) return hit.token;
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: String(config.clientId),
    client_secret: String(config.clientSecret),
  }).toString();
  const res = await httpJson(
    deps,
    `https://${shop}/admin/oauth/access_token`,
    { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body },
    "Shopify jeton",
    { retry: true },
  ).catch((e) => {
    // Credentials refused: 400 or 401 depending on the case (app not found, other organization).
    if (e instanceof ConnectorError && (e.status === 400 || e.status === 401 || e.status === 403))
      throw new ConnectorError(SOURCE_ERRORS.shopifyCredentials, "account", undefined, e.code, 401, "credentials");
    throw e;
  });
  const token = String(res.access_token ?? "");
  if (!token) throw new ConnectorError(SOURCE_ERRORS.shopifyCredentials, "account", undefined, undefined, 401, "credentials");
  const ttl = Math.max(0, Number(res.expires_in ?? 86_399) * 1000 - S.tokenMarginMs);
  tokens.set(key, { token, until: now + ttl });
  return token;
}

export function clearShopifyTokens() {
  tokens.clear();
}

// A GraphQL query: wait when the cost bucket is almost empty, retry on THROTTLED.
async function gql(config: Config, deps: ConnectorDeps, query: string, variables: Record<string, unknown> = {}): Promise<any> {
  const shop = shopHost(config);
  const sleep = deps.sleep ?? realSleep;
  for (let attempt = 1; ; attempt++) {
    const token = await accessToken(config, deps);
    const res = await httpJson(
      deps,
      `https://${shop}/admin/api/${S.apiVersion}/graphql.json`,
      {
        method: "POST",
        headers: { "X-Shopify-Access-Token": token, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ query, variables }),
      },
      "Shopify",
      // Read only: a retry is safe (the mutations launched here only do bulk reads).
      { retry: true },
    ).catch((e) => {
      // Token refused: the one kept in memory may have been revoked; it is forgotten for the next attempt.
      if (e instanceof ConnectorError && e.status === 401) tokens.clear();
      throw e;
    });
    const errors: any[] = Array.isArray(res.errors) ? res.errors : [];
    const codes = errors.map((e) => String(e?.extensions?.code ?? ""));
    const throttle = res.extensions?.cost?.throttleStatus;
    if (codes.includes("THROTTLED")) {
      if (attempt >= SEND.maxRetries * 2) throw new ConnectorError("Shopify : débit dépassé", "transient", S.throttleWaitMs, "THROTTLED", 429, "rate");
      const need = Number(res.extensions?.cost?.requestedQueryCost ?? 0) - Number(throttle?.currentlyAvailable ?? 0);
      const rate = Number(throttle?.restoreRate ?? 0);
      await sleep(rate > 0 && need > 0 ? Math.ceil((need / rate) * 1000) : S.throttleWaitMs);
      continue;
    }
    if (codes.includes("ACCESS_DENIED")) throw new ConnectorError(SOURCE_ERRORS.shopifyScopes, "account", undefined, "ACCESS_DENIED", 403, "permissions");
    if (errors.length && !res.data)
      throw new ConnectorError(`Shopify : ${codes.find(Boolean) ?? "erreur"}`, "definite", undefined, codes.find(Boolean), undefined, "invalid");
    // Bucket almost empty: we give the rate time to come back before the next call.
    if (throttle) {
      const cost = Number(res.extensions?.cost?.actualQueryCost ?? res.extensions?.cost?.requestedQueryCost ?? 0);
      const rate = Number(throttle.restoreRate ?? 0);
      if (rate > 0 && Number(throttle.currentlyAvailable) < cost * 2) await sleep(Math.ceil(((cost * 2 - Number(throttle.currentlyAvailable)) / rate) * 1000));
    }
    return res.data ?? {};
  }
}

const CUSTOMERS_BULK = `{
  customers {
    edges { node {
      id
      defaultEmailAddress { emailAddress marketingState }
      numberOfOrders
      amountSpent { amount currencyCode }
      lastOrder { createdAt }
      tags
      locale
      defaultAddress { countryCodeV2 }
    } }
  }
}`;

const ORDERS_BULK = `{
  orders {
    edges { node {
      id
      createdAt
      cancelledAt
      test
      customer { id }
      totalPriceSet { shopMoney { amount currencyCode } }
      discountCodes
      lineItems { edges { node { title quantity product { productType } } } }
    } }
  }
}`;

// Starts a bulk operation and waits for its file (null: no result).
async function runBulk(config: Config, deps: ConnectorDeps, query: string): Promise<string | null> {
  const started = await gql(
    config,
    deps,
    "mutation run($q: String!) { bulkOperationRunQuery(query: $q) { bulkOperation { id status } userErrors { field message } } }",
    { q: query },
  );
  const out = started.bulkOperationRunQuery;
  if (out?.userErrors?.length || !out?.bulkOperation?.id) throw new ConnectorError(SOURCE_ERRORS.shopifyBulk, "account", undefined, "BULK", 403, "permissions");
  const id = String(out.bulkOperation.id);
  const sleep = deps.sleep ?? realSleep;
  for (let waited = 0; waited <= S.bulkMaxWaitMs; waited += S.bulkPollMs) {
    const r = await gql(config, deps, "query op($id: ID!) { bulkOperation(id: $id) { id status errorCode objectCount url partialDataUrl } }", { id });
    const op = r.bulkOperation;
    const status = String(op?.status ?? "");
    if (status === "COMPLETED") return op.url ? String(op.url) : null;
    if (status === "FAILED" || status === "CANCELED" || status === "EXPIRED") {
      if (op?.errorCode === "ACCESS_DENIED") throw new ConnectorError(SOURCE_ERRORS.shopifyScopes, "account", undefined, "ACCESS_DENIED", 403, "permissions");
      throw new ConnectorError(`Shopify : ${status}`, "transient", undefined, String(op?.errorCode ?? status), 503, "unavailable");
    }
    await sleep(S.bulkPollMs);
  }
  throw new ConnectorError("Shopify : délai dépassé", "timeout", undefined, undefined, undefined, "timeout");
}

// JSONL file read as a stream, line by line: never whole in memory.
async function* jsonLines(deps: ConnectorDeps, url: string): AsyncGenerator<any> {
  if (!/^https:\/\//.test(url)) throw new ConnectorError("Shopify : adresse du fichier refusée");
  const res = await deps.fetch(url, { signal: AbortSignal.timeout(S.bulkMaxWaitMs) });
  if (!res.ok || !res.body)
    throw new ConnectorError(`Shopify : fichier illisible (${res.status})`, res.status >= 500 ? "transient" : "definite", undefined, undefined, res.status);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (value) buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) yield JSON.parse(line);
    }
    if (done) break;
  }
  if (buf.trim()) yield JSON.parse(buf.trim());
}

const CONSENT: Record<string, boolean> = { SUBSCRIBED: true, PENDING: false, NOT_SUBSCRIBED: false, UNSUBSCRIBED: false, INVALID: false };

async function readOrders(config: Config, deps: ConnectorDeps, book: OrderBook): Promise<boolean> {
  const url = await runBulk(config, deps, ORDERS_BULK);
  if (!url) return false;
  let current: { key: string | null; order: Parameters<OrderBook["add"]>[1] } | null = null;
  const flush = () => {
    if (current?.key) book.add(current.key, current.order);
    current = null;
  };
  for await (const row of jsonLines(deps, url)) {
    if (row.__parentId) {
      if (current && row.title)
        current.order.items.push({ name: String(row.title), category: row.product?.productType || null, qty: Number(row.quantity ?? 1) });
      continue;
    }
    flush();
    if (book.orders >= COMMERCE.maxOrders) return true;
    // Test and cancelled orders: neither a purchase nor spending.
    const skip = row.test === true || !!row.cancelledAt || !row.customer?.id;
    current = {
      key: skip ? null : String(row.customer.id),
      order: {
        at: String(row.createdAt),
        total: money(row.totalPriceSet?.shopMoney?.amount),
        currency: row.totalPriceSet?.shopMoney?.currencyCode ?? null,
        discount: Array.isArray(row.discountCodes) && row.discountCodes.length > 0,
        items: [],
      },
    };
  }
  flush();
  return false;
}

// Recent abandoned carts (open, unpaid): customer identifiers. undefined: not readable.
async function readAbandoned(config: Config, deps: ConnectorDeps): Promise<Map<string, string> | undefined> {
  const since = isoDate(new Date(deps.now().getTime() - COMMERCE.abandonedDays * TIME.dayMs));
  const out = new Map<string, string>();
  let after: string | null = null;
  try {
    for (let n = 0; n < COMMERCE.maxAbandoned; n += S.pageSize) {
      const r = await gql(
        config,
        deps,
        `query ab($after: String, $q: String) { abandonedCheckouts(first: ${S.pageSize}, after: $after, query: $q) { nodes { createdAt completedAt customer { id } } pageInfo { hasNextPage endCursor } } }`,
        { after, q: `created_at:>=${since} status:open` },
      );
      const page = r.abandonedCheckouts;
      for (const c of page?.nodes ?? []) {
        const id = c?.customer?.id;
        if (!id || c.completedAt) continue;
        const prev = out.get(String(id));
        if (!prev || String(c.createdAt) > prev) out.set(String(id), String(c.createdAt));
      }
      if (!page?.pageInfo?.hasNextPage) break;
      after = page.pageInfo.endCursor;
    }
  } catch (e) {
    if (e instanceof ConnectorError && e.reason === "permissions") return undefined;
    throw e;
  }
  return out;
}

export const shopifySource: SourceConnector = {
  kind: "source",
  id: "shopify",
  async test(config, deps) {
    const data = await gql(
      config,
      deps,
      "{ shop { name currencyCode } customersCount(limit: null) { count } currentAppInstallation { accessScopes { handle } } }",
    );
    const granted = new Set<string>((data.currentAppInstallation?.accessScopes ?? []).map((s: any) => String(s.handle)));
    const checks: TestCheck[] = [];
    for (const scope of ["read_customers", "read_orders", "read_products"])
      checks.push({
        id: granted.has(scope) ? "permissionOk" : "permissionMissing",
        level: granted.has(scope) ? "ok" : scope === "read_products" ? "warn" : "error",
        vars: { permission: scope },
      });
    // Without read_all_orders, Shopify only gives the last 60 days of orders.
    if (!granted.has("read_all_orders")) checks.push({ id: "shopifyRecentOrdersOnly", level: "warn" });
    // The email is protected data: without the access requested in the Dev Dashboard, it cannot be read.
    try {
      await gql(config, deps, "{ customers(first: 1) { nodes { defaultEmailAddress { emailAddress } } } }");
      checks.push({ id: "shopifyCustomerData", level: "ok" });
    } catch (e) {
      if (!(e instanceof ConnectorError) || e.reason !== "permissions") throw e;
      checks.push({ id: "shopifyProtectedData", level: "error" });
    }
    const count = Number(data.customersCount?.count ?? 0);
    return { account: String(data.shop?.name ?? shopHost(config)), records: count, checks };
  },
  async pull(config, deps) {
    const book = new OrderBook();
    const customers: (CommerceCustomer & { id: string })[] = [];
    let truncated = false;
    // Two bulk operations at the same time (five allowed since 2026-01), then the abandoned carts.
    const [, ordersTruncated] = await Promise.all([
      (async () => {
        const url = await runBulk(config, deps, CUSTOMERS_BULK);
        if (!url) return;
        for await (const c of jsonLines(deps, url)) {
          if (c.__parentId) continue;
          if (customers.length >= COMMERCE.maxCustomers) {
            truncated = true;
            break;
          }
          const mail = c.defaultEmailAddress;
          if (!mail?.emailAddress) continue;
          customers.push({
            id: String(c.id),
            email: String(mail.emailAddress),
            ordersCount: Number(c.numberOfOrders ?? 0),
            totalSpent: money(c.amountSpent?.amount),
            currency: c.amountSpent?.currencyCode ?? null,
            lastOrderAt: c.lastOrder?.createdAt ?? null,
            country: c.defaultAddress?.countryCodeV2 ?? null,
            language: c.locale ?? null,
            tags: Array.isArray(c.tags) ? c.tags : [],
            consent: mail.marketingState in CONSENT ? CONSENT[mail.marketingState] : null,
          });
        }
      })(),
      readOrders(config, deps, book),
    ]);
    const abandoned = await readAbandoned(config, deps);
    const now = deps.now();
    const records: SourceRecord[] = [];
    for (const c of customers) {
      const r = commerceRecord({ ...c, abandonedCartAt: abandoned === undefined ? undefined : (abandoned.get(c.id) ?? false) }, book.get(c.id), now);
      if (r) records.push(r);
    }
    return { records, truncated: truncated || ordersTruncated };
  },
};
