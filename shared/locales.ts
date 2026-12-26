// THE catalog of the app's languages and variants (language + region). Pure data, shared by
// the interface, the server and the scripts. Same variants as the public site (newsletter-ia-landing,
// src/i18n/catalog.ts): a link from the app to the site points to the matching variant.
//
// Adding a language: one line in LANGUAGES, one line in CATALOG, an interface dictionary
// (web/src/i18n/<language>.ts) and a server dictionary (shared/i18n/<language>.ts). `npm run check-i18n` says
// what is missing. Adding a region of an existing language: one line in CATALOG and, only if some texts
// differ, an overrides file (web/src/i18n/regions/<code>.ts), never a copy of the language.

export const LANGUAGES = {
  // nativeName: name of the language written in that language (selector, AI instructions).
  // primary: variant chosen when only the language is known ("pt" → pt-BR).
  en: { nativeName: "English", primary: "en-US" },
  fr: { nativeName: "Français", primary: "fr-FR" },
  es: { nativeName: "Español", primary: "es-ES" },
  de: { nativeName: "Deutsch", primary: "de-DE" },
  it: { nativeName: "Italiano", primary: "it-IT" },
  pt: { nativeName: "Português", primary: "pt-BR" },
} as const;
export type Language = keyof typeof LANGUAGES;

// Code of a variant: lower case language, hyphen, uppercase ISO 3166 region. It is also the document's
// lang attribute, the Intl code (dates, numbers, prices) and the public site path (/fr-FR).
export const CATALOG = [
  { code: "en-US", language: "en", region: "US", regionName: "United States" },
  { code: "fr-FR", language: "fr", region: "FR", regionName: "France" },
  { code: "es-ES", language: "es", region: "ES", regionName: "España" },
  { code: "de-DE", language: "de", region: "DE", regionName: "Deutschland" },
  { code: "it-IT", language: "it", region: "IT", regionName: "Italia" },
  { code: "pt-BR", language: "pt", region: "BR", regionName: "Brasil" },
] as const satisfies readonly { code: string; language: Language; region: string; regionName: string }[];

export type LocaleCode = (typeof CATALOG)[number]["code"];

// Default language: when neither the preference, nor the browser, nor the workspace gives a known language.
export const DEFAULT_LOCALE: LocaleCode = "en-US"; // Currency of prices: plans only exist in euros (PLANS, shared/config/plans.ts).
export const CURRENCY = "EUR";

export const LOCALE_CODES = CATALOG.map((d) => d.code) as LocaleCode[];

// Reads a language tag ("fr", "fr-FR", "fr_fr", "pt-PT", "de-CH"): the exact variant if
// it exists, otherwise the language's primary variant, otherwise null.
export function resolveLocale(raw: unknown): LocaleCode | null {
  const s = String(raw ?? "")
    .trim()
    .replace(/_/g, "-");
  if (!s) return null;
  const exact = LOCALE_CODES.find((c) => c.toLowerCase() === s.toLowerCase());
  if (exact) return exact;
  const lang = s.split("-")[0].toLowerCase();
  return lang in LANGUAGES ? LANGUAGES[lang as Language].primary : null;
}

// First known language of a list in order of preference (navigator.languages, Accept-Language header).
export function negotiateLocale(prefs: readonly string[] | string | null | undefined): LocaleCode | null {
  const list = typeof prefs === "string" ? parseAcceptLanguage(prefs) : (prefs ?? []);
  for (const p of list) {
    const l = resolveLocale(p);
    if (l) return l;
  }
  return null;
}

function parseAcceptLanguage(header: string): string[] {
  return header
    .split(",")
    .map((part) => {
      const [tag, ...params] = part.trim().split(";");
      const q = params.map((x) => x.trim()).find((x) => x.startsWith("q="));
      return { tag: tag.trim(), q: q ? Number(q.slice(2)) || 0 : 1 };
    })
    .filter((x) => x.tag && x.tag !== "*" && x.q > 0)
    .sort((a, b) => b.q - a.q)
    .map((x) => x.tag);
}

export function languageOf(code: LocaleCode | string): Language {
  const l = String(code).slice(0, 2).toLowerCase();
  return (l in LANGUAGES ? l : DEFAULT_LOCALE.slice(0, 2)) as Language;
}

function localeInfo(code: LocaleCode) {
  const d = CATALOG.find((x) => x.code === code) ?? CATALOG[0];
  const lang = LANGUAGES[d.language];
  return { ...d, nativeName: lang.nativeName, intl: d.code, primary: lang.primary === d.code };
}

// Name shown in a selector: the language alone as long as it has only one variant, otherwise with the region.
export function localeLabel(code: LocaleCode): string {
  const info = localeInfo(code);
  const siblings = CATALOG.filter((d) => d.language === info.language).length;
  return siblings > 1 ? `${info.nativeName} (${info.regionName})` : info.nativeName;
}

// Name of the language given to the AI in its instructions ("Deutsch (de-DE)").
export function aiLanguageName(codeOrLanguage: string): string {
  const code = resolveLocale(codeOrLanguage) ?? DEFAULT_LOCALE;
  return `${LANGUAGES[languageOf(code)].nativeName} (${code})`;
}

// URL of a public site page in a variant: base + /fr-FR + path.
export function publicSiteUrl(base: string, code: LocaleCode, path = ""): string {
  return `${base.replace(/\/$/, "")}/${code}${path}`;
}

// Language of a country (ISO 3166 code, "DE"), to write the version of a group split by country. Only countries where
// one language clearly dominates; countries with several languages (BE, CH, CA...) have none.
export const COUNTRY_LANGUAGES: Record<string, Language> = {
  FR: "fr",
  MC: "fr",
  LU: "fr",
  US: "en",
  GB: "en",
  IE: "en",
  AU: "en",
  NZ: "en",
  ES: "es",
  MX: "es",
  AR: "es",
  CO: "es",
  CL: "es",
  PE: "es",
  DE: "de",
  AT: "de",
  IT: "it",
  SM: "it",
  PT: "pt",
  BR: "pt",
};
