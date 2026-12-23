import { FIELD_NAMES } from "../../shared/messages.js";
import { isExampleProvider } from "../../shared/integrations.js";
import crypto from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { DATA_MAP, TRUNCATE } from "../../shared/config.js";
import { ERR } from "../../shared/messages.js";
import { OPERATORS, type Dictionary, type Rule } from "../../shared/types.js";
import { attrLabel } from "../../shared/attributes.js";
import { T } from "../db/scope.js";
import { loadPrompt } from "../ai/provider.js";
import { run } from "../ai/tasks.js";
import { DataMapSchema, LeverFromTextSchema, type AiLever } from "../ai/schemas.js";
import { evalRule, ruleText, slugify, type Profile } from "../cohorts/engine.js";
import { loadAudience, sendableAudience } from "../audience/service.js";
import { aiLogger } from "../ai/log.js";
import { requirePermission } from "../accounts/service.js";
import { UserError, type Ctx } from "../context.js";
import { uiLanguage, uiLanguageVars } from "./lang.js";
import { WRITING } from "../../shared/config.js";
import { sharedValues } from "../ai/untrusted.js";
import { uuidId, shortRef } from "../lib/ids.js";
import { nowIso } from "../lib/time.js";

// Data map: from the inventory of the fields (never personal data), the AI proposes
// personalization levers. The code checks each field and each rule, computes the coverage and the
// real size of the groups. The result is stored with the fingerprint of the sources that produced it.

const newId = () => uuidId("lv");

interface LeverAmbiguity {
  id: string;
  field: string;
  question: string;
  answer: string | null;
  answeredAt: string | null;
  answeredBy: string | null;
}

interface LeverExample {
  name: string;
  rule: Rule;
}

type LeverRow = typeof T.levers.$inferSelect;

// ---------- Inventory and fingerprint ----------

// What the AI sees of the data: names, types, fill rate, distribution of values. For a personal field
// (name, email, phone...), only its name, its type and its fill rate.
export function inventoryForAi(dict: Dictionary, sources: { label: string; provider: string }[]) {
  const total = dict.total || 1;
  const example = sources.some((s) => isExampleProvider(s.provider));
  return {
    contacts: dict.total,
    sources: sources.map((s) => ({ nom: s.label, type: s.provider })),
    champs: dict.entries.map((e) => ({
      nom: e.name,
      libelle: attrLabel(e.name, example),
      type: e.type,
      remplissage: `${Math.round(e.fillRate * 100)} %`,
      personnel: e.pii,
      ...(e.pii
        ? {}
        : {
            valeursDistinctes: e.distinct,
            // Only values shared by at least N records, bounded (never a contact's free text).
            repartition: sharedValues(e.topValues)
              .slice(0, DATA_MAP.valuesPerField)
              .map((v) => ({ valeur: v.value, part: `${Math.round((v.count / total) * 100)} %` })),
            ...(e.min !== undefined ? { min: e.min, max: e.max } : {}),
          }),
      sources: e.sources,
    })),
  };
}

function okSources(ctx: Ctx) {
  return ctx.scope.all(T.connections, eq(T.connections.status, "ok"), [asc(T.connections.position)]);
}

// Fingerprint of the sources: connected integrations and list of fields (name and type). A new field, a
// removed or added source changes it; a plain resync of the same fields does not change it.
export function dataFingerprint(ctx: Ctx): string {
  const dict = loadAudience(ctx).dictionary;
  const conns = okSources(ctx)
    .map((c) => c.id)
    .sort();
  const fields = dict.entries.map((e) => `${e.name}:${e.type}`).sort();
  return crypto.createHash("sha256").update(JSON.stringify({ conns, fields })).digest("hex").slice(0, 32);
}

// ---------- Check of a lever proposed by the AI ----------

function usableFields(dict: Dictionary): Set<string> {
  return new Set(dict.entries.filter((e) => !e.pii).map((e) => e.name));
}

