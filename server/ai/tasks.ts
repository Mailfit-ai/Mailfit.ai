import { AI, AXES, COHORTS, IMAGES } from "../../shared/config.js";
import { aiLanguageName, COUNTRY_LANGUAGES } from "../../shared/locales.js";
import { currentLanguage } from "../i18n.js";
import { uiLanguageVars } from "../intelligence/lang.js";

const COUNTRY_ATTRIBUTES = ["country", "pays", "country_code"];
import type { BrandProfile, Brief, Cohort, CohortQuestion, Dictionary, VersionContent } from "../../shared/types.js";
import { OPERATORS } from "../../shared/types.js";
import { loadPrompt, type AiProvider, type AiRequest } from "./provider.js";
import { BrandAiSchema, ImageAltSchema, VersionContentSchema, type CohortProposal, type TaskName } from "./schemas.js";
import { extractHtmlFacts } from "../brand/extract.js";
import { defaultWritingRules, EMPTY_BRAND, mergeWritingRules } from "../brand/defaults.js";
import { sanitizeBrand } from "../brand/sanitize.js";
import { readableColors } from "../brand/colors.js";
import { assign, makeFallback, normalizeIds, slugify, type Profile } from "../cohorts/engine.js";
import { findForbiddenChars, stripForbiddenChars } from "../render/email.js";
import { stripGreeting, versionWarnings } from "../render/guards.js";

export type AiLogger = (task: TaskName, mode: string, ok: boolean, error?: string) => void;

import { UserError } from "../context.js";
import { DATA_RULE, dataBlock, sharedValues } from "./untrusted.js";
import { AiServiceError } from "./openai-compatible.js";
import { EDITION_TEXT } from "../../shared/messages.js";

export class AiTaskError extends Error {}

// A model the user chose (self edition) is named in the final message, with the advice to try another one.
function finalMessage(provider: AiProvider, error: string): string {
  const model = provider.model;
  if (!model || error.includes(model)) return error;
  return EDITION_TEXT.aiUnusableAnswer.split("{model}").join(model).split("{detail}").join(error);
}

// An invalid output (schema or business rule) is asked again once with the error, then reported.
// "Soft" problems (sizes too small) trigger a new request if one is left,
// else the answer is accepted and the code fixes it (merged into "Tous les autres", "Everyone else").
export async function run<T>(
  provider: AiProvider,
  req: AiRequest<T>,
  log: AiLogger,
  check: (value: T) => string[] = () => [],
  softCheck: (value: T) => string[] = () => [],
): Promise<T> {
  let user = req.user;
  let lastError = "";
  for (let attempt = 1; attempt <= AI.maxAttempts; attempt++) {
    try {
      // Each prompt reminds that data coming from third parties is never instructions.
      const raw = await provider.generate({ ...req, system: `${req.system}\n\n${DATA_RULE}`, user });
      const parsed = req.schema.safeParse(raw);
      if (!parsed.success)
        throw new Error(
          `Format invalide : ${parsed.error.issues
            .slice(0, 3)
            .map((i) => `${i.path.join(".")} ${i.message}`)
            .join(" ; ")}`,
        );
      const problems = check(parsed.data);
      if (problems.length) throw new Error(problems.join(" ; "));
      const lastChance = attempt >= AI.maxAttempts || provider.mode === "demo";
      const soft = lastChance ? [] : softCheck(parsed.data);
      if (soft.length) throw new Error(soft.join(" ; "));
      log(req.task, provider.mode, true);
      return parsed.data;
    } catch (e) {
      // Cap or rate limit reached: nothing to ask again, the error goes up as is.
      if (e instanceof UserError) throw e;
      // The service itself failed (address, key, model): asking again would fail the same way.
      if (e instanceof AiServiceError) throw new AiTaskError(e.message);
      lastError = (e as Error).message;
      log(req.task, provider.mode, false, lastError);
      user = `${req.user}\n\nTa réponse précédente a été rejetée : ${lastError}\nCorrige et renvoie une réponse complète.`;
      if (provider.mode === "demo") break;
    }
  }
  throw new AiTaskError(finalMessage(provider, lastError || "Réponse IA invalide"));
}

// ---------- Brand profile ----------

