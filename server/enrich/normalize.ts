import { ENRICH } from "../../shared/config.js";
import type { Attributes } from "../../shared/types.js";
import type { CompanyRecord } from "./match.js";

// Normalized traits of a company record, language independent: stable keys (industry,
// size bracket, age bracket, revenue bracket, type) whose labels are in VALUE_LABELS (six
// languages); the country as an ISO code; region, city and company name as is (proper nouns).

const A = ENRICH.attrs;
const fold = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

export function sectorOf(r: CompanyRecord): string | null {
  const industry = r.x_lki?.industry_main;
  if (industry) {
    const t = ` ${fold(industry)} `;
    for (const [sector, words] of ENRICH.linkedinSectors) if (words.some((w) => t.includes(w))) return sector;
  }
  const naf = r.naf_code?.trim();
  if (naf && /^\d{2}/.test(naf)) {
    if (naf.startsWith(ENRICH.nafSoftwarePrefix)) return "tech";
    const div = Number(naf.slice(0, 2));
    for (const [lo, hi, sector] of ENRICH.nafSectors) if (div >= lo && div <= hi) return sector;
  }
  // Field of activity or NAF label as text: same words as LinkedIn when they are found there.
  for (const text of [r.activity_domain, r.naf_code_label, r.x_gmb?.category]) {
    if (!text) continue;
    const t = ` ${fold(text)} `;
    for (const [sector, words] of ENRICH.linkedinSectors) if (words.some((w) => t.includes(w))) return sector;
  }
  return null;
}

const bucket = (list: readonly { key: string; min: number }[], v: number) => [...list].reverse().find((b) => v >= b.min)?.key ?? list[0].key;

export function sizeOf(r: CompanyRecord): string | null {
  const lki = r.x_lki;
  if (lki?.companies_headcount_range) {
    const k = ENRICH.linkedinSizes[lki.companies_headcount_range.replace(/\s|employees?/gi, "")];
    if (k) return k;
  }
  if (typeof lki?.companies_headcount === "number" && lki.companies_headcount > 0) return bucket(ENRICH.sizes, lki.companies_headcount);
  const min = r.headcount_min;
  const max = r.headcount_max;
  if (typeof min === "number" || typeof max === "number") {
    const lo = Math.max(1, min ?? max ?? 1);
    const hi = Math.max(lo, max ?? lo);
    // Geometric middle of the declared bracket ("50 to 99" gives 70).
    return bucket(ENRICH.sizes, Math.round(Math.sqrt(lo * hi)));
  }
  return null;
}

function foundedYear(r: CompanyRecord): number | null {
  const d = r.creation_date ? Date.parse(r.creation_date) : NaN;
  if (Number.isFinite(d)) return new Date(d).getUTCFullYear() + new Date(d).getUTCMonth() / 12;
  const y = r.x_lki?.companies_year_founded;
  return typeof y === "number" && y > 1000 ? y : null;
}

function ageOf(r: CompanyRecord, now: Date): string | null {
  const y = foundedYear(r);
  if (y === null) return null;
  const years = now.getUTCFullYear() + now.getUTCMonth() / 12 - y;
  return years < 0 ? null : bucket(ENRICH.ages, years);
}

function turnoverOf(r: CompanyRecord, now: Date): string | null {
  if (typeof r.revenue !== "number" || r.revenue < 0) return null;
  if (typeof r.revenue_year === "number" && now.getUTCFullYear() - r.revenue_year > ENRICH.turnoverMaxAgeYears) return null;
  return bucket(ENRICH.turnovers, r.revenue);
}

export function typeOf(r: CompanyRecord): string | null {
  if (r.legal_form) {
    const f = fold(r.legal_form);
    for (const [type, words] of ENRICH.legalFormTypes) if (words.some((w) => f.includes(w))) return type;
    return "company";
  }
  const t = r.x_lki?.companies_company_type;
  if (t) return ENRICH.linkedinTypes[fold(t).trim()] ?? "company";
  return null;
}

function techOf(r: CompanyRecord): string | null {
  const stack = (r.tech_stack ?? []).map(fold);
  return ENRICH.notableTech.find((tech) => stack.some((s) => s.includes(fold(tech)))) ?? null;
}

const title = (s: string) => s.toLowerCase().replace(/(^|[\s'-])(\p{L})/gu, (_, a, b) => a + b.toUpperCase());

export function companyAttrs(r: CompanyRecord, now: Date): Attributes {
  const out: Attributes = { [A.identified]: true };
  const name = r.x_lki?.companies_name ?? r.company_name ?? r.legal_name;
  if (name) out[A.company] = name;
  const set = (k: string, v: string | null) => {
    if (v) out[k] = v;
  };
  set(A.sector, sectorOf(r));
  set(A.size, sizeOf(r));
  const country = (r.headquarters_country_code ?? r.x_lki?.headquarters_country_code)?.trim().toUpperCase();
  if (country && /^[A-Z]{2}$/.test(country)) out[A.country] = country;
  if (country === "FR" && r.headquarters_region_code) set(A.region, ENRICH.frRegions[r.headquarters_region_code.padStart(2, "0")] ?? null);
  const city = r.headquarters_city ?? r.x_lki?.headquarters_city ?? r.x_gmb?.city;
  if (city) out[A.city] = title(city.trim());
  set(A.age, ageOf(r, now));
  set(A.turnover, turnoverOf(r, now));
  set(A.type, typeOf(r));
  set(A.tech, techOf(r));
  return out;
}

// Contact on a company domain without a safe record: "company identified: no".
export const notFoundAttrs = (): Attributes => ({ [A.identified]: false });