function ruleProblems(rule: Rule, usable: Set<string>): string[] {
  const out: string[] = [];
  if (rule.groups.length === 0 || rule.groups.some((g) => g.length === 0)) out.push("règle vide");
  for (const p of rule.groups.flat()) {
    if (!usable.has(p.attr)) out.push(`champ inconnu ou personnel ${p.attr}`);
    if (!OPERATORS.includes(p.op)) out.push(`opérateur ${p.op}`);
    if (p.op !== "exists" && p.op !== "not_exists" && p.values.length === 0) out.push(`valeur manquante pour ${p.attr}`);
  }
  return out;
}

// Problems that justify asking the AI again once (missing field, personal field, em dash).
function leverProblems(levers: AiLever[], dict: Dictionary): string[] {
  const usable = usableFields(dict);
  const out: string[] = [];
  for (const l of levers) {
    for (const f of l.fields) if (!usable.has(f)) out.push(`Levier ${l.key} : champ ${f} inconnu ou personnel`);
    for (const ex of l.examples) for (const p of ruleProblems({ groups: ex.groups }, usable)) out.push(`Levier ${l.key}, groupe ${ex.name} : ${p}`);
  }
  if (WRITING.forbiddenChars.some((c) => JSON.stringify(levers).includes(c))) out.push("Tiret long interdit");
  return out;
}

// What remains of a lever once everything that is not safe is removed. null if no usable field remains.
function cleanLever(l: AiLever, dict: Dictionary): AiLever | null {
  const usable = usableFields(dict);
  const fields = [...new Set(l.fields.filter((f) => usable.has(f)))];
  if (fields.length === 0) return null;
  const strip = (s: string, max: number) =>
    s
      .replace(/\s*[\u2014\u2013]\s*/g, ", ")
      .trim()
      .slice(0, max);
  const examples = l.examples
    .filter((ex) => ruleProblems({ groups: ex.groups }, usable).length === 0)
    .slice(0, DATA_MAP.maxGroupsPerLever)
    .map((ex) => ({ name: strip(ex.name, DATA_MAP.nameChars), groups: ex.groups }));
  return {
    ...l,
    key: slugify(l.key || l.name) || "levier",
    name: strip(l.name, DATA_MAP.nameChars),
    description: strip(l.description, DATA_MAP.descriptionChars),
    fields,
    examples,
    ambiguities: l.ambiguities
      .filter((a) => a.question.trim())
      .slice(0, DATA_MAP.maxAmbiguitiesPerLever)
      .map((a) => ({ field: a.field, question: strip(a.question, DATA_MAP.descriptionChars) })),
  };
}

// ---------- Reading ----------

function countRule(rule: Rule, people: Profile[], now: Date): number {
  let n = 0;
  for (const p of people) if (evalRule(rule, p.attrs, now)) n++;
  return n;
}

