import { withLocale } from "../i18n.js";
import crypto from "node:crypto";
import { asc, desc, eq } from "drizzle-orm";
import { ENRICH, GRAPH, LIMITS, TIME } from "../../shared/config.js";
import { ENRICH_TEXT, GRAPH_TEXT } from "../../shared/messages.js";
import { fieldLabels } from "../audience/labels.js";
import { attrLabel } from "../../shared/attributes.js";
import type { Dictionary } from "../../shared/types.js";
import { BUILDING_SHOWCASES, T } from "../db/scope.js";
import type { Profile } from "../cohorts/engine.js";
import { loadAudience, usesExampleData } from "../audience/service.js";
import { loadExclusions } from "../sending/engine.js";
import { blockedFields, listLevers } from "../intelligence/levers.js";
import { UserError, type Ctx, type Services } from "../context.js";
import { systemContext } from "../accounts/service.js";
import {
  computeTrait,
  firstNameField,
  provenanceText,
  specFields,
  systemTraits,
  UNKNOWN,
  valueRuleText,
  type TraitColumn,
  type TraitDef,
  type TraitEnv,
  type TraitSpec,
} from "./traits.js";
import { axisSummary, findCrossings, findMovements, graphSignature, type AxisSummary, type Crossing, type Movement } from "./graph.js";
import { uuidId } from "../lib/ids.js";
import { nowIso } from "../lib/time.js";

// Graph service: stored traits, computation, cache per workspace, dated snapshots, scheduler.
// Everything goes through ctx.scope: a workspace never reads another workspace's graph.

const hash = (v: unknown) => crypto.createHash("sha1").update(JSON.stringify(v)).digest("hex").slice(0, 20);

type TraitRow = typeof T.graphTraits.$inferSelect;
type RunRow = typeof T.graphRuns.$inferSelect;

export function rowToDef(r: TraitRow): TraitDef {
  return {
    id: r.id,
    key: r.key,
    origin: r.origin as TraitDef["origin"],
    name: r.name,
    description: r.description,
    kind: r.kind,
    spec: JSON.parse(r.spec) as TraitSpec,
    confidence: r.confidence as TraitDef["confidence"],
    enabled: !!r.enabled,
    edited: !!r.edited,
    clientText: r.clientText,
    position: r.position,
  };
}

export function traitRows(ctx: Ctx): TraitRow[] {
  return ctx.scope.all(T.graphTraits, undefined, [asc(T.graphTraits.position), asc(T.graphTraits.createdAt)]);
}

export function getMeta(ctx: Ctx) {
  return ctx.scope.one(T.graphMeta, eq(T.graphMeta.workspaceId, ctx.workspace.id)) ?? null;
}

export function setMeta(ctx: Ctx, set: Partial<typeof T.graphMeta.$inferInsert>) {
  const v = { genderEnabled: GRAPH.gender.enabledByDefault ? 1 : 0, ...getMetaValues(ctx), ...set, updatedAt: nowIso() };
  ctx.scope.upsert(T.graphMeta, v, [T.graphMeta.workspaceId], v);
}

function getMetaValues(ctx: Ctx) {
  const m = getMeta(ctx);
  if (!m) return {};
  const { workspaceId: _w, ...rest } = m;
  return rest;
}

export const genderEnabled = (ctx: Ctx) => !!(getMeta(ctx)?.genderEnabled ?? (GRAPH.gender.enabledByDefault ? 1 : 0));

// ---------- Mechanical traits: kept up to date with the fields ----------

function syncSystemTraits(ctx: Ctx, dict: Dictionary, profiles: Profile[], sourceCount: number) {
  const wanted = systemTraits(dict, profiles, { sourceCount, example: usesExampleData(ctx), labels: fieldLabels(ctx) });
  const existing = traitRows(ctx).filter((r) => r.origin === "system");
  const gender = genderEnabled(ctx);
  const now = nowIso();
  ctx.scope.transaction(() => {
    wanted.forEach((w, i) => {
      const prev = existing.find((r) => r.key === w.key);
      const spec = JSON.stringify(w.spec);
      if (!prev) {
        ctx.scope.insert(T.graphTraits, {
          id: uuidId("tr"),
          key: w.key,
          origin: "system",
          name: w.name,
          description: w.description,
          kind: w.kind,
          method: w.spec.method,
          spec,
          confidence: w.confidence,
          enabled: w.spec.method === "builtin" && w.spec.name === "gender" ? (gender ? 1 : 0) : 1,
          edited: 0,
          clientText: null,
          lang: "fr",
          position: 100 + i,
          createdAt: now,
          updatedAt: now,
        });
      } else if (prev.spec !== spec || (!prev.edited && (prev.name !== w.name || prev.description !== w.description))) {
        // Bounds follow the data; the name and meaning corrected by the client stay.
        ctx.scope.update(
          T.graphTraits,
          { spec, method: w.spec.method, kind: w.kind, ...(prev.edited ? {} : { name: w.name, description: w.description }), updatedAt: now },
          eq(T.graphTraits.id, prev.id),
        );
      }
    });
    for (const r of existing) if (!wanted.some((w) => w.key === r.key)) ctx.scope.delete(T.graphTraits, eq(T.graphTraits.id, r.id));
  });
}

