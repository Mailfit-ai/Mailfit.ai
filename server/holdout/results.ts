import { HOLDOUT_TEXT, RULE_TEXT } from "../../shared/messages.js";
import { currentLocale } from "../i18n.js";
import { desc, eq, inArray } from "drizzle-orm";
import { ACTIVITY_ATTRIBUTES, COHORTS, HOLDOUT, type HoldoutOutcome, TIME } from "../../shared/config.js";
import { platformSpec } from "../../shared/integrations.js";
import type { Attributes } from "../../shared/types.js";
import { T } from "../db/scope.js";
import type { Ctx } from "../context.js";
import { loadAudience } from "../audience/service.js";
import { sourceEventsFor } from "../connections/service.js";
import { parsed } from "../newsletters/service.js";
import { proposeMemory } from "../intelligence/memory.js";
import { cohortOfKey } from "../sending/waves.js";
import { compare, comparePooled, type Comparison } from "./measure.js";

// Measuring the single version: the extra the versions brought in, based on what happens next in the
// sources (Stripe payment excluding renewals, return to the product as seen by PostHog) and, when the provider
// gives them, on clicks. The measurement window starts at each person's send time.

interface OutcomeResult {
  outcome: HoldoutOutcome;
  available: boolean;
  // Why the measurement is missing (source absent, provider without clicks).
  missing: "noPayments" | "noActivity" | "noClicks" | "windowOpen" | null;
  comparison: Comparison | null;
}

export interface HoldoutReport {
  newsletterId: string;
  name: string;
  sentAt: string | null;
  hasHoldout: boolean;
  windowDays: number;
  windowEndsAt: string | null;
  final: boolean;
  primary: OutcomeResult | null;
  outcomes: OutcomeResult[];
  perVersion: { cohortId: string; name: string; n: number; conversions: number; rate: number }[];
}

function dates(v: unknown): number[] {
  if (typeof v !== "string" || !v) return [];
  return v
    .split(",")
    .map((x) => Date.parse(x.trim()))
    .filter((t) => Number.isFinite(t));
}

export function paidWithin(attrs: Attributes, from: number, windowDays: number): boolean {
  return dates(attrs[ACTIVITY_ATTRIBUTES.payments]).some((t) => t >= from && t <= from + windowDays * TIME.dayMs);
}

// Real data: dated payments from Stripe (source_events table, renewals excluded).
export function paidEventWithin(times: number[] | undefined, from: number, windowDays: number): boolean {
  return !!times?.some((t) => t >= from && t <= from + windowDays * TIME.dayMs);
}

// Real data: PostHog only gives the last visit. It counts as a return if it falls inside
// the window (the measurement is frozen at the end of the window, so the last visit cannot go past it).
export function seenWithin(attrs: Attributes, from: number, windowDays: number): boolean {
  const t = Date.parse(String(attrs[ACTIVITY_ATTRIBUTES.lastSeen] ?? ""));
  return Number.isFinite(t) && t >= from && t <= from + windowDays * TIME.dayMs;
}

// Return: active in the window after the send, without having come in the `dormantDays` days before.
export function returnedWithin(attrs: Attributes, from: number, windowDays: number): boolean {
  const days = dates(attrs[ACTIVITY_ATTRIBUTES.activeDays]);
  const dayStart = Math.floor(from / TIME.dayMs) * TIME.dayMs;
  const before = days.some((t) => t < dayStart && t >= dayStart - HOLDOUT.dormantDays * TIME.dayMs);
  const after = days.some((t) => t >= dayStart && t <= from + windowDays * TIME.dayMs);
  return !before && after;
}

// Return to the product is measured with activity days, or with the last visit alone once the
// window is closed (before that, an ordinary visit today would count as a return).
export function returnMeasurable(input: { hasActivity: boolean; activeDays: boolean; final: boolean }): boolean {
  return input.hasActivity && (input.activeDays || input.final);
}

interface Row {
  email: string;
  cohortId: string;
  holdout: boolean;
  at: number;
}

