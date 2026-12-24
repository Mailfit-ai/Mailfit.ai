import { AXES_TEXT } from "../../shared/messages.js";
import { COHORTS } from "../../shared/config.js";
import { GRAPH_TEXT } from "../../shared/messages.js";
import { axisSummaryOf, branchGroups, groupMembers, rankingNow, valueGroup, type BranchGroup } from "../graph/branches.js";
import { ensureGraph, leverLinks } from "../graph/service.js";
import { UserError } from "../context.js";
import type { Brief, Cohort, Predicate, Rule } from "../../shared/types.js";
import { attrLabel } from "../../shared/attributes.js";
import { absorbSmallCohorts, assign, makeFallback, normalizeIds, predicateText, ruleText, slugify, type Profile } from "../cohorts/engine.js";
import type { Ctx } from "../context.js";
import { listLevers } from "../intelligence/levers.js";
import { loadAudience, sendableAudience } from "../audience/service.js";

// Variation axes: "for this message, I make versions BY THIS AXIS". The axes
// are those of the contacts graph (all its characteristics, inferred ones included, and its two-axis
// crossings), ranked by `rankingNow` (AI ranking already computed for this brief, otherwise by rules). Without a
// graph, fallback on the account's levers. The numbers of versions and the group sizes come from the computation.

interface AxisGroup {
  name: string;
  rule: Rule;
  ruleText: string;
  count: number;
}

export interface AxisCandidate {
  // Stable identifier of the axis: key of the lever, or "champ:<attribut>" (field:<attribute>) for a detected axis.
  id: string;
  leverId: string | null;
  name: string;
  kind: string;
  // Why make versions by this axis for this brief (or why not).
  reason: string;
  groups: AxisGroup[];
  // Versions this axis would give (groups with readers, plus "Tous les autres" (everyone else) if any remain).
  versions: number;
  coverage: number;
  rank: number;
  discarded: boolean;
  discardReason: string | null;
}

interface AxisRanking {
  candidates: AxisCandidate[];
}

export type RankAxes = (ctx: Ctx, brief: Pick<Brief, "text">) => AxisRanking;

// Words of the brief that point to a type of axis (simple implementation, until the graph exists).
const HINTS: Record<string, RegExp> = {
  offer: /offre|abonnement|formule|plan|tarif|prix|upgrade|montée|équipe|pro\b/i,
  payment: /paiement|factur|résili|renouvel|essai|trial|impayé/i,
  usage: /usage|utilis|connect|inactif|actif|revenir|retour|fonctionnalit|nouveaut/i,
  seniority: /ancien|nouveau|bienvenue|fidél|anniversaire|depuis/i,
  language: /langue|anglais|english|traduction|international/i,
  place: /pays|ville|région|local|événement|salon|webinaire|fuseau|heure/i,
  purchases: /achat|acheté|commande|dépens|panier|montant/i,
  engagement: /lecteur|newsletter|inscrit|abonné à la newsletter/i,
  role: /rôle|poste|fonction|métier|décideur/i,
};

function countGroups(groups: { name: string; rule: Rule }[], people: Profile[], now: Date): AxisGroup[] {
  const cohorts: Cohort[] = normalizeIds([
    ...groups.map((g) => ({ id: slugify(g.name), name: g.name, rule: g.rule, angle: "", isFallback: false, skip: false })),
    makeFallback(),
  ]);
  const members = assign(cohorts, people, now);
  // A group that nobody fills is not shown.
  return cohorts
    .filter((c) => !c.isFallback)
    .map((c) => ({ name: c.name, rule: c.rule, ruleText: ruleText(c), count: members.get(c.id)?.length ?? 0 }))
    .filter((g) => g.count > 0);
}

function versionsOf(groups: AxisGroup[], total: number): number {
  const kept = groups.filter((g) => g.count >= COHORTS.minSize);
  const covered = kept.reduce((a, g) => a + g.count, 0);
  return kept.length + (total - covered > 0 ? 1 : 0);
}

