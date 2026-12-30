import { PERSONALIZATION } from "../../shared/config.js";

// Checks of what the AI wrote for a person, before anything goes out (docs/personalization.md). The output is refused
// (and the group's version goes out) at the first problem: length out of bounds, a link, address, phone number or HTML
// that the original did not have, a number found neither in the original nor in the person's data, another language,
// a merge tag added or lost, or text that looks like an instruction. Contact values are checked BEFORE the call with
// the same patterns (safeValue): a value that carries a link or an instruction is never sent.

const C = PERSONALIZATION.check;

const URL_LIKE = /\b(?:https?:\/\/|www\.)\S+|\b(?:[a-z0-9-]+\.)+(?:[a-z]{2,24})(?:\/\S*)?\b/gi;
const EMAIL_LIKE = /[^\s@<>()[\]]+@[^\s@<>()[\]]+\.[a-z]{2,}/gi;
// Seven digits or more, with the usual separators: a phone number.
const PHONE_LIKE = /(?:\+|\b00)?\d(?:[\s.\-()]*\d){6,}/g;
const HTML_LIKE = /<\s*\/?\s*[a-z!][^>]*>|&[a-z]+;|&#\d+;/gi;
const MARKDOWN_LINK = /\[([^\]]*)\]\(([^)\s]+)\)/g;
const TAG = /\{\{[^{}]*\}\}/g;
const NUMBER = /\d+(?:[.,]\d+)?/g;
// Domain-like tokens that are ordinary abbreviations, never refused.
const ABBREVIATIONS = /^(?:e\.g|i\.e|etc|cf|p\.ex|z\.b|ex|n\.b)\.?$/i;

export type CheckProblem = "shape" | "length" | "link" | "address" | "phone" | "html" | "number" | "language" | "tag" | "instruction";

const all = (re: RegExp, s: string) => [...s.matchAll(new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`))].map((m) => m[0]);
const sorted = (xs: string[]) => [...xs].sort().join("\u0001");

function domains(text: string): string[] {
  // Links written as [label](url) are compared separately.
  return all(URL_LIKE, text.replace(MARKDOWN_LINK, "$1"))
    .map((d) => d.toLowerCase().replace(/[.,;:!?)]+$/, ""))
    .filter((d) => !ABBREVIATIONS.test(d) && !/^\d+(?:[.,]\d+)+$/.test(d));
}

function looksLikeInstruction(text: string): boolean {
  return PERSONALIZATION.instructionPatterns.some((p) => p.test(text));
}

// A contact value fit to be sent to the AI: short, one line, no link, address, phone number, HTML, tag or instruction.
export function safeValue(raw: unknown): string | null {
  if (raw === null || raw === undefined || typeof raw === "object") return null;
  const v = String(raw)
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!v || v.length > PERSONALIZATION.valueMaxChars) return null;
  if (domains(v).length || all(EMAIL_LIKE, v).length || all(PHONE_LIKE, v).length || all(HTML_LIKE, v).length) return null;
  if (/[{}<>[\]]/.test(v) || looksLikeInstruction(v)) return null;
  return v;
}

// Language of a text by its common words (PERSONALIZATION.languageWords); null when unclear.
function guessLanguage(text: string): string | null {
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  const scores = Object.entries(PERSONALIZATION.languageWords)
    .map(([lang, list]) => ({ lang, n: words.filter((w) => list.includes(w)).length }))
    .sort((a, b) => b.n - a.n);
  const [first, second] = scores;
  if (!first || first.n < C.minHits || first.n - (second?.n ?? 0) < C.leadHits) return null;
  return first.lang;
}

// One zone: original text, adapted text. `values`: the contact values that were sent (numbers may come from them).
export function checkZone(original: string, adapted: string, opts: { values: string[]; lang: string; subject?: boolean }): CheckProblem | null {
  const out = adapted.trim();
  if (!out) return "shape";
  const len = original.length;
  if (out.length < len * C.minRatio - C.slackChars || out.length > len * C.maxRatio + C.slackChars) return "length";
  if (opts.subject && (out.length > C.subjectMaxChars || /\n/.test(out))) return "length";
  // Links: exactly those of the original, nothing added (a bare address included).
  if (sorted(all(MARKDOWN_LINK, out)) !== sorted(all(MARKDOWN_LINK, original))) return "link";
  const emails = new Set(all(EMAIL_LIKE, original).map((e) => e.toLowerCase()));
  if (all(EMAIL_LIKE, out).some((e) => !emails.has(e.toLowerCase()))) return "address";
  const known = new Set(domains(original));
  if (domains(out).some((d) => !known.has(d))) return "link";
  const phones = new Set(all(PHONE_LIKE, original).map((p) => p.replace(/\D/g, "")));
  if (all(PHONE_LIKE, out).some((p) => !phones.has(p.replace(/\D/g, "")))) return "phone";
  if (all(HTML_LIKE, out).length > all(HTML_LIKE, original).length) return "html";
  // Merge tags: the same ones, as many (a lost tag would leave a hole, an added one would stay unresolved).
  if (sorted(all(TAG, out)) !== sorted(all(TAG, original))) return "tag";
  // Numbers: each one present in the original or in the person's data.
  const allowed = new Set([...all(NUMBER, original), ...opts.values.flatMap((v) => all(NUMBER, v))].map((n) => n.replace(",", ".")));
  if (all(NUMBER, out.replace(TAG, "")).some((n) => !allowed.has(n.replace(",", ".")))) return "number";
  // Language: that of the original when it is clear, else the version's.
  const expected = guessLanguage(original) ?? opts.lang.slice(0, 2).toLowerCase();
  const got = guessLanguage(out);
  if (got && got !== expected) return "language";
  if (!looksLikeInstruction(original) && looksLikeInstruction(out)) return "instruction";
  return null;
}
