import { ANALYTICS, FEATURE_EVAL, FEATURES, type FeatureId } from "../../shared/config.js";
import { API_ERR } from "../../shared/messages.js";
import type { Services } from "../context.js";
import { evaluateFlag } from "../analytics/index.js";
import { isShowcaseOrg } from "../demo/showcase.js";
import { orgPlan } from "../billing/quota.js";

// Features (FEATURES): the ONLY function that says whether an organization has a feature.
// - Access "paid": open to every organization on a paid plan, at once (no PostHog, no cache). On the free plan, the flag.
// - Flag evaluated on the organization's owners (a session, an API key and the engine get the same answer:
//   the screen shows what the API allows). The email is passed as a person property: the flag rule can
//   target an address without depending on what PostHog has kept.
// - CLOSED when in doubt: no PostHog, error, timeout, organization without an owner.
// - Answer kept FEATURE_EVAL.cacheMs per organization (errorCacheMs for an answer closed by an error).
// - Rule read from FEATURES: access "everyone", or FEATURES_OPEN (runtime.featuresOpen, production included),
//   opens it to everyone without PostHog; access "flag" follows the PostHog flag.
// - FEATURES_FORCE (runtime.featuresForce) opens it without PostHog, outside production only (server/env.ts).
// - Tests: s.flags replaces PostHog.

export type FlagEvaluator = (flag: string, who: { userId: string; email: string; orgId: string }) => Promise<boolean | null>;

const cache = new Map<string, { value: boolean; until: number }>();

export function clearFeatureCache() {
  cache.clear();
}

// Owners with a confirmed address only: an unverified address must never open a feature targeted
// by address in PostHog (the address is passed as is as a person property).
function owners(s: Pick<Services, "db">, orgId: string): { id: string; email: string }[] {
  const rows = s.db.$client
    .prepare(
      'SELECT u.id, u.email, m.role FROM "member" m JOIN "user" u ON u.id = m.userId WHERE m.organizationId = ? AND u.emailVerified = 1 ORDER BY m.createdAt',
    )
    .all(orgId) as { id: string; email: string; role: string }[];
  return rows.filter((r) =>
    r.role
      .split(",")
      .map((x) => x.trim())
      .includes("owner"),
  );
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([p, t]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Features everybody may know about: listed in /v1/openapi.json and among the MCP tools, and refused by name to an
// organization without them. A "flag" feature stays invisible without its flag.
export const publicFeatures = (): FeatureId[] => (Object.keys(FEATURES) as FeatureId[]).filter((f) => FEATURES[f].access !== "flag");

// Refusal given to an organization without the feature: it is in the paid plans, or it does not exist (reserved).
export function featureRefusal(feature: FeatureId): { status: number; code: string; message: string } {
  return publicFeatures().includes(feature)
    ? { status: 403, code: "planRequired", message: API_ERR.planRequired }
    : { status: 404, code: "routeNotFound", message: API_ERR.routeNotFound };
}

export async function featureEnabled(
  s: Pick<Services, "db" | "runtime" | "deps"> & { flags?: FlagEvaluator },
  orgId: string | null | undefined,
  feature: FeatureId,
): Promise<boolean> {
  if (!orgId) return false;
  // The shared showcase shows everything.
  if (isShowcaseOrg(s.db, orgId)) return true;
  if (FEATURES[feature].access === "everyone" || s.runtime.featuresOpen?.includes(feature)) return true;
  if (s.runtime.featuresForce?.includes(feature) && !s.runtime.production) return true;
  if (FEATURES[feature].access === "paid" && !orgPlan(s.db, orgId, s.deps.now()).free) return true;
  const key = `${feature}:${orgId}`;
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.until > now) return hit.value;
  const flag = FEATURES[feature].flag;
  const evaluate: FlagEvaluator = s.flags ?? ((f, who) => evaluateFlag(f, who.userId, { email: who.email }, { [ANALYTICS.groups.organization]: who.orgId }));
  let value = false;
  let failed = false;
  for (const o of owners(s, orgId)) {
    try {
      const r = await withTimeout(evaluate(flag, { userId: o.id, email: o.email, orgId }), FEATURE_EVAL.timeoutMs);
      if (r === true) {
        value = true;
        break;
      }
      if (r === null) failed = true;
    } catch {
      failed = true;
    }
  }
  if (cache.size > 10_000) cache.clear();
  cache.set(key, { value, until: now + (value || !failed ? FEATURE_EVAL.cacheMs : FEATURE_EVAL.errorCacheMs) });
  return value;
}

export async function enabledFeatures(s: Parameters<typeof featureEnabled>[0], orgId: string | null | undefined): Promise<FeatureId[]> {
  const out: FeatureId[] = [];
  for (const f of Object.keys(FEATURES) as FeatureId[]) if (await featureEnabled(s, orgId, f)) out.push(f);
  return out;
}
