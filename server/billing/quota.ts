import crypto from "node:crypto";
import { and, count, eq } from "drizzle-orm";
import { BILLING, DEFAULT_PLAN, FREE_GUARD, PLAN_ALIASES, planOf, PLANS, UNLIMITED_PLAN, type Plan, TIME } from "../../shared/config.js";
import { editionAllows } from "../env.js";
import { schema, type Db } from "../db/index.js";

// The quota: ONE counter of personalizations per organization (shared across an agency's workspaces). Free plan (or a
// plan set by hand): per UTC calendar month. Plan paid through Stripe: per billing period of the subscription.
// used = group versions (version_usage: a newsletter's at launch, an email's at its creation)
//      + emails the AI rewrote for one person (personalization_log.credits).
// These do not count: a "no send" cohort, drafts, rewrites, test sends, previews, versions written by the client's AI.
// A resume does not count again (unique key).

export function monthOf(d: Date): string {
  return d.toISOString().slice(0, 7);
}

// Group versions counted in the quota window (billing period or calendar month).
function usedVersions(db: Db, orgId: string, now: Date, w: QuotaWindow): number {
  if (w.kind === "month" && !w.floor) {
    const row = db
      .select({ n: count() })
      .from(schema.versionUsage)
      .where(and(eq(schema.versionUsage.orgId, orgId), eq(schema.versionUsage.month, monthOf(now))))
      .get();
    return row?.n ?? 0;
  }
  const row = db.$client
    .prepare("SELECT COUNT(*) AS n FROM version_usage WHERE org_id = ? AND created_at >= ? AND created_at < ?")
    .get(orgId, w.start, w.end) as { n: number };
  return row.n;
}

// Emails rewritten for one person in the same window. Those of a demo client workspace are not counted, like its versions.
function usedPerPerson(db: Db, orgId: string, w: QuotaWindow): number {
  return (
    db.$client
      .prepare(
        `SELECT COALESCE(SUM(credits), 0) AS n FROM personalization_log
         WHERE org_id = ? AND created_at >= ? AND created_at < ? AND workspace_id NOT IN (SELECT workspace_id FROM demo_workspaces)`,
      )
      .get(orgId, w.start, w.end) as { n: number }
  ).n;
}

export function orgPlan(db: Db, orgId: string, now: Date = new Date()): Plan {
  // Local edition: no plan and no cap.
  if (!editionAllows("personalizationLimits")) return UNLIMITED_PLAN;
  const row = db.select().from(schema.orgProfiles).where(eq(schema.orgProfiles.orgId, orgId)).get();
  // Grace period exceeded after a failed payment = free plan (nothing is deleted).
  if (graceExpired(db, orgId, now)) return planOf(DEFAULT_PLAN);
  return planOf(row?.plan);
}

// ---------- Quota window and grace period ----------

function billingRow(db: Db, orgId: string) {
  return db.select().from(schema.billingAccounts).where(eq(schema.billingAccounts.orgId, orgId)).get();
}

export function graceUntil(pastDueSince: string | null | undefined): string | null {
  if (!pastDueSince) return null;
  return new Date(new Date(pastDueSince).getTime() + BILLING.graceDays * TIME.dayMs).toISOString();
}

export function graceExpired(db: Db, orgId: string, now: Date): boolean {
  const until = graceUntil(billingRow(db, orgId)?.pastDueSince);
  return !!until && now.toISOString() >= until;
}

function addMonths(iso: string, n: number): string {
  const d = new Date(iso);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + n);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.toISOString();
}

interface QuotaWindow {
  kind: "billing" | "month";
  start: string;
  end: string;
  // Calendar month started after the end of a paid period (the free plan restarts from there).
  floor?: boolean;
}