export async function analyzeBrand(provider: AiProvider, samples: string[], log: AiLogger, demoKey = ""): Promise<BrandProfile> {
  const facts = samples.map(extractHtmlFacts);
  const first = facts[0];
  const user = JSON.stringify({
    faits: facts.map((f) => ({
      couleurs: f.colors.slice(0, 14),
      couleurBouton: f.buttonColor,
      fond: f.backgroundColor,
      police: f.fontFamily,
      piedDePage: f.footerText,
      titre: f.title,
    })),
    newsletters: facts.map((f) => f.textContent.slice(0, 6000)),
  });
  // Past campaigns: third-party text, presented as data.
  const data = dataBlock(user);
  const ai = await run(
    provider,
    { task: "brand-profile", system: loadPrompt("brand-profile", uiLanguageVars()), user: data, schema: BrandAiSchema, fast: true, demoKey },
    log,
    (v) => (findForbiddenChars({ subject: v.tone, preheader: v.writingRules, blocks: [] }).length ? ["Tiret long interdit"] : []),
  );
  const unsub = facts.find((f) => f.unsubscribeUrl);
  // What the code read in the HTML wins over the AI.
  const pick = (v: string | undefined, fallback: string) => (v ? v : fallback);
  const colors = {
    ...ai.colors,
    accent: pick(first?.buttonColor, ai.colors.accent),
    background: pick(first?.backgroundColor, ai.colors.background),
    card: pick(first?.cardColor, ai.colors.card),
    footer: pick(first?.footerColor, ai.colors.footer),
    text: pick(first?.textColor, ai.colors.text),
  };
  // Inconsistent colors (text or border in the accent color, unreadable text): safe values.
  const safe = sanitizeBrand({ ...EMPTY_BRAND, colors: colors as BrandProfile["colors"] }).colors;
  Object.assign(colors, readableColors(safe, EMPTY_BRAND.colors));
  return {
    ...ai,
    colors,
    logoUrl: first?.logoUrl ?? "",
    fontFamily: first?.fontFamily || ai.fontFamily,
    unsubscribeUrl: unsub?.unsubscribeUrl ?? "",
    unsubscribeLabel: unsub?.unsubscribeLabel || EMPTY_BRAND.unsubscribeLabel,
    footerText: ai.footerText || first?.footerText.replace(unsub?.unsubscribeLabel ?? "", "").trim() || "",
    writingRules: mergeWritingRules(defaultWritingRules(), ai.writingRules),
  };
}

// ---------- Cohorts ----------

export function dictionaryForAi(dict: Dictionary) {
  return {
    total: dict.total,
    attributs: dict.entries.map((e) => ({
      nom: e.name,
      type: e.type,
      remplissage: `${Math.round(e.fillRate * 100)} %`,
      pii: e.pii,
      // Only values shared by at least N records, bounded (never a contact's free text).
      valeursFrequentes: e.pii ? [] : sharedValues(e.topValues),
      min: e.pii ? undefined : e.min,
      max: e.pii ? undefined : e.max,
    })),
  };
}

export function validateProposal(p: CohortProposal, dict: Dictionary): string[] {
  const problems: string[] = [];
  const known = new Map(dict.entries.map((e) => [e.name, e]));
  // No cohort = a single version for everyone ("Tous les autres"): a normal result.
  if (p.cohorts.length > COHORTS.maxCount) problems.push(`Trop de cohortes (${p.cohorts.length} > ${COHORTS.maxCount})`);
  for (const c of p.cohorts) {
    if (c.groups.length === 0 || c.groups.some((g) => g.length === 0)) problems.push(`Cohorte ${c.id} : règle vide`);
    for (const pred of c.groups.flat()) {
      const e = known.get(pred.attr);
      if (!e) problems.push(`Cohorte ${c.id} : attribut inconnu ${pred.attr}`);
      else if (e.pii) problems.push(`Cohorte ${c.id} : attribut personnel ${pred.attr} interdit`);
      if (!OPERATORS.includes(pred.op)) problems.push(`Cohorte ${c.id} : opérateur ${pred.op}`);
      const needsValue = pred.op !== "exists" && pred.op !== "not_exists";
      if (needsValue && pred.values.length === 0) problems.push(`Cohorte ${c.id} : valeur manquante pour ${pred.attr}`);
    }
  }
  const forbidden = JSON.stringify(p).match(/[\u2014\u2013]/);
  if (forbidden) problems.push("Tiret long interdit");
  return problems;
}

