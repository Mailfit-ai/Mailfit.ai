import type { Texts } from "./fr";
import { ATTRIBUTE_LABELS, EXAMPLE_ATTRIBUTE_LABELS, VALUE_LABELS, attrLabel } from "../../../shared/attributes";
import { PRODUCT_BADGE, LOCALES, localeOf, PRODUCT, type Locale } from "../../../shared/config";
import { CATALOG, CURRENCY, DEFAULT_LOCALE, languageOf, localeLabel, negotiateLocale, type Language } from "../../../shared/locales";
import { localizeTables } from "../../../shared/i18n/localize";
import type { ServerTexts } from "../../../shared/i18n/types";

// Single entry point for the interface texts.
// - One dictionary per LANGUAGE (fr.ts is the structure reference; en.ts, de.ts... are typed `Texts`: a
//   missing key is a compile error), loaded on demand (one file per language, outside the main
//   bundle).
// - A regional variant (pt-PT, fr-BE...) = one line in shared/locales.ts and, if some texts differ,
//   a regions/<code>.ts file of overrides (DeepPartial<Texts>), never a copy.
// - `t` is a stable object: switching language copies the texts into it, without reloading the page.

type DeepPartial<T> = { [K in keyof T]?: T[K] extends string ? string : T[K] extends readonly unknown[] ? T[K] : DeepPartial<T[K]> };

const dictionaries: Record<Language, () => Promise<Texts>> = {
  fr: () => import("./fr").then((m) => m.fr),
  en: () => import("./en").then((m) => m.en),
  es: () => import("./es").then((m) => m.es),
  de: () => import("./de").then((m) => m.de),
  it: () => import("./it").then((m) => m.it),
  pt: () => import("./pt").then((m) => m.pt),
};
// Texts shared with the server (attribute labels): the French ones are in shared/attributes.ts.
const sharedTexts: Partial<Record<Language, () => Promise<ServerTexts>>> = {
  en: () => import("../../../shared/i18n/en").then((m) => m.en),
  es: () => import("../../../shared/i18n/es").then((m) => m.es),
  de: () => import("../../../shared/i18n/de").then((m) => m.de),
  it: () => import("../../../shared/i18n/it").then((m) => m.it),
  pt: () => import("../../../shared/i18n/pt").then((m) => m.pt),
};
const regions = import.meta.glob<{ default: DeepPartial<Texts> }>("./regions/*.ts");

// Languages offered in the selector: the whole catalog.
export const availableLocales: Locale[] = CATALOG.map((d) => d.code);

export function localeName(l: Locale): string {
  return localeLabel(l);
}

export const t = {} as Texts;
let shared: ServerTexts | null = null;

function deepAssign(target: Record<string, unknown>, src: Record<string, unknown>) {
  for (const [k, v] of Object.entries(src)) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      if (!target[k] || typeof target[k] !== "object" || Array.isArray(target[k])) target[k] = {};
      deepAssign(target[k] as Record<string, unknown>, v as Record<string, unknown>);
    } else target[k] = v;
  }
}

localizeTables({ ATTRIBUTE_LABELS, EXAMPLE_ATTRIBUTE_LABELS, VALUE_LABELS }, (table, path) => {
  let cur: unknown = shared?.tables[table as keyof ServerTexts["tables"]];
  for (const k of path) cur = cur && typeof cur === "object" ? (cur as Record<string, unknown>)[k] : undefined;
  return cur;
});

// Language requested in the URL (?lang=), at load time: it also wins over the account preference, which
// adopts it (lib/locale.ts).
export const urlLocale: Locale | null = typeof window === "undefined" ? null : localeOf(new URLSearchParams(window.location.search).get(LOCALES.urlParam));

// Starting language: ?lang= set by the public site (kept afterwards), otherwise the choice saved in this browser
// (copied from the account preference), otherwise the browser language, otherwise English.
function initialLocale(): Locale {
  if (typeof window === "undefined") return DEFAULT_LOCALE;
  const fromUrl = localeOf(new URLSearchParams(window.location.search).get(LOCALES.urlParam));
  if (fromUrl) localStorage.setItem(LOCALES.storageKey, fromUrl);
  return fromUrl ?? localeOf(localStorage.getItem(LOCALES.storageKey)) ?? negotiateLocale(navigator.languages ?? [navigator.language]) ?? DEFAULT_LOCALE;
}

// Displayed language (live binding: follows setLocale).
export let locale: Locale = DEFAULT_LOCALE;
// The language that came from the URL or the browser at load time (synced with the account: lib/locale.ts).
export const chosenLocale: Locale = initialLocale();