export function holdoutReport(ctx: Ctx, newsletterId: string): HoldoutReport | null {
  const nl = ctx.scope.one(T.newsletters, eq(T.newsletters.id, newsletterId));
  if (!nl) return null;
  const opts = ctx.scope.one(T.newsletterOptions, eq(T.newsletterOptions.newsletterId, newsletterId));
  const windowDays = opts?.windowDays ?? HOLDOUT.windowDays;
  const rows: Row[] = ctx.scope
    .prepare(
      "SELECT s.email, s.cohort_id, s.status, p.due_at, p.holdout FROM sends s LEFT JOIN send_plan p ON p.newsletter_id = s.newsletter_id AND p.email = s.email WHERE s.workspace_id = @ws AND s.newsletter_id = @nl AND s.status IN ('sent', 'delegated')",
    )
    .all<{ email: string; cohort_id: string; status: string; due_at: string | null; holdout: number | null }>({ nl: newsletterId })
    .map((r) => ({
      email: r.email,
      cohortId: r.cohort_id,
      holdout: r.cohort_id === HOLDOUT.cohortId,
      at: Date.parse(r.due_at ?? nl.sentAt ?? "") || Date.parse(nl.sentAt ?? "") || 0,
    }));
  const hasHoldout = rows.some((r) => r.holdout);
  const last = rows.reduce((a, r) => Math.max(a, r.at), 0);
  const windowEndsAt = last ? new Date(last + windowDays * TIME.dayMs).toISOString() : null;
  const final = !!windowEndsAt && ctx.deps.now().toISOString() >= windowEndsAt;
  const base: HoldoutReport = {
    newsletterId,
    name: nl.name,
    sentAt: nl.sentAt,
    hasHoldout,
    windowDays,
    windowEndsAt,
    final,
    primary: null,
    outcomes: [],
    perVersion: [],
  };
  if (!hasHoldout) return base;

  const profiles = loadAudience(ctx).profiles;
  const attrs = new Map(profiles.map((p) => [p.email, p.attrs]));
  const anyHas = (name: string) => profiles.some((p) => p.attrs[name] !== undefined && p.attrs[name] !== null && p.attrs[name] !== "");
  // Payments: field of the sample data, or dated events read from Stripe.
  const paidEvents = new Map<string, number[]>();
  for (const e of sourceEventsFor(ctx, { type: "payment", since: new Date(earliestAt(rows)).toISOString() })) {
    paidEvents.set(e.email, [...(paidEvents.get(e.email) ?? []), Date.parse(e.at)]);
  }
  const hasPaymentSource =
    ctx.scope.prepare("SELECT 1 FROM connections WHERE workspace_id = @ws AND provider = 'stripe' AND status = 'ok' LIMIT 1").get() !== undefined;
  const hasPayments = anyHas(ACTIVITY_ATTRIBUTES.payments) || hasPaymentSource || paidEvents.size > 0;
  // Returns: activity days (sample) or last visit read from PostHog.
  const hasActivity = anyHas(ACTIVITY_ATTRIBUTES.activeDays) || anyHas(ACTIVITY_ATTRIBUTES.lastSeen);
  const conv = {
    payment: (r: Row) => paidWithin(attrs.get(r.email) ?? {}, r.at, windowDays) || paidEventWithin(paidEvents.get(r.email), r.at, windowDays),
    return: (r: Row) => {
      const a = attrs.get(r.email) ?? {};
      return a[ACTIVITY_ATTRIBUTES.activeDays] ? returnedWithin(a, r.at, windowDays) : seenWithin(a, r.at, windowDays);
    },
  };
  const arms = (fn: (r: Row) => boolean) => {
    const p = { n: 0, conversions: 0 };
    const h = { n: 0, conversions: 0 };
    for (const r of rows) {
      const arm = r.holdout ? h : p;
      arm.n++;
      if (fn(r)) arm.conversions++;
    }
    return compare(p, h);
  };
  const outcomes: OutcomeResult[] = [];
  // Without activity days, only the last visit is known (PostHog). As long as
  // the measurement window is not closed, any ordinary visit today would fall into it and count as a
  // "return". So the return is not shown before the end of the window, and the result says so.
  const returnReady = returnMeasurable({ hasActivity, activeDays: anyHas(ACTIVITY_ATTRIBUTES.activeDays), final });
  const conversionFn = (r: Row) => (hasPayments && conv.payment(r)) || (returnReady && conv.return(r));
  outcomes.push(
    hasPayments || returnReady
      ? { outcome: "conversion", available: true, missing: null, comparison: arms(conversionFn) }
      : { outcome: "conversion", available: false, missing: hasActivity ? "windowOpen" : "noActivity", comparison: null },
  );
  outcomes.push(
    hasPayments
      ? { outcome: "payment", available: true, missing: null, comparison: arms(conv.payment) }
      : { outcome: "payment", available: false, missing: "noPayments", comparison: null },
  );
  outcomes.push(
    returnReady
      ? { outcome: "return", available: true, missing: null, comparison: arms(conv.return) }
      : { outcome: "return", available: false, missing: hasActivity ? "windowOpen" : "noActivity", comparison: null },
  );
  outcomes.push(clicksOutcome(ctx, newsletterId, nl.platformConnectionId, rows));

  const names = new Map(parsed(nl).cohorts.map((c) => [c.id, c.name]));
  const by = new Map<string, { n: number; conversions: number }>();
  for (const r of rows) {
    const v = by.get(r.cohortId) ?? { n: 0, conversions: 0 };
    v.n++;
    if (conversionFn(r)) v.conversions++;
    by.set(r.cohortId, v);
  }
  base.perVersion = [...by.entries()].map(([cohortId, v]) => ({
    cohortId,
    name: cohortId === HOLDOUT.cohortId ? HOLDOUT_TEXT.name : (names.get(cohortId) ?? (cohortId === COHORTS.fallbackId ? RULE_TEXT.fallbackName : cohortId)),
    n: v.n,
    conversions: v.conversions,
    rate: v.n ? v.conversions / v.n : 0,
  }));
  base.outcomes = outcomes;
  base.primary = outcomes.find((o) => o.outcome === HOLDOUT.primaryOutcome && o.available) ?? outcomes.find((o) => o.available) ?? null;
  return base;
}

