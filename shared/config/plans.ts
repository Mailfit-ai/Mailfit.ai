import { PRODUCT } from "./product.js";

// Plans, free plan protections, the product badge, plan requests and Stripe billing.

// Plans: ONE quota per month, counted in PERSONALIZATIONS (the product does not send the emails itself).
// A newsletter adapted to a group = 1, counted at launch. A workflow or transactional email = 1 per group version when
// it is created, once, then 1 each time the AI rewrote it for one person (0 when the group's version goes out).
// Counted together, whatever they were used for: server/billing/quota.ts.
// THIS TABLE IS THE ONLY SOURCE of volumes, prices and the AI call cap: none of these numbers may
// be copied anywhere else (code, texts, tests). Raising a price or lowering a volume = changing one line here.
// Same grid in the landing: newsletter-ia-landing/src/content/pricing.ts (change both together).
// Prices in euros excluding tax per month. No price per personalization on screen: to the cent, the two largest plans would show the same.
// "{product}" notice at the bottom of each email (PRODUCT_BADGE): forced on the free plan, removable on
// paid plans (workspace setting). Payment: later
// (PLUS-TARD.md). The plan is changed with `npm run plan`.
// Free plan: newsletters only. Paid plans: workflows and transactional emails too (FEATURES.automation, access "paid").
// Ids (v20, v50...): historical, from the first grid. They are stored in the database and at Stripe: never renamed, and
// they no longer say the volume.
// adaptationCallsPerDay: safety cap on the AI calls that adapt an email to one person, per organization and per day
// (our AI cost: previews and refused texts count too). Beyond it, the group's version goes out.
// aiCallsPerMonth: AI calls per organization per month (cost), generous for honest use.
// enrichRowsPerMonth: company records read for the organization per month (enrichment, ENRICH); records already
// in cache are not counted. Provisional values.
export const PLANS = [
  { id: "free", enrichRowsPerMonth: 100, personalizationsPerMonth: 10, adaptationCallsPerDay: 500, priceMonthlyEurHT: 0, aiCallsPerMonth: 400, free: true },
  { id: "v20", enrichRowsPerMonth: 500, personalizationsPerMonth: 500, adaptationCallsPerDay: 500, priceMonthlyEurHT: 39, aiCallsPerMonth: 800, free: false },
  {
    id: "v50",
    enrichRowsPerMonth: 1500,
    personalizationsPerMonth: 1500,
    adaptationCallsPerDay: 1000,
    priceMonthlyEurHT: 79,
    aiCallsPerMonth: 2000,
    free: false,
  },
  {
    id: "v100",
    enrichRowsPerMonth: 3000,
    personalizationsPerMonth: 3000,
    adaptationCallsPerDay: 1000,
    priceMonthlyEurHT: 129,
    aiCallsPerMonth: 4000,
    free: false,
  },
  {
    id: "v400",
    enrichRowsPerMonth: 10000,
    personalizationsPerMonth: 10000,
    adaptationCallsPerDay: 1000,
    priceMonthlyEurHT: 299,
    aiCallsPerMonth: 16000,
    free: false,
  },
  {
    id: "v800",
    enrichRowsPerMonth: 20000,
    personalizationsPerMonth: 20000,
    adaptationCallsPerDay: 2000,
    priceMonthlyEurHT: 490,
    aiCallsPerMonth: 32000,
    free: false,
  },
  {
    id: "v2000",
    enrichRowsPerMonth: 50000,
    personalizationsPerMonth: 50000,
    adaptationCallsPerDay: 5000,
    priceMonthlyEurHT: 990,
    aiCallsPerMonth: 80000,
    free: false,
  },
] as const;

export type PlanId = (typeof PLANS)[number]["id"];

export type Plan = {
  id: string;
  personalizationsPerMonth: number;
  adaptationCallsPerDay: number;
  priceMonthlyEurHT: number;
  aiCallsPerMonth: number;
  enrichRowsPerMonth?: number;
  free?: boolean;
};

