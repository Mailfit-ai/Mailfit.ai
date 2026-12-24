import { FIELD_NAMES } from "../../shared/messages.js";
import { COHORTS, HOLDOUT, PLANS, VERSIONS } from "../../shared/config.js";
import { ERR } from "../../shared/messages.js";
import type { Cohort, CohortWithCount, VersionContent } from "../../shared/types.js";
import { absorbSmallCohorts, mergeCohorts, normalizeIds, slugify, withFallbackLast } from "../cohorts/engine.js";
import { loadPrompt } from "../ai/provider.js";
import { CohortProposalSchema, type CohortProposal } from "../ai/schemas.js";
import { dictionaryForAi, run, toCohorts, toQuestions, validateProposal } from "../ai/tasks.js";
import { quotaState, versionsToConsume, type FreeKeys } from "../billing/quota.js";
import { sendSetup, freeKeys } from "../sending/prepare.js";
import { UserError, type Ctx } from "../context.js";
import { requirePermission } from "../accounts/service.js";
import { loadAudience, sendableAudience } from "../audience/service.js";
import { aiLogger } from "../ai/log.js";
import { uiLanguageVars } from "../intelligence/lang.js";
import {
  assertEditable,
  billableCohorts,
  receivingCounts,
  cohortMembers,
  cohortsWithCounts,
  effectiveSender,
  getNlRow,
  parsed,
  saveNl,
  clearVersions,
} from "../newsletters/service.js";
import { getOptions, setOptions } from "../sending/options.js";
import { holdoutState } from "../holdout/state.js";
import { audienceFromGraph, cohortsFromAxes, rankAxes } from "./axes.js";

// Choice of versions: how many, which ones, and what it costs. The AI proposes, the client decides; a group
// accepted or edited by the client is never changed by an AI regrouping.

function isLocked(c: Cohort): boolean {
  return c.status === "accepted" || !!c.edited;
}

// A version goes out for each active group (neither refused, nor "no send", and with readers).
function activeCohorts<T extends CohortWithCount>(list: T[]): T[] {
  return list.filter((c) => !c.skip && !c.refused && c.count > 0);
}

// Closest group: the one the AI named if it still exists, otherwise the one that shares the most
// fields in its rule, otherwise "Tous les autres" (everyone else).
export function closestCohort(cohorts: Cohort[], id: string): string {
  const self = cohorts.find((c) => c.id === id);
  const candidates = cohorts.filter((c) => c.id !== id && !c.refused && !c.skip);
  if (!self) return COHORTS.fallbackId;
  if (self.closest && candidates.some((c) => c.id === self.closest)) return self.closest;
  const attrs = new Set(self.rule.groups.flat().map((p) => p.attr));
  let best: string | null = null;
  let score = 0;
  for (const c of candidates) {
    if (c.isFallback) continue;
    const shared = new Set(
      c.rule.groups
        .flat()
        .map((p) => p.attr)
        .filter((a) => attrs.has(a)),
    ).size;
    if (shared > score) {
      score = shared;
      best = c.id;
    }
  }
  return best ?? COHORTS.fallbackId;
}

// Reduction without AI: the smallest unlocked group joins its closest one, until the wanted number.
export function reduceCohorts(cohorts: Cohort[], initialCounts: Map<string, number>, target: number): Cohort[] {
  let list = withFallbackLast(cohorts);
  const counts = new Map(initialCounts);
  const versions = () => list.filter((c) => !c.skip && !c.refused && (counts.get(c.id) ?? 0) > 0).length;
  for (let guard = 0; versions() > target && guard < 50; guard++) {
    const candidates = list.filter((c) => !c.isFallback && !c.skip && !c.refused && !isLocked(c) && (counts.get(c.id) ?? 0) > 0);
    if (!candidates.length) break;
    const smallest = candidates.reduce((a, b) => ((counts.get(a.id) ?? 0) <= (counts.get(b.id) ?? 0) ? a : b));
    const into = closestCohort(list, smallest.id);
    list = mergeCohorts(list, into, smallest.id);
    counts.set(into, (counts.get(into) ?? 0) + (counts.get(smallest.id) ?? 0));
    counts.delete(smallest.id);
  }
  return list;
}

// ---------- Cost ----------

function freeKeysOf(ctx: Ctx, newsletterId: string): FreeKeys {
  const setup = sendSetup(ctx);
  const sender = effectiveSender(ctx, getNlRow(ctx, newsletterId));
  return freeKeys(setup, sender.fromEmail);
}

export interface VersionCost {
  versions: number;
  holdout: boolean;
  holdoutCounted: boolean;
  consume: number;
  remaining: number;
  after: number;
  enough: boolean;
  plan: string;
  // Plan that would be enough, and number of versions possible with what remains (for "reduce to N").
  nextPlan: string | null;
  reduceTo: number | null;
}