// Clicks: per person (direct send, notifications), otherwise per campaign (provider statistics).
function clicksOutcome(ctx: Ctx, newsletterId: string, connectionId: string | null, rows: Row[]): OutcomeResult {
  const conn = connectionId ? ctx.scope.one(T.connections, eq(T.connections.id, connectionId)) : undefined;
  const spec = conn ? platformSpec(conn.provider) : undefined;
  const webhook = spec?.capabilities.delivery.tracking === "webhook";
  if (webhook) {
    const clicked = new Set(
      ctx.scope
        .prepare("SELECT DISTINCT email FROM send_events WHERE workspace_id = @ws AND newsletter_id = @nl AND type = 'clicked'")
        .all<{ email: string }>({ nl: newsletterId })
        .map((r) => r.email),
    );
    const p = { n: 0, conversions: 0 };
    const h = { n: 0, conversions: 0 };
    for (const r of rows) {
      const arm = r.holdout ? h : p;
      arm.n++;
      if (clicked.has(r.email)) arm.conversions++;
    }
    return { outcome: "clicks", available: true, missing: null, comparison: compare(p, h) };
  }
  if (!spec?.capabilities.stats.includes("clicks")) return { outcome: "clicks", available: false, missing: "noClicks", comparison: null };
  const stats = ctx.scope.all(T.campaignStats, eq(T.campaignStats.newsletterId, newsletterId));
  if (!stats.length) return { outcome: "clicks", available: false, missing: "noClicks", comparison: null };
  const p = { n: 0, conversions: 0 };
  const h = { n: 0, conversions: 0 };
  for (const s of stats) {
    const v = JSON.parse(s.data) as { sent?: number; clicks?: number };
    const arm = cohortOfKey(s.cohortId) === HOLDOUT.cohortId ? h : p;
    arm.n += v.sent ?? 0;
    arm.conversions += v.clicks ?? 0;
  }
  return { outcome: "clicks", available: true, missing: null, comparison: compare(p, h) };
}

// Result frozen once the window is closed, and a finding offered once to the account's memory (the client approves it).
export function measuredReport(ctx: Ctx, newsletterId: string): HoldoutReport | null {
  const stored = ctx.scope.one(T.holdoutResults, eq(T.holdoutResults.newsletterId, newsletterId));
  if (stored?.final) return JSON.parse(stored.data) as HoldoutReport;
  const report = holdoutReport(ctx, newsletterId);
  if (!report || !report.hasHoldout) return report;
  const data = JSON.stringify(report);
  const now = new Date().toISOString();
  ctx.scope.upsert(T.holdoutResults, { newsletterId, data, final: report.final ? 1 : 0, memoryProposed: 0, computedAt: now }, [T.holdoutResults.newsletterId], {
    data,
    final: report.final ? 1 : 0,
    computedAt: now,
  });
  if (report.final) proposeFinding(ctx, report);
  return report;
}