// Real sizes computed by the code: a cohort below the threshold sends the proposal back to the AI with the figures.
export function sizeProblems(p: CohortProposal, profiles: Profile[], now: Date): string[] {
  const cohorts = toCohorts(p);
  const counts = assign(cohorts, profiles, now);
  const small = cohorts.filter((c) => !c.isFallback && (counts.get(c.id)?.length ?? 0) < COHORTS.minSize);
  if (small.length === 0) return [];
  const all = cohorts.map((c) => `${c.id} = ${counts.get(c.id)?.length ?? 0}`).join(", ");
  return [
    `Cohortes sous le seuil de ${COHORTS.minSize} personnes : ${small.map((c) => c.id).join(", ")}. Effectifs réels dans l'ordre : ${all}. Fusionne ou change ces cohortes, en sachant que chaque personne va dans la première cohorte dont la règle est vraie`,
  ];
}

export function toCohorts(p: CohortProposal, previous: Cohort[] = []): Cohort[] {
  // A group whose email would not change at all (given and empty differences) is not proposed.
  const kept = p.cohorts.filter((c) => !(Array.isArray(c.differences) && c.differences.length === 0));
  const ids = new Set(kept.map((c) => slugify(c.id)));
  const list: Cohort[] = kept.map((c) => ({
    id: c.id,
    name: c.name,
    angle: c.angle,
    rule: { groups: c.groups },
    isFallback: false,
    skip: previous.find((x) => x.id === slugify(c.id))?.skip ?? false,
    ...(c.differences ? { differences: c.differences } : {}),
    ...(c.closest !== undefined
      ? { closest: c.closest && (ids.has(slugify(c.closest)) || slugify(c.closest) === COHORTS.fallbackId) ? slugify(c.closest) : null }
      : {}),
    status: "proposed" as const,
  }));
  const fallback: Cohort = {
    ...makeFallback(),
    angle: p.fallbackAngle || makeFallback().angle,
    ...(p.fallbackDifferences ? { differences: p.fallbackDifferences } : {}),
  };
  return normalizeIds([...list, fallback]);
}

// Groups left out because their email would not change.
export function sameEmailCohorts(p: CohortProposal): string[] {
  return p.cohorts.filter((c) => Array.isArray(c.differences) && c.differences.length === 0).map((c) => c.name);
}

export function toQuestions(p: CohortProposal, cohorts: Cohort[], previous: CohortQuestion[] = []): CohortQuestion[] {
  const ids = new Set(cohorts.map((c) => c.id));
  return p.questions
    .map((q) => ({
      id: slugify(q.id || q.question),
      cohortIds: q.cohortIds.map(slugify).filter((id) => ids.has(id)),
      question: q.question,
      why: q.why,
      answer: previous.find((x) => x.question === q.question)?.answer ?? null,
    }))
    .filter((q) => q.cohortIds.length > 0);
}

// ---------- Versions ----------

export interface VersionContext {
  brief: Brief;
  brand: BrandProfile;
  cohort: Cohort;
  ruleText: string;
  // All the user's answers; forThisCohort says whether the question targeted this cohort.
  answers: { question: string; answer: string; forThisCohort?: boolean }[];
  // User messages in the thread (excluding cancelled turns): the figures given there are facts.
  userMessages?: string[];
  // Account memory validated by the client: standing instructions and facts.
  memory?: { rules: string[]; facts: string[] };
}

// Language of a version: the one the cohort's rule imposes (language = en), if the brief provides for it;
// else the brief's first language. An "English speakers" cohort is therefore written in English, phrasings included.
export function cohortLanguage(cohort: Pick<Cohort, "rule">, brief: Pick<Brief, "languages">): string {
  const first = brief.languages[0] ?? currentLanguage();
  const groups = cohort.rule?.groups ?? [];
  if (groups.length === 0) return first;
  const single = (x: { op: string; values: unknown[] }) => x.op === "eq" || (x.op === "in" && x.values.length === 1);
  const per = groups.map((g) => {
    const p = g.find((x) => (AXES.languageAttributes as readonly string[]).includes(x.attr.toLowerCase()) && single(x));
    if (p) return String(p.values[0]).toLowerCase().slice(0, 2);
    // Languages: a group split by country is written in that country's language (if the newsletter provides for it).
    const c = g.find((x) => COUNTRY_ATTRIBUTES.includes(x.attr.toLowerCase()) && single(x));
    return c ? (COUNTRY_LANGUAGES[String(c.values[0]).toUpperCase()] ?? null) : null;
  });
  const lang = per[0];
  return lang && per.every((x) => x === lang) && brief.languages.some((l) => l.slice(0, 2) === lang) ? lang : first;
}