// A mechanical trait on a single field steps aside for an AI or client trait that
// uses this field (not two axes for the same thing).
function supersededMap(defs: TraitDef[]): Map<string, string> {
  const out = new Map<string, string>();
  const rich = defs.filter((d) => d.enabled && d.origin !== "system");
  for (const d of defs) {
    if (d.origin !== "system" || d.spec.method === "builtin") continue;
    const f = specFields(d.spec)[0];
    const by = rich.find((r) => specFields(r.spec).includes(f));
    if (by) out.set(d.key, by.name);
  }
  return out;
}

// ---------- Computation and cache ----------

export interface Computed {
  runStamp: string;
  cacheStamp: string;
  // Language of the computed labels (workspace language).
  language?: string;
  computedAt: string;
  profiles: Profile[];
  emails: string[];
  emailIndex: Map<string, number>;
  dict: Dictionary;
  defs: TraitDef[];
  // Columns of all active traits (table) and graph axes (without the ones that stepped aside).
  allCols: TraitColumn[];
  cols: TraitColumn[];
  summaries: AxisSummary[];
  crossings: Crossing[];
  superseded: Map<string, string>;
  sourceLabels: Map<string, string>;
  sourcesByEmail: Map<string, string[]>;
  signature: string;
  durationMs: number;
}

const cache = new Map<string, Computed>();

export function invalidateGraph(workspaceId: string) {
  cache.delete(workspaceId);
}

function connectionsOk(ctx: Ctx) {
  return ctx.scope.all(T.connections, eq(T.connections.status, "ok"), [asc(T.connections.position)]);
}

// Fingerprint of what makes a new snapshot: synced data, exclusions, definitions, gender turned on.
function stamps(ctx: Ctx) {
  const conns = connectionsOk(ctx).map((c) => [c.id, c.lastSyncAt, c.recordCount]);
  const records = ctx.scope.prepare("SELECT COUNT(*) AS n FROM source_records WHERE workspace_id = @ws").get<{ n: number }>()?.n ?? 0;
  const excl = ctx.scope
    .prepare("SELECT COUNT(*) AS n, MAX(created_at) AS at FROM exclusions WHERE workspace_id = @ws")
    .get<{ n: number; at: string | null }>();
  const traits = traitRows(ctx).map((r) => [r.key, r.updatedAt, r.enabled]);
  const meta = getMeta(ctx);
  const names = ctx.scope.prepare("SELECT COUNT(*) AS n, MAX(at) AS at FROM graph_names WHERE workspace_id = @ws").get<{ n: number; at: string | null }>();
  const overrides = ctx.scope
    .prepare("SELECT COUNT(*) AS n, MAX(at) AS at FROM graph_overrides WHERE workspace_id = @ws")
    .get<{ n: number; at: string | null }>();
  // API and MCP: contacts received through the API (one source of the audience).
  const api = ctx.scope
    .prepare("SELECT COUNT(*) AS n, MAX(updated_at) AS at FROM api_contacts WHERE workspace_id = @ws")
    .get<{ n: number; at: string | null }>();
  // Enrichment: company traits of the contacts (one source of the audience).
  const enrich = ctx.scope
    .prepare("SELECT COUNT(*) AS n, MAX(updated_at) AS at FROM enrich_contacts WHERE workspace_id = @ws")
    .get<{ n: number; at: string | null }>();
  const runStamp = hash({
    conns,
    records,
    excl,
    traits,
    gender: meta?.genderEnabled ?? 0,
    names,
    ...(api?.n ? { api } : {}),
    ...(enrich?.n ? { enrich } : {}),
  });
  return { runStamp, cacheStamp: hash({ runStamp, overrides }) };
}

function sourceMembership(ctx: Ctx) {
  const labels = new Map(connectionsOk(ctx).map((c) => [c.id, c.label]));
  const byEmail = new Map<string, string[]>();
  const rows = ctx.scope.prepare("SELECT connection_id AS c, email FROM source_records WHERE workspace_id = @ws").all<{ c: string; email: string }>();
  for (const r of rows) {
    const l = labels.get(r.c);
    if (!l) continue;
    const list = byEmail.get(r.email);
    if (list) list.push(l);
    else byEmail.set(r.email, [l]);
  }
  return { labels, byEmail };
}

