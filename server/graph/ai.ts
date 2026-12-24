import { DICTIONARY, TRUNCATE } from "../../shared/config.js";
import { requestLocaleOrNull, withLocale } from "../i18n.js";
import { and, eq } from "drizzle-orm";
import { GRAPH, WRITING } from "../../shared/config.js";
import { GRAPH_TEXT } from "../../shared/messages.js";
import { T } from "../db/scope.js";
import { loadPrompt } from "../ai/provider.js";
import { run } from "../ai/tasks.js";
import { AiBudgetError } from "../ai/budget.js";
import { aiLogger } from "../ai/log.js";
import { loadAudience } from "../audience/service.js";
import { dataFingerprint, inventoryForAi } from "../intelligence/levers.js";
import { uiLanguage, uiLanguageVars } from "../intelligence/lang.js";
import { requirePermission } from "../accounts/service.js";
import { UserError, type Ctx } from "../context.js";
import { slugify } from "../cohorts/engine.js";
import { firstNameField, nameKey, specProblems, type TraitSpec } from "./traits.js";
import { computeGraph, ensureGraph, getMeta, invalidateGraph, setMeta, traitRows } from "./service.js";
import { GenderSchema, InsightsSchema, TraitFromTextSchema, TraitsProposalSchema, type AiTrait } from "./schemas.js";
import { rankMovements, type AxisSummary, type Movement } from "./graph.js";
import { clipData } from "../ai/untrusted.js";
import { uuidId } from "../lib/ids.js";
import { nowIso, isoDate } from "../lib/time.js";

// What the AI brings to the graph, always from aggregates:
// - inferred traits, proposed from the field inventory (rules run by the code, stored);
// - a trait described by the client in free text;
// - "what your data says": findings on the summarized graph;
// - inferred gender, from the list of distinct first names only (off by default).

// Error recorded when the monthly cap on AI calls prevents reading the findings.
const INSIGHTS_CAP = "aiMonthlyCap";
const newId = () => uuidId("tr");
const strip = (s: string, max: number) =>
  s
    .replace(/\s*[\u2014\u2013]\s*/g, ", ")
    .trim()
    .slice(0, max);
const hasForbidden = (v: unknown) => WRITING.forbiddenChars.some((c) => JSON.stringify(v).includes(c));

const running = new Map<string, Promise<unknown>>();
async function once<R>(key: string, job: () => Promise<R>): Promise<R | undefined> {
  const pending = running.get(key);
  if (pending) {
    await pending.catch(() => undefined);
    return undefined;
  }
  const p = job();
  running.set(key, p);
  try {
    return await p;
  } finally {
    running.delete(key);
  }
}
// Automatic reading in progress (traits then findings): counted as a reading of the findings.
const pendingAuto = new Map<string, Promise<unknown>>();
export const isRunning = (ws: string, what: string) => running.has(`${ws}:${what}`) || (what === "insights" && pendingAuto.has(ws));

// ---------- Traits proposed by the AI ----------

function aiTraitToSpec(t: AiTrait): TraitSpec | null {
  const labels = t.labels.map((l) => strip(l, GRAPH.traits.labelChars));
  switch (t.method) {
    case "value":
      return t.field ? { method: "value", field: t.field } : null;
    case "numberBuckets":
      return t.field ? { method: "numberBuckets", field: t.field, bounds: t.bounds, labels } : null;
    case "dateBuckets":
      return t.field ? { method: "dateBuckets", field: t.field, days: t.bounds, labels, recency: t.kind === "usage" || t.kind === "engagement" } : null;
    case "rules":
      return {
        method: "rules",
        rules: t.rules.slice(0, GRAPH.traits.maxRules).map((r) => ({ label: strip(r.label, GRAPH.traits.labelChars), groups: r.groups })),
        multi: t.multi,
        otherLabel: t.otherLabel ? strip(t.otherLabel, GRAPH.traits.labelChars) : null,
      };
  }
}

function traitProblems(t: AiTrait, ctx: Ctx): string[] {
  const dict = loadAudience(ctx).dictionary;
  const spec = aiTraitToSpec(t);
  if (!spec) return [`${t.key} : champ manquant`];
  return specProblems(spec, dict).map((p) => `${t.key} : ${p}`);
}

