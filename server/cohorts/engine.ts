import type { Attributes, AttrValue, Cohort, Predicate, Rule } from "../../shared/types.js";
import { attrLabel, slugAttr, valueLabel } from "../../shared/attributes.js";
import { COHORTS, TIME } from "../../shared/config.js";
import { GRAPH_TEXT, RULE_TEXT } from "../../shared/messages.js";
import { currentLocale } from "../i18n.js";
import { fillKnownPlaceholders } from "../lib/text.js";
import { isMissing } from "../../shared/types.js";

const fmtCount = (tpl: string, n: number) => tpl.replace("{n}", String(n));

export interface Profile {
  email: string;
  attrs: Attributes;
}

function norm(v: AttrValue): string {
  return String(v).trim().toLowerCase();
}

function toNumber(v: AttrValue | string): number | null {
  if (v === null || v === "" || typeof v === "boolean") return null;
  const n = typeof v === "number" ? v : Number(String(v).replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

function toTime(v: AttrValue | string): number | null {
  if (v === null || v === "" || typeof v === "boolean" || typeof v === "number") return null;
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
}

// Deterministic evaluation of a condition. A missing attribute only matches "does not exist".
// A field's value: by its exact name, otherwise by its canonical name. A rule on "métier" finds the
// imported field "metier", and a rule on "metier" finds the "métier" field of a source that keeps its
// names. The canonical name index is computed once per record.
const slugOf = new Map<string, string>();
const canonical = new WeakMap<Attributes, Map<string, string>>();
const slug = (name: string) => {
  let s = slugOf.get(name);
  if (s === undefined) slugOf.set(name, (s = slugAttr(name)));
  return s;
};
function attrValue(attrs: Attributes, name: string): Attributes[string] | undefined {
  if (name in attrs) return attrs[name];
  let index = canonical.get(attrs);
  if (!index) {
    index = new Map();
    for (const k of Object.keys(attrs)) if (!index.has(slug(k))) index.set(slug(k), k);
    canonical.set(attrs, index);
  }
  const k = index.get(slug(name));
  return k === undefined ? undefined : attrs[k];
}

export function evalPredicate(p: Predicate, attrs: Attributes, now: Date, email?: string): boolean {
  // Membership in a graph branch, by address.
  if (p.attr === COHORTS.memberAttr) return !!email && p.op === "in" && p.values.includes(email.toLowerCase());
  const v = attrValue(attrs, p.attr);
  if (p.op === "not_exists") return isMissing(v);
  if (isMissing(v)) return false;
  const value = v as AttrValue;
  const first = p.values[0] ?? "";
  switch (p.op) {
    case "exists":
      return true;
    case "eq":
      return norm(value) === norm(first);
    case "neq":
      return norm(value) !== norm(first);
    case "in":
      return p.values.some((x) => norm(x) === norm(value));
    case "not_in":
      return !p.values.some((x) => norm(x) === norm(value));
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      const a = toNumber(value);
      const b = toNumber(first);
      if (a === null || b === null) return false;
      if (p.op === "gt") return a > b;
      if (p.op === "gte") return a >= b;
      if (p.op === "lt") return a < b;
      return a <= b;
    }
    case "before":
    case "after": {
      const a = toTime(value);
      const b = toTime(first);
      if (a === null || b === null) return false;
      return p.op === "before" ? a < b : a > b;
    }
    case "within_days":
    case "older_than_days": {
      const a = toTime(value);
      const days = toNumber(first);
      if (a === null || days === null) return false;
      const limit = now.getTime() - days * TIME.dayMs;
      return p.op === "within_days" ? a >= limit : a < limit;
    }
  }
}

export function evalRule(rule: Rule, attrs: Attributes, now: Date, email?: string): boolean {
  return rule.groups.some((g) => g.length > 0 && g.every((p) => evalPredicate(p, attrs, now, email)));
}

// First cohort whose rule is true; otherwise the "Everyone else" cohort.
// Refused cohort: "closest" sends its readers to the designated group (chain followed, loop = "Everyone
// else"); "Everyone else" removes it from the rules (its readers follow the other rules); "nothing" keeps them
// in the cohort, which receives no email (skip).
export function cohortOf(cohorts: Cohort[], attrs: Attributes, now: Date, email?: string): string {
  const fb = cohorts.find((c) => c.isFallback);
  const fallbackId = fb ? fb.id : COHORTS.fallbackId;
  for (const c of cohorts) {
    if (c.isFallback) continue;
    if (c.refused?.to === "fallback") continue;
    if (evalRule(c.rule, attrs, now, email)) return routed(cohorts, c.id, fallbackId);
  }
  return fallbackId;
}

function routed(cohorts: Cohort[], id: string, fallbackId: string = COHORTS.fallbackId): string {
  const seen = new Set<string>();
  let cur = cohorts.find((c) => c.id === id);
  while (cur && cur.refused?.to === "closest") {
    if (seen.has(cur.id)) return fallbackId;
    seen.add(cur.id);
    const next = cur.refused.target ? cohorts.find((c) => c.id === cur!.refused!.target) : undefined;
    if (!next || next.refused?.to === "fallback") return fallbackId;
    cur = next;
  }
  return cur ? cur.id : fallbackId;
}

export function assign(cohorts: Cohort[], profiles: Profile[], now: Date): Map<string, Profile[]> {
  const ordered = withFallbackLast(cohorts);
  const out = new Map<string, Profile[]>(ordered.map((c) => [c.id, []]));
  for (const p of profiles) out.get(cohortOf(ordered, p.attrs, now, p.email))!.push(p);
  return out;
}

export function makeFallback(): Cohort {
  return {
    id: COHORTS.fallbackId,
    name: RULE_TEXT.fallbackName,
    rule: { groups: [] },
    angle: RULE_TEXT.fallbackAngle,
    isFallback: true,
    skip: false,
  };
}

// Ensures a single "Everyone else" cohort exists, always last.
export function withFallbackLast(cohorts: Cohort[]): Cohort[] {
  const regular = cohorts.filter((c) => !c.isFallback);
  const fb = cohorts.find((c) => c.isFallback) ?? makeFallback();
  return [...regular, fb];
}

// ---------- Rule in plain language ----------

function q(v: string): string {
  return fillKnownPlaceholders(RULE_TEXT.quote, { v });
}

function fmtDate(v: string): string {
  const t = Date.parse(v);
  if (!Number.isFinite(t)) return v;
  return new Date(t).toLocaleDateString(currentLocale(), { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "UTC" });
}

// Rule in plain language, in the request language (RULE_TEXT, shared/messages.ts).
export function predicateText(p: Predicate): string {
  if (p.attr === COHORTS.memberAttr) return fmtCount(GRAPH_TEXT.memberRule, p.values.length);
  const R = RULE_TEXT;
  const a = attrLabel(p.attr);
  const v = p.values.map((x) => valueLabel(p.attr, x));
  const first = v[0] ?? "";
  const one = (tpl: string, value = first) => fillKnownPlaceholders(tpl, { a, v: value });
  switch (p.op) {
    case "eq":
      return one(R.eq, q(first));
    case "neq":
      return one(R.neq, q(first));
    case "in":
      return v.length === 1
        ? one(R.eq, q(first))
        : fillKnownPlaceholders(R.inMany, { a, list: v.slice(0, -1).map(q).join(R.listSeparator), last: q(v[v.length - 1]) });
    case "not_in":
      return v.length === 1 ? one(R.neq, q(first)) : fillKnownPlaceholders(R.notInMany, { a, list: v.map(q).join(R.norSeparator) });
    case "gt":
      return one(R.gt);
    case "gte":
      return one(R.gte);
    case "lt":
      return one(R.lt);
    case "lte":
      return one(R.lte);
    case "before":
      return one(R.before, fmtDate(first));
    case "after":
      return one(R.after, fmtDate(first));
    case "within_days":
      return one(R.withinDays);
    case "older_than_days":
      return one(R.olderThanDays);
    case "exists":
      return one(R.exists);
    case "not_exists":
      return one(R.notExists);
  }
}

export function ruleText(c: Pick<Cohort, "rule" | "isFallback">): string {
  if (c.isFallback) return RULE_TEXT.fallback;
  const groups = c.rule.groups.filter((g) => g.length > 0);
  if (groups.length === 0) return RULE_TEXT.empty;
  const parts = groups.map((g) => g.map(predicateText).join(RULE_TEXT.and));
  if (parts.length === 1) return capitalize(parts[0]);
  return capitalize(parts.map((p) => `(${p})`).join(RULE_TEXT.or));
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// ---------- Editing operations (code, not AI) ----------

export function mergeCohorts(cohorts: Cohort[], keepId: string, otherId: string): Cohort[] {
  const keep = cohorts.find((c) => c.id === keepId);
  const other = cohorts.find((c) => c.id === otherId);
  if (!keep || !other || keep.id === other.id) throw new Error("Cohortes introuvables");
  if (other.isFallback) throw new Error("La cohorte « Tous les autres » ne se fusionne pas");
  if (keep.isFallback) return cohorts.filter((c) => c.id !== otherId);
  const merged: Cohort = { ...keep, rule: { groups: [...keep.rule.groups, ...other.rule.groups] }, edited: true };
  // A group refused toward the one being merged follows the merge.
  return cohorts
    .filter((c) => c.id !== otherId)
    .map((c) => (c.id === keepId ? merged : c.refused?.target === otherId ? { ...c, refused: { ...c.refused, target: keepId } } : c));
}

export function moveCohort(cohorts: Cohort[], id: string, delta: -1 | 1): Cohort[] {
  const list = withFallbackLast(cohorts);
  const i = list.findIndex((c) => c.id === id);
  const j = i + delta;
  if (i < 0 || list[i].isFallback || j < 0 || j >= list.length - 1) return list;
  const copy = [...list];
  [copy[i], copy[j]] = [copy[j], copy[i]];
  return copy;
}

export function removeCohort(cohorts: Cohort[], id: string): Cohort[] {
  const c = cohorts.find((x) => x.id === id);
  if (!c || c.isFallback) throw new Error("Cette cohorte ne peut pas être supprimée");
  return cohorts.filter((x) => x.id !== id);
}

// Merges cohorts below the threshold into "Everyone else". Returns the merged names.
export function absorbSmallCohorts(cohorts: Cohort[], profiles: Profile[], now: Date, minSize: number): { cohorts: Cohort[]; absorbed: string[] } {
  let list = withFallbackLast(cohorts);
  const absorbed: string[] = [];
  for (;;) {
    const counts = assign(list, profiles, now);
    const small = list.find((c) => !c.isFallback && (counts.get(c.id)?.length ?? 0) < minSize);
    if (!small) break;
    absorbed.push(small.name);
    list = list.filter((c) => c.id !== small.id);
  }
  return { cohorts: list, absorbed };
}

export function slugify(s: string): string {
  return (
    s
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40) || "cohorte"
  );
}

// Unique and stable ids, the "Everyone else" cohort keeping its own.
export function normalizeIds(cohorts: Cohort[]): Cohort[] {
  const seen = new Set<string>();
  return cohorts.map((c) => {
    if (c.isFallback) return { ...c, id: COHORTS.fallbackId };
    let id = slugify(c.id || c.name);
    if (id === COHORTS.fallbackId) id = `${id}-2`;
    let n = 2;
    const base = id;
    while (seen.has(id)) id = `${base}-${n++}`;
    seen.add(id);
    return { ...c, id };
  });
}
