import { DICTIONARY, TRUNCATE } from "../../shared/config.js";
import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import { COHORTS, GRAPH, WRITING } from "../../shared/config.js";
import { GRAPH_TEXT } from "../../shared/messages.js";
import type { Rule } from "../../shared/types.js";
import { T } from "../db/scope.js";
import { loadPrompt } from "../ai/provider.js";
import { run } from "../ai/tasks.js";
import { aiLogger } from "../ai/log.js";
import { uiLanguageVars } from "../intelligence/lang.js";
import { UserError, type Ctx } from "../context.js";
import { andRules, UNKNOWN, type TraitColumn } from "./traits.js";
import { ensureGraph, leverLinks, type Computed } from "./service.js";
import { BranchesSchema } from "./schemas.js";
import type { AxisSummary } from "./graph.js";
import { clipData } from "../ai/untrusted.js";
import { percentPoints } from "../../shared/format.js";
import { fillPlaceholders } from "../lib/text.js";

// "For this message, which branch of the graph should we split by?"
// Input: a brief (free text). Output: the axes (and a few combinations of two axes) ranked from most
// to least relevant, each with its reason, the groups it would give (counts computed by the code,
// cohort rule when it can be written); and the rejected axes with their reason. The AI judges relevance for the
// message, the code counts, checks and fills in; without AI (or if it fails), a rule-based ranking.

export interface BranchGroup {
  name: string;
  count: number;
  share: number;
  // Cohort engine rule (null: the value cannot be written as a rule, see membersOf).
  rule: Rule | null;
  values: { axis: string; index: number; label: string }[];
}

interface BranchOption {
  id: string;
  axes: string[];
  name: string;
  reason: string;
  score: number;
  coverage: number;
  groups: BranchGroup[];
  // Contacts who fall into no group (rare or unspecified value): they get the general version.
  others: number;
}

export interface BranchRanking {
  brief: string;
  runId: string | null;
  generatedAt: string;
  mode: "ai" | "rules";
  aiError: string | null;
  contacts: number;
  recommended: BranchOption[];
  rejected: { axis: string; name: string; reason: string }[];
}

const strip = (s: string, max: number) =>
  s
    .replace(/\s*[\u2014\u2013]\s*/g, ", ")
    .trim()
    .slice(0, max);

function colOf(g: Computed, axis: string): { col: TraitColumn; s: AxisSummary } | null {
  const k = g.summaries.findIndex((s) => s.id === axis);
  return k >= 0 ? { col: g.cols[k], s: g.summaries[k] } : null;
}

// Groups a branch would give (one axis, or two crossed axes). Groups under the cohort threshold go
// into "the others", as for cohorts.
export function branchGroups(g: Computed, axes: string[]): { groups: BranchGroup[]; others: number; coverage: number } {
  const parts = axes.map((a) => colOf(g, a)).filter((x): x is NonNullable<typeof x> => !!x);
  const n = g.emails.length;
  if (parts.length !== axes.length || parts.length === 0) return { groups: [], others: n, coverage: 0 };
  const counts = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const codes = parts.map((p) => p.col.codes[i]);
    if (codes.some((c) => c === UNKNOWN)) continue;
    const key = codes.join(",");
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const kept = sorted.filter(([, c]) => c >= COHORTS.minSize).slice(0, GRAPH.branches.maxGroups);
  const groups: BranchGroup[] = kept.map(([key, count]) => {
    const codes = key.split(",").map(Number);
    const values = codes.map((c, k) => ({ axis: parts[k].s.id, index: c, label: parts[k].col.labels[c] }));
    const rules = codes.map((c, k) => parts[k].col.rules[c] ?? null);
    const rule = rules.some((r) => r === null) ? null : rules.slice(1).reduce((acc, r) => andRules(acc!, r!), rules[0]);
    const name = values.length === 1 ? values[0].label : fillPlaceholders(GRAPH_TEXT.pairGroup, { a: values[0].label, b: values[1].label });
    return { name, count, share: n ? count / n : 0, rule, values };
  });
  const inGroups = groups.reduce((a, b) => a + b.count, 0);
  return { groups, others: n - inGroups, coverage: n ? inGroups / n : 0 };
}

// Contacts with a value of an axis (for a value without a cohort rule: address, sources, gender).
export function membersOf(ctx: Ctx, axis: string, value: number | string): string[] {
  const { g } = ensureGraph(ctx);
  const x = g ? colOf(g, axis) : null;
  if (!g || !x) throw new UserError(GRAPH_TEXT.errors.axisNotFound, 404);
  const index = typeof value === "number" ? value : x.col.labels.indexOf(value);
  const out: string[] = [];
  for (let i = 0; i < g.emails.length; i++) if (x.col.codes[i] === index) out.push(g.emails[i]);
  return out;
}