function systemSummary(ctx: Ctx) {
  return traitRows(ctx)
    .filter((r) => r.origin === "system")
    .map((r) => ({ nom: r.name, methode: r.method, champs: JSON.parse(r.spec).field ?? JSON.parse(r.spec).name }));
}

function okSources(ctx: Ctx) {
  return ctx.scope.all(T.connections, eq(T.connections.status, "ok")).map((c) => ({ label: c.label, provider: c.provider }));
}

export function traitsAiStatus(ctx: Ctx) {
  const meta = getMeta(ctx);
  const contacts = loadAudience(ctx).profiles.length;
  const fp = contacts ? dataFingerprint(ctx) : "";
  const status = isRunning(ctx.workspace.id, "traits")
    ? "running"
    : contacts === 0
      ? "empty"
      : !meta?.traitsStatus
        ? "none"
        : meta.traitsFingerprint !== fp
          ? "stale"
          : meta.traitsStatus === "error"
            ? "error"
            : "ok";
  return { status, generatedAt: meta?.traitsGeneratedAt ?? null, error: meta?.traitsStatus === "error" ? meta.traitsError : null };
}

function storeAiTraits(ctx: Ctx, traits: AiTrait[]) {
  const existing = traitRows(ctx).filter((r) => r.origin === "ai");
  const now = nowIso();
  const seen = new Set<string>();
  ctx.scope.transaction(() => {
    traits.forEach((t, i) => {
      const spec = aiTraitToSpec(t)!;
      let key = `ia-${slugify(t.key || t.name) || "caracteristique"}`;
      for (let n = 2; seen.has(key); n++) key = `ia-${slugify(t.key)}-${n}`;
      seen.add(key);
      const prev = existing.find((r) => r.key === key);
      const values = { kind: t.kind, method: spec.method, spec: JSON.stringify(spec), confidence: t.confidence, position: 10 + i, updatedAt: now };
      const name = strip(t.name, GRAPH.traits.nameChars);
      const description = strip(t.description, GRAPH.traits.descriptionChars);
      if (prev) ctx.scope.update(T.graphTraits, { ...values, ...(prev.edited ? {} : { name, description }) }, eq(T.graphTraits.id, prev.id));
      else
        ctx.scope.insert(T.graphTraits, {
          id: newId(),
          key,
          origin: "ai",
          name,
          description,
          enabled: 1,
          edited: 0,
          clientText: null,
          lang: uiLanguage(ctx),
          createdAt: now,
          ...values,
        });
    });
    // An old proposal that does not come back disappears, unless the client corrected it or turned it off.
    for (const r of existing) if (!seen.has(r.key) && !r.edited && r.enabled) ctx.scope.delete(T.graphTraits, eq(T.graphTraits.id, r.id));
  });
  invalidateGraph(ctx.workspace.id);
}

export async function proposeTraits(ctx: Ctx, opts: { force?: boolean } = {}) {
  requirePermission(ctx.role, "editNewsletters");
  return runProposeTraits(ctx, opts);
}