export function versionCost(ctx: Ctx, newsletterId: string): VersionCost {
  const row = getNlRow(ctx, newsletterId);
  // Counts of those who will receive it (subscribers in direct sending, without the readers of the single version), like the send
  // plan: a group without a recipient does not count.
  const list = receivingCounts(ctx, newsletterId, cohortsWithCounts(ctx, parsed(row).cohorts, row.categoryId).list);
  const ids = activeCohorts(list).map((c) => c.id);
  const h = holdoutState(ctx, newsletterId);
  if (h.active && HOLDOUT.countsInQuota) ids.push(HOLDOUT.cohortId);
  const q = quotaState(ctx.db, ctx.orgId, ctx.deps.now(), freeKeysOf(ctx, newsletterId));
  // Versions written by the client's AI: never counted.
  const consume = row.status === "draft" ? versionsToConsume(ctx.db, newsletterId, billableCohorts(ctx, newsletterId, ids)) : 0;
  const enough = consume <= q.remaining;
  const needed = q.used + consume;
  const next = PLANS.find((p) => p.personalizationsPerMonth >= needed && p.personalizationsPerMonth > q.limit);
  return {
    versions: ids.filter((id) => id !== HOLDOUT.cohortId).length,
    holdout: h.active,
    holdoutCounted: h.active && HOLDOUT.countsInQuota,
    consume,
    remaining: q.remaining,
    after: q.remaining - consume,
    enough,
    plan: q.plan,
    nextPlan: enough ? null : (next?.id ?? null),
    reduceTo: enough ? null : q.remaining >= VERSIONS.min ? q.remaining - (h.active && HOLDOUT.countsInQuota ? 1 : 0) : null,
  };
}

// ---------- Number of versions ----------

function clampTarget(n: number): number {
  if (!Number.isFinite(n)) throw new UserError(`${ERR.invalidOption}${FIELD_NAMES.versionCount}`);
  return Math.min(VERSIONS.max, Math.max(VERSIONS.min, Math.round(n)));
}

const sameRule = (a: Cohort, b: Cohort) => JSON.stringify(a.rule) === JSON.stringify(b.rule) && a.angle === b.angle;

// The client chooses the number of versions. With no cohorts yet: the number is kept for the proposal.
// Otherwise the AI regroups or splits again while keeping the locked groups; if it fails, a reduction is done
// by the code (merging the smallest groups into their closest one).
export async function setVersionCount(ctx: Ctx, newsletterId: string, wanted: number): Promise<{ count: number; by: "ai" | "code" | "none"; note: string }> {
  const row = getNlRow(ctx, newsletterId);
  assertEditable(row);
  const target = clampTarget(wanted);
  setOptions(ctx, newsletterId, { versionTarget: target });
  const p = parsed(row);
  if (!p.cohorts.length) return { count: target, by: "none", note: "" };
  const counted = cohortsWithCounts(ctx, p.cohorts, row.categoryId).list;
  const current = activeCohorts(counted).length;
  if (current === target) return { count: current, by: "none", note: "" };
  const counts = new Map(counted.map((c) => [c.id, c.count]));
  let next: Cohort[] | null = null;
  let questions = p.questions;
  let by: "ai" | "code" = "ai";
  let note = "";
  try {
    const proposal = await regroupWithAi(ctx, newsletterId, target);
    next = keepLocked(toCohorts(proposal, p.cohorts), p.cohorts);
    const people = sendableAudience(ctx, getNlRow(ctx, newsletterId).categoryId).profiles;
    const absorbed = absorbSmallCohorts(next, people, ctx.deps.now(), COHORTS.minSize);
    next = absorbed.cohorts;
    questions = toQuestions(proposal, next, p.questions);
    for (const q of p.questions)
      if (q.answer && !questions.some((x) => x.question === q.question) && q.cohortIds.every((id) => next!.some((c) => c.id === id))) questions.push(q);
    note = proposal.countReason ?? "";
  } catch (e) {
    if (e instanceof UserError) throw e;
    if (target > current) throw new UserError(ERR.regroupFailed, 409, "regroupFailed");
    by = "code";
    next = reduceCohorts(p.cohorts, counts, target);
    questions = p.questions.map((q) => ({ ...q, cohortIds: q.cohortIds.filter((id) => next!.some((c) => c.id === id)) })).filter((q) => q.cohortIds.length);
  }
  saveNl(ctx, newsletterId, { cohorts: next, questions });
  if (note) setOptions(ctx, newsletterId, { countReason: note });
  // A version stays valid if its group keeps its rule and its angle.
  const keep = new Set(next.filter((c) => p.cohorts.some((o) => o.id === c.id && sameRule(o, c))).map((c) => c.id));
  keep.add(HOLDOUT.cohortId);
  clearVersions(ctx, newsletterId, keep);
  const after = activeCohorts(cohortsWithCounts(ctx, next, row.categoryId).list).length;
  return { count: after, by, note };
}

