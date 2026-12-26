// Language checks: `npm run check-i18n` (exit 1 if there is a problem) and `npm run i18n:missing` (the keys to
// translate, ready to fill in, as JSON). Run again after each addition of French texts.
//
// Checks:
// 1. same keys everywhere as the French reference (interface: web/src/i18n/fr.ts; server: shared/messages.ts,
//    shared/attributes.ts), same list lengths;
// 2. same variables ({count}...) in each translation;
// 3. no French text left in another language (identical copy or French words);
// 4. no long dash (em dash, en dash) in any language;
// 5. no hardcoded text in web/src (JSX text, aria-label, title, placeholder, alt, toast);
// 6. AI demo answers in French and in English.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CATALOG, LANGUAGES, type Language } from "../shared/locales.js";
import { PRODUCT_EMAILS, UNSUB_PAGES } from "../shared/messages.js";
import { SERVER_TABLES } from "../shared/i18n/types.js";
import { fr as webFr } from "../web/src/i18n/fr.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mode = process.argv.includes("--missing") ? "missing" : "check";
const OTHERS = (Object.keys(LANGUAGES) as Language[]).filter((l) => l !== "fr");

type Problem = { kind: string; where: string; detail: string };
const problems: Problem[] = [];
const missing: Record<string, Record<string, unknown>> = {};

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
const vars = (s: string) =>
  [...s.matchAll(/\{(\w+)\}/g)]
    .map((m) => m[1])
    .sort()
    .join(",");

// Words found only in French (a sentence that has two of them was left in French).
const FRENCH_WORDS = /(?<![\p{L}])(vous|votre|vos|nous|avec|dans|cette|sont|être|aucun|aucune|une|pas|leur|chez|déjà|sans|où)(?![\p{L}])/giu;
// Texts identical to French that are allowed (proper nouns, technical terms, words shared by several languages).
const SAME_OK = /^(\{\w+\}|[\w.@:/+-]+|[A-Z][\w-]*(\s[A-Z0-9][\w-]*)*|.{0,12})$/;

function compare(ref: unknown, other: unknown, where: string, lang: string, out: Record<string, unknown>) {
  if (typeof ref === "string") {
    if (typeof other !== "string") {
      problems.push({ kind: "clé manquante", where, detail: lang });
      setPath(out, where, ref);
      return;
    }
    if (vars(ref) !== vars(other)) problems.push({ kind: "variables", where, detail: `${lang} : {${vars(other)}} au lieu de {${vars(ref)}}` });
    // Identical copy: flagged only if it has a French trait (accent, French quotes, French word).
    if (lang !== "fr" && other === ref && /\s/.test(ref) && !SAME_OK.test(ref) && (/[éèêàùçœ«»]/i.test(ref) || (ref.match(FRENCH_WORDS) ?? []).length > 0))
      problems.push({ kind: "texte français", where, detail: `${lang} : « ${ref.slice(0, 60)} »` });
    const fw = new Set((other.match(FRENCH_WORDS) ?? []).map((w) => w.toLowerCase()));
    if (lang !== "fr" && fw.size >= 2) problems.push({ kind: "texte français", where, detail: `${lang} : « ${other.slice(0, 60)} »` });
    return;
  }
  if (Array.isArray(ref)) {
    if (!Array.isArray(other)) {
      problems.push({ kind: "clé manquante", where, detail: lang });
      setPath(out, where, ref);
      return;
    }
    if (other.length !== ref.length) problems.push({ kind: "longueur de liste", where, detail: `${lang} : ${other.length} au lieu de ${ref.length}` });
    ref.forEach((r, i) => compare(r, other[i], `${where}[${i}]`, lang, out));
    return;
  }
  if (isObj(ref)) {
    if (!isObj(other)) {
      problems.push({ kind: "clé manquante", where, detail: lang });
      setPath(out, where, ref);
      return;
    }
    for (const k of Object.keys(ref)) compare(ref[k], other[k], where ? `${where}.${k}` : k, lang, out);
    for (const k of Object.keys(other)) if (!(k in ref)) problems.push({ kind: "clé en trop", where: where ? `${where}.${k}` : k, detail: lang });
  }
}

function setPath(out: Record<string, unknown>, where: string, value: unknown) {
  out[where] = value;
}

