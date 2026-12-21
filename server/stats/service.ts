import { HOLDOUT_TEXT, RULE_TEXT } from "../../shared/messages.js";
import { desc, eq, inArray } from "drizzle-orm";
import { platformSpec, STAT_KEYS } from "../../shared/integrations.js";
import { T } from "../db/scope.js";
import { getPlatform } from "../connectors/registry.js";
import type { StatValues } from "../connectors/types.js";
import type { Ctx } from "../context.js";
import { COHORTS, HOLDOUT, STATS_VIEW, TRUNCATE } from "../../shared/config.js";
import { attrLabel } from "../../shared/attributes.js";
import { ensureGraph } from "../graph/service.js";
import { axisSummaryOf } from "../graph/branches.js";
import type { AxisChoice } from "../sending/options.js";
import { cohortOfKey } from "../sending/waves.js";
import { configOf } from "../connections/service.js";
import { parsed } from "../newsletters/service.js";
import { categoryOf } from "../categories/service.js";
import { compare, comparePooled, type Arm, type Comparison } from "../holdout/measure.js";
import { nowIso } from "../lib/time.js";

// Statistics per cohort, read at the provider. A value that the provider does not give
// stays absent (the interface shows "non disponible chez …", not available at the provider), never an invented 0.

// Statuses of a newsletter that went out (or is in progress): "attention" = uncertain sends to check.
const SENT_STATUSES = ["sending", "paused", "awaiting_provider", "attention", "done"];

// Cohorts actually sent: those of the frozen versions (a newsletter without cohorts has the
// "Tous les autres" cohort), with the name given in the newsletter.
function sentCohorts(ctx: Ctx, row: { id: string; cohorts: string }) {
  const named = new Map(parsed(row as any).cohorts.map((c) => [c.id, c]));
  const ids = new Set(
    ctx.scope
      .prepare("SELECT DISTINCT cohort_id FROM sends WHERE workspace_id = @ws AND newsletter_id = @nl")
      .all<{ cohort_id: string }>({ nl: row.id })
      .map((r) => r.cohort_id),
  );
  // A campaign per wave carries the key "version~vague"; the holdout version has its name.
  for (const c of ctx.scope.all(T.campaignSends, eq(T.campaignSends.newsletterId, row.id))) ids.add(cohortOfKey(c.cohortId));
  // In the order of the newsletter's groups, the single version last: the same order at every reading.
  const order = [...named.keys()];
  const rank = (id: string) => (id === HOLDOUT.cohortId ? Infinity : order.indexOf(id) < 0 ? order.length : order.indexOf(id));
  return [...ids]
    .filter((id) => !named.get(id)?.skip)
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
    .map((id) => ({
      id,
      name: id === HOLDOUT.cohortId ? HOLDOUT_TEXT.name : (named.get(id)?.name ?? (id === COHORTS.fallbackId ? RULE_TEXT.fallbackName : id)),
    }));
}

// Statistics of a version = sum of its campaigns (one per wave with local time).
function storedFor(rows: { cohortId: string; data: string }[], cohortId: string): StatValues | undefined {
  const mine = rows.filter((r) => cohortOfKey(r.cohortId) === cohortId);
  if (!mine.length) return undefined;
  const out: Record<string, number> = {};
  for (const r of mine)
    for (const [k, n] of Object.entries(JSON.parse(r.data) as Record<string, unknown>)) if (typeof n === "number") out[k] = (out[k] ?? 0) + n;
  return out as StatValues;
}

function campaignStatusFor(campaigns: { cohortId: string; status: string }[], cohortId: string): string | null {
  const mine = campaigns.filter((c) => cohortOfKey(c.cohortId) === cohortId);
  if (!mine.length) return null;
  return mine.find((c) => c.status !== "sent")?.status ?? "sent";
}