// The locked groups (accepted, edited) come back as they are, in their relative place.
function keepLocked(proposed: Cohort[], previous: Cohort[]): Cohort[] {
  const locked = previous.filter((c) => isLocked(c) && !c.isFallback);
  const lockedIds = new Set(locked.map((c) => c.id));
  const others = proposed.filter((c) => !lockedIds.has(c.id) && !c.isFallback);
  const fallback = previous.find((c) => c.isFallback && isLocked(c)) ?? proposed.find((c) => c.isFallback);
  return normalizeIds(withFallbackLast([...locked, ...others, ...(fallback ? [fallback] : [])]));
}

async function regroupWithAi(ctx: Ctx, newsletterId: string, target: number): Promise<CohortProposal> {
  const row = getNlRow(ctx, newsletterId);
  const p = parsed(row);
  const audience = loadAudience(ctx);
  const counted = cohortsWithCounts(ctx, p.cohorts, row.categoryId).list;
  const user = JSON.stringify({
    versionsVoulues: target,
    brief: p.brief,
    dictionnaire: dictionaryForAi(audience.dictionary),
    groupes: counted.map((c) => ({
      id: c.id,
      nom: c.name,
      angle: c.angle,
      groups: c.rule.groups,
      regle: c.ruleText,
      effectif: c.count,
      verrouille: isLocked(c),
      refuse: !!c.refused,
      tousLesAutres: c.isFallback,
    })),
    questions: p.questions.map((q) => ({ id: q.id, cohortIds: q.cohortIds, question: q.question, why: q.why, reponse: q.answer })),
  });
  return run(
    ctx.ai,
    {
      task: "regroup",
      system: loadPrompt("regroup", { minSize: COHORTS.minSize, maxCount: COHORTS.maxCount, ...uiLanguageVars(ctx) }),
      user,
      schema: CohortProposalSchema,
      demoKey: `n${target}`,
    },
    aiLogger(ctx),
    (out) => {
      const problems = validateProposal(out, audience.dictionary);
      const ids = new Set(out.cohorts.map((c) => slugify(c.id)));
      for (const c of counted) if (isLocked(c) && !c.isFallback && !ids.has(c.id)) problems.push(`Groupe verrouillé absent : ${c.id}`);
      return problems;
    },
  );
}

// ---------- Members of a group ----------

export function membersPage(ctx: Ctx, newsletterId: string, cohortId: string, input: { page?: unknown; q?: unknown }) {
  const p = parsed(getNlRow(ctx, newsletterId));
  const list = cohortsWithCounts(ctx, p.cohorts, getNlRow(ctx, newsletterId).categoryId).list;
  const cohort = list.find((c) => c.id === cohortId);
  if (!cohort) throw new UserError(ERR.notFound, 404);
  const members = cohortMembers(ctx, p.cohorts, getNlRow(ctx, newsletterId).categoryId).get(cohortId) ?? [];
  const q = String(input.q ?? "")
    .trim()
    .toLowerCase();
  const filtered = q ? members.filter((m) => m.email.includes(q)) : members;
  const size = VERSIONS.membersPageSize;
  const pages = Math.max(1, Math.ceil(filtered.length / size));
  const page = Math.min(pages, Math.max(1, Math.round(Number(input.page) || 1)));
  // The fields of the rule, to see at a glance why each person is there.
  const fields = [...new Set(cohort.rule.groups.flat().map((x) => x.attr))].filter((a) => !loadAudience(ctx).dictionary.entries.find((e) => e.name === a)?.pii);
  const h = holdoutState(ctx, newsletterId);
  return {
    cohort: { id: cohort.id, name: cohort.name, ruleText: cohort.ruleText, count: cohort.count, refused: cohort.refused ?? null },
    fields,
    total: filtered.length,
    page,
    pages,
    items: filtered.slice((page - 1) * size, page * size).map((m) => ({
      email: m.email,
      values: Object.fromEntries(fields.map((f) => [f, m.attrs[f] ?? null])),
      holdout: h.emails.has(m.email),
    })),
  };
}

// ---------- What changes ----------

export interface ChangeView {
  reference: { cohortId: string; name: string } | null;
  items: {
    cohortId: string;
    name: string;
    count: number;
    differences: Cohort["differences"];
    subject: { text: string; changed: boolean };
    preheader: { text: string; changed: boolean };
    // Paragraphs: those that do not exist in the reference version.
    blocks: { text: string; changed: boolean }[];
    changedShare: number;
  }[];
}