function dashes(v: unknown, where: string, lang: string) {
  if (typeof v === "string") {
    if (/[\u2014\u2013]/.test(v)) problems.push({ kind: "tiret long", where, detail: `${lang} : « ${v.slice(0, 60)} »` });
  } else if (Array.isArray(v)) v.forEach((x, i) => dashes(x, `${where}[${i}]`, lang));
  else if (isObj(v)) for (const [k, x] of Object.entries(v)) dashes(x, where ? `${where}.${k}` : k, lang);
}

// ---------- 1 to 4: dictionaries ----------
const frServer = { tables: JSON.parse(JSON.stringify(SERVER_TABLES)), emails: PRODUCT_EMAILS.fr, unsub: UNSUB_PAGES.fr };
dashes(webFr, "web", "fr");
dashes(frServer, "serveur", "fr");
let keyCount = 0;
const countKeys = (v: unknown): number =>
  typeof v === "string"
    ? 1
    : Array.isArray(v)
      ? v.reduce((n: number, x) => n + countKeys(x), 0)
      : isObj(v)
        ? Object.values(v).reduce((n: number, x) => n + countKeys(x), 0)
        : 0;
keyCount = countKeys(webFr) + countKeys(frServer);

for (const lang of OTHERS) {
  const out: Record<string, unknown> = {};
  const web = (await import(`../web/src/i18n/${lang}.ts`).catch(() => ({})))[lang];
  const server = (await import(`../shared/i18n/${lang}.ts`).catch(() => ({})))[lang];
  compare(webFr, web, "", lang, out);
  const serverOut: Record<string, unknown> = {};
  compare(frServer, server ? { tables: server.tables, emails: server.emails, unsub: server.unsub } : undefined, "", lang, serverOut);
  dashes(web, "web", lang);
  dashes(server, "serveur", lang);
  if (Object.keys(out).length || Object.keys(serverOut).length) missing[lang] = { "web/src/i18n": out, "shared/i18n": serverOut };
}
// Keys counted once per language (the region only adds overrides).
const regionFiles = fs.existsSync(path.join(root, "web/src/i18n/regions")) ? fs.readdirSync(path.join(root, "web/src/i18n/regions")) : [];
for (const f of regionFiles) {
  const code = f.replace(/\.ts$/, "");
  if (!CATALOG.some((c) => c.code === code))
    problems.push({ kind: "région inconnue", where: `web/src/i18n/regions/${f}`, detail: "absente de shared/locales.ts" });
}

// ---------- 5: hardcoded texts in the interface ----------
const ATTRS = /\b(aria-label|title|placeholder|alt|label|description)="([^"]*[A-Za-zÀ-ÿ][^"]*)"/g;
const TOAST = /\btoast(?:\.\w+)?\(\s*["'`]([^"'`]*[A-Za-zÀ-ÿ]{2}[^"'`]*)["'`]/g;
// Text between two tags: neither an expression nor code (no ; ( ) = && || ?).
const JSX_TEXT = /(?<![=-])>\s*([^<>{}();=&|?`]*[A-Za-zÀ-ÿ]{2}[^<>{}();=&|?`]*?)\s*</g;
function walk(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith(".tsx") ? [path.join(dir, e.name)] : []));
}
for (const file of walk(path.join(root, "web/src"))) {
  const rel = path.relative(root, file);
  const lines = fs.readFileSync(file, "utf8").split("\n");
  lines.forEach((line, i) => {
    if (/i18n-ignore/.test(line) || /^\s*(\/\/|\*|\/\*)/.test(line)) return;
    const code = line.replace(/\/\/.*$/, "");
    for (const re of [ATTRS, TOAST, JSX_TEXT]) {
      for (const m of code.matchAll(re)) {
        const text = (re === ATTRS ? m[2] : m[1]).trim();
        if (!/[A-Za-zÀ-ÿ]{2}/.test(text.replace(/\$\{[^}]*\}/g, ""))) continue;
        if (!text || (/^[\w.-]+$/.test(text) && re !== JSX_TEXT && !/\s/.test(text) && re !== TOAST)) continue;
        if (re === JSX_TEXT && (/^[,.]/.test(text) || /^(className|key|ref|style|type|const|return|import|export)\b/.test(text) || /^[\s\W\d]*$/.test(text)))
          continue;
        problems.push({ kind: "texte en dur", where: `${rel}:${i + 1}`, detail: text.slice(0, 70) });
      }
    }
  });
}