async function runProposeTraits(ctx: Ctx, opts: { force?: boolean }) {
  const audience = loadAudience(ctx);
  if (audience.profiles.length === 0) return traitsAiStatus(ctx);
  // Mechanical traits first: the AI knows what is already computed.
  computeGraph(ctx);
  const fp = dataFingerprint(ctx);
  const meta = getMeta(ctx);
  if (!opts.force && meta?.traitsFingerprint === fp && meta.traitsStatus === "ok") return traitsAiStatus(ctx);
  await once(`${ctx.workspace.id}:traits`, async () => {
    const dict = audience.dictionary;
    const user = JSON.stringify({
      inventaire: inventoryForAi(dict, okSources(ctx)),
      dejaCalculees: systemSummary(ctx),
      maximum: GRAPH.traits.maxAi,
      aujourdhui: isoDate(ctx.deps.now()),
    });
    try {
      const out = await run(
        ctx.ai,
        {
          task: "graph-traits",
          system: loadPrompt("graph-traits", {
            maxTraits: GRAPH.traits.maxAi,
            maxRules: GRAPH.traits.maxRules,
            maxBounds: GRAPH.traits.maxBounds,
            ...uiLanguageVars(ctx),
          }),
          user,
          schema: TraitsProposalSchema,
          demoKey: "*",
        },
        aiLogger(ctx),
        // Asked again if nothing is usable or if a long dash appears; otherwise the faulty definitions are dropped.
        (v) => {
          const ok = v.traits.filter((t) => traitProblems(t, ctx).length === 0);
          if (ok.length === 0) return ["Aucune caractéristique utilisable", ...v.traits.flatMap((t) => traitProblems(t, ctx)).slice(0, 6)];
          return hasForbidden(v.traits) ? ["Tiret long interdit"] : [];
        },
      );
      const valid = out.traits.filter((t) => traitProblems(t, ctx).length === 0).slice(0, GRAPH.traits.maxAi);
      storeAiTraits(ctx, valid);
      setMeta(ctx, { traitsFingerprint: fp, traitsStatus: "ok", traitsError: null, traitsGeneratedAt: nowIso(), traitsAiMode: ctx.ai.mode });
    } catch (e) {
      if (e instanceof UserError) throw e;
      setMeta(ctx, {
        traitsFingerprint: fp,
        traitsStatus: "error",
        traitsError: (e as Error).message.slice(0, TRUNCATE.errorChars),
        traitsGeneratedAt: nowIso(),
        traitsAiMode: ctx.ai.mode,
      });
    }
  });
  return traitsAiStatus(ctx);
}

// The client describes a trait; the AI turns it into a rule on the fields; the code runs it.
export async function addTraitFromText(ctx: Ctx, text: string) {
  requirePermission(ctx.role, "editNewsletters");
  const clean = strip(String(text ?? ""), GRAPH.traits.textChars + 1);
  if (clean.length > GRAPH.traits.textChars) throw new UserError(GRAPH_TEXT.errors.traitTextRequired);
  if (!clean) throw new UserError(GRAPH_TEXT.errors.traitTextRequired);
  const audience = loadAudience(ctx);
  if (audience.profiles.length === 0) throw new UserError(GRAPH_TEXT.errors.noGraph);
  const rows = traitRows(ctx);
  if (rows.filter((r) => r.origin === "client").length >= GRAPH.traits.maxClient) throw new UserError(GRAPH_TEXT.errors.tooManyTraits, 409);
  const out = await run(
    ctx.ai,
    {
      task: "graph-trait-from-text",
      system: loadPrompt("graph-trait-from-text", { maxRules: GRAPH.traits.maxRules, maxBounds: GRAPH.traits.maxBounds, ...uiLanguageVars(ctx) }),
      user: JSON.stringify({
        demande: clean,
        inventaire: inventoryForAi(audience.dictionary, okSources(ctx)),
        caracteristiquesExistantes: rows.map((r) => r.name),
        aujourdhui: isoDate(ctx.deps.now()),
      }),
      schema: TraitFromTextSchema,
      demoKey: "*",
    },
    aiLogger(ctx),
    (v) => (v.possible && v.trait ? [...traitProblems(v.trait, ctx), ...(hasForbidden(v) ? ["Tiret long interdit"] : [])] : []),
  );
  if (!out.possible || !out.trait) throw new UserError(`${GRAPH_TEXT.errors.traitImpossible}${strip(out.reason, 300)}`, 422, "traitImpossible");
  const spec = aiTraitToSpec(out.trait)!;
  const keys = new Set(rows.map((r) => r.key));
  let key = `client-${slugify(out.trait.key || out.trait.name) || "caracteristique"}`;
  for (let n = 2; keys.has(key); n++) key = `client-${slugify(out.trait.key)}-${n}`;
  const now = nowIso();
  const id = newId();
  ctx.scope.insert(T.graphTraits, {
    id,
    key,
    origin: "client",
    name: strip(out.trait.name, GRAPH.traits.nameChars),
    description: strip(out.trait.description, GRAPH.traits.descriptionChars),
    kind: out.trait.kind,
    method: spec.method,
    spec: JSON.stringify(spec),
    confidence: out.trait.confidence,
    enabled: 1,
    edited: 0,
    clientText: clean,
    lang: uiLanguage(ctx),
    position: rows.length,
    createdAt: now,
    updatedAt: now,
  });
  invalidateGraph(ctx.workspace.id);
  return { id, key, reason: strip(out.reason, 300) };
}