// Simple implementation: the account's levers, then the axes detected in the data. Fallback
// when the graph does not exist (no contact).
const rankAxesFromLevers: RankAxes = (ctx, brief) => {
  const people = sendableAudience(ctx).profiles;
  const now = ctx.deps.now();
  const total = people.length;
  const out: AxisCandidate[] = [];
  const usedFields = new Set<string>();
  for (const l of listLevers(ctx)) {
    if (!l.enabled) continue;
    l.fields.forEach((f) => usedFields.add(f.name));
    const groups = l.available
      ? countGroups(
          l.groups.map((g) => ({ name: g.name, rule: g.rule })),
          people,
          now,
        )
      : [];
    const discardReason = !l.available
      ? AXES_TEXT.fieldsGone
      : groups.filter((g) => g.count >= COHORTS.minSize).length === 0
        ? AXES_TEXT.tooSmall.replace("{n}", String(COHORTS.minSize))
        : null;
    out.push({
      id: l.key,
      leverId: l.id,
      name: l.name,
      kind: l.kind,
      reason: l.description,
      groups,
      versions: versionsOf(groups, total),
      coverage: l.coverage,
      rank: 0,
      discarded: !!discardReason,
      discardReason,
    });
  }
  // Without a lever on a field: the axes detected in the data.
  for (const a of loadAudience(ctx).axes) {
    if (usedFields.has(a.attr)) continue;
    const groups = countGroups(
      a.buckets.map((b) => ({ name: bucketName(a.attr, b.predicate), rule: { groups: [[b.predicate]] } })),
      people,
      now,
    );
    out.push({
      id: `champ:${a.attr}`,
      leverId: null,
      name: attrLabel(a.attr),
      kind: a.kind,
      reason: "",
      groups,
      versions: versionsOf(groups, total),
      coverage: a.coverage,
      rank: 0,
      discarded: false,
      discardReason: null,
    });
  }
  // Ranking: the axis the brief mentions first, then coverage, then a reasonable number of versions.
  const score = (c: AxisCandidate) =>
    (c.discarded ? -10 : 0) + (HINTS[c.kind]?.test(brief.text) ? 2 : 0) + c.coverage + (c.versions >= 2 && c.versions <= 6 ? 0.5 : 0);
  out.sort((a, b) => score(b) - score(a));
  out.forEach((c, i) => (c.rank = i + 1));
  return { candidates: out };
};

