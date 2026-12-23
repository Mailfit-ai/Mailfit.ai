import { MEMORY } from "../../shared/config.js";
import { blockedFields, listLevers } from "./levers.js";
import { memoryRows, pastGroups } from "./memory.js";
import { uiLanguage } from "./lang.js";
import type { Ctx } from "../context.js";

// What the chat and the writing of versions receive from the account memory: a compact, bounded form
// (MEMORY.context). The items closest to the topic come first, then the most recent ones.

// Dates written in the interface language: the assistant quotes them as they are to the user.
let dateLang = "fr";
const dateFr = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleDateString(dateLang, { day: "numeric", month: "long", year: "numeric" }) : "");

const words = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 3),
  );

function relevance(text: string, focus: Set<string>): number {
  if (focus.size === 0) return 0;
  let n = 0;
  for (const w of words(text)) if (focus.has(w)) n++;
  return n;
}

export interface MemoryContext {
  leviers: {
    nom: string;
    sens: string;
    champs: string[];
    precisions: { question: string; reponse: string | null; date: string }[];
    groupes: { nom: string; regle: string; effectif: number }[];
  }[];
  leviersCoupes: string[];
  champsInterdits: string[];
  consignes: { texte: string; date: string }[];
  memoire: { type: string; texte: string; date: string; origine: string }[];
  newslettersPrecedentes: {
    id: string;
    nom: string;
    envoyeeLe: string;
    groupes: { nom: string; regle: string; destinataires: number; resultats: Record<string, number> | null }[];
  }[];
}

function buildMemoryContext(ctx: Ctx, focusText = ""): MemoryContext {
  const C = MEMORY.context;
  dateLang = uiLanguage(ctx);
  const focus = words(focusText);
  const levers = listLevers(ctx);
  const active = memoryRows(ctx, "active");
  const rules = active.filter((r) => r.kind === "rule").slice(0, C.maxRules);
  const facts = active
    .filter((r) => r.kind !== "rule")
    .map((r, i) => ({ r, score: relevance(r.text, focus) * 1000 - i }))
    .sort((a, b) => b.score - a.score)
    .slice(0, C.maxFacts)
    .map((x) => x.r);
  return {
    leviers: levers
      .filter((l) => l.enabled && l.available)
      .slice(0, C.maxLevers)
      .map((l) => ({
        nom: l.name,
        sens: l.description,
        champs: l.fields.map((f) => f.name),
        precisions: l.ambiguities.filter((a) => a.answer).map((a) => ({ question: a.question, reponse: a.answer, date: dateFr(a.answeredAt) })),
        groupes: l.groups.slice(0, C.maxGroupsPerLever).map((g) => ({ nom: g.name, regle: g.ruleText, effectif: g.count })),
      })),
    leviersCoupes: levers.filter((l) => !l.enabled).map((l) => l.name),
    champsInterdits: blockedFields(ctx),
    consignes: rules.map((r) => ({ texte: r.text, date: dateFr(r.validatedAt ?? r.createdAt) })),
    memoire: facts.map((r) => ({
      type: r.kind,
      texte: r.text,
      date: dateFr(r.validatedAt ?? r.createdAt),
      origine: r.newsletterName ? `newsletter « ${r.newsletterName} », validé par ${r.validatedByName ?? ""}` : `écrit par ${r.validatedByName ?? ""}`,
    })),
    newslettersPrecedentes: pastGroups(ctx, C.maxPastNewsletters).map((n) => ({
      id: n.newsletterId,
      nom: n.newsletterName,
      envoyeeLe: dateFr(n.sentAt),
      groupes: n.groups.filter((g) => !g.skipped).map((g) => ({ nom: g.name, regle: g.ruleText, destinataires: g.recipients, resultats: g.results })),
    })),
  };
}

// Bounds the context: first removes the previous newsletters, then the group examples, then the
// least relevant memory items, until it fits in MEMORY.context.maxChars.
export function boundedMemoryContext(ctx: Ctx, focusText = ""): MemoryContext {
  const c = buildMemoryContext(ctx, focusText);
  const size = () => JSON.stringify(c).length;
  const max = MEMORY.context.maxChars;
  while (size() > max && c.newslettersPrecedentes.length) c.newslettersPrecedentes.pop();
  for (const l of c.leviers) if (size() > max) l.groupes = l.groupes.slice(0, 1);
  while (size() > max && c.memoire.length) c.memoire.pop();
  while (size() > max && c.leviers.length) c.leviers.pop();
  while (size() > max && c.consignes.length) c.consignes.pop();
  return c;
}

// For writing a version: validated instructions and facts only (the text, not the origin), bounded.
// Does not compute the levers (called for each version).
export function versionMemory(ctx: Ctx, focusText = ""): { rules: string[]; facts: string[] } {
  const C = MEMORY.context;
  const focus = words(focusText);
  const active = memoryRows(ctx, "active");
  const rules = active
    .filter((r) => r.kind === "rule")
    .slice(0, C.maxRules)
    .map((r) => r.text);
  const facts = active
    .filter((r) => r.kind !== "rule")
    .map((r, i) => ({ t: r.text, score: relevance(r.text, focus) * 1000 - i }))
    .sort((a, b) => b.score - a.score)
    .slice(0, C.maxFacts)
    .map((x) => x.t);
  while (JSON.stringify({ rules, facts }).length > C.maxChars && facts.length) facts.pop();
  return { rules, facts };
}
