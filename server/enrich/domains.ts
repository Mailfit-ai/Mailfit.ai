import { ENRICH, FREE_GUARD, GRAPH, SITE_READ } from "../../shared/config.js";

// Company domains taken from contacts' addresses. ONLY these domains go to the company data
// service: never an address, a name or a contact record. Personal mailboxes, internet service
// providers, disposable addresses and education domains are excluded.

const PERSONAL = new Set<string>([...ENRICH.personalDomains, ...FREE_GUARD.consumerDomains, ...SITE_READ.consumerDomains, ...GRAPH.examplePersonalDomains]);
const DISPOSABLE = new Set<string>([...FREE_GUARD.disposableDomains, ...ENRICH.disposableDomains]);
const BRANDS = new Set<string>(ENRICH.personalBrands);
// Short suffix: "fr", "co.uk", "com.br".
const SHORT_SUFFIX = /^([a-z]{2,3}|(co|com|net|org)\.[a-z]{2})$/;
const DOMAIN_SHAPE = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

// Bare domain: no protocol, path, port, "www." or trailing dot, lower case. null if it is not a domain.
export function bareDomain(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let s = raw.trim().toLowerCase();
  if (!s) return null;
  if (s.includes("@")) s = s.slice(s.lastIndexOf("@") + 1);
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  s = s
    .split(/[/?#]/)[0]
    .split(":")[0]
    .replace(/\.+$/, "")
    .replace(/^www\d?\./, "");
  return DOMAIN_SHAPE.test(s) ? s : null;
}

export type DomainKind = "company" | "personal" | "disposable" | "education" | "invalid";

export function classifyDomain(domain: string | null): DomainKind {
  if (!domain) return "invalid";
  if (PERSONAL.has(domain)) return "personal";
  const dot = domain.indexOf(".");
  if (BRANDS.has(domain.slice(0, dot)) && SHORT_SUFFIX.test(domain.slice(dot + 1))) return "personal";
  if (DISPOSABLE.has(domain)) return "disposable";
  if (ENRICH.educationPatterns.some((re) => re.test(domain))) return "education";
  return "company";
}

export interface DomainSummary {
  contacts: number;
  // Company domain -> addresses on that domain.
  companies: Map<string, string[]>;
  // Excluded contacts (personal mailbox, disposable address, education, unreadable address).
  ignored: number;
}

export function companyDomains(emails: Iterable<string>): DomainSummary {
  const companies = new Map<string, string[]>();
  let contacts = 0;
  let ignored = 0;
  for (const email of emails) {
    contacts++;
    const d = bareDomain(email);
    if (classifyDomain(d) !== "company") {
      ignored++;
      continue;
    }
    const list = companies.get(d!);
    if (list) list.push(email);
    else companies.set(d!, [email]);
  }
  return { contacts, companies, ignored };
}

// Type of an address, shared by enrichment and workflow conditions (a single function):
// professional: company domain, one person; role: company domain, role address (contact@);
// personal: personal mailbox, internet service provider or education; disposable: throwaway; invalid.
// Only professional and role have a company to read.
/** @public Source of the AddressType type. */
export const ADDRESS_TYPES = ["professional", "role", "personal", "disposable", "invalid"] as const;
export type AddressType = (typeof ADDRESS_TYPES)[number];
const ROLES = new Set(ENRICH.roleLocalParts);

export function addressType(email: string | null | undefined): AddressType {
  const e = String(email ?? "")
    .trim()
    .toLowerCase();
  const at = e.lastIndexOf("@");
  if (at <= 0) return "invalid";
  const kind = classifyDomain(bareDomain(e));
  if (kind === "invalid") return "invalid";
  if (kind === "disposable") return "disposable";
  if (kind === "personal" || kind === "education") return "personal";
  const local = e.slice(0, at).split("+")[0];
  return ROLES.has(local) ? "role" : "professional";
}

export const hasCompany = (t: AddressType) => t === "professional" || t === "role";
