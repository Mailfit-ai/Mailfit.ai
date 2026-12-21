import { UNSUBSCRIBE_LABELS } from "../../shared/config.js";
import { BRAND_TEXT } from "../../shared/messages.js";
import { currentLanguage } from "../i18n.js";
import type { BrandProfile } from "../../shared/types.js";

// Default writing rules, valid for any brand (in the request language: BRAND_TEXT). The analysis of past
// newsletters adds more.
export function defaultWritingRules(): string {
  return BRAND_TEXT.writingRules.join("\n");
}

// Neutral profile used when no newsletter has been analyzed yet.
export const EMPTY_BRAND: BrandProfile = {
  brandName: "",
  logoUrl: "",
  colors: {
    accent: "#2563eb",
    background: "#f4f4f7",
    card: "#ffffff",
    footer: "#fafafa",
    text: "#2d3748",
    textMuted: "#4a5568",
    heading: "#1a202c",
    border: "#edf2f7",
    calloutBg: "#f5f8ff",
  },
  fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif",
  structure: { header: "", card: "", button: "", footer: "" },
  tone: "",
  // Languages: formulas and label are read in the request language on each use (getters).
  get greeting() {
    return BRAND_TEXT.greeting;
  },
  get signOff() {
    return BRAND_TEXT.signOff;
  },
  formulas: [],
  unsubscribeUrl: "",
  get unsubscribeLabel() {
    return UNSUBSCRIBE_LABELS[currentLanguage()] ?? UNSUBSCRIBE_LABELS.en;
  },
  footerText: "",
  get writingRules() {
    return defaultWritingRules();
  },
};

// Adds the extra rules (one per line, as a list) to the base ones, without repeating a rule already there.
export function mergeWritingRules(base: string, extra: string): string {
  const lines = base.split("\n");
  const seen = new Set(lines.map((l) => l.toLowerCase()));
  for (const l of extra
    .split("\n")
    .map((x) => x.trim())
    .filter(Boolean)) {
    const line = l.startsWith("-") ? l : `- ${l}`;
    if (!seen.has(line.toLowerCase())) lines.push(line);
  }
  return lines.join("\n");
}