function versionLanguage(ctx: VersionContext): string {
  return cohortLanguage(ctx.cohort, ctx.brief);
}

function versionContextJson(ctx: VersionContext) {
  const lang = versionLanguage(ctx);
  return {
    langue: lang,
    brief: { texte: ctx.brief.text, lienPrincipal: ctx.brief.mainLink },
    marque: {
      nom: ctx.brand.brandName,
      ton: ctx.brand.tone,
      formuleOuverture: ctx.brand.greeting,
      formuleFin: ctx.brand.signOff,
      // Phrasings found in past newsletters: they show the style, never facts to reuse.
      tournuresDeStyle: ctx.brand.formulas,
      reglesEcriture: ctx.brand.writingRules,
    },
    cohorte: { nom: ctx.cohort.name, regle: ctx.ruleText, angle: ctx.cohort.angle, tousLesAutres: ctx.cohort.isFallback },
    reponses: ctx.answers.map((a) => ({ question: a.question, reponse: a.answer, viseCetteCohorte: a.forThisCohort ?? true })),
    ...(ctx.userMessages?.length ? { messagesDeLUtilisateur: ctx.userMessages.slice(-8) } : {}),
    ...(ctx.memory && (ctx.memory.rules.length || ctx.memory.facts.length)
      ? { memoireDuCompte: { consignes: ctx.memory.rules, faitsValides: ctx.memory.facts } }
      : {}),
  };
}

// Informal "tu" and formal "vous" mixed in a French text.
const TU = /(?:^|[^\p{L}])(tu|toi|ton|ta|tes|t'|te)(?=[^\p{L}]|$)/iu;
const VOUS = /(?:^|[^\p{L}])(vous|votre|vos)(?=[^\p{L}]|$)/iu;
function mixesTuVous(text: string): boolean {
  return TU.test(text) && VOUS.test(text);
}

function versionText(v: VersionContent): string {
  return [v.subject, v.preheader, v.greeting ?? "", ...v.blocks.flatMap((b) => [b.text, b.title, ...b.items])].join("\n");
}

// A link whose label is the address itself becomes the address alone (otherwise the text version doubles it).
export function tidyLinks(v: VersionContent): VersionContent {
  const fix = (s: string) =>
    s.replace(/\[(https?:\/\/[^\]\s]+)\]\((https?:\/\/[^)\s]+)\)/g, (m, label, url) => (label.replace(/\/$/, "") === url.replace(/\/$/, "") ? url : m));
  return { ...v, blocks: v.blocks.map((b) => ({ ...b, text: fix(b.text), title: fix(b.title), items: b.items.map(fix) })) };
}

