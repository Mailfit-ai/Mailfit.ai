// E-commerce sources (Shopify, WooCommerce, PrestaShop).

// Common model: each store gives the same traits (server/connectors/commerce.ts). Buckets and
// thresholds here only; their labels are in VALUE_LABELS (shared/attributes.ts and shared/i18n/*.ts).
// A bucket applies if min <= value < max (max missing: no upper bound).
export interface CommerceBand {
  key: string;
  min: number;
  max?: number;
}

export const COMMERCE = {
  // Names of the traits produced, identical for all stores.
  attrs: {
    ordersBand: "orders_band",
    spentBand: "spent_band",
    basketBand: "basket_band",
    recencyBand: "last_order_band",
    firstOrderAt: "first_order_at",
    lastOrderAt: "last_order_at",
    buyerType: "buyer_type",
    categories: "purchased_categories",
    topProducts: "top_products",
    usedDiscount: "used_discount",
    abandonedCart: "abandoned_cart_recent",
    country: "country",
    language: "language",
    tags: "customer_tags",
    group: "customer_group",
    segment: "shop_segment",
    currency: "currency",
    consent: "email_marketing_consent",
  },
  // Number of orders.
  ordersBands: [
    { key: "none", min: 0, max: 1 },
    { key: "one", min: 1, max: 2 },
    { key: "two_three", min: 2, max: 4 },
    { key: "four_nine", min: 4, max: 10 },
    { key: "ten_plus", min: 10 },
  ] as CommerceBand[],
  // Total spent, in units of the store's currency (the currency is a separate trait).
  spentBands: [
    { key: "lt50", min: 0, max: 50 },
    { key: "50_200", min: 50, max: 200 },
    { key: "200_500", min: 200, max: 500 },
    { key: "500_1000", min: 500, max: 1000 },
    { key: "1000_plus", min: 1000 },
  ] as CommerceBand[],
  // Average basket (total spent / number of orders).
  basketBands: [
    { key: "lt25", min: 0, max: 25 },
    { key: "25_50", min: 25, max: 50 },
    { key: "50_100", min: 50, max: 100 },
    { key: "100_200", min: 100, max: 200 },
    { key: "200_plus", min: 200 },
  ] as CommerceBand[],
  // Age of the last order, in days.
  recencyBands: [
    { key: "lt30", min: 0, max: 30 },
    { key: "30_90", min: 30, max: 90 },
    { key: "90_180", min: 90, max: 180 },
    { key: "180_365", min: 180, max: 365 },
    { key: "gt365", min: 365 },
  ] as CommerceBand[],
  // Summary segment (recency, frequency, monetary), rules read in order; the first that applies wins.
  // The last segment ("at_risk") takes all remaining buyers. No order: no segment.
  segments: [
    { key: "lost", minDays: 365 },
    { key: "best", minOrders: 4, maxDays: 90 },
    { key: "loyal", minOrders: 2, maxDays: 180 },
    { key: "new", maxOrders: 1, maxDays: 60 },
    { key: "at_risk" },
  ] as { key: string; minDays?: number; maxDays?: number; minOrders?: number; maxOrders?: number }[],
  // "Recent" abandoned cart: created in the last N days and never paid.
  abandonedDays: 30,
  // Categories and products kept per customer (most bought first).
  topCategories: 3,
  topProducts: 3,
  // Distinct products counted per customer (bounds the memory of one read).
  productsTracked: 30,
  // Bounded read of each store.
  maxCustomers: 200_000,
  maxOrders: 1_000_000,
  maxProducts: 50_000,
  maxAbandoned: 25_000,
  // Body of a store API response read by fetchPublic (WooCommerce, PrestaShop).
  maxBodyBytes: 20 * 1024 * 1024,
} as const;

export const COMMERCE_PROVIDERS = {
  // Shopify, Admin GraphQL API (shopify.dev/docs/api/admin-graphql, read on 2026-12-22): pinned stable version,
  // 250 items per page, pagination limited to 25,000 objects (beyond: bulk operations), cost bucket
  // (extensions.cost.throttleStatus), 1 s wait advised after a limit.
  shopify: {
    apiVersion: "2026-10",
    hostPattern: /^[a-z0-9][a-z0-9-]{0,99}\.myshopify\.com$/,
    pageSize: 250,
    // Wait between two reads of a bulk operation's state, and maximum wait.
    bulkPollMs: 3000,
    bulkMaxWaitMs: 45 * 60_000,
    throttleWaitMs: 1000,
    // Token obtained with the client credentials: valid 24 h (expires_in 86399); renewed one minute before.
    tokenMarginMs: 60_000,
  },
  // WooCommerce, REST API v3 (woocommerce.github.io/woocommerce-rest-api-docs, read on 2026-12-22): per_page at
  // most 100 (WordPress REST API), X-WP-TotalPages headers; no rate limit in the plugin: we
  // space out our calls.
  woocommerce: { apiPath: "/wp-json/wc/v3", pageSize: 100, paceMs: 250, paidStatuses: ["processing", "completed"] },
  // PrestaShop, web service (devdocs.prestashop-project.org/9/webservice, read on 2026-12-22): limit=start,count;
  // JSON output with output_format=JSON; no documented rate limit: we space out our calls.
  prestashop: { apiPath: "/api", pageSize: 500, paceMs: 250 },
} as const;