const listeners = new Set<() => void>();
export function onLocaleChange(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

async function load(l: Locale): Promise<Texts> {
  const lang = languageOf(l);
  const [base, region, sh] = await Promise.all([
    dictionaries[lang](),
    regions[`./regions/${l}.ts`]?.().then((m) => m.default) ?? Promise.resolve(undefined),
    sharedTexts[lang]?.() ?? Promise.resolve(null),
  ]);
  const out = structuredClone(base) as Texts;
  if (region) deepAssign(out as unknown as Record<string, unknown>, region as Record<string, unknown>);
  shared = sh;
  return out;
}

// Changes the displayed language, without reloading: texts copied into `t`, document lang attribute, choice
// kept in the browser. The account preference is saved by the caller (lib/locale.ts).
export async function setLocale(l: Locale) {
  const dict = await load(l);
  deepAssign(t as unknown as Record<string, unknown>, dict as unknown as Record<string, unknown>);
  locale = l;
  numberFormat = new Intl.NumberFormat(l);
  if (typeof document !== "undefined") document.documentElement.lang = l;
  for (const fn of listeners) fn();
}

// Product mention, in the interface language (emails carry it in their own language); the
// unsubscribe page carries the same text (sentWithLabel).
export function badgeLabel(): string {
  return (shared?.productBadge ?? PRODUCT_BADGE.labels.fr).replace("{product}", PRODUCT.name);
}
export function sentWithLabel(): string {
  return badgeLabel();
}

export function rememberLocale(l: Locale) {
  localStorage.setItem(LOCALES.storageKey, l);
}

// Plural by language: { one, other } (Intl.PluralRules), {n} replaced by the formatted number.
export function plural(n: number, forms: { one: string; other: string }): string {
  const rule = new Intl.PluralRules(locale).select(n);
  return fmt(rule === "one" ? forms.one : forms.other, { n });
}

// Month "décembre 2026" (December 2026) from "2026-12".
export function formatMonth(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString(locale, { month: "long", year: "numeric", timeZone: "UTC" });
}

let numberFormat = new Intl.NumberFormat(DEFAULT_LOCALE);

export function num(n: number): string {
  return numberFormat.format(n).replace(/\u202f/g, "\u00a0");
}

// Amount in euros, cents only if the amount is not round.
export function eur(n: number): string {
  const cents = !Number.isInteger(n);
  return new Intl.NumberFormat(locale, { style: "currency", currency: CURRENCY, minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: cents ? 2 : 0 })
    .format(n)
    .replace(/[\u202f\u00a0]/g, "\u00a0");
}

export function fmt(template: string, vars: Record<string, string | number> = {}): string {
  return template.replace(/\{(\w+)\}/g, (_, k) => (k in vars ? (typeof vars[k] === "number" ? num(vars[k] as number) : String(vars[k])) : `{${k}}`));
}

export function formatDate(iso: string | null | undefined, withTime = true): string {
  if (!iso) return "";
  const opts: Intl.DateTimeFormatOptions = withTime
    ? { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }
    : { day: "numeric", month: "short", year: "numeric" };
  return new Date(iso).toLocaleString(locale, opts);
}

// First load: the texts are there before any screen is evaluated.
await setLocale(chosenLocale);

export function people(n: number): string {
  return plural(n, { one: t.common.person, other: t.common.people });
}

export function provider(id: string) {
  return t.providers[id] ?? { name: id, tagline: "", fields: {}, steps: [], permissions: "" };
}

// Attribute labels: a single table, shared with the server (cohort rules, AI instructions).
export function attrName(name: string): string {
  const label = attrLabel(name);
  return label.charAt(0).toUpperCase() + label.slice(1);
}

// What is known about a person, as a reader reads it: "Company: Bocage Digital · Job title: Business developer".
// The one way to show the fields the AI read (adaptation tab, viewer, step panel, contact, sent emails).
export function fieldValues(known: readonly { field: string; value: unknown }[]): string {
  return known.map((k) => `${attrName(k.field)}${t.common.colon}${String(k.value)}`).join(" · ");
}

// A text with tags ({{name}}, {{name|fallback}}) as a reader sees it: a declared variable becomes its example value,
// otherwise its readable name in quotes; a person's field becomes its fallback, otherwise its readable name. Never braces.
export function readableTags(text: string, defs: readonly { name: string; label?: string; example?: string }[] = []): string {
  return text.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\|([^{}]*))?\}\}/g, (_all, name: string, fallback?: string) => {
    const d = defs.find((v) => v.name === name.toLowerCase());
    if (d) return d.example || fmt(t.automation.wf.steps.quoted, { name: d.label || d.name });
    return (fallback ?? "").trim() || fmt(t.automation.wf.steps.quoted, { name: attrName(name.toLowerCase()) });
  });
}

export function pct(part: number, total: number): number {
  return total ? Math.round((part / total) * 100) : 0;
}

// Reason saved by the server: "@code" or "@code|detail" (shared/messages.ts, REASON), otherwise typed text.
export function reasonText(reason: string | null | undefined): string {
  if (!reason) return "";
  if (!reason.startsWith("@")) return reason;
  const [code, detail = ""] = reason.slice(1).split("|");
  return fmt(t.settings.sending.reasons[code] ?? code, { detail });
}