function blockText(b: VersionContent["blocks"][number]): string {
  return [b.title, b.text, ...(b.items ?? [])].filter(Boolean).join(" ").trim();
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

export function changesAgainst(
  items: { cohortId: string; name: string; count: number; differences?: Cohort["differences"]; content: VersionContent }[],
  referenceId: string | null,
): ChangeView {
  const ref =
    items.find((i) => i.cohortId === referenceId) ??
    items.find((i) => i.cohortId === HOLDOUT.cohortId) ??
    items.find((i) => i.cohortId === COHORTS.fallbackId) ??
    null;
  const refBlocks = new Set((ref?.content.blocks ?? []).map((b) => norm(blockText(b))).filter(Boolean));
  return {
    reference: ref ? { cohortId: ref.cohortId, name: ref.name } : null,
    items: items
      .filter((i) => i !== ref)
      .map((i) => {
        const blocks = i.content.blocks
          .map(blockText)
          .filter(Boolean)
          .map((text) => ({ text, changed: !refBlocks.has(norm(text)) }));
        const changed = blocks.filter((b) => b.changed).length;
        return {
          cohortId: i.cohortId,
          name: i.name,
          count: i.count,
          differences: i.differences ?? [],
          subject: { text: i.content.subject, changed: !ref || norm(i.content.subject) !== norm(ref.content.subject) },
          preheader: { text: i.content.preheader, changed: !ref || norm(i.content.preheader) !== norm(ref.content.preheader) },
          blocks,
          changedShare: blocks.length ? Math.round((changed / blocks.length) * 100) : 0,
        };
      }),
  };
}

// ---------- Variation axis ----------

export function axesView(ctx: Ctx, newsletterId: string) {
  const row = getNlRow(ctx, newsletterId);
  const p = parsed(row);
  const o = getOptions(ctx, newsletterId);
  const ranking = rankAxes(ctx, p.brief);
  const alt = new Map((o.axis?.alternatives ?? []).map((a) => [a.id, a]));
  return {
    chosen: o.axis ? { ids: o.axis.ids, reason: o.axis.reason, by: o.axis.by } : null,
    candidates: ranking.candidates.map((c) => {
      const ai = alt.get(c.id);
      return {
        ...c,
        reason: ai?.reason || c.reason,
        discarded: c.discarded || !!ai?.discarded,
        discardReason: c.discardReason ?? (ai?.discarded ? ai.reason : null),
        chosen: !!o.axis?.ids.includes(c.id),
      };
    }),
  };
}

// The client changes the axis (or crosses two): the groups re-form from the axis, by the code. The groups
// of the previous axis go away with it (and their versions).
export function chooseAxis(ctx: Ctx, newsletterId: string, ids: string[]) {
  const row = getNlRow(ctx, newsletterId);
  assertEditable(row);
  const p = parsed(row);
  const wanted = [...new Set(ids.map(String))].slice(0, 2);
  const all = rankAxes(ctx, p.brief).candidates;
  const axes = wanted.map((id) => all.find((c) => c.id === id)).filter((x): x is NonNullable<typeof x> => !!x);
  if (axes.length === 0 || axes.length !== wanted.length) throw new UserError(ERR.notFound, 404);
  const cohorts = cohortsFromAxes(axes, sendableAudience(ctx, row.categoryId).profiles, ctx.deps.now());
  const questions = p.questions.filter((q) => q.answer).map((q) => ({ ...q, cohortIds: [COHORTS.fallbackId] }));
  saveNl(ctx, newsletterId, { cohorts, questions });
  clearVersions(ctx, newsletterId, new Set([HOLDOUT.cohortId]));
  const prev = getOptions(ctx, newsletterId).axis;
  setOptions(ctx, newsletterId, {
    axis: { ids: wanted, reason: "", by: "client", alternatives: prev?.alternatives ?? [] },
    countReason: null,
    versionTarget: null,
  });
  return axesView(ctx, newsletterId);
}

// Newsletter opened from "Écrire à ces contacts" (write to these contacts) in the graph (?axe=&valeur=&axe2=&valeur2=).
export function startFromGraph(ctx: Ctx, newsletterId: string, input: { axis?: unknown; value?: unknown; axis2?: unknown; value2?: unknown }) {
  requirePermission(ctx.role, "editNewsletters");
  const row = getNlRow(ctx, newsletterId);
  assertEditable(row);
  const { cohorts, axes } = audienceFromGraph(ctx, input);
  saveNl(ctx, newsletterId, { cohorts, questions: [] });
  clearVersions(ctx, newsletterId, new Set());
  setOptions(ctx, newsletterId, { axis: { ids: axes, reason: "", by: "client", alternatives: [] }, countReason: null, versionTarget: null });
  return axesView(ctx, newsletterId);
}