// Local edition (EDITION_CAPABILITIES.personalizationLimits off): one plan without caps, never shown.
export const UNLIMITED_PLAN = {
  id: "unlimited",
  personalizationsPerMonth: Number.MAX_SAFE_INTEGER,
  adaptationCallsPerDay: Number.MAX_SAFE_INTEGER,
  priceMonthlyEurHT: 0,
  aiCallsPerMonth: Number.MAX_SAFE_INTEGER,
  enrichRowsPerMonth: Number.MAX_SAFE_INTEGER,
  free: false,
} as const satisfies Plan;

// Plan given when an organization is created: the free plan.
export const DEFAULT_PLAN: PlanId = "free";

// Ids from previous grids: an account still on one is read as the plan at the same price (nothing breaks).
// (v10 and v25: grids of December 21 before doubling; v200 and v1000: launch grid.)
export const PLAN_ALIASES: Record<string, PlanId> = { v10: "v20", v25: "v50", v200: "v400", v1000: "v2000" };

export function planOf(id: string | null | undefined): Plan {
  if (id === UNLIMITED_PLAN.id) return UNLIMITED_PLAN;
  const real = id && PLAN_ALIASES[id] ? PLAN_ALIASES[id] : id;
  return PLANS.find((p) => p.id === real) ?? PLANS.find((p) => p.id === DEFAULT_PLAN)!;
}

// Free plan protections against multiplying accounts.
export const FREE_GUARD = {
  // The free quota is shared by all free organizations that send from the same sending
  // domain, and by those that connected the same sending account (fingerprint, never the key).
  shareByFromDomain: true,
  shareByProviderAccount: true,
  // Consumer mail domains: no "existing organization" alert at sign-up. As a
  // sender, they cannot be verified at SES, Resend or Brevo (the providers' DMARC): refused.
  consumerDomains: [
    "gmail.com",
    "googlemail.com",
    "yahoo.com",
    "yahoo.fr",
    "hotmail.com",
    "hotmail.fr",
    "outlook.com",
    "outlook.fr",
    "live.com",
    "live.fr",
    "msn.com",
    "icloud.com",
    "me.com",
    "mac.com",
    "aol.com",
    "proton.me",
    "protonmail.com",
    "gmx.com",
    "gmx.fr",
    "orange.fr",
    "wanadoo.fr",
    "free.fr",
    "sfr.fr",
    "laposte.net",
    "bbox.fr",
    "neuf.fr",
    "yandex.com",
    "mail.com",
  ],
  // Disposable addresses: sign-up refused.
  disposableDomains: [
    "mailinator.com",
    "yopmail.com",
    "yopmail.fr",
    "guerrillamail.com",
    "10minutemail.com",
    "tempmail.com",
    "temp-mail.org",
    "trashmail.com",
    "sharklasers.com",
    "getnada.com",
    "dispostable.com",
    "maildrop.cc",
    "throwawaymail.com",
    "fakeinbox.com",
    "mailnesia.com",
  ],
} as const;

// Notice at the bottom of each email, on ALL plans. Free plan: forced. Paid plans: shown by
// default, removable by a workspace setting (default: shownByDefault) that also controls the logo on the
// unsubscribe page (SENT_WITH). The rule is read at render time (server/render/badge.ts, showsBadge): a workspace
// moved back to free gets it back at once, and its choice returns if it goes paid again.
// Added by the server to the final render (never stored in the editable content nor written by the AI), checked
// just before each send when it is forced. {product} comes from PRODUCT.name. The link goes to the landing
// (LANDING_URL, or the environment variable), with tracking parameters.
export const PRODUCT_BADGE = {
  labels: { fr: "Personnalisé avec {product}", en: "Personalized with {product}" } as Record<string, string>,
  utm: { utm_source: "email", utm_medium: "mention-email", utm_campaign: "viralite" },
  // Marker set on the block.
  marker: "data-product-badge",
  shownByDefault: true,
  fontSizePx: 13,
  // Text colors tried: the one with the most contrast against the background wins (at least minContrast).
  textColors: ["#111111", "#ffffff"],
  minContrast: 4.5,
} as const;