export function updateTrait(ctx: Ctx, id: string, input: { enabled?: boolean; name?: string; description?: string }) {
  requirePermission(ctx.role, "editNewsletters");
  const row = ctx.scope.one(T.graphTraits, eq(T.graphTraits.id, id));
  if (!row) throw new UserError(GRAPH_TEXT.errors.traitNotFound, 404);
  const set: Partial<typeof row> = { updatedAt: nowIso() };
  if (typeof input.enabled === "boolean") set.enabled = input.enabled ? 1 : 0;
  if (input.name !== undefined) {
    const name = strip(String(input.name), GRAPH.traits.nameChars);
    if (!name) throw new UserError(GRAPH_TEXT.errors.traitTextRequired);
    if (name !== row.name) set.edited = 1;
    set.name = name;
  }
  if (input.description !== undefined) {
    const d = strip(String(input.description), GRAPH.traits.descriptionChars);
    if (d !== row.description) set.edited = 1;
    set.description = d;
  }
  ctx.scope.update(T.graphTraits, set, eq(T.graphTraits.id, id));
  invalidateGraph(ctx.workspace.id);
  return { ok: true };
}

export function deleteTrait(ctx: Ctx, id: string) {
  requirePermission(ctx.role, "editNewsletters");
  const row = ctx.scope.one(T.graphTraits, eq(T.graphTraits.id, id));
  if (!row) throw new UserError(GRAPH_TEXT.errors.traitNotFound, 404);
  if (row.origin !== "client") throw new UserError(GRAPH_TEXT.errors.traitAiDelete, 409);
  ctx.scope.delete(T.graphTraits, eq(T.graphTraits.id, id));
  invalidateGraph(ctx.workspace.id);
}

// ---------- Findings: "what your data says" ----------

export function graphForAi(
  summaries: AxisSummary[],
  crossings: { text: string; axisA: string; labelA: string; axisB: string; labelB: string }[],
  movements: { text: string }[],
  contacts: number,
) {
  return {
    contacts,
    axes: summaries.map((s) => ({
      id: s.id,
      nom: s.name,
      famille: s.kind,
      // Only values shared by at least N records, with bounded labels.
      valeurs: s.values
        .filter((v) => v.count >= DICTIONARY.minSharedForAi)
        .map((v) => ({ libelle: clipData(v.label), effectif: v.count, part: `${Math.round(v.share * 100)} %` })),
      renseignes: contacts - s.unknown,
      nonRenseignes: s.unknown,
      alertes: s.quality.flags,
    })),
    croisements: crossings
      .slice(0, GRAPH.insights.maxCrossingsSent)
      .map((c) => ({ texte: clipData(c.text, 300), axe: c.axisA, valeur: clipData(c.labelA), axeCroise: c.axisB, valeurCroisee: clipData(c.labelB) })),
    mouvements: movements.slice(0, 10).map((m) => clipData(m.text, 300)),
  };
}

interface Insight {
  text: string;
  axis: string;
  value: string | null;
  crossAxis: string | null;
  crossValue: string | null;
}

// Numbers cited in a text ("2 794", "66 %", "0,5", and in English "2,794", "0.5"). Thousands
// separated by a comma (three digits after, then no more digits) are a single number, not a decimal.
export function numbersIn(text: string): number[] {
  return (text.match(/\d{1,3}(?:,\d{3})+(?![\d,])(?:\.\d+)?|\d[\d\s\u00a0\u202f]*(?:[.,]\d+)?/g) ?? [])
    .map((m) => (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(m) ? Number(m.replace(/,/g, "")) : Number(m.replace(/[\s\u00a0\u202f]/g, "").replace(",", "."))))
    .filter((n) => Number.isFinite(n));
}

// Numbers the AI is allowed to cite: those of the aggregates it received (counts, shares, crossings,
// movements). A finding that cites any other number is dropped: no invented figure.
export function allowedNumbers(aggregates: ReturnType<typeof graphForAi>): Set<number> {
  const out = new Set<number>([aggregates.contacts]);
  for (const a of aggregates.axes) {
    out.add(a.renseignes);
    out.add(a.nonRenseignes);
    out.add(Math.round((a.nonRenseignes / Math.max(1, aggregates.contacts)) * 100));
    out.add(Math.round((a.renseignes / Math.max(1, aggregates.contacts)) * 100));
    for (const v of a.valeurs) {
      out.add(v.effectif);
      out.add(Number.parseInt(v.part, 10));
      for (const n of numbersIn(v.libelle)) out.add(n);
    }
    for (const n of numbersIn(a.nom)) out.add(n);
  }
  for (const c of aggregates.croisements) for (const n of numbersIn(`${c.texte} ${c.valeur} ${c.valeurCroisee}`)) out.add(n);
  for (const m of aggregates.mouvements) for (const n of numbersIn(m)) out.add(n);
  return out;
}