// Statistics drawn from notifications (direct send): a person counts once per type.
function eventValues(ctx: Ctx, newsletterId: string, cohortId: string, sentAt: string | null): StatValues | null {
  const rows = ctx.scope
    .prepare("SELECT type, COUNT(DISTINCT email) AS n FROM send_events WHERE workspace_id = @ws AND newsletter_id = @nl AND cohort_id = @c GROUP BY type")
    .all<{ type: string; n: number }>({ nl: newsletterId, c: cohortId });
  const sent =
    ctx.scope
      .prepare("SELECT COUNT(*) AS n FROM sends WHERE workspace_id = @ws AND newsletter_id = @nl AND cohort_id = @c AND status = 'sent'")
      .get<{ n: number }>({ nl: newsletterId, c: cohortId })?.n ?? 0;
  // No notification received: the number of sends is known (our rows), the rest not yet.
  if (!rows.length) return sent ? { sent } : null;
  const by = Object.fromEntries(rows.map((r) => [r.type, r.n]));
  const unsub =
    ctx.scope
      .prepare(
        "SELECT COUNT(DISTINCT e.email) AS n FROM contact_events e JOIN sends s ON s.workspace_id = e.workspace_id AND s.email = e.email WHERE e.workspace_id = @ws AND s.newsletter_id = @nl AND s.cohort_id = @c AND e.to_status = 'unsubscribed' AND e.at >= @since",
      )
      .get<{ n: number }>({ nl: newsletterId, c: cohortId, since: sentAt ?? "" })?.n ?? 0;
  return {
    sent,
    delivered: by.delivered ?? 0,
    opens: by.opened ?? 0,
    clicks: by.clicked ?? 0,
    unsubscribes: unsub,
    bounces: (by.bounced ?? 0) + (by.softBounce ?? 0),
  };
}

// People unsubscribed from the newsletter's category among a version's recipients, since the send (direct send:
// our page). The "unsubscribes" of the statistics remain those from everything.
function categoryUnsubscribes(ctx: Ctx, newsletterId: string, cohortId: string, categoryId: string, sentAt: string | null): number {
  return (
    ctx.scope
      .prepare(
        "SELECT COUNT(DISTINCT e.email) AS n FROM category_events e JOIN sends s ON s.workspace_id = e.workspace_id AND s.email = e.email WHERE e.workspace_id = @ws AND s.newsletter_id = @nl AND s.cohort_id = @c AND s.status = 'sent' AND e.category_id = @cat AND e.action = 'unsubscribed' AND e.at >= @since",
      )
      .get<{ n: number }>({ nl: newsletterId, c: cohortId, cat: categoryId, since: sentAt ?? "" })?.n ?? 0
  );
}

function totalsOf(ctx: Ctx, r: { id: string; cohorts: string; sentAt: string | null }) {
  const totals: Record<string, number> = {};
  const add = (v: StatValues) => {
    for (const [k, n] of Object.entries(v)) if (typeof n === "number") totals[k] = (totals[k] ?? 0) + n;
  };
  const stored = ctx.scope.all(T.campaignStats, eq(T.campaignStats.newsletterId, r.id));
  for (const c of sentCohorts(ctx, r)) {
    const v = eventValues(ctx, r.id, c.id, r.sentAt) ?? storedFor(stored, c.id);
    if (v) add(v);
  }
  // Without statistics read: at least the number of sends (never a dash when the detail has figures).
  if (totals.sent === undefined) {
    const n =
      ctx.scope
        .prepare("SELECT COUNT(*) AS n FROM sends WHERE workspace_id = @ws AND newsletter_id = @nl AND status IN ('sent', 'delegated')")
        .get<{ n: number }>({ nl: r.id })?.n ?? 0;
    if (n) totals.sent = n;
  }
  return totals;
}

export function listSent(ctx: Ctx) {
  const rows = ctx.scope.all(T.newsletters, inArray(T.newsletters.status, SENT_STATUSES), [desc(T.newsletters.sentAt)]);
  return rows.map((r) => ({ id: r.id, name: r.name, status: r.status, sentAt: r.sentAt, cohortCount: sentCohorts(ctx, r).length, totals: totalsOf(ctx, r) }));
}

// What the statistics page teaches, with only measured figures.
// Per newsletter: each version (recipients, opens, clicks) and the branch (axis of the saved graph, otherwise
// fields of its groups' rules); per branch: clicks of the versions against the holdout version, with the same test
// as the measurement. `attrs`: identifiers of the axes or fields (branch key); `names`: what the screen shows.
interface OverviewVersion {
  id: string;
  name: string;
  holdout: boolean;
  n: number;
  opens: number | null;
  clicks: number | null;
}

