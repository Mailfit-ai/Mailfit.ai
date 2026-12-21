import { CHECKS, PRODUCT } from "../../shared/config.js";
import { editionAllows } from "../env.js";
import { CHECK_TEXT } from "../../shared/messages.js";
import { fetchPublic } from "../security/safe-fetch.js";
import type { ConnectorDeps } from "../connectors/types.js";
import { findTags } from "../render/merge.js";

// Pre-send checks. Each one says whether it blocks (block) or warns (warn), with a clear message.

export interface Check {
  id: string;
  level: "block" | "warn";
  message: string;
  cohortId?: string;
}

export function check(id: string, level: Check["level"], params: Record<string, string | number> = {}, cohortId?: string): Check {
  let message = CHECK_TEXT[id] ?? id;
  for (const [k, v] of Object.entries(params)) message = message.split(`{${k}}`).join(String(v));
  return { id, level, message, ...(cohortId ? { cohortId } : {}) };
}

export interface VersionForChecks {
  cohortId: string;
  cohortName: string;
  subject: string;
  preheader: string;
  html: string;
  // Text of the blocks (neutral tags still present).
  rawText: string;
  hasUnsubscribe: boolean;
}

// Checks of a version's content (no network).
export function contentChecks(v: VersionForChecks, o: { knownFields: Set<string> | null; requiredMarkers: string[] }): Check[] {
  const out: Check[] = [];
  const p = { cohort: v.cohortName };
  if (!v.subject.trim()) out.push(check("noSubject", "block", p, v.cohortId));
  if (!v.preheader.trim()) out.push(check("noPreheader", "warn", p, v.cohortId));
  if (!v.hasUnsubscribe) out.push(check("versionWithoutUnsubscribe", "block", p, v.cohortId));
  const bytes = Buffer.byteLength(v.html, "utf8");
  const kb = Math.round(bytes / 1000);
  if (bytes > CHECKS.gmailClipBytes) out.push(check("htmlTooHeavy", "warn", { ...p, kb }, v.cohortId));
  else if (bytes > CHECKS.gmailWarnBytes) out.push(check("htmlHeavy", "warn", { ...p, kb }, v.cohortId));
  const noAlt = (v.html.match(/<img\b(?![^>]*\balt="[^"]+")[^>]*>/gi) ?? []).length;
  if (noAlt) out.push(check("imageWithoutAlt", "warn", { ...p, n: noAlt }, v.cohortId));
  const seen = new Set<string>();
  for (const t of findTags(`${v.subject}\n${v.preheader}\n${v.rawText}`)) {
    if (seen.has(t.name)) continue;
    seen.add(t.name);
    if (t.name === "email") continue;
    if (o.knownFields && !o.knownFields.has(t.name)) out.push(check("mergeUnknownField", "warn", { ...p, field: t.name }, v.cohortId));
    else if (t.fallback === null) out.push(check("mergeWithoutFallback", "warn", { ...p, field: t.name }, v.cohortId));
  }
  // Hosted edition: the free plan imposes the notice; local edition: the license does (no plan to name).
  if (o.requiredMarkers.some((m) => !v.html.includes(m)))
    out.push(
      editionAllows("billing") ? check("badgeMissing", "block", p, v.cohortId) : check("badgeRequired", "block", { ...p, product: PRODUCT.name }, v.cohortId),
    );
  return out;
}

// Postal address in the footer: a postal code (5 digits) or a number followed by a street name.
export function hasPostalAddress(footer: string): boolean {
  return (
    /\b\d{5}\b/.test(footer) ||
    /\b\d{1,4}\s*(bis|ter)?,?\s+(rue|avenue|av\.|boulevard|bd|place|chemin|allée|impasse|quai|route|street|st\.|road)\b/i.test(footer)
  );
}

export function linksOf(html: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/href="(https?:\/\/[^"]+)"/gi)) {
    const url = m[1].replace(/&amp;/g, "&");
    // Provider tags and unsubscribe link: replaced at send time, cannot be checked here.
    if (/[{}*|]/.test(url)) continue;
    out.add(url);
  }
  return [...out];
}

const linkCache = new Map<string, { at: number; status: number | string }>();

// Do the links respond? HEAD (then GET if refused), short timeout, public hosts only, capped.
export async function brokenLinks(urls: string[], deps: ConnectorDeps): Promise<{ url: string; status: string }[]> {
  const out: { url: string; status: string }[] = [];
  const list = urls.slice(0, CHECKS.maxLinksChecked);
  await Promise.all(
    list.map(async (url) => {
      const hit = linkCache.get(url);
      let status: number | string;
      if (hit && Date.now() - hit.at < CHECKS.linkCacheMs) status = hit.status;
      else {
        try {
          // Redirects followed by hand, each address checked, connection to the checked IP address.
          const o = { timeoutMs: CHECKS.linkTimeoutMs, maxRedirects: CHECKS.linkMaxRedirects, allow: deps.allowPrivateHosts ?? [] };
          let res = await fetchPublic(deps.fetch, url, { ...o, method: "HEAD" });
          if (res.status === 405 || res.status === 403) res = await fetchPublic(deps.fetch, url, { ...o, method: "GET" });
          status = res.status;
        } catch (e) {
          status = (e as Error).name === "TimeoutError" ? "délai dépassé" : "injoignable";
        }
        linkCache.set(url, { at: Date.now(), status });
      }
      if (typeof status === "string" || status >= 400) out.push({ url, status: String(status) });
    }),
  );
  return out;
}

export function clearLinkCache() {
  linkCache.clear();
}
