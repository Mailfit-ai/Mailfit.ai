import { ENRICH } from "../../shared/config.js";
import type { EnrichEnv } from "./service.js";
import { attachLeads, toRecord, type CompanyRecord } from "./match.js";
import { sleep } from "../lib/time.js";

// A SINGLE call point to the company data service: lookupCompanies(domains) -> Map<domain, record | null>.
// Swappable (for example with a route that would return the requested domain) without touching the rest.

// What each call consumes, counted by Mailfit itself (the service returns no counter): one call per
// request (empty ones included), one row per record returned (discarded records included, a page is charged in full).
export type Meter = (u: { requests: number; rows: number }) => void;

// Budget of single-domain calls to clear a matching doubt, shared by a whole job.
export interface LookupOptions {
  verifyBudget?: { left: number };
}

export interface CompanyLookup {
  readonly kind: "http" | "simulated";
  lookupCompanies(domains: string[], meter: Meter, opts?: LookupOptions): Promise<Map<string, CompanyRecord | null>>;
}

// Refusal or outage of the service: the job goes on hold (never an error shown to the client).
// resumeAt: resume time announced by the service (402 quota.resetsAt, 429 resetsAt or retryAfterSeconds).
// monthlyLimit: monthly plan cap read from a 402 (realigns the counters).
export type RefusalKind = "quota" | "plan" | "rate" | "unavailable";
export class EnrichRefusal extends Error {
  constructor(
    public kind: RefusalKind,
    public status: number,
    public retryAfterSeconds: number | null = null,
    public resumeAt: string | null = null,
    public monthlyLimit: number | null = null,
  ) {
    super(`refus du service (${status}, ${kind})`);
  }
}

function refusalOf(status: number, body: unknown, retryAfter: string | null): EnrichRefusal {
  const b = (body && typeof body === "object" ? body : {}) as {
    retryAfterSeconds?: unknown;
    resetsAt?: unknown;
    quota?: { monthlyLimit?: unknown; resetsAt?: unknown };
  };
  const header = retryAfter && Number.isFinite(Number(retryAfter)) ? Number(retryAfter) : null;
  const ra = typeof b.retryAfterSeconds === "number" ? b.retryAfterSeconds : header;
  const date = (v: unknown) => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : null);
  if (status === 402)
    return new EnrichRefusal("quota", status, ra, date(b.quota?.resetsAt), typeof b.quota?.monthlyLimit === "number" ? b.quota.monthlyLimit : null);
  if (status === 403 || status === 401) return new EnrichRefusal("plan", status, ra);
  if (status === 429) return new EnrichRefusal("rate", status, ra, date(b.resetsAt));
  return new EnrichRefusal("unavailable", status, ra);
}

export class HttpLookup implements CompanyLookup {
  readonly kind = "http" as const;
  private lastCall = 0;
  constructor(
    private env: Pick<EnrichEnv, "apiKey" | "apiUrl" | "path" | "header" | "pageSize">,
    private fetchImpl: typeof fetch,
    private wait: (ms: number) => Promise<unknown> = sleep,
  ) {}

