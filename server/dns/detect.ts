import dns from "node:dns";
import { DNS_CHECK, FREE_GUARD } from "../../shared/config.js";
import { PLATFORMS, type DnsSignature } from "../../shared/integrations.js";

// DNS lookup of a domain: likely sending software (registry signatures) and SPF, DKIM, DMARC status.
// Only DNS queries (never an HTTP call to the domain), in a bounded number, with a short timeout and
// a cache per domain. An error or an exceeded timeout gives an empty result, never an exception.

export interface DnsResolver {
  txt(name: string): Promise<string[]>;
  cname(name: string): Promise<string[]>;
  mx(name: string): Promise<string[]>;
}

export function nodeResolver(timeoutMs: number = DNS_CHECK.timeoutMs): DnsResolver {
  const r = new dns.promises.Resolver({ timeout: timeoutMs, tries: 1 });
  return {
    txt: async (n) => (await r.resolveTxt(n)).map((parts) => parts.join("")),
    cname: (n) => r.resolveCname(n),
    mx: async (n) => (await r.resolveMx(n)).map((m) => m.exchange.toLowerCase()),
  };
}

type ProofKind = "spf" | "dkim" | "mx" | "txt";
interface Proof {
  kind: ProofKind;
  host: string;
  value: string;
  weight: number;
}
type Confidence = "high" | "medium" | "low";
interface Candidate {
  provider: string;
  score: number;
  confidence: Confidence;
  proofs: Proof[];
}
interface DomainRecords {
  spf: string | null;
  dmarc: string | null;
  dmarcPolicy: string | null;
  mx: string[];
}
export interface Detection {
  domain: string;
  // Consumer mail domain: no detection, onboarding offers to enter the company's domain.
  consumer: boolean;
  candidates: Candidate[];
  records: DomainRecords;
  // Some of the lookups did not complete (timeout, error): the result may be incomplete.
  partial: boolean;
}

const DOMAIN_RE = /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function normalizeDomain(input: string): string | null {
  let d = String(input ?? "")
    .trim()
    .toLowerCase();
  if (d.includes("@")) d = d.slice(d.lastIndexOf("@") + 1);
  d = d
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/^www\./, "")
    .replace(/\.$/, "");
  return DOMAIN_RE.test(d) ? d : null;
}

export function isConsumerDomain(domain: string): boolean {
  return (FREE_GUARD.consumerDomains as readonly string[]).includes(domain);
}

const cache = new Map<string, { at: number; value: Detection }>();
export function clearDnsCache() {
  cache.clear();
}

// Bounded lookups: at most DNS_CHECK.maxQueries, each with the resolver's timeout, all within totalMs.
class Budget {
  used = 0;
  failed = false;
  constructor(private r: DnsResolver) {}
  async run(kind: "txt" | "cname" | "mx", name: string): Promise<string[]> {
    if (this.used >= DNS_CHECK.maxQueries) return [];
    this.used++;
    try {
      return await this.r[kind](name);
    } catch (e) {
      const code = (e as { code?: string }).code;
      // "Does not exist" is an answer; the rest (timeout, outage) makes the result incomplete.
      if (code !== "ENOTFOUND" && code !== "ENODATA" && code !== "NXDOMAIN") this.failed = true;
      return [];
    }
  }
}

// Published DKIM key (empty "p=" = revoked key, does not count).
const DKIM_KEY = /\bp=[A-Za-z0-9+/]/;

const spfOf = (txt: string[]) => txt.find((t) => /^v=spf1\b/i.test(t.trim())) ?? null;

function signatures(): { provider: string; dns: DnsSignature }[] {
  return PLATFORMS.filter((p) => p.dns && !p.example).map((p) => ({ provider: p.id, dns: p.dns! }));
}

