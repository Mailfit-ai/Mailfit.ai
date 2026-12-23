import { aiLanguageName } from "../../shared/locales.js";
import { currentLanguage, currentLocale } from "../i18n.js";
import type { Ctx } from "../context.js";

// Language of the user's interface: the one of the current request (server/i18n.ts). The AI talks to the user and
// writes levers, questions, findings and memory in this language.
export function uiLanguage(_ctx?: Ctx): string {
  return currentLanguage();
}

// Shared variables passed to the prompts: code and name of the interface language.
export function uiLanguageVars(_ctx?: Ctx): { uiLanguage: string; uiLanguageName: string } {
  return { uiLanguage: currentLanguage(), uiLanguageName: aiLanguageName(currentLocale()) };
}

// Output language instruction, added at the end of each system instruction (the internal instructions stay in
// French): `ui` for what the user reads, `content` for the text of a newsletter.
export const OUTPUT_LANGUAGE_MARK = "LANGUE DE SORTIE :";

export function outputLanguageInstruction(kind: "ui" | "content", language: string): string {
  const name = aiLanguageName(language);
  return kind === "ui"
    ? `\n\n${OUTPUT_LANGUAGE_MARK} tout ce que tu écris pour l'utilisateur (réponses, noms, explications, constats, questions, raisons) est en ${name}, quelle que soit la langue de ces consignes ou des données. Les valeurs des données (attributs, valeurs de règles, identifiants) restent telles quelles.`
    : `\n\n${OUTPUT_LANGUAGE_MARK} le texte de la newsletter (objet, préheader, blocs, formules) est entièrement en ${name}, quelle que soit la langue de ces consignes, du brief ou de la marque.`;
}