function quotaWindow(db: Db, orgId: string, now: Date): QuotaWindow {
  const nowIso = now.toISOString();
  const b = billingRow(db, orgId);
  const profile = db.select().from(schema.orgProfiles).where(eq(schema.orgProfiles.orgId, orgId)).get();
  const paidBySubscription =
    b?.subscriptionId && b.periodStart && b.periodEnd && b.planId && planOf(profile?.plan).id === b.planId && !graceExpired(db, orgId, now);
  if (paidBySubscription) {
    let start = b!.periodStart!;
    let end = b!.periodEnd!;
    // Renewal not received yet: the next period is inferred (one month).
    for (let i = 0; i < 24 && nowIso >= end; i++) {
      start = end;
      end = addMonths(end, 1);
    }
    return { kind: "billing", start, end };
  }
  const monthStart = `${monthOf(now)}-01T00:00:00.000Z`;
  const monthEnd = addMonths(monthStart, 1);
  const paidEnd = graceExpired(db, orgId, now) ? graceUntil(b?.pastDueSince) : b?.lastPaidPeriodEnd;
  if (paidEnd && paidEnd > monthStart && paidEnd <= nowIso) return { kind: "month", start: paidEnd, end: monthEnd, floor: true };
  return { kind: "month", start: monthStart, end: monthEnd };
}

export interface QuotaState {
  plan: string;
  limit: number;
  used: number;
  remaining: number;
  month: string;
  // Quota window (end = subscription renewal, or the 1st of the next month).
  periodStart?: string;
  periodEnd?: string;
  periodKind?: "billing" | "month";
}

// What links free organizations to each other: sender domain, sending account fingerprint.
export interface FreeKeys {
  fromDomain?: string | null;
  accountKey?: string | null;
}

// Non-reversible fingerprint of a sending account (never the key itself).
export function accountKeyOf(provider: string, identifier: string | undefined): string | null {
  if (!identifier) return null;
  return crypto.createHash("sha256").update(`${provider}:${identifier.trim()}`).digest("hex").slice(0, 32);
}

export function domainOf(email: string | null | undefined): string | null {
  const e = String(email ?? "")
    .trim()
    .toLowerCase();
  const i = e.lastIndexOf("@");
  return i > 0 ? e.slice(i + 1) : null;
}

// Free versions of the month used by THIS organization and by any free organization that shares
// its sender domain or its sending account.
function sharedFreeUsed(db: Db, orgId: string, keys: FreeKeys, now: Date): number {
  const month = monthOf(now);
  const clauses = ["org_id = @org"];
  if (FREE_GUARD.shareByFromDomain && keys.fromDomain) clauses.push("(free = 1 AND from_domain = @domain)");
  if (FREE_GUARD.shareByProviderAccount && keys.accountKey) clauses.push("(free = 1 AND account_key = @account)");
  const row = db.$client
    .prepare(`SELECT COUNT(*) AS n FROM version_usage WHERE month = @month AND (${clauses.join(" OR ")})`)
    .get({ month, org: orgId, domain: keys.fromDomain ?? null, account: keys.accountKey ?? null }) as { n: number };
  return row.n;
}

export function quotaState(db: Db, orgId: string, now: Date, keys: FreeKeys = {}): QuotaState & { shared: boolean } {
  const plan = orgPlan(db, orgId, now);
  const w = quotaWindow(db, orgId, now);
  const ownVersions = usedVersions(db, orgId, now, w);
  const versions = plan.free ? Math.max(ownVersions, sharedFreeUsed(db, orgId, keys, now)) : ownVersions;
  const used = versions + usedPerPerson(db, orgId, w);
  return {
    plan: plan.id,
    limit: plan.personalizationsPerMonth,
    used,
    remaining: Math.max(0, plan.personalizationsPerMonth - used),
    month: monthOf(now),
    shared: versions > ownVersions,
    periodStart: w.start,
    periodEnd: w.end,
    periodKind: w.kind,
  };
}

// Demo client workspace (demo_workspaces, npm run demo:client): its simulated sends do not use the quota
// of the real organization that hosts it.
function isDemoClientWorkspace(db: Db, workspaceId: string): boolean {
  return !!db.select({ id: schema.demoWorkspaces.workspaceId }).from(schema.demoWorkspaces).where(eq(schema.demoWorkspaces.workspaceId, workspaceId)).get();
}