async function read(domain: string, resolver: DnsResolver) {
  const b = new Budget(resolver);
  const sigs = signatures();
  const selectors = [...new Set(sigs.flatMap((s) => s.dns.dkim.map((d) => d.selector)))];
  const subs = DNS_CHECK.sendSubdomains.map((s) => `${s}.${domain}`);
  // Control selector, which exists for nobody: if it answers, the domain answers everything (DNS wildcard) and a
  // DKIM selector found proves nothing.
  const control = `zz${Math.random().toString(36).slice(2, 10)}._domainkey.${domain}`;
  const [rootTxt, dmarcTxt, rootMx, subTxt, subMx, dkim, controlTxt, controlCname] = await Promise.all([
    b.run("txt", domain),
    b.run("txt", `_dmarc.${domain}`),
    b.run("mx", domain),
    Promise.all(subs.map(async (h) => ({ host: h, txt: await b.run("txt", h) }))),
    Promise.all(subs.map(async (h) => ({ host: h, mx: await b.run("mx", h) }))),
    Promise.all(
      selectors.map(async (sel) => {
        const host = `${sel}._domainkey.${domain}`;
        const cname = await b.run("cname", host);
        const txt = cname.length ? [] : await b.run("txt", host);
        return { selector: sel, host, cname, txt };
      }),
    ),
    b.run("txt", control),
    b.run("cname", control),
  ]);
  const wildcard = controlCname.length > 0 || controlTxt.some((t) => DKIM_KEY.test(t));
  return { rootTxt, dmarcTxt, rootMx, subTxt, subMx, dkim, wildcard, partial: b.failed };
}

function score(domain: string, raw: Awaited<ReturnType<typeof read>>): Candidate[] {
  const required = new Map(signatures().map((x) => [x.provider, x.dns.requires]));
  const found = new Map<string, Proof[]>();
  const add = (provider: string, p: Proof) => {
    const list = found.get(provider) ?? [];
    if (!list.some((x) => x.kind === p.kind && x.host === p.host && x.value === p.value)) list.push(p);
    found.set(provider, list);
  };
  const spfs = [{ host: domain, spf: spfOf(raw.rootTxt) }, ...raw.subTxt.map((s) => ({ host: s.host, spf: spfOf(s.txt) }))].filter((x) => x.spf);
  const mxs = [...raw.rootMx.map((m) => ({ host: domain, mx: m })), ...raw.subMx.flatMap((s) => s.mx.map((m) => ({ host: s.host, mx: m })))];
  for (const { provider, dns: sig } of signatures()) {
    for (const rule of sig.spf)
      for (const { host, spf } of spfs)
        if (spf!.toLowerCase().includes(rule.contains)) add(provider, { kind: "spf", host, value: rule.contains, weight: rule.weight });
    for (const rule of sig.txt)
      for (const t of raw.rootTxt)
        if (t.toLowerCase().startsWith(rule.startsWith.toLowerCase()))
          add(provider, { kind: "txt", host: domain, value: rule.startsWith, weight: rule.weight });
    for (const rule of sig.mx)
      for (const { host, mx } of mxs) if (mx.includes(rule.contains)) add(provider, { kind: "mx", host, value: mx, weight: rule.weight });
    for (const rule of sig.dkim) {
      const d = raw.dkim.find((x) => x.selector === rule.selector);
      if (!d) continue;
      const ok = rule.cnameContains
        ? d.cname.some((c) => c.toLowerCase().includes(rule.cnameContains!))
        : !raw.wildcard && (d.cname.length > 0 || d.txt.some((t) => DKIM_KEY.test(t)));
      if (ok) add(provider, { kind: "dkim", host: d.host, value: rule.cnameContains ? d.cname[0] : "clé publiée", weight: rule.weight });
    }
  }
  // Shared signs (weight 1): they do not count for a provider when another one that shares them has its own
  // proof (Resend sends through SES: the "resend" selector breaks the tie).
  const strong = new Set([...found].filter(([, ps]) => ps.some((p) => p.weight >= 3)).map(([k]) => k));
  const out: Candidate[] = [];
  for (const [provider, proofs] of found) {
    const kept = proofs.filter(
      (p) =>
        p.weight > 1 ||
        ![...strong].some((other) => other !== provider && (found.get(other) ?? []).some((q) => q.kind === p.kind && q.host === p.host && q.value === p.value)),
    );
    if (!kept.length) continue;
    const need = required.get(provider);
    if (need && !kept.some((p) => p.kind === need) && !raw.partial) continue;
    const total = kept.reduce((a, p) => a + p.weight, 0);
    const confidence: Confidence = kept.some((p) => p.weight >= 3) ? "high" : total >= 2 ? "medium" : "low";
    out.push({ provider, score: total, confidence, proofs: kept });
  }
  const rank = { high: 3, medium: 2, low: 1 } as const;
  return out.sort((a, b) => rank[b.confidence] - rank[a.confidence] || b.score - a.score || a.provider.localeCompare(b.provider));
}