function loadNames(ctx: Ctx) {
  const m = new Map<string, { gender: string; confidence: number }>();
  for (const r of ctx.scope.all(T.graphNames)) m.set(r.nameKey, { gender: r.gender, confidence: r.confidence });
  return m;
}

function loadOverrides(ctx: Ctx) {
  const m = new Map<string, Map<string, string>>();
  for (const r of ctx.scope.all(T.graphOverrides)) {
    if (!m.has(r.email)) m.set(r.email, new Map());
    m.get(r.email)!.set(r.traitKey, r.value);
  }
  return m;
}

// Graph contacts: the audience without the exclusions (unsubscribed included): those we can write to.
function graphProfiles(ctx: Ctx) {
  const data = loadAudience(ctx);
  const excl = loadExclusions(ctx.scope);
  return { data, profiles: data.profiles.filter((p) => !excl.has(p.email)) };
}

// Languages: the graph is workspace data. The labels the code writes (trait values,
// brackets, sentences about crossings) are in the workspace language, whatever the user's language:
// saved rules and corrections cite them as is.
export function computeGraph(ctx: Ctx, force = false): Computed | null {
  return withLocale(ctx.workspace.language, () => computeGraphIn(ctx, force));
}

function computeGraphIn(ctx: Ctx, force: boolean): Computed | null {
  const t0 = performance.now();
  const { data, profiles } = graphProfiles(ctx);
  if (profiles.length === 0) return null;
  const sources = connectionsOk(ctx);
  let st = stamps(ctx);
  const hit = cache.get(ctx.workspace.id);
  if (!force && hit && hit.cacheStamp === st.cacheStamp && hit.language === ctx.workspace.language) return hit;
  syncSystemTraits(ctx, data.dictionary, profiles, sources.length);
  st = stamps(ctx);
  const defs = traitRows(ctx).map(rowToDef);
  const membership = sourceMembership(ctx);
  const env: TraitEnv = { now: ctx.deps.now(), sourcesOf: (e) => membership.byEmail.get(e) ?? [], names: loadNames(ctx), overrides: loadOverrides(ctx) };
  const superseded = supersededMap(defs);
  const allCols = defs.filter((d) => d.enabled).map((d) => computeTrait(d, profiles, env));
  const cols = allCols.filter((c) => !superseded.has(c.def.key));
  const summaries = cols.map(axisSummary);
  const crossings = findCrossings(cols, summaries);
  const emails = profiles.map((p) => p.email);
  const computed: Computed = {
    runStamp: st.runStamp,
    cacheStamp: st.cacheStamp,
    computedAt: nowIso(),
    profiles,
    emails,
    emailIndex: new Map(emails.map((e, i) => [e, i])),
    dict: data.dictionary,
    defs,
    allCols,
    cols,
    summaries,
    crossings,
    superseded,
    sourceLabels: membership.labels,
    sourcesByEmail: membership.byEmail,
    signature: graphSignature(summaries, crossings),
    durationMs: Math.round(performance.now() - t0),
    language: ctx.workspace.language,
  };
  cache.delete(ctx.workspace.id);
  while (cache.size >= LIMITS.audienceCacheEntries) cache.delete(cache.keys().next().value!);
  cache.set(ctx.workspace.id, computed);
  return computed;
}

// ---------- Snapshots ----------

function latestRun(ctx: Ctx): RunRow | undefined {
  return ctx.scope.all(T.graphRuns, undefined, [desc(T.graphRuns.at)])[0];
}

export function runs(ctx: Ctx, limit = 12) {
  return ctx.scope
    .prepare("SELECT id, at, trigger, contacts, movements FROM graph_runs WHERE workspace_id = @ws ORDER BY at DESC LIMIT @limit")
    .all<{ id: string; at: string; trigger: string; contacts: number; movements: string }>({ limit })
    .map((r) => ({ id: r.id, at: r.at, trigger: r.trigger, contacts: r.contacts, movements: (JSON.parse(r.movements) as Movement[]).length }));
}

