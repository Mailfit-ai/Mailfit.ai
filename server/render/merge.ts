import { MERGE, OUR_UNSUBSCRIBE_TAG } from "../../shared/config.js";
import { MERGE_SYNTAXES, type DeliveryCapabilities } from "../../shared/integrations.js";
import type { Attributes } from "../../shared/types.js";
import { escapeHtml } from "../lib/html.js";

// Personal fields. On the product side, a single neutral tag: "{{prenom}}" or "{{champ|repli}}" (field|fallback).
// - Direct mode (SES, Resend): replaced by us, recipient by recipient (personalize).
// - Campaign mode: translated into the provider's syntax (translateTags), with a condition so that
//   a missing first name gives "Bonjour," and never "Bonjour ,".
// Syntaxes (providers' documentation): Brevo {{ contact.FIRSTNAME }} and {% if %}; Mailchimp *|FNAME|*
// and *|IF:FNAME|*; HubSpot (HubL) {{ contact.firstname }} and {% if %}.

const TAG = /([ \t\u00a0]?)\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\|([^{}]*))?\}\}/g;
const RESERVED = new Set(["unsubscribe", "unsubscribe_link", OUR_UNSUBSCRIBE_TAG.replace(/[{}]/g, "")]);

export interface MergeTag {
  name: string;
  // null: no fallback value written.
  fallback: string | null;
}

function canonicalField(name: string): string {
  const n = name.toLowerCase();
  return (MERGE.firstNameTags as readonly string[]).includes(n) ? "prenom" : n;
}

export function findTags(text: string): MergeTag[] {
  const out: MergeTag[] = [];
  for (const m of text.matchAll(TAG)) {
    if (RESERVED.has(m[2].toLowerCase())) continue;
    out.push({ name: canonicalField(m[2]), fallback: m[3] === undefined ? null : m[3].trim() });
  }
  return out;
}

// Value of a field for a person (the first name is looked up under its different names).
function fieldValue(field: string, attrs: Attributes, email: string): string {
  if (field === "email") return email;
  const keys = field === "prenom" ? (MERGE.firstNameAttrs as readonly string[]) : [field];
  for (const k of keys) {
    const v = attrs[k];
    if (v !== null && v !== undefined && String(v).trim() !== "") return String(v).trim().slice(0, MERGE.maxValueChars);
  }
  return "";
}

// Replaces the tags for one recipient. html: the value is escaped (the fallback already is in the rendered HTML).
// Empty value and fallback: the tag disappears with the space before it ("Bonjour {{prenom}}," becomes "Bonjour,").
export function personalize(text: string, vars: Record<string, string>, html: boolean): string {
  return text.replace(TAG, (all, lead: string, name: string, fallback?: string) => {
    if (RESERVED.has(name.toLowerCase())) return all;
    const value = vars[canonicalField(name)] ?? "";
    if (value) return lead + (html ? escapeHtml(value) : value);
    const fb = (fallback ?? "").trim();
    return fb ? lead + fb : "";
  });
}

// Fields a direct send needs for a person: only those of the tags (nothing else is copied).
export function varsFor(fields: Iterable<string>, attrs: Attributes, email: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of fields) {
    const v = fieldValue(f, attrs, email);
    if (v) out[f] = v;
  }
  return out;
}

// Mapping from product field to provider field, based on the attributes read from the provider. The syntax is
// described in the registry (MERGE_SYNTAXES): a new provider adds no code here.
export function providerFieldMap(syntax: DeliveryCapabilities["mergeTags"], platformAttrs: Iterable<string>): Map<string, string> {
  const map = new Map<string, string>();
  const spec = MERGE_SYNTAXES[syntax];
  if (!spec) return map;
  const attrs = new Set([...platformAttrs].map((a) => a.toLowerCase()));
  const cased = (name: string) => (spec.case === "upper" ? name.toUpperCase() : spec.case === "lower" ? name.toLowerCase() : name);
  const fits = (name: string) => !spec.maxNameLength || (/^[a-z0-9_]+$/i.test(name) && name.length <= spec.maxNameLength);
  for (const a of attrs) {
    const target = spec.rename?.[a] ?? a;
    if (fits(target)) map.set(a, cased(target));
  }
  const firstName = (MERGE.firstNameAttrs as readonly string[]).find((a) => attrs.has(a) && fits(spec.rename?.[a] ?? a));
  map.set("prenom", firstName && !spec.rename?.[firstName] ? cased(firstName) : spec.firstName);
  map.set("email", spec.email);
  return map;
}

function fill(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(field|lead|fallback)\}/g, (_, k: string) => vars[k] ?? "");
}

function wrap(syntax: DeliveryCapabilities["mergeTags"], field: string, lead: string, fallback: string): string {
  const spec = MERGE_SYNTAXES[syntax];
  return fill(spec.conditional, { field, lead, fallback: fallback ? lead + fallback : "" });
}

// Translates the neutral tags into the provider's syntax. A field the provider does not know is
// replaced by its fallback (flagged by the pre-send checks).
export function translateTags(text: string, syntax: DeliveryCapabilities["mergeTags"], fields: Map<string, string>): string {
  return text.replace(TAG, (all, lead: string, name: string, fallback?: string) => {
    if (RESERVED.has(name.toLowerCase())) return all;
    const fb = (fallback ?? "").trim();
    const field = MERGE_SYNTAXES[syntax] ? fields.get(canonicalField(name)) : undefined;
    if (!field) return fb ? lead + fb : "";
    return wrap(syntax, field, lead, fb);
  });
}