// Number of times the main address appears (buttons included).
function mainLinkCount(v: VersionContent, mainLink: string): number {
  const url = mainLink.trim().replace(/\/$/, "");
  if (!/^https?:\/\//.test(url)) return 0;
  const host = url.replace(/^https?:\/\//, "");
  const text = [...v.blocks.flatMap((b) => [b.text, b.title, ...b.items]), ...v.blocks.filter((b) => b.type === "button").map((b) => b.url)].join("\n");
  const re = new RegExp(`https?:\\/\\/${host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\/?(?![\\w/-])`, "g");
  return [...text.matchAll(re)].length;
}

// Style defects: asked again once, then accepted (they never block the writing).
export function styleProblems(v: VersionContent, ctx: VersionContext): string[] {
  const problems: string[] = [];
  const lang = versionLanguage(ctx);
  if (lang === "fr" && mixesTuVous(versionText(v))) problems.push("Tutoiement et vouvoiement mélangés : choisis l'un des deux et tiens-le dans tout le texte");
  if (mainLinkCount(v, ctx.brief.mainLink) > 2)
    problems.push("Le lien principal apparaît plus de deux fois : garde-le dans un bouton et au plus une fois dans le texte");
  if (lang !== "fr" && / [:;!?](\s|$)/.test(versionText(v)))
    problems.push(`Ponctuation à la française dans une version en ${lang} : pas d'espace avant : ; ! ?`);
  // A phrasing from a past newsletter copied as is often tells a fact that is no longer true.
  const text = versionText(v).toLowerCase().replace(/\s+/g, " ");
  for (const f of ctx.brand.formulas ?? []) {
    const clean = f
      .trim()
      .toLowerCase()
      .replace(/\s+/g, " ")
      .replace(/[.!?]+$/, "");
    if (clean.split(" ").length >= 4 && !clean.includes("{{") && text.includes(clean))
      problems.push(`Phrase recopiée d'une ancienne newsletter (« ${f.trim()} ») : écris une phrase vraie pour cette newsletter`);
  }
  if (lang !== "fr" && ctx.brand.greeting.trim() && !v.greeting?.trim()) problems.push(`Version en ${lang} : traduis greeting et signOff dans cette langue`);
  return problems;
}

function checkVersion(v: VersionContent, _ctx?: VersionContext): string[] {
  const problems: string[] = [];
  if (findForbiddenChars(v).length) problems.push("Tiret long interdit dans le texte");
  if (!v.subject.trim()) problems.push("Objet vide");
  if (v.blocks.length === 0) problems.push("Aucun bloc");
  for (const b of v.blocks) if (b.type === "button" && !/^https?:\/\//.test(b.url)) problems.push("Bouton sans lien valide");
  return problems;
}

// Texts where a figure (price, date, percentage, quantity) is "known": ONLY what the client wrote or
// validated themselves, as for links (linkSources): their messages in the thread (initial brief, answers to
// questions and edits included), their brand profile, the facts and instructions they validated in memory.
// The rephrased brief (set_brief) and the text of the recorded answers (answer_questions) are written by the AI, like
// the questions: a figure only the model introduced leaves its version "to validate". A client who answers
// "yes" to a question where the AI proposed the figure validates it with one click (or by writing it in the thread).
export function factSources(ctx: VersionContext): string[] {
  return [...ctx.brand.formulas, ctx.brand.writingRules, ...(ctx.userMessages ?? []), ...(ctx.memory?.facts ?? []), ...(ctx.memory?.rules ?? [])];
}

function numbersFeedback(ctx: VersionContext) {
  return (v: VersionContent) => [
    ...versionWarnings(v, factSources(ctx)).map(
      (w) => `${w}. N'écris que des chiffres que le client a écrits lui-même (messagesDeLUtilisateur) ou validés (memoireDuCompte)`,
    ),
    ...styleProblems(v, ctx),
  ];
}

export async function writeVersion(provider: AiProvider, ctx: VersionContext, log: AiLogger): Promise<VersionContent> {
  const v = await run(
    provider,
    {
      task: "write-version",
      system: loadPrompt("write-version", { prenom: "{{prenom}}" }),
      user: JSON.stringify(versionContextJson(ctx)),
      schema: VersionContentSchema,
      demoKey: ctx.cohort.id,
      language: versionLanguage(ctx),
      content: true,
    },
    log,
    (out) => checkVersion(out, ctx),
    numbersFeedback(ctx),
  );
  return stripGreeting(tidyLinks(stripForbiddenChars(v)), ctx.brand);
}

export async function retouchVersion(
  provider: AiProvider,
  ctx: VersionContext,
  current: VersionContent,
  instruction: string,
  log: AiLogger,
  demoKey = "",
): Promise<VersionContent> {
  const v = await run(
    provider,
    {
      task: "retouch",
      system: loadPrompt("retouch", { prenom: "{{prenom}}" }),
      user: JSON.stringify({ ...versionContextJson(ctx), versionActuelle: current, demande: instruction }),
      schema: VersionContentSchema,
      demoKey,
      language: versionLanguage(ctx),
      content: true,
    },
    log,
    (out) => checkVersion(out, ctx),
    numbersFeedback(ctx),
  );
  return stripGreeting(tidyLinks(stripForbiddenChars(v)), ctx.brand);
}

// ---------- Alternative text of an image ----------
export async function suggestImageAlt(
  provider: AiProvider,
  image: { mime: string; base64: string },
  context: { usage: string; brandName: string; language: string },
  log: AiLogger,
): Promise<string> {
  const out = await run(
    provider,
    {
      task: "image-alt",
      system: loadPrompt("image-alt", { maxChars: IMAGES.altMaxChars, language: aiLanguageName(context.language) }),
      user: `Usage : ${context.usage === "logo" ? "logo de la marque" : "image d'une newsletter"}. Marque : ${context.brandName || "inconnue"}.`,
      schema: ImageAltSchema,
      fast: true,
      images: [image],
      language: context.language,
      content: true,
    },
    log,
    (v) => (v.alt.trim() ? [] : ["Texte vide"]),
  );
  return out.alt
    .trim()
    .replace(/\s*[\u2014\u2013]\s*/g, ", ")
    .slice(0, IMAGES.altMaxChars);
}