// Quota as seen from a workspace (transactional templates): the organization's quota, unlimited in a demo client
// workspace.
export function quotaFor(
  ctx: { db: Db; orgId: string; workspace: { id: string }; deps: { now: () => Date } },
  keys: FreeKeys = {},
): QuotaState & { shared: boolean } {
  const q = quotaState(ctx.db, ctx.orgId, ctx.deps.now(), keys);
  return isDemoClientWorkspace(ctx.db, ctx.workspace.id) ? { ...q, remaining: Number.MAX_SAFE_INTEGER, shared: false } : q;
}

// Versions a send would use: those not already counted for this newsletter.
export function versionsToConsume(db: Db, newsletterId: string, cohortIds: string[]): number {
  // Newsletter of a demo client workspace: nothing is used (nor counted, see recordVersions).
  const nl = db.select({ ws: schema.newsletters.workspaceId }).from(schema.newsletters).where(eq(schema.newsletters.id, newsletterId)).get();
  if (nl && isDemoClientWorkspace(db, nl.ws)) return 0;
  const already = new Set(
    db
      .select({ c: schema.versionUsage.cohortId })
      .from(schema.versionUsage)
      .where(eq(schema.versionUsage.newsletterId, newsletterId))
      .all()
      .map((r) => r.c),
  );
  return cohortIds.filter((c) => !already.has(c)).length;
}

export function recordVersions(db: Db, input: { orgId: string; workspaceId: string; newsletterId: string; cohortIds: string[]; now: Date; keys?: FreeKeys }) {
  if (isDemoClientWorkspace(db, input.workspaceId)) return;
  const month = monthOf(input.now);
  const free = orgPlan(db, input.orgId, input.now).free ? 1 : 0;
  for (const cohortId of input.cohortIds) {
    db.insert(schema.versionUsage)
      .values({
        orgId: input.orgId,
        month,
        workspaceId: input.workspaceId,
        newsletterId: input.newsletterId,
        cohortId,
        createdAt: input.now.toISOString(),
        fromDomain: input.keys?.fromDomain ?? null,
        accountKey: input.keys?.accountKey ?? null,
        free,
      })
      .onConflictDoNothing()
      .run();
  }
}

// Personalizations per calendar month, and per workspace for one month: usage history (Settings > Plan).
export function usageHistory(db: Db, orgId: string, month: string) {
  const all = `SELECT month, workspace_id AS ws, 1 AS n FROM version_usage WHERE org_id = @org
    UNION ALL SELECT substr(created_at, 1, 7), workspace_id, credits FROM personalization_log
    WHERE org_id = @org AND credits > 0 AND workspace_id NOT IN (SELECT workspace_id FROM demo_workspaces)`;
  const byMonth = db.$client.prepare(`SELECT month, SUM(n) AS used FROM (${all}) GROUP BY month`).all({ org: orgId }) as { month: string; used: number }[];
  const perWorkspace = db.$client
    .prepare(`SELECT ws AS workspaceId, SUM(n) AS used FROM (${all}) WHERE month = @month GROUP BY ws`)
    .all({ org: orgId, month }) as { workspaceId: string; used: number }[];
  return { byMonth: new Map(byMonth.map((r) => [r.month, r.used])), perWorkspace };
}

export function setOrgPlan(db: Db, orgId: string, planId: string) {
  if (PLAN_ALIASES[planId]) planId = PLAN_ALIASES[planId];
  if (!PLANS.some((p) => p.id === planId)) throw new Error(`Offre inconnue : ${planId}. Offres : ${PLANS.map((p) => p.id).join(", ")}`);
  const res = db.update(schema.orgProfiles).set({ plan: planId }).where(eq(schema.orgProfiles.orgId, orgId)).run();
  if (res.changes === 0) throw new Error(`Organisation introuvable : ${orgId}`);
}