// The next plan up, or null for the largest.
export function nextPlanOf<P extends Pick<Plan, "id">>(plans: readonly P[], id: string | null | undefined): P | null {
  const real = id && PLAN_ALIASES[id] ? PLAN_ALIASES[id] : id;
  const i = plans.findIndex((p) => p.id === real);
  return i >= 0 && i < plans.length - 1 ? plans[i + 1] : null;
}

// Plan change requests: payment does not exist yet (PLUS-TARD.md). A request is saved
// and visible, the team handles it by hand (`npm run plan`), which marks it "traitée" (handled).
export const PLAN_REQUESTS = {
  statuses: ["pending", "done", "cancelled"],
  // Months of usage history shown in Settings > Account.
  historyMonths: 12,
} as const;

// Prices and volumes stay in PLANS (the only source). Here: how they are sold.
// Keys in the environment (server/env.ts): STRIPE_SECRET_KEY, STRIPE_PUBLISHABLE_KEY, STRIPE_WEBHOOK_SECRET.
// Without a secret key, payment is closed and no call is made to Stripe.
export const BILLING = {
  // Pinned Stripe API version (docs.stripe.com/api/versioning, read on 2026-12-21).
  apiVersion: "2026-12-16.endive",
  apiBase: "https://api.stripe.com/v1",
  currency: "eur",
  // Periods sold. Yearly is planned (prices and lookup keys already named) but not open.
  intervals: { month: true, year: false },
  // Months offered over a year when yearly opens (yearly price = monthly x (12 - n)). To be decided.
  yearlyFreeMonths: 2,
  // Stable ids at Stripe: product "mailfit_plan_v20", price "mailfit_v20_month_eur".
  productIdPrefix: `${PRODUCT.slug}_plan_`,
  lookupKey: (planId: string, interval: "month" | "year") => `${PRODUCT.slug}_${planId}_${interval}_eur`,
  // Metadata set on products, prices, customers, subscriptions.
  metadataPlanKey: "plan_id",
  metadataOrgKey: "org_id",
  metadataPortalKey: `${PRODUCT.slug}_portal`,
  // Prices excluding tax: tax is added when automatic tax is turned on.
  taxBehavior: "exclusive",
  // Stripe automatic tax: off as long as the VAT regime is not decided (CONCEPTION.md, subscriptions).
  automaticTax: false,
  // EU VAT number requested in Checkout (optional for the client).
  taxIdCollection: true,
  // Promotion codes entered in Checkout (created by the founder in the Stripe dashboard).
  allowPromotionCodes: true,
  // Failed payment: access kept during this delay, banner, then free plan (no data lost).
  graceDays: 7,
  // The next plan is suggested from this share of the quota used.
  quotaWarnShare: 0.8,
  // Lifetime of a Checkout payment page (Stripe: 30 min at least).
  checkoutExpiresMinutes: 30,
  // Timeout of every call to Stripe, and caching of the prices and portal read at Stripe.
  requestTimeoutMs: 20_000,
  cacheMs: 5 * 60_000,
  // Allowed gap between a webhook's signed timestamp and the server's time.
  webhookToleranceSeconds: 300,
  // Public address of the billing webhooks (to be declared in the Stripe dashboard).
  webhookPath: "/api/webhooks/stripe-billing",
  // Events listened to (to be ticked in the Stripe dashboard).
  webhookEvents: [
    "checkout.session.completed",
    "customer.subscription.created",
    "customer.subscription.updated",
    "customer.subscription.deleted",
    "invoice.paid",
    "invoice.payment_succeeded",
    "invoice.payment_failed",
  ],
  // Invoices shown on the "Offre et facturation" (plan and billing) screen.
  invoicesShown: 12,
  // Return to the app after Checkout or the portal.
  returnPath: "/app/reglages/billing",
} as const;

// Paid plans sold through Stripe (all the paid rows of PLANS).
export function paidPlans() {
  return PLANS.filter((p) => !p.free);
}
