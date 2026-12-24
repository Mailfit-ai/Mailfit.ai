import { currentLocale } from "../i18n.js";
import { AXES, ENRICH, FREE_GUARD, GRAPH, MERGE, PRODUCT, SITE_READ, TIME } from "../../shared/config.js";
import { GRAPH_TEXT } from "../../shared/messages.js";
import { attrLabel, VALUE_LABELS } from "../../shared/attributes.js";
import { OPERATORS, type AttrValue, type Dictionary, type Predicate, type Rule, isMissing } from "../../shared/types.js";
import { evalRule, ruleText, type Profile } from "../cohorts/engine.js";
import { fillPlaceholders } from "../lib/text.js";

// Trait engine. A trait is a stored DEFINITION (method + parameters) that
// the code runs on each contact: never the AI. Methods:
// - value: the value of a field (the most frequent ones, the rest in "Others");
// - numberBuckets: brackets of a number (increasing bounds);
// - dateBuckets: age brackets of a date, in days (seniority, recency);
// - rules: named groups, each one a rule of the cohort engine (first that matches, or all: "multi");
// - builtin: computed by the code from the address, the country, the sources or the first name.
// Each value keeps, when possible, the exact cohort engine rule that describes it: a branch of the
// graph becomes a cohort with no translation.

export const UNKNOWN = 255;

type BuiltinName = "emailType" | "domainSize" | "zone" | "timezone" | "sources" | "gender";
export type TraitSpec =
  | { method: "value"; field: string }
  | { method: "numberBuckets"; field: string; bounds: number[]; labels: string[] }
  | { method: "dateBuckets"; field: string; days: number[]; labels: string[]; recency?: boolean }
  | { method: "rules"; rules: { label: string; groups: Predicate[][] }[]; multi: boolean; otherLabel: string | null }
  | { method: "builtin"; name: BuiltinName; field?: string };

type TraitOrigin = "system" | "ai" | "client";

export interface TraitDef {
  id: string;
  key: string;
  origin: TraitOrigin;
  name: string;
  description: string;
  kind: string;
  spec: TraitSpec;
  confidence: "high" | "medium" | "low";
  enabled: boolean;
  edited: boolean;
  clientText: string | null;
  position: number;
}

// What the engine receives besides the contacts.
export interface TraitEnv {
  now: Date;
  // Sources that know each contact (labels).
  sourcesOf?: (email: string) => string[];
  // Gender inferred per distinct first name (normalized key).
  names?: Map<string, { gender: string; confidence: number }>;
  // Manual corrections: email -> trait key -> label.
  overrides?: Map<string, Map<string, string>>;
}

export interface TraitColumn {
  def: TraitDef;
  labels: string[];
  unknownLabel: string;
  codes: Uint8Array;
  // Exact rule of each value (null if it cannot be written as a cohort rule: address, sources, gender).
  rules: (Rule | null)[];
  fields: string[];
  // Confidence per contact (inferred gender); otherwise that of the definition.
  confidence?: Float32Array;
}

// ---------- Tools ----------

const lower = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
const tokens = (name: string) =>
  lower(name.replace(/([a-z])([A-Z])/g, "$1_$2"))
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
const hasHint = (name: string, words: readonly string[]) => {
  const t = tokens(name);
  return words.some((w) => t.includes(w) || t.some((x) => x.startsWith(w)));
};
const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
// Languages: numbers in graph labels in the workspace language (the graph is computed in that language).
// Country as an ISO code (enrichment): name in the workspace language.
const countryName = (code: string) => {
  try {
    return new Intl.DisplayNames([currentLocale()], { type: "region" }).of(code) ?? code;
  } catch {
    return code;
  }
};
const fmtNum = (n: number) => new Intl.NumberFormat(currentLocale()).format(n).replace(/\u202f/g, "\u00a0");

export function specFields(spec: TraitSpec): string[] {
  switch (spec.method) {
    case "value":
    case "numberBuckets":
    case "dateBuckets":
      return [spec.field];
    case "rules":
      return [...new Set(spec.rules.flatMap((r) => r.groups.flat().map((p) => p.attr)))];
    case "builtin":
      return spec.field ? [spec.field] : [];
  }
}