function insightProblems(items: Insight[], summaries: AxisSummary[], allowed?: Set<number>): string[] {
  const out: string[] = [];
  if (allowed)
    for (const it of items) {
      const bad = numbersIn(it.text).filter((n) => !allowed.has(n));
      if (bad.length) out.push(`chiffre absent des données reçues (${bad.join(", ")}) dans : ${it.text.slice(0, 80)}`);
    }
  const byId = new Map(summaries.map((s) => [s.id, s]));
  for (const it of items) {
    const a = byId.get(it.axis);
    if (!a) out.push(`axe inconnu ${it.axis}`);
    else if (it.value && !a.values.some((v) => v.label === it.value)) out.push(`valeur inconnue ${it.value} pour ${it.axis}`);
    if (it.crossAxis) {
      const b = byId.get(it.crossAxis);
      if (!b) out.push(`axe inconnu ${it.crossAxis}`);
      else if (it.crossValue && !b.values.some((v) => v.label === it.crossValue)) out.push(`valeur inconnue ${it.crossValue} pour ${it.crossAxis}`);
    }
  }
  return out;
}

export function insightsState(ctx: Ctx, signature: string | null) {
  const row = ctx.scope.one(T.graphInsights, eq(T.graphInsights.workspaceId, ctx.workspace.id));
  const status = isRunning(ctx.workspace.id, "insights")
    ? "running"
    : !row
      ? "none"
      : row.signature !== signature
        ? "stale"
        : row.status === "error"
          ? "error"
          : "ok";
  return {
    status,
    generatedAt: row?.generatedAt ?? null,
    items: row ? (JSON.parse(row.items) as Insight[]) : [],
    error: row?.status === "error" ? row.error : null,
  };
}

// Findings only (light route, polled by the screen during a background reading).
export function currentInsights(ctx: Ctx) {
  const { g } = ensureGraph(ctx);
  return insightsState(ctx, g?.signature ?? null);
}

export async function refreshInsights(ctx: Ctx, opts: { force?: boolean } = {}) {
  requirePermission(ctx.role, "editNewsletters");
  return readInsights(ctx, opts);
}

// The AI speaks first: as soon as the graph exists and its findings have never been read, they are read in the
// background (never during the request that triggered it). Call cap and demo mode are respected (ctx.ai);
// a failure, including reaching the cap, is recorded: the screen then offers the button, with no new automatic attempt.
export function autoReadInsights(ctx: Ctx, opts: { defer?: boolean } = {}) {
  if (!GRAPH.insights.autoRead) return;
  const go = () => {
    try {
      if (isRunning(ctx.workspace.id, "insights") || isRunning(ctx.workspace.id, "traits")) return;
      if (ctx.scope.one(T.graphInsights, eq(T.graphInsights.workspaceId, ctx.workspace.id))) return;
      const { g, run: runRow } = ensureGraph(ctx);
      if (!g || !runRow) return;
      // Inferred traits first (never proposed): the findings talk about the complete graph.
      const traitsFirst = getMeta(ctx)?.traitsStatus
        ? Promise.resolve()
        : runProposeTraits(ctx, {}).then(
            () => undefined,
            () => undefined,
          );
      const job = traitsFirst.then(() => readInsights(ctx, {}));
      // The "in progress" state is visible right now, during the two calls.
      pendingAuto.set(ctx.workspace.id, job);
      void job
        .catch((e) => console.error(`Constats du graphe (${ctx.workspace.id}) :`, (e as Error).message))
        .finally(() => pendingAuto.delete(ctx.workspace.id));
    } catch (e) {
      console.error(`Constats du graphe (${ctx.workspace.id}) :`, (e as Error).message);
    }
  };
  // Language: that of the person who triggered the reading, otherwise (scheduler) that of the workspace.
  const locale = requestLocaleOrNull() ?? ctx.workspace.language;
  const start = () => withLocale(locale, go);
  if (opts.defer) setImmediate(start);
  else start();
}

