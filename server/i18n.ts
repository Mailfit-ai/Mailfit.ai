import { AsyncLocalStorage } from "node:async_hooks";
import { PRODUCT_BADGE, LOCALES } from "../shared/config.js";
import { DEFAULT_LOCALE, languageOf, negotiateLocale, resolveLocale, type Language, type LocaleCode } from "../shared/locales.js";
import { PRODUCT_EMAILS, UNSUB_PAGES } from "../shared/messages.js";
import { SERVER_TABLES, type ServerTexts } from "../shared/i18n/types.js";
import { en } from "../shared/i18n/en.js";
import { es } from "../shared/i18n/es.js";
import { de } from "../shared/i18n/de.js";
import { it } from "../shared/i18n/it.js";
import { pt } from "../shared/i18n/pt.js";
import { localizeTables } from "../shared/i18n/localize.js";
import { setExampleScope, setFieldLabelScope } from "../shared/attributes.js";

// Language of the server's texts. Each request carries its language (interface header, otherwise Accept-Language,
// otherwise the default language), kept in an async context: the tables of shared/messages.ts (ERR,
// GRAPH_TEXT...) then return their text in that language, without changing the calls. Outside a request
// (scheduler, background jobs), withLocale() sets the language; otherwise the default language.
// A key missing from a language falls back to English, then to French (reference).

export const SERVER_DICTIONARIES: Partial<Record<Language, ServerTexts>> = { en, es, de, it, pt };

// example: the request's workspace uses the sample data (labels of their fields, shared/attributes.ts).
// fieldLabels: names the workspace gave its own fields, read on first use.
const store = new AsyncLocalStorage<{ locale: LocaleCode; example?: boolean; fieldLabels?: () => Record<string, string> }>();
setExampleScope(() => store.getStore()?.example === true);
setFieldLabelScope(() => store.getStore()?.fieldLabels?.() ?? {});

// Set once the request's workspace is known (server/http/context.ts, withCtx).
export function markExampleData(example: boolean) {
  const st = store.getStore();
  if (st) st.example = example;
}

export function markFieldLabels(read: () => Record<string, string>) {
  const st = store.getStore();
  if (!st) return;
  let cached: Record<string, string> | null = null;
  st.fieldLabels = () => (cached ??= read());
}

// Language outside any request: the default language. The tests, written in French, set it to French
// (tests/helpers/setup.ts).
let fallbackLocale: LocaleCode = DEFAULT_LOCALE;
export function setFallbackLocale(l: LocaleCode) {
  fallbackLocale = l;
}

export function currentLocale(): LocaleCode {
  return store.getStore()?.locale ?? fallbackLocale;
}

// Language of the current request, null outside any request (scheduler, job started by the server).
export function requestLocaleOrNull(): LocaleCode | null {
  return store.getStore()?.locale ?? null;
}

export function currentLanguage(): Language {
  return languageOf(currentLocale());
}

export function withLocale<T>(locale: string | null | undefined, fn: () => T): T {
  return store.run({ locale: resolveLocale(locale) ?? currentLocale() }, fn);
}

// Runs fn (and everything it starts) in a known language: Fastify onRequest hook.
export function runInLocale(locale: LocaleCode, fn: () => void) {
  store.run({ locale }, fn);
}

// Language of a request: the header set by the interface, otherwise Accept-Language, otherwise the default language.
export function requestLocale(headers: Record<string, string | string[] | undefined>): LocaleCode {
  const own = headers[LOCALES.header];
  return resolveLocale(Array.isArray(own) ? own[0] : own) ?? negotiateLocale(String(headers["accept-language"] ?? "")) ?? DEFAULT_LOCALE;
}

function pick(dict: unknown, path: string[]): unknown {
  let cur = dict;
  for (const k of path) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

// A single installation, on the first import.
let installed = false;
function installServerLocales() {
  if (installed) return;
  installed = true;
  // Emails, unsubscribe page and product notice: stored per language in the existing tables.
  for (const [lang, d] of Object.entries(SERVER_DICTIONARIES) as [Language, ServerTexts][]) {
    PRODUCT_EMAILS[lang] = d.emails;
    UNSUB_PAGES[lang] = d.unsub;
    (PRODUCT_BADGE.labels as Record<string, string>)[lang] = d.productBadge;
  }
  localizeTables(SERVER_TABLES as unknown as Record<string, object>, (table, path) => {
    const lang = currentLanguage();
    if (lang === "fr") return undefined;
    return pick(SERVER_DICTIONARIES[lang]?.tables, [table, ...path]) ?? pick(SERVER_DICTIONARIES.en?.tables, [table, ...path]);
  });
}

installServerLocales();