// Readable duration: 30 -> "1 month", 730 -> "2 years".
function humanDays(d: number): string {
  if (d < 60) return fillPlaceholders(d === 1 ? GRAPH_TEXT.days.day : GRAPH_TEXT.days.days, { n: d });
  if (d < 365) return fillPlaceholders(GRAPH_TEXT.days.month, { n: Math.round(d / 30) });
  const y = Math.round(d / 365);
  return fillPlaceholders(y === 1 ? GRAPH_TEXT.days.year : GRAPH_TEXT.days.years, { n: y });
}

export function bucketLabels(bounds: number[], kind: "age" | "recency" | "number"): string[] {
  const t = kind === "age" ? GRAPH_TEXT.ageBuckets : kind === "recency" ? GRAPH_TEXT.recencyBuckets : GRAPH_TEXT.numberBuckets;
  const show = (n: number) => (kind === "number" ? fmtNum(n) : humanDays(n));
  const out = [fillPlaceholders(t.first, { a: show(bounds[0]) })];
  for (let i = 1; i < bounds.length; i++) out.push(fillPlaceholders(t.middle, { a: show(bounds[i - 1]), b: show(bounds[i]) }));
  out.push(fillPlaceholders(t.last, { a: show(bounds[bounds.length - 1]) }));
  return out;
}

function personalDomain(domain: string): boolean {
  return (
    (FREE_GUARD.consumerDomains as readonly string[]).includes(domain) ||
    (SITE_READ.consumerDomains as readonly string[]).includes(domain) ||
    (GRAPH.examplePersonalDomains as readonly string[]).includes(domain)
  );
}

const domainOf = (email: string) => email.slice(email.lastIndexOf("@") + 1).toLowerCase();

// Key of a first name: first word, without accents, lower case. "Jean-Marc" stays whole.
export function nameKey(raw: AttrValue | undefined): string | null {
  if (typeof raw !== "string") return null;
  const first = raw.trim().split(/\s+/)[0] ?? "";
  const k = lower(first).replace(/[^a-z-]/g, "");
  return k.length >= 2 ? k.slice(0, GRAPH.gender.nameChars) : null;
}

export function firstNameField(dict: Dictionary): string | null {
  const names = new Set(dict.entries.map((e) => e.name));
  return (MERGE.firstNameAttrs as readonly string[]).find((f) => names.has(f)) ?? null;
}

function countryField(dict: Dictionary): string | null {
  const e = dict.entries.find((x) => ["country", "pays", "country_code"].includes(x.name.toLowerCase()) && x.filled > 0);
  return e?.name ?? null;
}

// ---------- Checking a definition ----------

function usableFields(dict: Dictionary): Map<string, Dictionary["entries"][number]> {
  return new Map(dict.entries.filter((e) => !e.pii).map((e) => [e.name, e]));
}