// Writes a dated snapshot: axes and counts, crossings, movements since the previous snapshot, and the
// traits of each contact (compared with the next snapshot).
function recordRun(ctx: Ctx, g: Computed, trigger: string): RunRow {
  const t0 = performance.now();
  const prevRun = latestRun(ctx);
  const prevHashes: Record<string, string> = prevRun ? Object.fromEntries((JSON.parse(prevRun.axes) as AxisSummary[]).map((a) => [a.key, a.defHash])) : {};
  const previous = new Map<string, Record<string, string>>();
  if (prevRun)
    for (const r of ctx.scope.prepare("SELECT email, traits FROM graph_contact_traits WHERE workspace_id = @ws").all<{ email: string; traits: string }>())
      previous.set(r.email, JSON.parse(r.traits));
  const movements = findMovements(g.emails, g.cols, g.summaries, previous, prevHashes);
  const id = uuidId("run");
  const at = nowIso();
  const row = {
    id,
    at,
    trigger,
    contacts: g.emails.length,
    stamp: g.runStamp,
    axes: JSON.stringify(g.summaries),
    crossings: JSON.stringify(g.crossings),
    movements: JSON.stringify(movements),
    durationMs: 0,
  };
  ctx.scope.transaction(() => {
    ctx.scope.prepare("DELETE FROM graph_contact_traits WHERE workspace_id = @ws").run();
    const ins = ctx.scope.prepare("INSERT INTO graph_contact_traits (workspace_id, email, traits, run_id) VALUES (@ws, @email, @traits, @run)");
    for (let i = 0; i < g.emails.length; i++) {
      const t: Record<string, string> = {};
      for (const c of g.allCols) {
        const code = c.codes[i];
        t[c.def.key] = code === UNKNOWN ? c.unknownLabel : c.labels[code];
      }
      ins.run({ email: g.emails[i], traits: JSON.stringify(t), run: id });
    }
    row.durationMs = Math.round(performance.now() - t0 + g.durationMs);
    ctx.scope.insert(T.graphRuns, row);
    const old = ctx.scope
      .prepare("SELECT id FROM graph_runs WHERE workspace_id = @ws ORDER BY at DESC LIMIT -1 OFFSET @keep")
      .all<{ id: string }>({ keep: GRAPH.maxRuns });
    for (const o of old) ctx.scope.prepare("DELETE FROM graph_runs WHERE workspace_id = @ws AND id = @id").run({ id: o.id });
  });
  return { ...row, workspaceId: ctx.workspace.id };
}

// The up-to-date graph: computed if needed, and a snapshot written if the data or the definitions changed.
export function ensureGraph(ctx: Ctx, opts: { trigger?: string; forceRun?: boolean } = {}) {
  const g = computeGraph(ctx);
  if (!g) return { g: null, run: latestRun(ctx) ?? null };
  let run = latestRun(ctx);
  if (!run || run.stamp !== g.runStamp || opts.forceRun) run = recordRun(ctx, g, opts.trigger ?? (run ? "sync" : "first"));
  return { g, run };
}

export function nextRunAt(run: { at: string } | null | undefined): string | null {
  return run ? new Date(Date.parse(run.at) + GRAPH.refreshDays * TIME.dayMs).toISOString() : null;
}

// ---------- Scheduler: a snapshot on each sync, and at least every week ----------

export function runDueGraphs(s: Services) {
  const now = s.deps.now().getTime();
  const rows = s.db.$client
    .prepare(
      `SELECT w.id AS ws, (SELECT MAX(at) FROM graph_runs r WHERE r.workspace_id = w.id) AS lastAt FROM workspaces w
       WHERE EXISTS (SELECT 1 FROM connections c WHERE c.workspace_id = w.id AND c.status = 'ok') AND w.id NOT IN ${BUILDING_SHOWCASES}`,
    )
    .all() as { ws: string; lastAt: string | null }[];
  let done = 0;
  for (const r of rows) {
    const ctx = systemContext(s, r.ws, "system");
    if (!ctx) continue;
    try {
      const weekly = !!r.lastAt && now - Date.parse(r.lastAt) >= GRAPH.refreshDays * TIME.dayMs;
      const before = latestRun(ctx)?.id;
      const { run } = ensureGraph(ctx, weekly ? { trigger: "weekly", forceRun: true } : {});
      if (run && run.id !== before) {
        done++;
        // Findings already read that became stale (the graph really changed): read again without waiting for the client.
        const ws = r.ws;
        void import("./ai.js")
          .then(async (ai) => {
            const { g } = ensureGraph(ctx);
            if (g && ai.insightsState(ctx, g.signature).status === "stale") await ai.refreshInsights(ctx);
          })
          .catch((e) => console.error(`Graphe ${ws}, constats :`, (e as Error).message));
      }
    } catch (e) {
      console.error("Graphe :", (e as Error).message);
    }
  }
  return done;
}