const pct = (r: number) => new Intl.NumberFormat(currentLocale(), { style: "percent", maximumFractionDigits: 1 }).format(r);

// End-of-measurement finding, in the language of the request (HOLDOUT_TEXT).
function findingText(r: HoldoutReport): string | null {
  const c = r.primary?.comparison;
  if (!c || c.verdict === "insufficient") return null;
  const H = HOLDOUT_TEXT;
  const fill = (tpl: string, v: Record<string, string | number>) => tpl.replace(/\{(\w+)\}/g, (_, k) => (k in v ? String(v[k]) : `{${k}}`));
  const date = r.sentAt ? new Date(r.sentAt).toLocaleDateString(currentLocale(), { day: "numeric", month: "long", year: "numeric" }) : "";
  const what = H.outcomes[r.primary!.outcome] ?? H.outcomes.click;
  const head = fill(date ? H.headWithDate : H.head, { name: r.name, date, days: r.windowDays, what });
  const vars = { head, personalized: pct(c.personalized.rate), holdout: pct(c.holdout.rate), ratio: c.ratio ? c.ratio.toLocaleString(currentLocale()) : "" };
  if (c.verdict === "better") return fill(c.ratio ? H.betterRatio : H.better, vars);
  if (c.verdict === "worse") return fill(H.worse, vars);
  return fill(H.same, vars);
}

function proposeFinding(ctx: Ctx, r: HoldoutReport) {
  const row = ctx.scope.one(T.holdoutResults, eq(T.holdoutResults.newsletterId, r.newsletterId));
  if (!row || row.memoryProposed) return;
  const text = findingText(r);
  if (text) {
    try {
      proposeMemory(ctx, [{ kind: "fact", text }], { newsletterId: r.newsletterId, newsletterName: r.name });
    } catch {
      // Memory full: the finding stays visible in the statistics.
    }
  }
  ctx.scope.update(T.holdoutResults, { memoryProposed: 1 }, eq(T.holdoutResults.newsletterId, r.newsletterId));
}

// What the personalization brings over the last measured newsletters (HOLDOUT.cumulativeLast): for each measure,
// the newsletters where it is measured, decided together (comparePooled, same rule as one newsletter). `primary`:
// the measure that counts (HOLDOUT.primaryOutcome when measured); `clicks`: the measure of the statistics curve.
interface PooledOutcome {
  outcome: HoldoutOutcome;
  comparison: ReturnType<typeof comparePooled>;
}

export function cumulativeReport(ctx: Ctx) {
  const sent = ctx.scope.all(T.newsletters, inArray(T.newsletters.status, ["sending", "paused", "awaiting_provider", "attention", "done"]), [
    desc(T.newsletters.sentAt),
  ]);
  const reports: HoldoutReport[] = [];
  for (const n of sent) {
    const has = ctx.scope
      .prepare("SELECT 1 AS x FROM sends WHERE workspace_id = @ws AND newsletter_id = @nl AND cohort_id = @h LIMIT 1")
      .get({ nl: n.id, h: HOLDOUT.cohortId });
    if (!has) continue;
    const r = measuredReport(ctx, n.id);
    if (r?.final && r.primary?.comparison) reports.push(r);
    if (reports.length >= HOLDOUT.cumulativeLast) break;
  }
  const pooled: PooledOutcome[] = HOLDOUT.outcomes.flatMap((outcome) => {
    const strata = reports.flatMap((r) => {
      const c = r.outcomes.find((o) => o.outcome === outcome && o.available)?.comparison;
      return c ? [{ personalized: c.personalized, holdout: c.holdout }] : [];
    });
    return strata.length ? [{ outcome, comparison: comparePooled(strata) }] : [];
  });
  const primary = pooled.find((p) => p.outcome === HOLDOUT.primaryOutcome) ?? pooled[0] ?? null;
  return {
    measured: reports.length,
    primary,
    clicks: pooled.find((p) => p.outcome === "clicks") ?? null,
    items: reports.map((r) => ({
      newsletterId: r.newsletterId,
      name: r.name,
      sentAt: r.sentAt,
      outcome: r.primary!.outcome,
      comparison: r.primary!.comparison,
    })),
  };
}

// Oldest send: a loop rather than Math.min(...) (beyond about 120,000 sends, spreading the
// values overflows the stack and computing the results used to fail).
export function earliestAt(rows: { at: number }[]): number {
  let min = Infinity;
  for (const r of rows) if (r.at < min) min = r.at;
  return min;
}