// Problems with a definition (empty = runnable). Fields must exist and must not be personal.
export function specProblems(spec: TraitSpec, dict: Dictionary): string[] {
  const usable = usableFields(dict);
  const out: string[] = [];
  const label = (s: string) => {
    if (!s.trim()) out.push("libellé vide");
    if (s.length > GRAPH.traits.labelChars) out.push(`libellé trop long « ${s} »`);
  };
  const field = (f: string, types?: string[]) => {
    const e = usable.get(f);
    if (!e) out.push(`champ inconnu ou personnel ${f}`);
    else if (types && !types.includes(e.type)) out.push(`champ ${f} de type ${e.type}`);
  };
  const ascending = (xs: number[]) => xs.every((x, i) => Number.isFinite(x) && (i === 0 || x > xs[i - 1]));
  switch (spec.method) {
    case "value":
      field(spec.field);
      break;
    case "numberBuckets":
      field(spec.field, ["number"]);
      if (spec.bounds.length === 0 || spec.bounds.length > GRAPH.traits.maxBounds || !ascending(spec.bounds)) out.push("bornes invalides");
      if (spec.labels.length !== spec.bounds.length + 1) out.push("il faut un libellé de plus que de bornes");
      spec.labels.forEach(label);
      break;
    case "dateBuckets":
      field(spec.field, ["date"]);
      if (spec.days.length === 0 || spec.days.length > GRAPH.traits.maxBounds || !ascending(spec.days) || spec.days[0] <= 0) out.push("jours invalides");
      if (spec.labels.length !== spec.days.length + 1) out.push("il faut un libellé de plus que de bornes");
      spec.labels.forEach(label);
      break;
    case "rules":
      if (spec.rules.length === 0 || spec.rules.length > GRAPH.traits.maxRules) out.push("nombre de groupes");
      for (const r of spec.rules) {
        label(r.label);
        if (r.groups.length === 0 || r.groups.some((g) => g.length === 0)) out.push(`règle vide pour ${r.label}`);
        for (const p of r.groups.flat()) {
          field(p.attr);
          if (!OPERATORS.includes(p.op)) out.push(`opérateur ${p.op}`);
          if (p.op !== "exists" && p.op !== "not_exists" && p.values.length === 0) out.push(`valeur manquante pour ${p.attr}`);
        }
      }
      if (spec.otherLabel) label(spec.otherLabel);
      break;
    case "builtin":
      break;
  }
  return out;
}

// ---------- Execution ----------

