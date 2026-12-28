import { bareDomain } from "./domains.js";

// Company record kept in cache: the useful subset of the service's response, as is (the
// traits are derived from it on read: a change of brackets needs no new call).
export interface CompanyRecord {
  company_name?: string;
  legal_name?: string;
  naf_code?: string;
  naf_code_label?: string;
  activity_domain?: string;
  legal_form?: string;
  headcount_min?: number;
  headcount_max?: number;
  revenue?: number;
  revenue_year?: number;
  creation_date?: string;
  headquarters_city?: string;
  headquarters_region_code?: string;
  headquarters_country_code?: string;
  company_ceased?: boolean;
  tech_stack?: string[];
  domain?: string;
  companies_domain?: string;
  website?: string;
  x_lki?: {
    companies_name?: string;
    companies_headcount?: number;
    companies_headcount_range?: string;
    companies_year_founded?: number;
    companies_company_type?: string;
    industry_main?: string;
    headquarters_country_code?: string;
    headquarters_city?: string;
    companies_domain?: string;
  };
  x_gmb?: { category?: string; city?: string; website?: string; domain_url?: string; domain_principal_url?: string; open_website?: string };
}

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : undefined);
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 300) : undefined);
const numv = (v: unknown) => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};
const strs = (v: unknown) =>
  Array.isArray(v)
    ? v
        .filter((x): x is string => typeof x === "string")
        .map((x) => x.slice(0, 80))
        .slice(0, 60)
    : undefined;
const clean = <T extends Raw>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

// Data of a record: `leads[i].data`; the LinkedIn and Google records under data.x_lki / data.x_gmb (or at
// the record level, depending on the routes).
export function toRecord(lead: unknown): CompanyRecord | null {
  const l = obj(lead);
  if (!l) return null;
  const d = obj(l.data) ?? l;
  const lki = obj(d.x_lki) ?? obj(l.x_lki);
  const gmb = obj(d.x_gmb) ?? obj(l.x_gmb);
  const ceased = d.company_ceased;
  return clean({
    company_name: str(d.company_name),
    legal_name: str(d.legal_name),
    naf_code: str(d.naf_code),
    naf_code_label: str(d.naf_code_label),
    activity_domain: str(d.activity_domain),
    legal_form: str(d.legal_form),
    headcount_min: numv(d.headcount_min),
    headcount_max: numv(d.headcount_max),
    revenue: numv(d.revenue),
    revenue_year: numv(d.revenue_year),
    creation_date: str(d.creation_date),
    headquarters_city: str(d.headquarters_city),
    headquarters_region_code:
      str(d.headquarters_region_code) ?? (typeof d.headquarters_region_code === "number" ? String(d.headquarters_region_code) : undefined),
    headquarters_country_code: str(d.headquarters_country_code),
    company_ceased: typeof ceased === "boolean" ? ceased : undefined,
    tech_stack: strs(d.tech_stack),
    domain: str(d.domain),
    companies_domain: str(d.companies_domain),
    website: str(d.website),
    x_lki: lki
      ? clean({
          companies_name: str(lki.companies_name),
          companies_headcount: numv(lki.companies_headcount),
          companies_headcount_range: str(lki.companies_headcount_range),
          companies_year_founded: numv(lki.companies_year_founded),
          companies_company_type: str(lki.companies_company_type),
          industry_main: str(lki.industry_main),
          headquarters_country_code: str(lki.headquarters_country_code),
          headquarters_city: str(lki.headquarters_city),
          companies_domain: str(lki.companies_domain),
        })
      : undefined,
    x_gmb: gmb
      ? clean({
          category: str(gmb.category),
          city: str(gmb.city),
          website: str(gmb.website),
          domain_url: str(gmb.domain_url),
          domain_principal_url: str(gmb.domain_principal_url),
          open_website: str(gmb.open_website),
        })
      : undefined,
  });
}

// Known domains of a record, reduced to their bare domain.
function knownDomains(r: CompanyRecord): Set<string> {
  const out = new Set<string>();
  for (const v of [
    r.domain,
    r.companies_domain,
    r.website,
    r.x_lki?.companies_domain,
    r.x_gmb?.website,
    r.x_gmb?.domain_url,
    r.x_gmb?.domain_principal_url,
    r.x_gmb?.open_website,
  ]) {
    const d = bareDomain(v);
    if (d) out.add(d);
  }
  return out;
}

// Richness of a record (to break a tie between two records for the same domain).
const richness = (r: CompanyRecord) => Object.keys(r).length + (r.x_lki ? Object.keys(r.x_lki).length : 0);

export interface MatchResult {
  matched: Map<string, CompanyRecord | null>;
  // Discarded records: no requested domain among their known domains, and no safe place in the order.
  discarded: number;
  // Domains left without a record while an unmatched record could be theirs (ambiguous order): to
  // check with a single-domain call, otherwise "not found".
  ambiguous: string[];
}

// SAFE matching, in this order:
// (a) a record is matched to a requested domain if that domain is among its known domains;
// (b) records follow the order of the domains sent (one card per domain): between two records matched in
//     (a), if there are exactly as many unmatched records left as domains without a record, they are
//     matched to them in order. Never at the edges (before the first or after the last safe record): nothing
//     bounds the order there;
// (c) domains still without a record facing unmatched records are "ambiguous": the caller can clear the
//     doubt with a single-domain call (limited budget);
// (d) otherwise "not found". Better no data than wrong data.
export function attachLeads(requested: string[], leads: unknown[]): MatchResult {
  const index = new Map(requested.map((d, i) => [d, i]));
  const matched = new Map<string, CompanyRecord | null>(requested.map((d) => [d, null]));
  const exact = new Set<string>();
  const records = leads.map(toRecord);
  // For each record, the index of the requested domain it is matched to in (a) (the first one), or -1.
  const anchor = records.map(() => -1);
  records.forEach((r, li) => {
    if (!r) return;
    const hits = [...knownDomains(r)].filter((d) => index.has(d)).sort((a, b) => index.get(a)! - index.get(b)!);
    if (!hits.length) return;
    anchor[li] = index.get(hits[0])!;
    const main = bareDomain(r.domain) ?? bareDomain(r.companies_domain) ?? bareDomain(r.x_lki?.companies_domain);
    for (const d of hits) {
      const cur = matched.get(d);
      const isExact = main === d;
      if (!cur || (isExact && !exact.has(d)) || (isExact === exact.has(d) && richness(r) > richness(cur))) {
        matched.set(d, r);
        if (isExact) exact.add(d);
      }
    }
  });
  // (b) segments bounded by two safe records, in order (increasing indices on both sides).
  const used = new Set<number>(anchor.map((a, li) => (a >= 0 ? li : -1)).filter((x) => x >= 0));
  const anchors = anchor.map((a, li) => ({ a, li })).filter((x) => x.a >= 0);
  for (let k = 0; k + 1 < anchors.length; k++) {
    const left = anchors[k];
    const right = anchors[k + 1];
    if (right.a <= left.a) continue;
    const free: number[] = [];
    for (let li = left.li + 1; li < right.li; li++) if (records[li] && !used.has(li)) free.push(li);
    const open = requested.slice(left.a + 1, right.a).filter((d) => matched.get(d) === null);
    if (free.length && free.length === open.length) {
      open.forEach((d, i) => {
        matched.set(d, records[free[i]]!);
        used.add(free[i]);
      });
    }
  }
  const leftover = records.filter((r, li) => r && !used.has(li)).length;
  const ambiguous = leftover ? requested.filter((d) => matched.get(d) === null) : [];
  const discarded = records.length - used.size;
  return { matched, discarded, ambiguous };
}