function words(s: string): string[] {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3);
}

// What disqualifies an axis whatever the message.
function hardRejection(g: Computed, s: AxisSummary, blocked: boolean): string | null {
  if (blocked) return GRAPH_TEXT.rejectedReasons.blocked;
  if (s.quality.flags.includes("single")) return GRAPH_TEXT.rejectedReasons.single;
  if (s.quality.flags.includes("sparse")) return fillPlaceholders(GRAPH_TEXT.rejectedReasons.sparse, { pct: percentPoints(s.quality.coverage) });
  if (s.quality.flags.includes("unbalanced")) return fillPlaceholders(GRAPH_TEXT.rejectedReasons.unbalanced, { pct: percentPoints(s.quality.topShare) });
  if (branchGroups(g, [s.id]).groups.length < 2) return GRAPH_TEXT.rejectedReasons.tooSmall;
  return null;
}

function option(g: Computed, axes: string[], reason: string, score: number): BranchOption | null {
  const { groups, others, coverage } = branchGroups(g, axes);
  if (groups.length < 2) return null;
  const names = axes.map((a) => colOf(g, a)!.s.name);
  return { id: axes.join("+"), axes, name: names.join(" × "), reason, score, coverage, groups, others };
}

// Ranking without AI: quality of the axis, matched against the words of the brief (axis family and axis name).
function ruleRanking(g: Computed, brief: string, blocked: (fields: string[]) => boolean): Omit<BranchRanking, "brief" | "runId" | "generatedAt" | "aiError"> {
  const bw = new Set(words(brief));
  const rejected: BranchRanking["rejected"] = [];
  const candidates: { s: AxisSummary; score: number }[] = [];
  for (const s of g.summaries) {
    const why = hardRejection(g, s, blocked(s.fields));
    if (why) {
      rejected.push({ axis: s.id, name: s.name, reason: why });
      continue;
    }
    const hints = (GRAPH.briefHints[s.kind] ?? []).flatMap(words);
    const nameHit = words(s.name).some((w) => bw.has(w));
    const hintHit = hints.some((w) => bw.has(w));
    candidates.push({ s, score: s.quality.score * (1 + (hintHit ? 1 : 0) + (nameHit ? 1 : 0)) });
  }
  candidates.sort((a, b) => b.score - a.score);
  const recommended: BranchOption[] = [];
  for (const c of candidates.slice(0, GRAPH.branches.maxRecommended)) {
    const o = option(
      g,
      [c.s.id],
      fillPlaceholders(GRAPH_TEXT.ruleReason, {
        name: c.s.name,
        pct: percentPoints(branchGroups(g, [c.s.id]).coverage),
        n: branchGroups(g, [c.s.id]).groups.length,
      }),
      c.score,
    );
    if (o) recommended.push(o);
  }
  // Combinations: two recommended axes linked by a notable crossing.
  const top = recommended.map((r) => r.axes[0]);
  let combos = 0;
  for (const cr of g.crossings) {
    if (combos >= GRAPH.branches.maxCombos) break;
    if (!top.includes(cr.axisA) || !top.includes(cr.axisB)) continue;
    if (recommended.some((r) => r.axes.length === 2 && r.axes.includes(cr.axisA) && r.axes.includes(cr.axisB))) continue;
    const a = colOf(g, cr.axisA)!.s;
    const b = colOf(g, cr.axisB)!.s;
    const o = option(
      g,
      [cr.axisA, cr.axisB],
      `${fillPlaceholders(GRAPH_TEXT.comboReason, { a: a.name, b: b.name.toLowerCase() })} ${cr.text}`,
      Math.min(a.quality.score, b.quality.score) * 0.9,
    );
    if (o) {
      recommended.push(o);
      combos++;
    }
  }
  for (const c of candidates.slice(GRAPH.branches.maxRecommended)) rejected.push({ axis: c.s.id, name: c.s.name, reason: GRAPH_TEXT.rejectedReasons.lowScore });
  return { mode: "rules", contacts: g.emails.length, recommended, rejected };
}