// Text alone on its line between two tags, and French strings (accents, quotes) in the interface code.
// Not text: a condition split over two lines (`layout && A`), a JSX attribute or an object key alone on its line (`aria-hidden`, `wait:`).
const LONE_TEXT = /^\s+([A-Za-zÀ-ÿ][^<>{}();=&|]*[A-Za-zÀ-ÿ.!?:])\s*$/;
const FRENCH_LITERAL = /(["'`])((?:(?!\1).)*[éèêàùçœ«»](?:(?!\1).)*)\1/g;
const CODE_WORD = /^(void|return|const|let|import|export|from|if|else|case|default|break|type|interface|function|async|await|try|catch|finally)\b/;
function walkAll(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) =>
      e.isDirectory() ? (e.name === "i18n" ? [] : walkAll(path.join(dir, e.name))) : /\.(tsx?|ts)$/.test(e.name) ? [path.join(dir, e.name)] : [],
    );
}
for (const file of walkAll(path.join(root, "web/src"))) {
  const rel = path.relative(root, file);
  const lines = fs.readFileSync(file, "utf8").split("\n");
  let inComment = false;
  lines.forEach((line, i) => {
    if (/^\s*\/\*/.test(line)) inComment = true;
    if (inComment) {
      if (/\*\//.test(line)) inComment = false;
      return;
    }
    if (/i18n-ignore/.test(line) || /^\s*(\/\/|\*)/.test(line)) return;
    const code = line.replace(/\/\/.*$/, "");
    if (file.endsWith(".tsx")) {
      const m = LONE_TEXT.exec(code);
      if (m && !CODE_WORD.test(m[1]) && !/^(void |[\w.]+[,.]?$|,)/.test(m[1].trim()) && !/^[\w.]+$/.test(m[1].trim()) && !/^[a-z][\w-]*:?$/.test(m[1].trim()))
        problems.push({ kind: "texte en dur", where: `${rel}:${i + 1}`, detail: m[1].slice(0, 70) });
    }
    // French-style " : " separator hardcoded: t.common.colon gives it in each language.
    if (file.endsWith(".tsx") && !/\?/.test(code) && /\} :(<|$)|\} : \{|\} : \$\{/.test(code))
      problems.push({ kind: "texte en dur", where: `${rel}:${i + 1}`, detail: "« : » en dur (t.common.colon)" });
    for (const m of code.matchAll(FRENCH_LITERAL)) problems.push({ kind: "texte en dur", where: `${rel}:${i + 1}`, detail: m[2].slice(0, 70) });
  });
}

// ---------- 6: demo answers ----------
for (const f of ["fixtures.json", "fixtures.en.json"]) {
  if (!fs.existsSync(path.join(root, "server/ai/demo", f))) problems.push({ kind: "démonstration", where: `server/ai/demo/${f}`, detail: "absent" });
}

if (mode === "missing") {
  console.log(JSON.stringify(missing, null, 2));
  process.exit(0);
}

const byKind = new Map<string, Problem[]>();
for (const p of problems) byKind.set(p.kind, [...(byKind.get(p.kind) ?? []), p]);
console.log(`Langues : ${CATALOG.map((c) => c.code).join(", ")}. Textes de référence (français) : ${keyCount}.`);
for (const [kind, list] of byKind) {
  console.log(`\n${kind} (${list.length})`);
  for (const p of list.slice(0, 60)) console.log(`  ${p.where}  ${p.detail}`);
  if (list.length > 60) console.log(`  … et ${list.length - 60} de plus`);
}
const missingCount = Object.values(missing).reduce((n, m) => n + Object.values(m).reduce((k: number, x) => k + Object.keys(x as object).length, 0), 0);
if (missingCount) console.log(`\n${missingCount} clés à traduire : npm run i18n:missing`);
console.log(problems.length ? `\n${problems.length} problème(s).` : "\nTout est en ordre.");
process.exit(problems.length ? 1 : 0);