// Operations commands (npm run demo:client): wait for background readings before closing the database.
export async function settleAutoInsights() {
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setImmediate(r));
    if (!pendingAuto.size) return;
    await Promise.allSettled([...pendingAuto.values()]);
  }
}

async function readInsights(ctx: Ctx, opts: { force?: boolean }) {
  const { g, run: runRow } = ensureGraph(ctx);
  if (!g || !runRow) throw new UserError(GRAPH_TEXT.errors.noGraph, 409);
  const current = insightsState(ctx, g.signature);
  if (!opts.force && current.status === "ok") return current;
  const movements = rankMovements(JSON.parse(runRow.movements) as Movement[], g.cols, g.summaries);
  let budget = null as UserError | null;
  await once(`${ctx.workspace.id}:insights`, async () => {
    const write = (values: { status: string; error: string | null; items: Insight[] }) => {
      const v = {
        runId: runRow.id,
        signature: g.signature,
        status: values.status,
        error: values.error,
        items: JSON.stringify(values.items),
        aiMode: ctx.ai.mode,
        lang: uiLanguage(ctx),
        generatedAt: nowIso(),
      };
      ctx.scope.upsert(T.graphInsights, v, [T.graphInsights.workspaceId], v);
    };
    const aggregates = graphForAi(g.summaries, g.crossings, movements, g.emails.length);
    const allowed = allowedNumbers(aggregates);
    try {
      const out = await run(
        ctx.ai,
        {
          task: "graph-insights",
          system: loadPrompt("graph-insights", { min: GRAPH.insights.min, max: GRAPH.insights.max, ...uiLanguageVars(ctx) }),
          user: JSON.stringify({ graphe: aggregates }),
          schema: InsightsSchema,
          demoKey: "*",
        },
        aiLogger(ctx),
        (v) => {
          const kept = v.items.filter((it) => insightProblems([it], g.summaries, allowed).length === 0);
          if (kept.length < GRAPH.insights.min)
            return [`Il faut au moins ${GRAPH.insights.min} constats valides`, ...insightProblems(v.items, g.summaries, allowed).slice(0, 5)];
          return hasForbidden(v.items) ? ["Tiret long interdit"] : [];
        },
      );
      const items = out.items
        .filter((it) => insightProblems([it], g.summaries, allowed).length === 0)
        .slice(0, GRAPH.insights.max)
        .map((it) => ({ ...it, text: strip(it.text, GRAPH.insights.textChars) }));
      write({ status: "ok", error: null, items });
    } catch (e) {
      // Call cap reached: recorded under its code (the screen says so and offers the button), then rethrown.
      if (e instanceof AiBudgetError) {
        write({ status: "error", error: INSIGHTS_CAP, items: current.items });
        budget = e;
        return;
      }
      if (e instanceof UserError) throw e;
      write({ status: "error", error: (e as Error).message.slice(0, TRUNCATE.errorChars), items: current.items });
    }
  });
  if (budget) throw budget;
  return insightsState(ctx, g.signature);
}

// ---------- Gender inferred from the first name (turned on by the client) ----------

// Distinct first names of the contacts, from most to least frequent. Never a record or an address.
function distinctFirstNames(ctx: Ctx): { key: string; sample: string; count: number }[] {
  const data = loadAudience(ctx);
  const field = firstNameField(data.dictionary);
  if (!field) return [];
  const m = new Map<string, { sample: string; count: number }>();
  for (const p of data.profiles) {
    const k = nameKey(p.attrs[field]);
    if (!k) continue;
    const cur = m.get(k);
    if (cur) cur.count++;
    else m.set(k, { sample: String(p.attrs[field]).trim().split(/\s+/)[0], count: 1 });
  }
  return [...m.entries()]
    .map(([key, v]) => ({ key, ...v }))
    .sort((a, b) => b.count - a.count)
    .slice(0, GRAPH.gender.maxNames);
}

