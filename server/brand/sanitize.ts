import { FONT_FAMILY, HEX_COLOR, HTTP_URL, HTTPS_URL, LOCAL_MEDIA_URL, type BrandProfile } from "../../shared/types.js";
import { LIMITS, UNSUBSCRIBE_TAGS } from "../../shared/config.js";
import { EMPTY_BRAND } from "./defaults.js";

// A brand profile, wherever it comes from (AI, old database, user input), brought back to safe values:
// hex colors, a font without CSS characters, http(s) addresses without quotes, length-capped texts.
// An invalid value is replaced by the neutral profile's value.
// "#fff" becomes "#ffffff": the UI color picker only accepts six digits.
function longHex(v: string): string {
  const m = v.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i);
  return (m ? `#${m[1]}${m[1]}${m[2]}${m[2]}${m[3]}${m[3]}` : v).toLowerCase();
}

// Adds a space after punctuation stuck to a word ("À très vite,Alice"), without touching line breaks.
function spaced(s: string): string {
  return s.replace(/([,;!?])(?=[\p{L}])/gu, "$1 ");
}

// The footer does not repeat the unsubscribe link text (the template adds it).
function footerWithoutUnsubscribe(footer: string, label: string): string {
  const l = label.trim();
  if (!l) return footer;
  return footer.split(l).join("").replace(/[ \t]{2,}/g, " ").replace(/\s*[|·•-]\s*$/, "").trim();
}

export function sanitizeBrand(p: BrandProfile): BrandProfile {
  const colors = { ...EMPTY_BRAND.colors };
  for (const k of Object.keys(colors) as (keyof BrandProfile["colors"])[]) {
    const v = String(p.colors?.[k] ?? "");
    if (HEX_COLOR.test(v)) colors[k] = longHex(v);
  }
  const cut = (v: unknown, max: number = LIMITS.brandFieldChars) => String(v ?? "").slice(0, max);
  const unsub = String(p.unsubscribeUrl ?? "");
  return {
    ...p,
    brandName: cut(p.brandName, LIMITS.nameChars),
    colors,
    fontFamily: FONT_FAMILY.test(String(p.fontFamily ?? "")) ? p.fontFamily : EMPTY_BRAND.fontFamily,
    logoUrl: HTTPS_URL.test(String(p.logoUrl ?? "")) || LOCAL_MEDIA_URL.test(String(p.logoUrl ?? "")) ? p.logoUrl : "",
    // Dimensions of the imported logo (positive integers) and its alt text.
    logoWidth: Number.isInteger(p.logoWidth) && p.logoWidth! > 0 ? p.logoWidth : undefined,
    logoHeight: Number.isInteger(p.logoHeight) && p.logoHeight! > 0 ? p.logoHeight : undefined,
    logoAlt: p.logoAlt ? cut(p.logoAlt, LIMITS.nameChars) : undefined,
    unsubscribeUrl: HTTP_URL.test(unsub) || Object.values(UNSUBSCRIBE_TAGS).includes(unsub) ? unsub : "",
    unsubscribeLabel: cut(p.unsubscribeLabel, LIMITS.nameChars),
    tone: cut(p.tone),
    greeting: spaced(cut(p.greeting)),
    signOff: spaced(cut(p.signOff)),
    footerText: footerWithoutUnsubscribe(cut(p.footerText), cut(p.unsubscribeLabel, LIMITS.nameChars) || EMPTY_BRAND.unsubscribeLabel),
    writingRules: cut(p.writingRules),
    formulas: (p.formulas ?? []).slice(0, 50).map((f) => cut(f)),
    structure: {
      header: cut(p.structure?.header),
      card: cut(p.structure?.card),
      button: cut(p.structure?.button),
      footer: cut(p.structure?.footer),
    },
  };
}
