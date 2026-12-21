import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Recorded answers: produced by a real model (AI_RECORD=1 with `claude -p` or the API), replayed by the
// automated tests and the end-to-end journey. Key = task + step key.

const here = path.dirname(fileURLToPath(import.meta.url));
const file = path.join(here, "fixtures.json");
let cache: Record<string, Record<string, unknown>> | null = null;

function fixtures(): Record<string, Record<string, unknown>> {
  if (!cache) cache = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  return cache!;
}

// Languages: recorded answers per output language. fixtures.json is in French; fixtures.<language>.json for
// the others (English exists). A language without a file gets English.
const byLanguage = new Map<string, Fixtures | null>();
function fixturesFor(language: string | undefined): Fixtures {
  const lang = String(language ?? "fr")
    .slice(0, 2)
    .toLowerCase();
  if (lang === "fr") return fixtures();
  for (const l of [lang, "en"]) {
    if (!byLanguage.has(l)) {
      const f = path.join(here, `fixtures.${l}.json`);
      byLanguage.set(l, fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null);
    }
    const found = byLanguage.get(l);
    if (found) return found;
  }
  return fixtures();
}

export type Fixtures = Record<string, Record<string, unknown>>;

// Start of the message for a missing answer (recognized by the demo account).
export const DEMO_MISSING = "Réponses enregistrées : rien pour";

export function demoAnswer(task: string, key: string, source?: Fixtures, language?: string): unknown {
  const own = source ?? fixturesFor(language);
  // An answer missing from a language's file is taken from the French one.
  const byTask = source || (own[task] && (key in own[task] || "*" in own[task])) ? (own[task] ?? {}) : (fixtures()[task] ?? {});
  if (key in byTask) return structuredClone(byTask[key]);
  if ("*" in byTask) return structuredClone(byTask["*"]);
  throw new Error(`${DEMO_MISSING} ${task}/${key}. Ajoutez une clé IA dans .env ou installez claude.`);
}

export function recordAnswer(task: string, key: string, value: unknown) {
  const all = fixtures();
  all[task] = { ...(all[task] ?? {}), [key]: value };
  fs.writeFileSync(file, `${JSON.stringify(all, null, 2)}\n`);
}