function valueColumn(def: TraitDef, field: string, profiles: Profile[]): Omit<TraitColumn, "def" | "fields" | "unknownLabel"> {
  const counts = new Map<string, number>();
  for (const p of profiles) {
    const v = p.attrs[field];
    if (isMissing(v)) continue;
    const k = String(v).trim();
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const overflow = sorted.length > GRAPH.maxValues;
  const top = sorted.slice(0, overflow ? GRAPH.maxValues - 1 : GRAPH.maxValues).map(([k]) => k);
  // Known values in plain words ("month" becomes "Monthly"); the others as is.
  const show = (k: string) =>
    k === "true"
      ? GRAPH_TEXT.yes
      : k === "false"
        ? GRAPH_TEXT.no
        : VALUE_LABELS[field]?.[k]
          ? cap(VALUE_LABELS[field][k])
          : (ENRICH.countryAttrs as readonly string[]).includes(field)
            ? countryName(k)
            : k;
  const labels = top.map(show);
  const rules: (Rule | null)[] = top.map((k) => ({ groups: [[{ attr: field, op: "eq", values: [k] }]] }));
  if (overflow) {
    labels.push(GRAPH_TEXT.other);
    rules.push({
      groups: [
        [
          { attr: field, op: "exists", values: [] },
          { attr: field, op: "not_in", values: top },
        ],
      ],
    });
  }
  const index = new Map(top.map((k, i) => [k, i]));
  const codes = new Uint8Array(profiles.length).fill(UNKNOWN);
  profiles.forEach((p, i) => {
    const v = p.attrs[field];
    if (isMissing(v)) return;
    const k = String(v).trim();
    codes[i] = index.get(k) ?? (overflow ? labels.length - 1 : UNKNOWN);
  });
  return { labels, rules, codes };
}

function toNumber(v: AttrValue | undefined): number | null {
  if (isMissing(v) || typeof v === "boolean") return null;
  const n = typeof v === "number" ? v : Number(String(v).replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

function toTime(v: AttrValue | undefined): number | null {
  if (isMissing(v) || typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

function numberRules(field: string, bounds: number[]): Rule[] {
  const s = (n: number) => String(n);
  const out: Rule[] = [{ groups: [[{ attr: field, op: "lt", values: [s(bounds[0])] }]] }];
  for (let i = 1; i < bounds.length; i++)
    out.push({
      groups: [
        [
          { attr: field, op: "gte", values: [s(bounds[i - 1])] },
          { attr: field, op: "lt", values: [s(bounds[i])] },
        ],
      ],
    });
  out.push({ groups: [[{ attr: field, op: "gte", values: [s(bounds[bounds.length - 1])] }]] });
  return out;
}

function dateRules(field: string, days: number[]): Rule[] {
  const s = (n: number) => String(n);
  const out: Rule[] = [{ groups: [[{ attr: field, op: "within_days", values: [s(days[0])] }]] }];
  for (let i = 1; i < days.length; i++)
    out.push({
      groups: [
        [
          { attr: field, op: "older_than_days", values: [s(days[i - 1])] },
          { attr: field, op: "within_days", values: [s(days[i])] },
        ],
      ],
    });
  out.push({ groups: [[{ attr: field, op: "older_than_days", values: [s(days[days.length - 1])] }]] });
  return out;
}

function andRules(a: Rule, b: Rule): Rule {
  const groups: Predicate[][] = [];
  for (const x of a.groups) for (const y of b.groups) groups.push([...x, ...y]);
  return { groups };
}
export { andRules };

function builtinColumn(def: TraitDef, name: BuiltinName, field: string | undefined, profiles: Profile[], env: TraitEnv) {
  const n = profiles.length;
  const codes = new Uint8Array(n).fill(UNKNOWN);
  let labels: string[] = [];
  let rules: (Rule | null)[] = [];
  let confidence: Float32Array | undefined;
  if (name === "emailType") {
    labels = [GRAPH_TEXT.emailType.company, GRAPH_TEXT.emailType.personal];
    rules = [null, null];
    profiles.forEach((p, i) => (codes[i] = personalDomain(domainOf(p.email)) ? 1 : 0));
  } else if (name === "domainSize") {
    const sizes = new Map<string, number>();
    for (const p of profiles) {
      const d = domainOf(p.email);
      if (!personalDomain(d)) sizes.set(d, (sizes.get(d) ?? 0) + 1);
    }
    const b = GRAPH.domainSizeBounds as readonly number[];
    labels = [GRAPH_TEXT.domainSize.single];
    for (let i = 0; i < b.length - 1; i++) labels.push(fillPlaceholders(GRAPH_TEXT.domainSize.range, { from: b[i], to: b[i + 1] - 1 }));
    labels.push(fillPlaceholders(GRAPH_TEXT.domainSize.atLeast, { from: b[b.length - 1] }));
    rules = labels.map(() => null);
    profiles.forEach((p, i) => {
      const s = sizes.get(domainOf(p.email));
      if (s === undefined) return;
      codes[i] = b.filter((x) => s >= x).length;
    });
  } else if (name === "zone" || name === "timezone") {
    const f = field ?? "country";
    const keyOf = (code: string) => {
      const info = GRAPH.countries[code];
      return info ? (name === "zone" ? info.zone : info.tz) : null;
    };
    const keys: string[] = [];
    const members = new Map<string, Set<string>>();
    const perProfile = profiles.map((p) => {
      const raw = p.attrs[f];
      if (typeof raw !== "string") return null;
      const code = raw.trim().toUpperCase();
      const k = keyOf(code);
      if (!k) return null;
      if (!members.has(k)) {
        members.set(k, new Set());
        keys.push(k);
      }
      members.get(k)!.add(String(raw).trim());
      return k;
    });
    const counts = new Map<string, number>();
    perProfile.forEach((k) => k && counts.set(k, (counts.get(k) ?? 0) + 1));
    keys.sort((a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0));
    labels = keys.map((k) => (name === "zone" ? (GRAPH_TEXT.zones[k] ?? k) : k));
    rules = keys.map((k) => ({ groups: [[{ attr: f, op: "in", values: [...members.get(k)!] }]] }));
    const idx = new Map(keys.map((k, i) => [k, i]));
    perProfile.forEach((k, i) => k && (codes[i] = idx.get(k)!));
  } else if (name === "sources") {
    const combos = new Map<string, number>();
    const per = profiles.map((p) => {
      const s = (env.sourcesOf?.(p.email) ?? []).slice().sort().join(" + ");
      if (s) combos.set(s, (combos.get(s) ?? 0) + 1);
      return s;
    });
    labels = [...combos.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, GRAPH.maxValues)
      .map(([k]) => k);
    rules = labels.map(() => null);
    const idx = new Map(labels.map((k, i) => [k, i]));
    per.forEach((s, i) => s && idx.has(s) && (codes[i] = idx.get(s)!));
  } else if (name === "gender") {
    labels = [GRAPH_TEXT.gender.female, GRAPH_TEXT.gender.male];
    rules = [null, null];
    confidence = new Float32Array(n);
    const f = field ?? "first_name";
    profiles.forEach((p, i) => {
      const k = nameKey(p.attrs[f]);
      const g = k ? env.names?.get(k) : undefined;
      if (!g) return;
      confidence![i] = g.confidence;
      if (g.confidence < GRAPH.gender.minConfidence) return;
      if (g.gender === "f") codes[i] = 0;
      else if (g.gender === "m") codes[i] = 1;
    });
  }
  return { labels, rules, codes, confidence };
}

// Runs a definition on all contacts. Manual corrections win.
export function computeTrait(def: TraitDef, profiles: Profile[], env: TraitEnv): TraitColumn {
  const spec = def.spec;
  const fields = specFields(spec);
  const n = profiles.length;
  let labels: string[] = [];
  let rules: (Rule | null)[] = [];
  let codes: Uint8Array = new Uint8Array(n).fill(UNKNOWN);
  let confidence: Float32Array | undefined;
  let unknownLabel: string = GRAPH_TEXT.unknown;
  if (spec.method === "value") {
    ({ labels, rules, codes } = valueColumn(def, spec.field, profiles));
  } else if (spec.method === "numberBuckets") {
    labels = spec.labels.slice();
    rules = numberRules(spec.field, spec.bounds);
    profiles.forEach((p, i) => {
      const v = toNumber(p.attrs[spec.field]);
      if (v !== null) codes[i] = spec.bounds.filter((b) => v >= b).length;
    });
  } else if (spec.method === "dateBuckets") {
    labels = spec.labels.slice();
    rules = dateRules(spec.field, spec.days);
    const now = env.now.getTime();
    profiles.forEach((p, i) => {
      const t = toTime(p.attrs[spec.field]);
      if (t === null) return;
      const age = (now - t) / TIME.dayMs;
      // Same split as the rules: "less than N days" = age <= N.
      codes[i] = spec.days.filter((d) => age > d).length;
    });
  } else if (spec.method === "rules") {
    if (!spec.multi) {
      labels = spec.rules.map((r) => r.label);
      rules = spec.rules.map((r) => ({ groups: r.groups }));
      if (spec.otherLabel) {
        labels.push(spec.otherLabel);
        rules.push(null);
      }
      profiles.forEach((p, i) => {
        const k = spec.rules.findIndex((r) => evalRule({ groups: r.groups }, p.attrs, env.now));
        if (k >= 0) codes[i] = k;
        else if (spec.otherLabel) codes[i] = labels.length - 1;
      });
    } else {
      // Several groups at once (purchased options): the combination is the value.
      const per = profiles.map((p) => spec.rules.filter((r) => evalRule({ groups: r.groups }, p.attrs, env.now)).map((r) => r.label));
      const combos = new Map<string, number>();
      const keyOf = (ls: string[]) => (ls.length === 0 ? (spec.otherLabel ?? "") : ls.join(" + "));
      per.forEach((ls) => {
        const k = keyOf(ls);
        if (k) combos.set(k, (combos.get(k) ?? 0) + 1);
      });
      const sorted = [...combos.entries()].sort((a, b) => b[1] - a[1]);
      const overflow = sorted.length > GRAPH.maxValues;
      labels = sorted.slice(0, overflow ? GRAPH.maxValues - 1 : GRAPH.maxValues).map(([k]) => k);
      rules = labels.map((k) => {
        // Exactly these groups: the rule is only kept for a value with a single group and no other possible group.
        const one = spec.rules.find((r) => r.label === k);
        return one && spec.rules.length === 1 ? { groups: one.groups } : null;
      });
      if (overflow) {
        labels.push(GRAPH_TEXT.other);
        rules.push(null);
      }
      const idx = new Map(labels.map((k, i) => [k, i]));
      per.forEach((ls, i) => {
        const k = keyOf(ls);
        if (!k) return;
        codes[i] = idx.get(k) ?? (overflow ? labels.length - 1 : UNKNOWN);
      });
    }
  } else if (spec.method === "builtin") {
    ({ labels, rules, codes, confidence } = builtinColumn(def, spec.name, spec.field, profiles, env));
    if (spec.name === "gender") unknownLabel = GRAPH_TEXT.gender.unknown;
  }
  // Manual corrections (inferred gender): the value must be a known value of the trait.
  if (env.overrides?.size) {
    profiles.forEach((p, i) => {
      const o = env.overrides!.get(p.email)?.get(def.key);
      if (o === undefined) return;
      const k = labels.indexOf(o);
      codes[i] = k >= 0 ? k : UNKNOWN;
      if (confidence) confidence[i] = 1;
    });
  }
  return { def, labels: labels.map((l) => l.slice(0, GRAPH.traits.labelChars * 2)), unknownLabel, codes, rules, fields, confidence };
}

// ---------- Mechanical traits (before any AI) ----------

function kindOf(field: string): string {
  for (const [kind, words] of Object.entries(GRAPH.kindHints)) if (hasHint(field, words)) return kind;
  return "other";
}

function roundNice(n: number): number {
  const abs = Math.abs(n);
  const step = abs >= 10_000 ? 1000 : abs >= 1000 ? 100 : abs >= 100 ? 10 : abs >= 20 ? 5 : 1;
  return Math.round(n / step) * step;
}

export function quantileBounds(values: number[]): number[] {
  const sorted = values.slice().sort((a, b) => a - b);
  const q = (x: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * x)))];
  const out: number[] = [];
  for (const x of GRAPH.numberQuantiles) {
    const b = roundNice(q(x));
    if (b > sorted[0] && (out.length === 0 || b > out[out.length - 1])) out.push(b);
  }
  // An empty bracket (discrete values, like prices) disappears: its upper bound is removed.
  return out.filter((b, i) => sorted.some((v) => v >= (i === 0 ? -Infinity : out[i - 1]) && v < b));
}

type SystemTrait = Omit<TraitDef, "id" | "enabled" | "edited" | "clientText" | "position"> & { origin: "system" };

// What the code derives from the fields on its own: one trait per usable field, plus those read
// from the address, the country and the sources. Names come from the known attribute labels.
// example: the workspace uses the sample data (labels of their fields), passed by the caller so that the
// background computation names things like a request does.
// labels: names the workspace gave its own fields (server/audience/labels.ts), passed for the same reason.
export function systemTraits(
  dict: Dictionary,
  profiles: Profile[],
  opts: { sourceCount: number; example?: boolean; labels?: Record<string, string> },
): SystemTrait[] {
  const out: SystemTrait[] = [];
  const label = (f: string) => opts.labels?.[f] ?? attrLabel(f, opts.example);
  const name = (f: string) => cap(label(f).replace(/_/g, " "));
  const desc = (k: string, f: string) => fillPlaceholders(GRAPH_TEXT.traitDescriptions[k], { field: label(f) });
  for (const e of dict.entries) {
    if (e.pii || e.filled === 0 || e.fillRate < AXES.minFillRate) continue;
    const key = `f-${e.name}`;
    const kind = kindOf(e.name);
    if (
      e.type === "boolean" ||
      (e.type === "string" &&
        e.topValues.length >= 2 &&
        e.distinct <= GRAPH.maxValues * 6 &&
        e.topValues.reduce((a, b) => a + b.count, 0) / e.filled >= GRAPH.minCategoryCoverage)
    ) {
      out.push({
        key,
        origin: "system",
        name: name(e.name),
        description: desc("value", e.name),
        kind,
        spec: { method: "value", field: e.name },
        confidence: e.fillRate > 0.5 ? "high" : "medium",
      });
    } else if (e.type === "date") {
      const seniority = hasHint(e.name, AXES.sinceHints);
      const recency = hasHint(e.name, AXES.activityHints);
      if (!seniority && !recency) continue;
      const days = (seniority ? GRAPH.seniorityDays : GRAPH.recencyDays).slice();
      out.push({
        key,
        origin: "system",
        name: name(e.name),
        description: desc(seniority ? "seniority" : "recency", e.name),
        kind: seniority ? "seniority" : kind === "other" ? "usage" : kind,
        spec: { method: "dateBuckets", field: e.name, days, labels: bucketLabels(days, seniority ? "age" : "recency"), recency: !seniority },
        confidence: e.fillRate > 0.5 ? "high" : "medium",
      });
    } else if (e.type === "number") {
      const nums: number[] = [];
      for (const p of profiles) {
        const v = toNumber(p.attrs[e.name]);
        if (v !== null) nums.push(v);
      }
      if (e.distinct <= 4) {
        out.push({
          key,
          origin: "system",
          name: name(e.name),
          description: desc("value", e.name),
          kind,
          spec: { method: "value", field: e.name },
          confidence: "medium",
        });
        continue;
      }
      const bounds = quantileBounds(nums);
      if (bounds.length === 0) continue;
      out.push({
        key,
        origin: "system",
        name: name(e.name),
        description: desc("amount", e.name),
        kind,
        spec: { method: "numberBuckets", field: e.name, bounds, labels: bucketLabels(bounds, "number") },
        confidence: e.fillRate > 0.5 ? "high" : "medium",
      });
    }
  }
  const builtin = (b: BuiltinName, kind: string, field?: string): SystemTrait => ({
    key: `b-${b}`,
    origin: "system",
    name: GRAPH_TEXT.traitNames[b],
    description: GRAPH_TEXT.traitDescriptions[b],
    kind,
    spec: { method: "builtin", name: b, ...(field ? { field } : {}) },
    confidence: b === "gender" ? "low" : "high",
  });
  if (profiles.length) {
    out.push(builtin("emailType", "role"));
    const shared = new Map<string, number>();
    for (const p of profiles) {
      const d = domainOf(p.email);
      if (!personalDomain(d)) shared.set(d, (shared.get(d) ?? 0) + 1);
    }
    if ([...shared.values()].some((n) => n >= GRAPH.domainSizeBounds[0])) out.push(builtin("domainSize", "role"));
  }
  const cf = countryField(dict);
  if (cf) {
    out.push(builtin("zone", "place", cf));
    // The built-in time zone (time zone field if there is one, otherwise inferred from the country) replaces a trait
    // taken from the field of the same name: no two "Time zone" traits.
    const same = (t: SystemTrait) => t.name.toLowerCase() === GRAPH_TEXT.traitNames.timezone.toLowerCase();
    for (let i = out.length - 1; i >= 0; i--) if (same(out[i])) out.splice(i, 1);
    out.push(builtin("timezone", "place", cf));
  }
  if (opts.sourceCount >= 2) out.push(builtin("sources", "other"));
  const fn = firstNameField(dict);
  if (fn) out.push(builtin("gender", "other", fn));
  return out;
}

// Text of a value's rule, for provenance (on hover, in the contact record).
export function valueRuleText(rule: Rule | null): string {
  return rule ? ruleText({ rule, isFallback: false }) : "";
}

export function provenanceText(def: TraitDef, rule: Rule | null): string {
  const rt = valueRuleText(rule);
  if (def.origin === "client") return fillPlaceholders(GRAPH_TEXT.clientRuleText, { text: def.clientText ?? def.name, rule: rt || def.name });
  if (def.origin === "ai") return fillPlaceholders(GRAPH_TEXT.aiRuleText, { rule: rt || def.name });
  return (
    rt ||
    fillPlaceholders(GRAPH_TEXT.autoRuleText, {
      product: PRODUCT.name,
      fields:
        specFields(def.spec)
          .map((f) => attrLabel(f))
          .join(", ") || def.name,
    })
  );
}
