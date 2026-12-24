import { asc, eq } from "drizzle-orm";
import { GRAPH } from "../../shared/config.js";
import { T } from "../db/scope.js";
import type { Ctx } from "../context.js";
import { loadAudience } from "../audience/service.js";
import { autoReadInsights, insightsState, isRunning, traitsAiStatus } from "./ai.js";
import { rankingNow } from "./branches.js";
import { ensureGraph, firstNameAvailable, genderEnabled, leverLinks, nextRunAt, rowToDef, runs, traitRows } from "./service.js";
import { specProblems } from "./traits.js";
import { rankMovements, type Movement, type Crossing } from "./graph.js";

// What the contact graph screen shows: the state of the graph of a workspace, and how far the data has arrived.
// Read by the routes and by the API (graph operations).

// Data families one more source would bring (a poor source: only addresses and a language).
const SOURCE_FAMILIES = ["offer", "payment", "purchases", "usage", "role", "place"] as const;

// Full graph state for the Contacts page.
export function graphState(ctx: Ctx) {
  const conns = ctx.scope.all(T.connections, undefined, [asc(T.connections.position)]);
  const syncing = conns.some((c) => c.status === "new");
  const { g, run } = ensureGraph(ctx);
  const audience = loadAudience(ctx);
  const base = {
    contacts: g?.emails.length ?? 0,
    audience: audience.profiles.length,
    syncing,
    sources: conns.map((c) => ({
      id: c.id,
      kind: c.kind,
      provider: c.provider,
      label: c.label,
      status: c.status,
      records: c.recordCount,
      lastSyncAt: c.lastSyncAt,
    })),
    traitsAi: traitsAiStatus(ctx),
    gender: { enabled: genderEnabled(ctx), available: firstNameAvailable(g), running: isRunning(ctx.workspace.id, "gender") },
    maxPoints: GRAPH.maxPoints,
    maxPointsMobile: GRAPH.maxPointsMobile,
    refreshDays: GRAPH.refreshDays,
  };
  if (!g || !run)
    return {
      ...base,
      status: conns.length === 0 ? ("none" as const) : ("empty" as const),
      run: null,
      nextRunAt: null,
      axes: [],
      crossings: [],
      movements: [],
      traits: [],
      insights: insightsState(ctx, null),
      runs: [],
      missing: [],
    };
  // The AI speaks first: findings never read are read now in the background (the state says "in progress").
  autoReadInsights(ctx);
  const links = leverLinks(ctx);
  const axes = g.summaries.map((s) => ({ ...s, levers: links.of(s.fields), blocked: links.isBlocked(s.fields) }));
  const traits = traitRows(ctx).map((r) => {
    const d = rowToDef(r);
    return {
      id: d.id,
      key: d.key,
      axisId: `t:${d.key}`,
      origin: d.origin,
      name: d.name,
      description: d.description,
      kind: d.kind,
      method: d.spec.method,
      confidence: d.confidence,
      enabled: d.enabled,
      edited: d.edited,
      clientText: d.clientText,
      supersededBy: g.superseded.get(d.key) ?? null,
      inGraph: d.enabled && !g.superseded.has(d.key),
      available: specProblems(d.spec, g.dict).length === 0,
    };
  });
  const present = new Set(g.summaries.filter((s) => s.quality.flags.length === 0).map((s) => s.kind));
  return {
    ...base,
    status: "ok" as const,
    run: { id: run.id, at: run.at, trigger: run.trigger, durationMs: run.durationMs },
    nextRunAt: nextRunAt(run),
    axes,
    crossings: g.crossings as Crossing[],
    movements: rankMovements(JSON.parse(run.movements) as Movement[], g.cols, g.summaries),
    traits,
    insights: insightsState(ctx, g.signature),
    runs: runs(ctx),
    // Families missing from the graph: what one more source would bring.
    missing: SOURCE_FAMILIES.filter((k) => !present.has(k)),
  };
}

// Landing screen of the home page: what the AI understood about the contacts (contacts read, sources, findings, most
// promising branches). Branches cited by the findings come before the rule-based ranking.
export function arrivalState(ctx: Ctx) {
  const { g } = ensureGraph(ctx);
  const sources = ctx.scope.all(T.connections).filter((c) => c.status === "ok").length;
  const seen = !!ctx.scope.one(T.workspaceOnboarding, eq(T.workspaceOnboarding.workspaceId, ctx.workspace.id))?.arrivalSeenAt;
  if (!g) return { contacts: 0, sources, seen, insights: insightsState(ctx, null), branches: [] };
  autoReadInsights(ctx);
  const insights = insightsState(ctx, g.signature);
  const cited = insights.items.map((it) => it.axis);
  const recommended = (rankingNow(ctx, "")?.ranking.recommended ?? []).filter((o) => o.axes.length === 1);
  const rank = (axis: string) => (cited.includes(axis) ? cited.indexOf(axis) : cited.length + recommended.findIndex((o) => o.axes[0] === axis));
  const branches = [...recommended]
    .sort((a, b) => rank(a.axes[0]) - rank(b.axes[0]))
    .slice(0, GRAPH.arrival.branches)
    .map((o) => ({
      axis: o.axes[0],
      name: o.name,
      reason: o.reason,
      coverage: o.coverage,
      groups: o.groups.slice(0, GRAPH.arrival.groups).map((x) => ({ name: x.name, count: x.count, share: x.share })),
    }));
  return { contacts: g.emails.length, sources, seen, insights, branches };
}