export function statsOverview(ctx: Ctx) {
  const rows = ctx.scope.all(T.newsletters, inArray(T.newsletters.status, SENT_STATUSES), [desc(T.newsletters.sentAt)]);
  // The branch of a newsletter: the axis of the saved graph it chose (same name as the "Décliné par" banner),
  // otherwise the fields of its groups' rules.
  const g = rows.length ? ensureGraph(ctx).g : null;
  const axisOf = (id: string): string[] => {
    const raw = ctx.scope.one(T.newsletterOptions, eq(T.newsletterOptions.newsletterId, id))?.axis;
    const ids = raw ? (JSON.parse(raw) as AxisChoice).ids : [];
    return g && ids.length && ids.every((a) => axisSummaryOf(g, a)) ? ids : [];
  };
  const cap = (x: string) => x.charAt(0).toUpperCase() + x.slice(1);
  const items = rows.map((r) => {
    const stored = ctx.scope.all(T.campaignStats, eq(T.campaignStats.newsletterId, r.id));
    const versions: OverviewVersion[] = sentCohorts(ctx, r).map((c) => {
      const v = eventValues(ctx, r.id, c.id, r.sentAt) ?? storedFor(stored, c.id);
      const n = v?.delivered ?? v?.sent ?? 0;
      return { id: c.id, name: c.name, holdout: c.id === HOLDOUT.cohortId, n, opens: v?.opens ?? null, clicks: v?.clicks ?? null };
    });
    const axes = axisOf(r.id);
    const branch = axes.length
      ? axes
      : [
          ...new Set(
            parsed(r)
              .cohorts.filter((c) => !c.isFallback && !c.skip)
              .flatMap((c) => c.rule.groups.flat().map((p) => p.attr)),
          ),
        ].sort();
    const names = axes.length ? axes.map((a) => axisSummaryOf(g!, a)!.name) : branch.map((a) => cap(attrLabel(a)));
    return { id: r.id, name: r.name, status: r.status, sentAt: r.sentAt, branch, names, versions, clicks: clicksVsHoldout(versions) };
  });
  // Per branch: its newsletters decided together, each one against its own single version (comparePooled, the rule
  // of the "what personalization brings" banner). `newsletters`: those measured (single version and clicks).
  const byBranch = new Map<string, { attrs: string[]; names: string[]; strata: Arms[] }>();
  for (const it of items) {
    if (!it.branch.length) continue;
    const key = it.branch.join("+");
    const b = byBranch.get(key) ?? { attrs: it.branch, names: it.names, strata: [] };
    const arms = clickArms(it.versions);
    if (arms) b.strata.push(arms);
    byBranch.set(key, b);
  }
  const branches = orderBranches(
    [...byBranch.values()]
      .filter((b) => b.strata.length)
      .map((b) => {
        const { newsletters, ...clicks } = comparePooled(b.strata);
        return { attrs: b.attrs, names: b.names, newsletters, clicks: clicks as Comparison | null };
      }),
  );
  return { items, branches };
}

// A branch measured on too few newsletters (STATS_VIEW.branchMinNewsletters) comes after the others: its
// gap is still to be confirmed. Within each part, the largest gap first.
export function orderBranches<B extends { newsletters: number; clicks: Comparison | null }>(branches: B[]): B[] {
  const weak = (b: B) => (b.newsletters < STATS_VIEW.branchMinNewsletters ? 1 : 0);
  return [...branches].sort((a, b) => weak(a) - weak(b) || (b.clicks?.gapPoints ?? -Infinity) - (a.clicks?.gapPoints ?? -Infinity));
}

type Arms = { personalized: Arm; holdout: Arm };

// Clicks of a newsletter's versions against its holdout version (null: no holdout version, or clicks not measured).
function clickArms(versions: OverviewVersion[]): Arms | null {
  const p = { n: 0, conversions: 0 };
  const h = { n: 0, conversions: 0 };
  for (const v of versions) {
    if (v.clicks === null) continue;
    const arm = v.holdout ? h : p;
    arm.n += v.n;
    arm.conversions += v.clicks;
  }
  return h.n && p.n ? { personalized: p, holdout: h } : null;
}

function clicksVsHoldout(versions: OverviewVersion[]): Comparison | null {
  const arms = clickArms(versions);
  return arms ? compare(arms.personalized, arms.holdout) : null;
}