  // One call (one page). Paced under ENRICH.maxCallsPerSecond.
  private async page(domains: string[], token: string | undefined, meter: Meter): Promise<{ leads: unknown[]; next?: string }> {
    const gap = 1000 / ENRICH.maxCallsPerSecond - (Date.now() - this.lastCall);
    if (gap > 0) await this.wait(gap);
    this.lastCall = Date.now();
    // Only the domain filter: any other filter would drop company pages outside France.
    const body = { filters: { domain: { include: domains } }, limit: this.env.pageSize, ...(token ? { paginationToken: token } : {}) };
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.env.apiUrl}${this.env.path}`, {
        method: "POST",
        // Plain key in the header, without "Bearer"; never logged.
        headers: { [this.env.header]: this.env.apiKey, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(ENRICH.timeoutMs),
      });
    } catch {
      throw new EnrichRefusal("unavailable", 0);
    }
    let data: unknown = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      // A refusal is not charged by the service but counts as a call here (caution with the daily cap).
      meter({ requests: 1, rows: 0 });
      throw refusalOf(res.status, data, res.headers.get("retry-after"));
    }
    const d = (data ?? {}) as { leads?: unknown[]; pagination?: { nextToken?: string } };
    if (!data || typeof data !== "object") {
      meter({ requests: 1, rows: 0 });
      throw new EnrichRefusal("unavailable", res.status);
    }
    const leads = Array.isArray(d.leads) ? d.leads : [];
    meter({ requests: 1, rows: leads.length });
    return { leads, next: d.pagination?.nextToken || undefined };
  }

  private async fetchAll(domains: string[], meter: Meter): Promise<unknown[]> {
    const leads: unknown[] = [];
    let token: string | undefined;
    for (let i = 0; i < ENRICH.maxPagesPerCall; i++) {
      const p = await this.page(domains, token, meter);
      leads.push(...p.leads);
      token = p.next;
      if (!token || p.leads.length === 0) break;
    }
    return leads;
  }

  async lookupCompanies(domains: string[], meter: Meter, opts: LookupOptions = {}): Promise<Map<string, CompanyRecord | null>> {
    const first = attachLeads(domains, await this.fetchAll(domains, meter));
    const out = first.matched;
    // (c) Doubt: a single-domain call, within the job's budget. The answer is that domain's
    // card: kept if it is alone (or if one of them carries the domain).
    for (const d of first.ambiguous) {
      if (!opts.verifyBudget || opts.verifyBudget.left <= 0) break;
      opts.verifyBudget.left--;
      const leads = await this.fetchAll([d], meter);
      const safe = attachLeads([d], leads).matched.get(d) ?? null;
      out.set(d, safe ?? (leads.length === 1 ? toRecord(leads[0]) : null));
    }
    return out;
  }
}

// ---------- Simulated provider (demo, development without a key, tests) ----------
// Answers ONLY for reserved domains (example.com/.org/.net, .example, .test): MADE-UP companies,
// never a real one. Any other domain is "not found". No network call; it counts like the real one
// (one call, one row per record) so that quotas and alerts can be tried without the service.
const RESERVED = /(^|\.)(example\.(com|org|net)|[a-z0-9-]+\.(example|test))$/;

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

const SIM_SECTORS: [RegExp, string, string][] = [
  [/plomb|chauff|electri|menuis|macon|couvr|peint|carrel|renov|batiment|btp/, "Construction", "43.22A"],
  [/boulang|patiss|traiteur|resto|cafe|bistro/, "Restaurants", "56.10A"],
  [/logiciel|soft|tech|data|cloud|app|digital|num/, "Software Development", "58.29C"],
  [/conseil|consult|avocat|compta|expert/, "Business Consulting and Services", "70.22Z"],
  [/sante|clinique|pharma|medic|dent/, "Hospitals and Health Care", "86.21Z"],
  [/formation|ecole|academ/, "Education", "85.59A"],
  [/transport|logist|livraison/, "Transportation, Logistics, Supply Chain and Storage", "49.41A"],
  [/boutique|shop|mode|deco|commerce/, "Retail", "47.91A"],
];
const SIM_INDUSTRIES: [string, string][] = [
  ["Software Development", "58.29C"],
  ["Retail", "47.91A"],
  ["Business Consulting and Services", "70.22Z"],
  ["Construction", "43.21A"],
  ["Restaurants", "56.10A"],
  ["Financial Services", "64.19Z"],
  ["Hospitals and Health Care", "86.21Z"],
  ["Manufacturing", "25.62B"],
];
const SIM_RANGES = ["2-10", "2-10", "11-50", "11-50", "51-200", "201-500", "1001-5000"];
const SIM_CITIES: [string, string][] = [
  ["Lyon", "84"],
  ["Nantes", "52"],
  ["Paris", "11"],
  ["Bordeaux", "75"],
  ["Lille", "32"],
  ["Toulouse", "76"],
  ["Rennes", "53"],
  ["Strasbourg", "44"],
];
const SIM_TECH = [["WordPress"], ["Shopify", "Klaviyo"], ["HubSpot", "WordPress"], ["Webflow"], ["WooCommerce", "WordPress"], ["PrestaShop"], []];
const SIM_FORMS = [
  "SAS, société par actions simplifiée",
  "SARL, société à responsabilité limitée",
  "SAS, société par actions simplifiée",
  "Entrepreneur individuel",
  "Association déclarée",
];

const titleCase = (s: string) => s.replace(/(^|[\s-])([a-z])/g, (_, a, b) => a + b.toUpperCase());

export function simulatedLead(domain: string, now: Date): unknown | null {
  if (!RESERVED.test(domain)) return null;
  const label = domain.split(".")[0];
  if (["example", "www"].includes(label)) return null;
  const h = hash(domain);
  // One domain in eight stays unknown (as in real life).
  if (h % 8 === 0) return null;
  const known = SIM_SECTORS.find(([re]) => re.test(label));
  const [industry, naf] = known ? [known[1], known[2]] : SIM_INDUSTRIES[h % SIM_INDUSTRIES.length];
  const range = known && known[1] === "Construction" ? SIM_RANGES[h % 3] : SIM_RANGES[(h >>> 3) % SIM_RANGES.length];
  const [city, region] = SIM_CITIES[(h >>> 6) % SIM_CITIES.length];
  const year = now.getUTCFullYear() - (1 + ((h >>> 9) % 35));
  const name = titleCase(label.replace(/-/g, " "));
  return {
    data: {
      company_name: name,
      legal_name: name.toUpperCase(),
      naf_code: naf,
      legal_form: SIM_FORMS[(h >>> 12) % SIM_FORMS.length],
      creation_date: `${year}-0${1 + ((h >>> 4) % 9)}-15`,
      headquarters_city: city,
      headquarters_region_code: region,
      headquarters_country_code: "FR",
      revenue: (h % 5) * 2_400_000 + 300_000,
      revenue_year: now.getUTCFullYear() - 1,
      tech_stack: SIM_TECH[(h >>> 15) % SIM_TECH.length],
      domain,
      website: `https://www.${domain}`,
      x_lki: { companies_name: name, industry_main: industry, companies_headcount_range: range, headquarters_country_code: "FR", companies_domain: domain },
    },
  };
}

export class SimulatedLookup implements CompanyLookup {
  readonly kind = "simulated" as const;
  constructor(private now: () => Date = () => new Date()) {}
  async lookupCompanies(domains: string[], meter: Meter) {
    const leads = domains.map((d) => simulatedLead(d, this.now())).filter((x) => x !== null);
    meter({ requests: Math.max(1, Math.ceil(leads.length / ENRICH.pageSize)), rows: leads.length });
    return attachLeads(domains, leads).matched;
  }
}