function aiInput(g: Computed, brief: string, blocked: (fields: string[]) => boolean) {
  return {
    brief,
    contacts: g.emails.length,
    seuilParGroupe: COHORTS.minSize,
    axes: g.summaries.map((s) => ({
      id: s.id,
      nom: s.name,
      famille: s.kind,
      description: s.description,
      // Only values shared by at least N records, with bounded labels.
      valeurs: s.values.filter((v) => v.count >= DICTIONARY.minSharedForAi).map((v) => ({ libelle: clipData(v.label), effectif: v.count })),
      nonRenseignes: s.unknown,
      alertes: s.quality.flags,
      coupeParLeClient: blocked(s.fields),
    })),
    croisements: g.crossings.slice(0, 12).map((c) => clipData(c.text, 300)),
  };
}

function cacheKey(g: Computed, runId: string | null, brief: string) {
  return crypto
    .createHash("sha1")
    .update(JSON.stringify([brief.trim().toLowerCase(), runId, g.signature, g.defs.map((d) => [d.key, d.enabled, d.name])]))
    .digest("hex")
    .slice(0, 24);
}

// Reading without an AI call, for the editor and the state sent to the chat. AI ranking already
// computed for this brief (rankBranches records it), otherwise rule-based ranking; null without a graph.
export function rankingNow(ctx: Ctx, briefRaw: string): { ranking: BranchRanking; g: Computed } | null {
  const brief = String(briefRaw ?? "")
    .trim()
    .slice(0, GRAPH.branches.briefChars);
  const { g, run: runRow } = ensureGraph(ctx);
  if (!g) return null;
  const links = leverLinks(ctx);
  const blocked = (fields: string[]) => links.isBlocked(fields);
  const base = { brief, runId: runRow?.id ?? null, generatedAt: new Date().toISOString(), aiError: null };
  if (brief) {
    const cached = ctx.scope.one(T.graphRankings, eq(T.graphRankings.key, cacheKey(g, runRow?.id ?? null, brief)));
    if (cached) return { ranking: JSON.parse(cached.result) as BranchRanking, g };
  }
  return { ranking: { ...base, ...ruleRanking(g, brief, blocked) }, g };
}

// Members of a group of a branch (one value, or two crossed values).
export function groupMembers(g: Computed, values: { axis: string; index: number }[]): string[] {
  const parts = values.map((v) => ({ v, x: colOf(g, v.axis) }));
  if (parts.some((p) => !p.x)) return [];
  const out: string[] = [];
  for (let i = 0; i < g.emails.length; i++) if (parts.every((p) => p.x!.col.codes[i] === p.v.index)) out.push(g.emails[i]);
  return out;
}

// A specific group (one value, or two crossed values), whatever its size.
export function valueGroup(g: Computed, values: { axis: string; index: number }[]): BranchGroup | null {
  const parts = values.map((v) => ({ v, x: colOf(g, v.axis) }));
  if (!parts.length || parts.some((p) => !p.x || p.v.index < 0 || p.v.index >= p.x.col.labels.length)) return null;
  const vals = parts.map((p) => ({ axis: p.v.axis, index: p.v.index, label: p.x!.col.labels[p.v.index] }));
  const rules = parts.map((p) => p.x!.col.rules[p.v.index] ?? null);
  const rule = rules.some((r) => r === null) ? null : rules.slice(1).reduce((acc, r) => andRules(acc!, r!), rules[0]);
  const count = groupMembers(g, values).length;
  const name = vals.length === 1 ? vals[0].label : fillPlaceholders(GRAPH_TEXT.pairGroup, { a: vals[0].label, b: vals[1].label });
  return { name, count, share: g.emails.length ? count / g.emails.length : 0, rule, values: vals };
}

export function axisSummaryOf(g: Computed, axis: string): AxisSummary | null {
  return colOf(g, axis)?.s ?? null;
}