function withDeadline<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(fallback), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      () => {
        clearTimeout(t);
        resolve(fallback);
      },
    );
  });
}

export async function detect(domainInput: string, resolver: DnsResolver = nodeResolver(), now = Date.now()): Promise<Detection | null> {
  const domain = normalizeDomain(domainInput);
  if (!domain) return null;
  const empty: Detection = { domain, consumer: false, candidates: [], records: { spf: null, dmarc: null, dmarcPolicy: null, mx: [] }, partial: false };
  if (isConsumerDomain(domain)) return { ...empty, consumer: true };
  const hit = cache.get(domain);
  if (hit && now - hit.at < DNS_CHECK.cacheMs) return hit.value;
  const raw = await withDeadline(read(domain, resolver), DNS_CHECK.totalMs, null);
  if (!raw) return { ...empty, partial: true };
  const dmarc = raw.dmarcTxt.find((t) => /^v=DMARC1/i.test(t.trim())) ?? null;
  const value: Detection = {
    domain,
    consumer: false,
    candidates: score(domain, raw),
    records: { spf: spfOf(raw.rootTxt), dmarc, dmarcPolicy: dmarc ? (/\bp=([a-z]+)/i.exec(dmarc)?.[1]?.toLowerCase() ?? null) : null, mx: raw.rootMx },
    partial: raw.partial,
  };
  // An incomplete result is not kept: the next lookup tries again.
  if (!raw.partial) cache.set(domain, { at: now, value });
  return value;
}

// Sender authentication for a given provider (check before the first send).
export interface DomainAuth {
  domain: string;
  spf: "ok" | "missing" | "otherProvider";
  dkim: "ok" | "missing" | "unknown";
  dmarc: "ok" | "missing";
  dmarcPolicy: string | null;
}

export function authFor(d: Detection, provider: string, dkimFromProvider?: "ok" | "pending" | "failed"): DomainAuth {
  const mine = d.candidates.find((c) => c.provider === provider);
  const sig = PLATFORMS.find((p) => p.id === provider)?.dns;
  const spfMine =
    !!mine?.proofs.some((p) => p.kind === "spf") || !!(sig && d.records.spf && sig.spf.some((r) => d.records.spf!.toLowerCase().includes(r.contains)));
  const dkimDns = !!mine?.proofs.some((p) => p.kind === "dkim");
  return {
    domain: d.domain,
    spf: spfMine ? "ok" : d.records.spf ? "otherProvider" : "missing",
    // The status given by the provider (SES, Resend) wins; otherwise the lookup of known selectors.
    dkim: dkimFromProvider ? (dkimFromProvider === "ok" ? "ok" : "missing") : dkimDns ? "ok" : sig && sig.dkim.length ? "missing" : "unknown",
    dmarc: d.records.dmarc ? "ok" : "missing",
    dmarcPolicy: d.records.dmarcPolicy,
  };
}