let timer: NodeJS.Timeout | null = null;
export function startGraphScheduler(s: Services) {
  if (timer) return;
  timer = setInterval(() => {
    try {
      runDueGraphs(s);
    } catch (e) {
      console.error("Graphe :", e);
    }
  }, GRAPH.schedulerPollMs);
  timer.unref?.();
}

// ---------- Levers: a lever is an axis of the graph ----------

export function leverLinks(ctx: Ctx) {
  const levers = listLevers(ctx);
  const blocked = new Set(blockedFields(ctx));
  return {
    levers,
    blocked,
    of(fields: string[]) {
      return levers.filter((l) => l.fields.some((f) => fields.includes(f.name))).map((l) => ({ id: l.id, name: l.name, enabled: l.enabled }));
    },
    isBlocked(fields: string[]) {
      return fields.length > 0 && fields.every((f) => blocked.has(f));
    },
  };
}

// ---------- Reading a contact (record) ----------

function sourcesForContact(ctx: Ctx, email: string) {
  const conns = new Map(ctx.scope.all(T.connections).map((c) => [c.id, c]));
  // Enrichment: its fields come from the "Enrichment" source.
  const enriched = ctx.scope.prepare("SELECT attrs FROM enrich_contacts WHERE workspace_id = @ws AND email = @email").get<{ attrs: string }>({ email });
  const extra = enriched
    ? [{ label: ENRICH_TEXT.sourceLabel, provider: ENRICH.sourceId as string | null, attrs: JSON.parse(enriched.attrs) as Record<string, unknown> }]
    : [];
  return [
    ...ctx.scope
      .prepare("SELECT connection_id AS c, attrs FROM source_records WHERE workspace_id = @ws AND email = @email")
      .all<{ c: string; attrs: string }>({ email })
      .map((r) => ({ label: conns.get(r.c)?.label ?? r.c, provider: conns.get(r.c)?.provider ?? null, attrs: JSON.parse(r.attrs) as Record<string, unknown> })),
    ...extra,
  ];
}

export function contactCard(ctx: Ctx, email: string) {
  const { g, run } = ensureGraph(ctx);
  const e = String(email ?? "")
    .trim()
    .toLowerCase();
  const i = g?.emailIndex.get(e);
  if (!g || i === undefined) throw new UserError(GRAPH_TEXT.errors.contactNotFound, 404);
  const p = g.profiles[i];
  const records = sourcesForContact(ctx, e);
  const fieldSources = (f: string) => records.filter((r) => r.attrs[f] !== undefined && r.attrs[f] !== null && r.attrs[f] !== "").map((r) => r.label);
  const overrides = ctx.scope.all(T.graphOverrides, eq(T.graphOverrides.email, e));
  const dictByName = new Map(g.dict.entries.map((d) => [d.name, d]));
  const traits = g.allCols.map((c) => {
    const code = c.codes[i];
    const known = code !== UNKNOWN;
    const o = overrides.find((x) => x.traitKey === c.def.key);
    const isGender = c.def.spec.method === "builtin" && c.def.spec.name === "gender";
    return {
      key: c.def.key,
      axisId: `t:${c.def.key}`,
      name: c.def.name,
      origin: c.def.origin,
      method: c.def.spec.method,
      kind: c.def.kind,
      value: known ? c.labels[code] : c.unknownLabel,
      valueIndex: known ? code : null,
      inGraph: !g.superseded.has(c.def.key),
      fields: c.fields.map((f) => ({ name: f, label: attrLabel(f), value: p.attrs[f] ?? null, sources: fieldSources(f) })),
      provenance: provenanceText(c.def, known ? (c.rules[code] ?? null) : null),
      ruleText: known ? valueRuleText(c.rules[code] ?? null) : "",
      confidence: c.confidence ? Math.round(c.confidence[i] * 100) / 100 : c.def.confidence,
      deduced: c.def.origin !== "system" || c.def.spec.method !== "value",
      override: o ? { value: o.value, by: o.byName, at: o.at } : null,
      editable: isGender,
      options: isGender ? c.labels : [],
    };
  });
  const raw = Object.entries(p.attrs).map(([k, v]) => ({
    name: k,
    label: attrLabel(k),
    value: v,
    pii: dictByName.get(k)?.pii ?? false,
    sources: fieldSources(k),
  }));
  // The tool of each source (logo in the contact record), next to its name.
  return {
    email: e,
    index: i,
    updatedAt: run?.at ?? g.computedAt,
    sources: records.map((r) => r.label),
    sourceProviders: records.map((r) => ({ label: r.label, provider: r.provider })),
    traits,
    raw,
  };
}

export function firstNameAvailable(g: Computed | null) {
  return !!g && !!firstNameField(g.dict);
}