function bucketName(_attr: string, p: Predicate): string {
  const text = predicateText(p);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// Crossing of two axes: each pair of groups becomes a group (conditions joined with AND).
export function crossAxes(a: AxisCandidate, b: AxisCandidate): { name: string; rule: Rule }[] {
  const out: { name: string; rule: Rule }[] = [];
  for (const ga of a.groups) {
    for (const gb of b.groups) {
      const groups = ga.rule.groups.flatMap((x) => gb.rule.groups.map((y) => [...x, ...y]));
      out.push({ name: `${ga.name} · ${gb.name}`, rule: { groups } });
    }
  }
  return out;
}

// Groups of an axis (or of a crossing) ready to become cohorts. The angle tells the writing what
// sets the group apart; the ones that are too small join "Tous les autres" (everyone else).
export function cohortsFromAxes(axes: AxisCandidate[], people: Profile[], now: Date): Cohort[] {
  const raw = axes.length >= 2 ? crossAxes(axes[0], axes[1]) : (axes[0]?.groups ?? []).map((g) => ({ name: g.name, rule: g.rule }));
  const label = axes.map((a) => a.name.toLowerCase()).join(AXES_TEXT.labelJoin);
  const cohorts: Cohort[] = normalizeIds([
    ...raw.map((g) => ({
      id: slugify(g.name),
      name: g.name,
      rule: g.rule,
      angle: AXES_TEXT.angle.replace("{label}", label).replace("{rule}", ruleText({ rule: g.rule, isFallback: false })),
      isFallback: false,
      skip: false,
      differences: [{ aspect: "argument" as const, text: g.name }],
      status: "proposed" as const,
    })),
    makeFallback(),
  ]);
  return absorbSmallCohorts(cohorts, people, now, COHORTS.minSize).cohorts;
}

// ---------- The graph axes behind rankAxes ----------

function memberRule(emails: string[]): Rule {
  return { groups: [[{ attr: COHORTS.memberAttr, op: "in", values: emails }]] };
}

export const rankAxes: RankAxes = (ctx, brief) => {
  const now = rankingNow(ctx, brief.text);
  if (!now) return rankAxesFromLevers(ctx, brief);
  const { ranking, g } = now;
  const links = leverLinks(ctx);
  const leverOf = (axes: string[]) => links.of(axes.flatMap((a) => axisSummaryOf(g, a)?.fields ?? []))[0]?.id ?? null;
  const toGroups = (groups: BranchGroup[]): AxisGroup[] =>
    groups.map((gr) => {
      const rule = gr.rule ?? memberRule(groupMembers(g, gr.values));
      return { name: gr.name, rule, ruleText: ruleText({ rule, isFallback: false }), count: gr.count };
    });
  const versions = (groups: unknown[], others: number) => groups.length + (others > 0 ? 1 : 0);
  const out: AxisCandidate[] = [];
  for (const o of ranking.recommended) {
    const s = axisSummaryOf(g, o.axes[0]);
    if (!s || out.some((x) => x.id === o.id)) continue;
    out.push({
      id: o.id,
      leverId: leverOf(o.axes),
      name: o.name,
      kind: s.kind,
      reason: o.reason,
      groups: toGroups(o.groups),
      versions: versions(o.groups, o.others),
      coverage: o.coverage,
      rank: 0,
      discarded: false,
      discardReason: null,
    });
  }
  // The other axes of the graph: selectable if they are only less relevant, discarded with their reason otherwise.
  const soft: AxisCandidate[] = [];
  const hard: AxisCandidate[] = [];
  for (const r of ranking.rejected) {
    const s = axisSummaryOf(g, r.axis);
    if (!s || out.some((x) => x.id === r.axis)) continue;
    const b = branchGroups(g, [r.axis]);
    const lower = r.reason === GRAPH_TEXT.rejectedReasons.lowScore && b.groups.length >= 2;
    const c: AxisCandidate = {
      id: r.axis,
      leverId: leverOf([r.axis]),
      name: r.name,
      kind: s.kind,
      reason: lower ? s.description : "",
      groups: toGroups(b.groups),
      versions: versions(b.groups, b.others),
      coverage: b.coverage,
      rank: 0,
      discarded: !lower,
      discardReason: lower ? null : r.reason,
    };
    (lower ? soft : hard).push(c);
  }
  const all = [...out, ...soft, ...hard];
  all.forEach((c, i) => (c.rank = i + 1));
  return { candidates: all };
};

// An axis identifier from the AI that is not a graph axis (key of a lever, "champ:x") is mapped to
// the graph axis that reads the same fields; otherwise it is kept as is.
export function resolveAxisIds(ctx: Ctx, ids: string[], brief: Pick<Brief, "text">): string[] {
  const candidates = rankAxes(ctx, brief).candidates;
  const known = new Set(candidates.map((c) => c.id));
  const levers = listLevers(ctx);
  return ids.map((id) => {
    if (known.has(id)) return id;
    const fields = id.startsWith("champ:") ? [id.slice(6)] : (levers.find((l) => l.key === id)?.fields.map((f) => f.name) ?? []);
    const hit = fields.length ? candidates.find((c) => !c.id.includes("+") && fields.some((f) => c.id === `t:f-${f}`)) : undefined;
    return hit?.id ?? id;
  });
}

// "Écrire à ces contacts" (write to these contacts) from the graph: the newsletter opens with this audience (one group = these contacts,
// the others receive nothing) and the axis shown in the "Décliné par" (versions by) banner.
export function audienceFromGraph(
  ctx: Ctx,
  input: { axis?: unknown; value?: unknown; axis2?: unknown; value2?: unknown },
): { cohorts: Cohort[]; axes: string[] } {
  const { g } = ensureGraph(ctx);
  const values = [
    { axis: String(input.axis ?? ""), index: Number(input.value) },
    ...(input.axis2 ? [{ axis: String(input.axis2), index: Number(input.value2) }] : []),
  ];
  const group = g && values.every((v) => v.axis && Number.isInteger(v.index)) ? valueGroup(g, values) : null;
  if (!g || !group) throw new UserError(GRAPH_TEXT.errors.axisNotFound, 404);
  const rule = group.rule ?? memberRule(groupMembers(g, values));
  const label = values.map((v) => axisSummaryOf(g, v.axis)!.name.toLowerCase()).join(" et ");
  const fallback = { ...makeFallback(), skip: true };
  const cohorts = normalizeIds([
    {
      id: slugify(group.name),
      name: group.name,
      rule,
      angle: GRAPH_TEXT.writeAngle.replace("{name}", group.name).replace("{axes}", label),
      isFallback: false,
      skip: false,
      status: "accepted" as const,
    },
    fallback,
  ]);
  return { cohorts, axes: values.map((v) => v.axis) };
}
