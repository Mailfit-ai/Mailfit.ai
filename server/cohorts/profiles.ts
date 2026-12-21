import type { Attributes, AttrType, AttrValue, Dictionary, DictionaryEntry } from "../../shared/types.js";
import { DICTIONARY, HIDDEN_ATTRIBUTES, TIME } from "../../shared/config.js";
import type { Profile } from "./engine.js";
import { isMissing } from "../../shared/types.js";

export interface SourceBatch {
  sourceLabel: string;
  records: { email: string; attrs: Attributes }[];
}

export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const e = raw.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
}

export interface MergeResult {
  profiles: Profile[];
  attrSources: Map<string, Set<string>>;
  conflicts: number;
}

// Merge by lower case email. Sources are taken in order: the first filled value wins.
export function mergeSources(batches: SourceBatch[]): MergeResult {
  const byEmail = new Map<string, Attributes>();
  const attrSources = new Map<string, Set<string>>();
  let conflicts = 0;
  for (const batch of batches) {
    for (const rec of batch.records) {
      const email = normalizeEmail(rec.email);
      if (!email) continue;
      const current = byEmail.get(email) ?? {};
      for (const [k, v] of Object.entries(rec.attrs)) {
        if (k === "email" || isMissing(v)) continue;
        if (!attrSources.has(k)) attrSources.set(k, new Set());
        attrSources.get(k)!.add(batch.sourceLabel);
        if (isMissing(current[k])) current[k] = v;
        else if (String(current[k]) !== String(v)) conflicts++;
      }
      byEmail.set(email, current);
    }
  }
  const profiles = [...byEmail.entries()].map(([email, attrs]) => ({ email, attrs }));
  profiles.sort((a, b) => a.email.localeCompare(b.email));
  return { profiles, attrSources, conflicts };
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;

function inferType(values: AttrValue[]): AttrType {
  const present = values.filter((v) => !isMissing(v));
  if (present.length === 0) return "string";
  if (present.every((v) => typeof v === "boolean")) return "boolean";
  if (present.every((v) => typeof v === "number")) return "number";
  if (present.every((v) => typeof v === "string" && ISO_DATE.test(v))) return "date";
  return "string";
}

// An attribute is personal if one of its words is a sensitive word (first_name, emailAddress, ip...).
export function isPii(name: string): boolean {
  const tokens = name
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return tokens.some((t) => (DICTIONARY.piiPatterns as readonly string[]).includes(t));
}

// Shapes of personal values, whatever the field name ("champ1", "courriel_perso"...).
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Phone number: 8 to 15 digits, with +, spaces, dots, hyphens or parentheses.
const PHONE_SHAPE = /^\+?[\d\s().-]{8,22}$/;
const IBAN_SHAPE = /^[A-Z]{2}\d{2}[A-Z0-9 ]{10,40}$/i;

function digitCount(s: string): number {
  return (s.match(/\d/g) ?? []).length;
}

export function looksPersonal(present: Exclude<AttrValue, null>[], type: AttrType, now = Date.now()): boolean {
  if (present.length === 0) return false;
  const sample = present.slice(0, 500);
  const share = (f: (v: Exclude<AttrValue, null>) => boolean) => sample.filter(f).length / sample.length;
  if (type === "date") {
    const limit = now - DICTIONARY.birthDateMinYears * 365.25 * TIME.dayMs;
    return share((v) => Date.parse(String(v)) < limit) >= DICTIONARY.birthDateShare;
  }
  // A number with 9 digits or more: a phone number or an id, never a measurement.
  if (type === "number") return share((v) => Number.isInteger(v) && Math.abs(v as number) >= 1e8) >= DICTIONARY.personalShapeShare;
  return (
    share((v) => {
      const t = String(v).trim();
      if (EMAIL_SHAPE.test(t) || IBAN_SHAPE.test(t)) return true;
      return PHONE_SHAPE.test(t) && digitCount(t) >= 8 && digitCount(t) <= 15;
    }) >= DICTIONARY.personalShapeShare
  );
}

// Dictionary: only aggregates, never raw personal data.
export function buildDictionary(profiles: Profile[], attrSources: Map<string, Set<string>>): Dictionary {
  const names = new Set<string>();
  for (const p of profiles) for (const k of Object.keys(p.attrs)) names.add(k);
  // Activity (histogram, days, payments) feeds the per-contact send time and the metrics, never the rules.
  for (const h of HIDDEN_ATTRIBUTES) names.delete(h);
  const entries: DictionaryEntry[] = [];
  for (const name of [...names].sort()) {
    const values = profiles.map((p) => p.attrs[name] ?? null);
    const present = values.filter((v) => !isMissing(v)) as Exclude<AttrValue, null>[];
    const type = inferType(values);
    const pii = isPii(name) || looksPersonal(present, type);
    const counts = new Map<string, number>();
    for (const v of present) counts.set(String(v), (counts.get(String(v)) ?? 0) + 1);
    const entry: DictionaryEntry = {
      name,
      type,
      fillRate: profiles.length ? present.length / profiles.length : 0,
      filled: present.length,
      distinct: counts.size,
      topValues: [],
      pii,
      sources: [...(attrSources.get(name) ?? [])],
    };
    if (!pii && (type === "string" || type === "boolean") && counts.size <= DICTIONARY.maxDistinctForTopValues) {
      entry.topValues = [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, DICTIONARY.topValues)
        .map(([value, count]) => ({ value, count }));
    }
    if (!pii && type === "string" && counts.size > DICTIONARY.maxDistinctForTopValues) {
      // Highly varied values (cities): keep the most frequent ones when they carry weight.
      entry.topValues = [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, DICTIONARY.topValues)
        .filter(([, c]) => c >= DICTIONARY.minSharedForAi)
        .map(([value, count]) => ({ value, count }));
    }
    if (!pii && type === "number") {
      // A loop rather than Math.min(...nums): beyond about 120,000 values, the spread overflows the stack.
      let min = Infinity;
      let max = -Infinity;
      for (const n of present as number[]) {
        if (n < min) min = n;
        if (n > max) max = n;
      }
      entry.min = min;
      entry.max = max;
    }
    if (!pii && type === "date") {
      const sorted = (present as string[]).slice().sort();
      entry.min = sorted[0].slice(0, 10);
      entry.max = sorted[sorted.length - 1].slice(0, 10);
    }
    entries.push(entry);
  }
  return { total: profiles.length, entries };
}