export async function enableGender(ctx: Ctx) {
  requirePermission(ctx.role, "editNewsletters");
  const names = distinctFirstNames(ctx);
  if (names.length === 0) throw new UserError(GRAPH_TEXT.errors.noGraph, 409);
  await once(`${ctx.workspace.id}:gender`, async () => {
    const known = new Set(ctx.scope.all(T.graphNames).map((r) => r.nameKey));
    const todo = names.filter((n) => !known.has(n.key));
    for (let i = 0; i < todo.length; i += GRAPH.gender.namesPerCall) {
      const batch = todo.slice(i, i + GRAPH.gender.namesPerCall);
      const out = await run(
        ctx.ai,
        {
          task: "graph-gender",
          system: loadPrompt("graph-gender", { minConfidence: GRAPH.gender.minConfidence }),
          user: JSON.stringify({ prenoms: batch.map((b) => clipData(b.sample, 40)) }),
          schema: GenderSchema,
          demoKey: "*",
          fast: true,
        },
        aiLogger(ctx),
      );
      const answers = new Map<string, { gender: string; confidence: number }>();
      for (const a of out.names) {
        const k = nameKey(a.name);
        if (k) answers.set(k, { gender: a.gender, confidence: Math.max(0, Math.min(1, a.confidence)) });
      }
      const at = nowIso();
      ctx.scope.transaction(() => {
        for (const b of batch) {
          // A first name with no answer stays unknown.
          const a = answers.get(b.key) ?? { gender: "u", confidence: 0 };
          const v = { nameKey: b.key, gender: a.gender, confidence: a.confidence, at };
          ctx.scope.upsert(T.graphNames, v, [T.graphNames.workspaceId, T.graphNames.nameKey], v);
        }
      });
    }
    setMeta(ctx, { genderEnabled: 1 });
    const row = traitRows(ctx).find((r) => r.key === "b-gender");
    if (row) ctx.scope.update(T.graphTraits, { enabled: 1, updatedAt: nowIso() }, eq(T.graphTraits.id, row.id));
    invalidateGraph(ctx.workspace.id);
  });
  return { names: names.length };
}

// Deleted in one click: analyzed first names, manual corrections and the trait turned off.
export function disableGender(ctx: Ctx) {
  requirePermission(ctx.role, "editNewsletters");
  ctx.scope.transaction(() => {
    ctx.scope.delete(T.graphNames);
    ctx.scope.delete(T.graphOverrides, eq(T.graphOverrides.traitKey, "b-gender"));
    const row = traitRows(ctx).find((r) => r.key === "b-gender");
    if (row) ctx.scope.update(T.graphTraits, { enabled: 0, updatedAt: nowIso() }, eq(T.graphTraits.id, row.id));
  });
  setMeta(ctx, { genderEnabled: 0 });
  invalidateGraph(ctx.workspace.id);
  return { ok: true };
}

// Manual correction of a correctable trait (inferred gender). value null: remove the correction.
export function setOverride(ctx: Ctx, input: { email?: unknown; trait?: unknown; value?: unknown }) {
  requirePermission(ctx.role, "editNewsletters");
  const email = String(input.email ?? "")
    .trim()
    .toLowerCase();
  const traitKey = String(input.trait ?? "");
  const g = computeGraph(ctx);
  if (!g || !g.emailIndex.has(email)) throw new UserError(GRAPH_TEXT.errors.contactNotFound, 404);
  const col = g.allCols.find((c) => c.def.key === traitKey);
  if (!col || col.def.spec.method !== "builtin" || col.def.spec.name !== "gender") throw new UserError(GRAPH_TEXT.errors.overrideInvalid);
  if (input.value === null || input.value === undefined || input.value === "") {
    ctx.scope.delete(T.graphOverrides, and(eq(T.graphOverrides.email, email), eq(T.graphOverrides.traitKey, traitKey))!);
  } else {
    const value = String(input.value);
    if (![...col.labels, col.unknownLabel].includes(value)) throw new UserError(GRAPH_TEXT.errors.overrideInvalid);
    const v = { email, traitKey, value, byName: ctx.userName || null, at: nowIso() };
    ctx.scope.upsert(T.graphOverrides, v, [T.graphOverrides.workspaceId, T.graphOverrides.email, T.graphOverrides.traitKey], v);
  }
  invalidateGraph(ctx.workspace.id);
  return { ok: true };
}