function leverView(row: LeverRow, dict: Dictionary, people: Profile[], now: Date) {
  const fields = JSON.parse(row.fields) as string[];
  const examples = JSON.parse(row.examples) as LeverExample[];
  const known = new Map(dict.entries.map((e) => [e.name, e]));
  const available = fields.length > 0 && fields.every((f) => known.has(f) && !known.get(f)!.pii);
  const covered = people.filter((p) => fields.some((f) => p.attrs[f] !== undefined && p.attrs[f] !== null && p.attrs[f] !== "")).length;
  return {
    id: row.id,
    key: row.key,
    origin: row.origin as "ai" | "client",
    name: row.name,
    description: row.description,
    kind: row.kind,
    fields: fields.map((f) => ({ name: f, fillRate: known.get(f)?.fillRate ?? 0, present: known.has(f) })),
    // Share of the reachable contacts that have at least one of the lever's fields.
    coverage: people.length ? covered / people.length : 0,
    covered,
    groups: examples.map((ex) => ({
      name: ex.name,
      rule: ex.rule,
      ruleText: ruleText({ rule: ex.rule, isFallback: false }),
      count: available ? countRule(ex.rule, people, now) : 0,
    })),
    confidence: row.confidence,
    enabled: !!row.enabled,
    edited: !!row.edited,
    available,
    ambiguities: JSON.parse(row.ambiguities) as LeverAmbiguity[],
    clientText: row.clientText,
    lang: row.lang,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
export type LeverView = ReturnType<typeof leverView>;

function leverRows(ctx: Ctx): LeverRow[] {
  return ctx.scope.all(T.levers, undefined, [asc(T.levers.position), asc(T.levers.createdAt)]);
}

export function listLevers(ctx: Ctx): LeverView[] {
  const dict = loadAudience(ctx).dictionary;
  const people = sendableAudience(ctx).profiles;
  const now = ctx.deps.now();
  return leverRows(ctx).map((r) => leverView(r, dict, people, now));
}

export function getDataMap(ctx: Ctx) {
  const row = ctx.scope.one(T.dataMaps, eq(T.dataMaps.workspaceId, ctx.workspace.id));
  const contacts = loadAudience(ctx).profiles.length;
  const current = contacts ? dataFingerprint(ctx) : "";
  const status: "none" | "empty" | "ok" | "stale" | "error" | "running" = running.has(ctx.workspace.id)
    ? "running"
    : contacts === 0
      ? "empty"
      : !row
        ? "none"
        : row.status === "error" && row.fingerprint === current
          ? "error"
          : row.fingerprint !== current
            ? "stale"
            : "ok";
  return {
    status,
    generatedAt: row?.generatedAt ?? null,
    overview: row?.overview ?? "",
    error: row?.status === "error" ? row.error : null,
    contacts,
    levers: listLevers(ctx),
  };
}

// Fields the chat must never use: those of the turned-off levers that serve no active lever.
export function blockedFields(ctx: Ctx): string[] {
  const rows = leverRows(ctx);
  const active = new Set(rows.filter((r) => r.enabled).flatMap((r) => JSON.parse(r.fields) as string[]));
  const off = rows.filter((r) => !r.enabled).flatMap((r) => JSON.parse(r.fields) as string[]);
  return [...new Set(off.filter((f) => !active.has(f)))];
}

// ---------- Computation ----------

// Only one computation at a time per workspace.
const running = new Map<string, Promise<unknown>>();

function storeAiLevers(ctx: Ctx, levers: AiLever[]) {
  const existing = leverRows(ctx);
  const now = nowIso();
  const seen = new Set<string>();
  ctx.scope.transaction(() => {
    levers.forEach((l, i) => {
      let key = l.key;
      for (let n = 2; seen.has(key); n++) key = `${l.key}-${n}`;
      seen.add(key);
      const prev = existing.find((r) => r.key === key && r.origin === "ai");
      const prevAmb = prev ? (JSON.parse(prev.ambiguities) as LeverAmbiguity[]) : [];
      // An answer already given to the same question is kept.
      const ambiguities: LeverAmbiguity[] = l.ambiguities.map((a) => {
        const old = prevAmb.find((p) => p.question === a.question || (p.field === a.field && p.answer));
        return old
          ? { ...old, question: old.answer ? old.question : a.question }
          : { id: `amb_${shortRef()}`, field: a.field, question: a.question, answer: null, answeredAt: null, answeredBy: null };
      });
      const values = {
        kind: l.kind,
        fields: JSON.stringify(l.fields),
        examples: JSON.stringify(l.examples.map((ex) => ({ name: ex.name, rule: { groups: ex.groups } }))),
        confidence: l.confidence,
        ambiguities: JSON.stringify(ambiguities),
        position: i,
        updatedAt: now,
      };
      if (prev) {
        // The name and meaning corrected by the client, and their choice to turn it on or not, are kept.
        ctx.scope.update(T.levers, { ...values, ...(prev.edited ? {} : { name: l.name, description: l.description }) }, eq(T.levers.id, prev.id));
      } else {
        ctx.scope.insert(T.levers, {
          id: newId(),
          key,
          origin: "ai",
          name: l.name,
          description: l.description,
          enabled: 1,
          edited: 0,
          clientText: null,
          lang: uiLanguage(ctx),
          createdAt: now,
          ...values,
        });
      }
    });
    // An old AI lever that does not come back disappears, unless the client corrected it or turned it off.
    for (const r of existing) {
      if (r.origin === "ai" && !seen.has(r.key) && !r.edited && r.enabled) ctx.scope.delete(T.levers, eq(T.levers.id, r.id));
    }
  });
}

export async function refreshDataMap(ctx: Ctx, opts: { force?: boolean } = {}) {
  requirePermission(ctx.role, "editNewsletters");
  const ws = ctx.workspace.id;
  const pending = running.get(ws);
  if (pending) {
    await pending.catch(() => undefined);
    return getDataMap(ctx);
  }
  const audience = loadAudience(ctx);
  if (audience.profiles.length === 0) return getDataMap(ctx);
  const fingerprint = dataFingerprint(ctx);
  const row = ctx.scope.one(T.dataMaps, eq(T.dataMaps.workspaceId, ws));
  if (!opts.force && row && row.fingerprint === fingerprint && row.status === "ok") return getDataMap(ctx);
  const job = (async () => {
    const dict = audience.dictionary;
    const sources = okSources(ctx).map((c) => ({ label: c.label, provider: c.provider }));
    const user = JSON.stringify({
      inventaire: inventoryForAi(dict, sources),
      maximumLeviers: DATA_MAP.maxLevers,
      maximumGroupesParLevier: DATA_MAP.maxGroupsPerLever,
    });
    const write = (values: { status: string; error: string | null; overview: string }) => {
      const v = { fingerprint, ...values, aiMode: ctx.ai.mode, generatedAt: nowIso() };
      ctx.scope.upsert(T.dataMaps, v, [T.dataMaps.workspaceId], v);
    };
    try {
      const out = await run(
        ctx.ai,
        {
          task: "data-map",
          system: loadPrompt("data-map", { maxLevers: DATA_MAP.maxLevers, ...uiLanguageVars(ctx) }),
          user,
          schema: DataMapSchema,
          demoKey: "*",
        },
        aiLogger(ctx),
        (v) => (v.levers.length === 0 ? ["Aucun levier"] : leverProblems(v.levers, dict)),
      );
      const cleaned = out.levers
        .map((l) => cleanLever(l, dict))
        .filter((l): l is AiLever => !!l)
        .slice(0, DATA_MAP.maxLevers);
      storeAiLevers(ctx, cleaned);
      write({ status: "ok", error: null, overview: out.overview.replace(/\s*[\u2014\u2013]\s*/g, ", ").slice(0, DATA_MAP.descriptionChars * 2) });
    } catch (e) {
      if (e instanceof UserError) throw e;
      write({ status: "error", error: (e as Error).message.slice(0, TRUNCATE.errorChars), overview: row?.overview ?? "" });
    }
  })();
  running.set(ws, job);
  try {
    await job;
  } finally {
    running.delete(ws);
  }
  return getDataMap(ctx);
}

// ---------- Client settings ----------

function getLeverRow(ctx: Ctx, id: string): LeverRow {
  const row = ctx.scope.one(T.levers, eq(T.levers.id, id));
  if (!row) throw new UserError(ERR.leverNotFound, 404);
  return row;
}

function cleanText(v: unknown, max: number, label: string): string {
  const s = String(v ?? "").trim();
  if (s.length > max) throw new UserError(`${ERR.tooLong}${label}`);
  return s.replace(/\s*[\u2014\u2013]\s*/g, ", ");
}

export function updateLever(ctx: Ctx, id: string, input: { enabled?: boolean; name?: string; description?: string }) {
  requirePermission(ctx.role, "editNewsletters");
  const row = getLeverRow(ctx, id);
  const set: Partial<LeverRow> = { updatedAt: nowIso() };
  if (typeof input.enabled === "boolean") set.enabled = input.enabled ? 1 : 0;
  if (input.name !== undefined) {
    const name = cleanText(input.name, DATA_MAP.nameChars, FIELD_NAMES.name);
    if (!name) throw new UserError(ERR.leverNameRequired);
    if (name !== row.name) set.edited = 1;
    set.name = name;
  }
  if (input.description !== undefined) {
    const description = cleanText(input.description, DATA_MAP.descriptionChars, FIELD_NAMES.leverDescription);
    if (description !== row.description) set.edited = 1;
    set.description = description;
  }
  ctx.scope.update(T.levers, set, eq(T.levers.id, row.id));
  return leverOf(ctx, row.id);
}

function leverOf(ctx: Ctx, id: string): LeverView {
  return listLevers(ctx).find((l) => l.id === id)!;
}

export function answerAmbiguity(ctx: Ctx, id: string, ambiguityId: string, answer: string) {
  requirePermission(ctx.role, "editNewsletters");
  const row = getLeverRow(ctx, id);
  const list = JSON.parse(row.ambiguities) as LeverAmbiguity[];
  const a = list.find((x) => x.id === ambiguityId);
  if (!a) throw new UserError(ERR.notFound, 404);
  const clean = cleanText(answer, DATA_MAP.answerChars, FIELD_NAMES.answer);
  a.answer = clean || null;
  a.answeredAt = clean ? nowIso() : null;
  a.answeredBy = clean ? ctx.userName : null;
  ctx.scope.update(T.levers, { ambiguities: JSON.stringify(list), updatedAt: nowIso() }, eq(T.levers.id, row.id));
  return leverOf(ctx, row.id);
}

export function deleteLever(ctx: Ctx, id: string) {
  requirePermission(ctx.role, "editNewsletters");
  const row = getLeverRow(ctx, id);
  // An AI lever is not deleted (it would come back at the next computation): it is turned off.
  if (row.origin !== "client") throw new UserError(ERR.leverAiDelete, 409);
  ctx.scope.delete(T.levers, eq(T.levers.id, row.id));
}

// The client describes a lever; the AI translates it into a rule on the fields; the code computes the coverage.
export async function addLeverFromText(ctx: Ctx, text: string) {
  requirePermission(ctx.role, "editNewsletters");
  const clean = cleanText(text, DATA_MAP.leverTextChars, FIELD_NAMES.lever);
  if (!clean) throw new UserError(ERR.leverTextRequired);
  const audience = loadAudience(ctx);
  if (audience.profiles.length === 0) throw new UserError(ERR.noAudience);
  if (leverRows(ctx).filter((r) => r.origin === "client").length >= DATA_MAP.maxClientLevers) throw new UserError(ERR.tooManyLevers, 409);
  const dict = audience.dictionary;
  const sources = okSources(ctx).map((c) => ({ label: c.label, provider: c.provider }));
  const out = await run(
    ctx.ai,
    {
      task: "lever-from-text",
      system: loadPrompt("lever-from-text", uiLanguageVars(ctx)),
      user: JSON.stringify({ demande: clean, inventaire: inventoryForAi(dict, sources), leviersExistants: leverRows(ctx).map((r) => r.name) }),
      schema: LeverFromTextSchema,
      demoKey: "*",
    },
    aiLogger(ctx),
    (v) => (v.possible && v.lever ? leverProblems([v.lever], dict) : []),
  );
  const lever = out.possible && out.lever ? cleanLever(out.lever, dict) : null;
  if (!lever) throw new UserError(`${ERR.leverImpossible}${out.reason.slice(0, 300)}`, 422, "leverImpossible");
  const existing = new Set(leverRows(ctx).map((r) => r.key));
  let key = `client-${lever.key}`;
  for (let n = 2; existing.has(key); n++) key = `client-${lever.key}-${n}`;
  const id = newId();
  ctx.scope.insert(T.levers, {
    id,
    key,
    origin: "client",
    lang: uiLanguage(ctx),
    name: lever.name,
    description: lever.description,
    kind: lever.kind,
    fields: JSON.stringify(lever.fields),
    examples: JSON.stringify(lever.examples.map((ex) => ({ name: ex.name, rule: { groups: ex.groups } }))),
    confidence: lever.confidence,
    enabled: 1,
    edited: 0,
    ambiguities: JSON.stringify(lever.ambiguities.map((a) => ({ id: `amb_${shortRef()}`, ...a, answer: null, answeredAt: null, answeredBy: null }))),
    clientText: clean,
    position: leverRows(ctx).length,
    createdAt: nowIso(),
    updatedAt: nowIso(),
  });
  return leverOf(ctx, id);
}
