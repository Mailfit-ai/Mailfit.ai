// bounced and complained: permanent bounces and complaints received by notification (direct sending).
type ExclusionKind = "email" | "domain" | "unsubscribed" | "bounced" | "complained";

export interface ExclusionRule {
  kind: ExclusionKind;
  value: string;
}

import { LIMITS } from "../../shared/config.js";

function normalizeDomainPattern(pattern: string): string {
  return pattern.trim().toLowerCase().replace(/^@/, "");
}

// Entered pattern: letters, digits, dots and hyphens, at most one star ("*.exemple.fr", "exemple.*").
export function isValidDomainPattern(pattern: string): boolean {
  const p = normalizeDomainPattern(pattern);
  if (!p || p.length > LIMITS.exclusionValueChars || !/^[a-z0-9.*-]+$/.test(p)) return false;
  return p.split("*").length - 1 <= LIMITS.domainPatternStars && p.replace(/\*/g, "") !== "";
}

// A domain pattern accepts "exemple.fr" (and its subdomains), "*.exemple.fr" or "exemple.*".
// Comparison without a regular expression, in linear time: each piece between two stars is searched
// in order (the patterns with several stars saved before the validation are still read correctly).
function domainMatches(domain: string, pattern: string): boolean {
  const p = normalizeDomainPattern(pattern);
  if (!p) return false;
  if (!p.includes("*")) return domain === p || domain.endsWith(`.${p}`);
  const parts = p.split("*");
  const first = parts[0];
  const last = parts[parts.length - 1];
  if (domain.length < first.length + last.length || !domain.startsWith(first) || !domain.endsWith(last)) return false;
  let at = first.length;
  const end = domain.length - last.length;
  for (const mid of parts.slice(1, -1)) {
    if (!mid) continue;
    const i = domain.indexOf(mid, at);
    if (i < 0 || i + mid.length > end) return false;
    at = i + mid.length;
  }
  return true;
}

export class ExclusionSet {
  private emails = new Set<string>();
  private domains: string[] = [];
  // Unsubscribers from the newsletter's category (unsubscribe per category).
  private category = new Set<string>();

  constructor(rules: ExclusionRule[], extraEmails: Iterable<string> = [], categoryEmails: Iterable<string> = []) {
    for (const r of rules) {
      if (r.kind === "domain") this.domains.push(r.value);
      else this.emails.add(r.value.trim().toLowerCase());
    }
    for (const e of extraEmails) this.emails.add(e.trim().toLowerCase());
    for (const e of categoryEmails) this.category.add(e.trim().toLowerCase());
  }

  reason(email: string): string | null {
    const e = email.trim().toLowerCase();
    if (this.emails.has(e)) return "adresse exclue";
    if (this.category.has(e)) return "désinscrit de la catégorie";
    const domain = e.split("@")[1] ?? "";
    if (this.domains.some((p) => domainMatches(domain, p))) return "domaine exclu";
    return null;
  }

  has(email: string): boolean {
    return this.reason(email) !== null;
  }
}
