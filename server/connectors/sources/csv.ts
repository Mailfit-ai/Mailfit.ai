import Papa from "papaparse";
import type { AttrValue } from "../../../shared/types.js";
import { normalizeEmail } from "../../cohorts/profiles.js";
import { slugAttr } from "../../../shared/attributes.js";
export { slugAttr };
import { SOURCE_LIMITS } from "../../../shared/config.js";
import { SOURCE_ERRORS } from "../../../shared/messages.js";
import { ConnectorError, type SourceConnector, type SourceRecord, type TestCheck } from "../types.js";

const L = SOURCE_LIMITS.csv;

// Imported CSV file: one email column, the others become attributes.
// - Separator detected among SOURCE_LIMITS.csv.separators (comma, semicolon, tab, pipe).
// - Encoding: the browser decodes the file (UTF-8, otherwise Windows-1252) before sending it; a remaining
//   unreadable character is reported.
// - Duplicate columns: renamed (_2, _3) and reported; rows and columns are bounded.

function coerce(raw: string): AttrValue {
  const v = raw.trim();
  if (v === "") return null;
  if (/^(true|false)$/i.test(v)) return v.toLowerCase() === "true";
  // A number that starts with 0 (postal code, phone) stays text.
  if (/^0\d/.test(v)) return v;
  if (/^-?\d+([.,]\d+)?$/.test(v)) return Number(v.replace(",", "."));
  return v;
}

// Email column: a header that looks like "email", "e-mail", "courriel" (French for email), otherwise the column whose
// first values are addresses.
const EMAIL_HEADER = /^(e-?mail|courriel|adresse[ _-]?e?-?mail|mail|email[ _-]?address)$/i;

export interface CsvParse {
  records: SourceRecord[];
  separator: string;
  columns: string[];
  duplicates: string[];
  invalidEmails: number;
  // Unreadable characters: the file was probably not in UTF-8.
  badEncoding: boolean;
}

export function parseCsvDetailed(content: string): CsvParse {
  const text = content.replace(/^\uFEFF/, "");
  if (!text.trim()) throw new ConnectorError(SOURCE_ERRORS.csvEmpty, "definite", undefined, "csvEmpty");
  // Size announced before the upload: refused here too, whatever the browser sends.
  if (Buffer.byteLength(text) > L.maxBytes)
    throw new ConnectorError(SOURCE_ERRORS.csvTooBig.replace("{max}", String(Math.floor(L.maxBytes / 1024 / 1024))), "definite", undefined, "csvTooBig");
  const parsed = Papa.parse<string[]>(text, {
    header: false,
    skipEmptyLines: "greedy",
    delimiter: "",
    delimitersToGuess: [...L.separators],
    preview: L.maxRows + 2,
  });
  const rows = parsed.data;
  if (rows.length > L.maxRows + 1)
    throw new ConnectorError(SOURCE_ERRORS.csvTooManyRows.replace("{max}", String(L.maxRows)), "definite", undefined, "csvTooManyRows");
  const raw = (rows[0] ?? []).map((h) => String(h ?? "").trim());
  if (raw.length > L.maxColumns)
    throw new ConnectorError(SOURCE_ERRORS.csvTooManyColumns.replace("{max}", String(L.maxColumns)), "definite", undefined, "csvTooManyColumns");
  // Duplicate columns (same name once cleaned): suffix _2, _3, and reported.
  const seen = new Map<string, number>();
  const duplicates: string[] = [];
  const keys = raw.map((h, i) => {
    const base = slugAttr(h) || `colonne_${i + 1}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    if (n > 1) duplicates.push(h || base);
    return n > 1 ? `${base}_${n}` : base;
  });
  let emailCol = raw.findIndex((h) => EMAIL_HEADER.test(h.trim()));
  if (emailCol < 0) emailCol = raw.findIndex((h) => /e-?mail|courriel/i.test(h));
  if (emailCol < 0) {
    // No recognized header: the column where most values are addresses.
    const sample = rows.slice(1, 50);
    emailCol = keys.findIndex((_, i) => sample.length > 0 && sample.filter((r) => normalizeEmail(r[i])).length >= sample.length * 0.6);
  }
  if (emailCol < 0) throw new ConnectorError(SOURCE_ERRORS.csvNoEmail, "definite", undefined, "csvNoEmail");
  // One record per address: "Jean@X.fr" and "jean@x.fr" are the same person. The
  // following rows complete the first one without overwriting a value with an empty one.
  const byEmail = new Map<string, SourceRecord>();
  let invalidEmails = 0;
  for (const row of rows.slice(1)) {
    const email = normalizeEmail(row[emailCol]);
    if (!email) {
      if (String(row[emailCol] ?? "").trim()) invalidEmails++;
      continue;
    }
    const rec = byEmail.get(email) ?? { email, attrs: {} as Record<string, AttrValue> };
    keys.forEach((k, i) => {
      if (i === emailCol) return;
      const v = coerce(String(row[i] ?? ""));
      if (v !== null || !(k in rec.attrs)) rec.attrs[k] = v;
    });
    byEmail.set(email, rec);
  }
  const records = [...byEmail.values()];
  return { records, separator: parsed.meta.delimiter, columns: keys, duplicates, invalidEmails, badEncoding: text.includes("\uFFFD") };
}

export function parseCsv(content: string): SourceRecord[] {
  return parseCsvDetailed(content).records;
}

export const csvSource: SourceConnector = {
  kind: "source",
  id: "csv",
  async test(config) {
    const r = parseCsvDetailed(config.content ?? "");
    const checks: TestCheck[] = [
      { id: "csvRead", level: "ok", vars: { n: r.records.length, columns: r.columns.length, separator: SEPARATOR_NAMES[r.separator] ?? r.separator } },
    ];
    if (r.duplicates.length) checks.push({ id: "csvDuplicates", level: "warn", vars: { names: r.duplicates.slice(0, 5).join(", ") } });
    if (r.invalidEmails) checks.push({ id: "csvInvalidEmails", level: "warn", vars: { n: r.invalidEmails } });
    if (r.badEncoding) checks.push({ id: "csvEncoding", level: "warn" });
    return { records: r.records.length, checks };
  },
  async pull(config) {
    return parseCsv(config.content ?? "");
  },
};

const SEPARATOR_NAMES: Record<string, string> = { ",": "virgule", ";": "point-virgule", "\t": "tabulation", "|": "barre verticale" };
