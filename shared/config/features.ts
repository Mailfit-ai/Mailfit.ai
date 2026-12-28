// Features that not every organization has.

// One feature = one row. access:
// - "paid": in the paid plans (PLANS), without PostHog. An organization on the free plan has it only if the PostHog flag
//   opens it. Public: documented (OpenAPI, MCP), and refused with 403 planRequired to an organization without it;
// - "flag": reserved, opened organization by organization by the PostHog flag. Invisible elsewhere (404, not documented);
// - "everyone": open to all.
// The flag is created in PostHog by the product team (never by the code; its key is historical). Evaluated
// on the server side (server/accounts/features.ts) on the organization's owners, CLOSED when in doubt
// (PostHog missing, error, timeout). FEATURES_FORCE (development and tests only, refused in production) opens
// a feature without PostHog.
// The FEATURES_OPEN variable (FEATURE_EVAL.openEnv) opens a feature to all without touching the table, production
// included.
export const FEATURES: Record<"automation", { flag: string; access: "paid" | "flag" | "everyone" }> = {
  automation: { flag: "automation-beta", access: "paid" },
};

export type FeatureId = keyof typeof FEATURES;

export const FEATURE_EVAL = {
  // Response kept per organization.
  cacheMs: 60_000,
  // Error response (closed) kept for less time: once PostHog is back, the feature comes back quickly.
  errorCacheMs: 15_000,
  // Beyond this, the feature is closed for this evaluation.
  timeoutMs: 2_000,
  forceEnv: "FEATURES_FORCE",
  // Features open to all, production included (edition installed on the user's machine): comma-separated names.
  openEnv: "FEATURES_OPEN",
} as const;