export async function newsletterStats(ctx: Ctx, id: string, refresh: boolean) {
  const row = ctx.scope.one(T.newsletters, eq(T.newsletters.id, id));
  if (!row || !SENT_STATUSES.includes(row.status)) return null;
  // Integration removed since the send: the figures already read stay displayed (no more updates).
  const conn = row.platformConnectionId ? ctx.scope.one(T.connections, eq(T.connections.id, row.platformConnectionId)) : undefined;
  const spec = conn ? platformSpec(conn.provider) : undefined;
  const connector = conn ? getPlatform(conn.provider, ctx) : null;
  const campaigns = ctx.scope.all(T.campaignSends, eq(T.campaignSends.newsletterId, id));
  const cohorts = sentCohorts(ctx, row);
  const catRow = categoryOf(ctx.scope, row.categoryId);
  const errors: string[] = [];
  const webhook = spec?.capabilities.delivery.tracking === "webhook";
  if (refresh && conn && connector?.stats && spec && spec.capabilities.stats.length) {
    // One read per version (direct send) or per campaign (one per wave with local time).
    const refs: { key: string; ref: { campaignId?: string; messageIds?: string[] } }[] = [];
    for (const c of cohorts) {
      if (connector.direct) {
        const ids = ctx.scope
          .prepare("SELECT provider_message_id AS mid FROM sends WHERE workspace_id = @ws AND newsletter_id = @nl AND cohort_id = @cohort AND status = 'sent'")
          .all<{ mid: string }>({ nl: id, cohort: c.id })
          .map((r) => r.mid)
          .filter(Boolean);
        if (ids.length) refs.push({ key: c.id, ref: { messageIds: ids } });
      } else {
        for (const camp of campaigns.filter((x) => cohortOfKey(x.cohortId) === c.id))
          if (camp.campaignId && camp.status === "sent") refs.push({ key: camp.cohortId, ref: { campaignId: camp.campaignId } });
      }
    }
    for (const { key, ref } of refs) {
      try {
        const values = await connector.stats(configOf(ctx, conn as any), ctx.deps, ref);
        const data = JSON.stringify(values);
        ctx.scope.upsert(
          T.campaignStats,
          { newsletterId: id, cohortId: key, data, fetchedAt: nowIso() },
          [T.campaignStats.newsletterId, T.campaignStats.cohortId],
          { data, fetchedAt: nowIso() },
        );
      } catch (e) {
        errors.push((e as Error).message.slice(0, TRUNCATE.shortErrorChars));
      }
    }
  }
  const freshRows = ctx.scope.all(T.campaignStats, eq(T.campaignStats.newsletterId, id));
  const recipients = new Map(
    ctx.scope
      .prepare(
        "SELECT cohort_id, COUNT(*) AS n FROM sends WHERE workspace_id = @ws AND newsletter_id = @nl AND status IN ('sent', 'delegated') GROUP BY cohort_id",
      )
      .all<{ cohort_id: string; n: number }>({ nl: id })
      .map((r) => [r.cohort_id, r.n]),
  );
  const uncertain =
    ctx.scope
      .prepare("SELECT COUNT(*) AS n FROM sends WHERE workspace_id = @ws AND newsletter_id = @nl AND status = 'uncertain'")
      .get<{ n: number }>({ nl: id })?.n ?? 0;
  return {
    id,
    name: row.name,
    status: row.status,
    sentAt: row.sentAt,
    provider: conn?.provider ?? null,
    disconnected: !conn,
    example: !!spec?.example,
    // Direct send with notifications: all measurements come from our events.
    available: webhook ? [...STAT_KEYS] : (spec?.capabilities.stats ?? [...STAT_KEYS]),
    keys: STAT_KEYS,
    errors,
    // Category of the newsletter: its unsubscribes are counted separately (direct send).
    category: catRow ? { id: catRow.id, name: catRow.name } : null,
    uncertain: uncertain + campaigns.filter((c) => c.status === "uncertain").length,
    cohorts: cohorts.map((c) => {
      const mine = freshRows.filter((x) => cohortOfKey(x.cohortId) === c.id);
      const events = eventValues(ctx, id, c.id, row.sentAt);
      return {
        cohortId: c.id,
        name: c.name,
        holdout: c.id === HOLDOUT.cohortId,
        recipients: recipients.get(c.id) ?? 0,
        values: events ?? storedFor(mine, c.id) ?? null,
        fetchedAt: events
          ? nowIso()
          : (mine
              .map((x) => x.fetchedAt)
              .sort()
              .pop() ?? null),
        campaignStatus: campaignStatusFor(campaigns, c.id),
        categoryUnsubscribes:
          catRow && (spec?.capabilities.send === "direct" || !!connector?.direct) ? categoryUnsubscribes(ctx, id, c.id, catRow.id, row.sentAt) : null,
      };
    }),
  };
}