export async function rankBranches(ctx: Ctx, briefRaw: string, opts: { useAi?: boolean } = {}): Promise<BranchRanking> {
  const brief = String(briefRaw ?? "").trim();
  if (!brief) throw new UserError(GRAPH_TEXT.errors.briefRequired);
  if (brief.length > GRAPH.branches.briefChars) throw new UserError(GRAPH_TEXT.errors.briefRequired);
  const { g, run: runRow } = ensureGraph(ctx);
  if (!g) throw new UserError(GRAPH_TEXT.errors.noGraph, 409);
  const links = leverLinks(ctx);
  const blocked = (fields: string[]) => links.isBlocked(fields);
  const key = cacheKey(g, runRow?.id ?? null, brief);
  const cached = ctx.scope.one(T.graphRankings, eq(T.graphRankings.key, key));
  if (cached && opts.useAi !== false) return JSON.parse(cached.result) as BranchRanking;
  const base = { brief, runId: runRow?.id ?? null, generatedAt: new Date().toISOString() };
  const rules = ruleRanking(g, brief, blocked);
  if (opts.useAi === false) return { ...base, aiError: null, ...rules };
  let result: BranchRanking;
  try {
    const known = new Set(g.summaries.map((s) => s.id));
    const out = await run(
      ctx.ai,
      {
        task: "graph-branches",
        system: loadPrompt("graph-branches", { maxRecommended: GRAPH.branches.maxRecommended, maxCombos: GRAPH.branches.maxCombos, ...uiLanguageVars(ctx) }),
        user: JSON.stringify(aiInput(g, brief, blocked)),
        schema: BranchesSchema,
        demoKey: "*",
      },
      aiLogger(ctx),
      (v) => {
        // An unknown axis is ignored; the AI is asked again only if nothing usable is left.
        const problems: string[] = [];
        const usable = v.recommended.filter((r) => r.axes.length > 0 && r.axes.every((a) => known.has(a)));
        if (usable.length === 0)
          problems.push(
            "aucun axe recommandé parmi les axes reçus",
            ...v.recommended
              .flatMap((r) => r.axes)
              .filter((a) => !known.has(a))
              .map((a) => `axe inconnu ${a}`),
          );
        if (v.recommended.some((r) => r.axes.length === 0 || r.axes.length > 2)) problems.push("une proposition = un ou deux axes");
        if (WRITING.forbiddenChars.some((c) => JSON.stringify(v).includes(c))) problems.push("Tiret long interdit");
        return problems;
      },
    );
    const recommended: BranchOption[] = [];
    const rejected = new Map<string, string>();
    let combos = 0;
    out.recommended.forEach((r, i) => {
      if (r.axes.some((a) => !known.has(a))) return;
      const axes = [...new Set(r.axes)];
      if (axes.length === 0 || recommended.some((x) => x.id === axes.join("+"))) return;
      // The code has the last word: an axis that is turned off, hollow or too unbalanced is not recommended.
      const hard = axes.map((a) => hardRejection(g, colOf(g, a)!.s, blocked(colOf(g, a)!.s.fields))).find(Boolean);
      if (hard) {
        if (axes.length === 1) rejected.set(axes[0], hard);
        return;
      }
      if (axes.length === 2 && combos >= GRAPH.branches.maxCombos) return;
      if (recommended.length >= GRAPH.branches.maxRecommended + GRAPH.branches.maxCombos) return;
      const o = option(g, axes, strip(r.reason, 400), 1 - i / (out.recommended.length + 1));
      if (o) {
        recommended.push(o);
        if (axes.length === 2) combos++;
      } else if (axes.length === 1) rejected.set(axes[0], GRAPH_TEXT.rejectedReasons.tooSmall);
    });
    for (const r of out.rejected)
      if (known.has(r.axis) && !recommended.some((x) => x.axes.length === 1 && x.axes[0] === r.axis)) rejected.set(r.axis, strip(r.reason, 300));
    // Any axis neither recommended nor rejected by the AI gets the code's reason.
    for (const s of g.summaries) {
      if (recommended.some((x) => x.axes.length === 1 && x.axes[0] === s.id) || rejected.has(s.id)) continue;
      rejected.set(s.id, hardRejection(g, s, blocked(s.fields)) ?? GRAPH_TEXT.rejectedReasons.lowScore);
    }
    if (recommended.length === 0) throw new Error("aucune proposition retenue");
    result = {
      ...base,
      mode: "ai",
      aiError: null,
      contacts: g.emails.length,
      recommended,
      rejected: [...rejected.entries()].map(([axis, reason]) => ({ axis, name: colOf(g, axis)!.s.name, reason })),
    };
  } catch (e) {
    if (e instanceof UserError) throw e;
    return { ...base, aiError: (e as Error).message.slice(0, TRUNCATE.errorChars), ...rules };
  }
  ctx.scope.transaction(() => {
    const v = { key, result: JSON.stringify(result), createdAt: result.generatedAt };
    ctx.scope.upsert(T.graphRankings, v, [T.graphRankings.workspaceId, T.graphRankings.key], v);
    const old = ctx.scope
      .prepare("SELECT key FROM graph_rankings WHERE workspace_id = @ws ORDER BY created_at DESC LIMIT -1 OFFSET @keep")
      .all<{ key: string }>({ keep: GRAPH.branches.cacheEntries });
    for (const o of old) ctx.scope.prepare("DELETE FROM graph_rankings WHERE workspace_id = @ws AND key = @key").run({ key: o.key });
  });
  return result;
}
