import { asc, eq } from "drizzle-orm";
import type { Attributes, Axis, Dictionary } from "../../shared/types.js";
import { API, ENRICH, LIMITS } from "../../shared/config.js";
import { ENRICH_TEXT } from "../../shared/messages.js";
import { enrichRecords } from "../enrich/service.js";
import { T } from "../db/scope.js";
import { buildDictionary, mergeSources, type SourceBatch } from "../cohorts/profiles.js";
import type { Profile } from "../cohorts/engine.js";
import { detectAxes } from "./axes.js";
import { loadExclusions } from "../sending/engine.js";
import type { Ctx } from "../context.js";
import { isCommerceSource, isExampleProvider } from "../../shared/integrations.js";
import { COMMERCE } from "../../shared/config.js";

// Audience of a workspace:
// - the base = the contacts read from the newsletter software (phase 1);
// - the sources (phase 2) enrich these contacts, matched by lower case email;
// - with no contacts on the software side (SES without a contact list), the base = the union of the sources.

export interface AudienceData {
  profiles: Profile[];
  dictionary: Dictionary;
  axes: Axis[];
  conflicts: number;
  base: "platform" | "sources" | "none";
  // Per connection: people of the base enriched by this source.
  enriched: Record<string, number>;
}

// API and MCP: identifier of the "contacts received through the API" source (not an integration).
const API_SOURCE_ID = "api";

// In-memory audiences, capped (LIMITS.audienceCacheEntries): the least recently read workspaces are evicted.
const cache = new Map<string, AudienceData>();

export function invalidateAudience(workspaceId: string) {
  cache.delete(workspaceId);
}

export function audienceCacheSize() {
  return cache.size;
}

function remember(workspaceId: string, data: AudienceData) {
  cache.delete(workspaceId);
  while (cache.size >= LIMITS.audienceCacheEntries) cache.delete(cache.keys().next().value!);
  cache.set(workspaceId, data);
}

export function loadAudience(ctx: Ctx): AudienceData {
  const hit = cache.get(ctx.workspace.id);
  if (hit) {
    remember(ctx.workspace.id, hit);
    return hit;
  }
  const conns = ctx.scope.all(T.connections, eq(T.connections.status, "ok"), [asc(T.connections.position)]);
  const recordsOf = (connectionId: string) =>
    ctx.scope
      .prepare("SELECT email, attrs FROM source_records WHERE workspace_id = @ws AND connection_id = @cid")
      .all<{ email: string; attrs: string }>({ cid: connectionId })
      .map((r) => ({ email: r.email, attrs: JSON.parse(r.attrs) }));
  const platform = conns.find((c) => c.kind === "platform");
  const platformRecords = platform ? recordsOf(platform.id) : [];
  const sources: { id: string; label: string; records: { email: string; attrs: Attributes }[]; commerce?: boolean }[] = conns
    .filter((c) => c.kind === "source")
    .map((c) => ({ id: c.id, label: c.label, records: recordsOf(c.id), commerce: isCommerceSource(c.provider) }));
  // ---------- API and MCP: contacts received through the API, a source like the others ----------
  const apiRecords = ctx.scope
    .prepare("SELECT email, attrs FROM api_contacts WHERE workspace_id = @ws ORDER BY email")
    .all<{ email: string; attrs: string }>()
    .map((r) => ({ email: r.email, attrs: JSON.parse(r.attrs) }));
  if (apiRecords.length) sources.push({ id: API_SOURCE_ID, label: API.contactsSourceLabel, records: apiRecords });
  // ---------- end of API and MCP ----------
  // No base on the software side: the union of the sources. An online store only adds the customers who accept
  // marketing emails; its other buyers only enrich contacts that came from elsewhere (a purchase is
  // never a subscription).
  let baseEmails: Set<string> | null = platformRecords.length ? new Set(platformRecords.map((r) => r.email)) : null;
  if (!baseEmails && sources.some((s) => s.commerce)) {
    baseEmails = new Set<string>();
    for (const s of sources) for (const r of s.records) if (!s.commerce || r.attrs[COMMERCE.attrs.consent] === true) baseEmails.add(r.email);
  }
  const batches: SourceBatch[] = [];
  if (platform && platformRecords.length) batches.push({ sourceLabel: platform.label, records: platformRecords });
  const enriched: Record<string, number> = {};
  for (const s of sources) {
    const kept = baseEmails ? s.records.filter((r) => baseEmails.has(r.email)) : s.records;
    enriched[s.id] = kept.length;
    batches.push({ sourceLabel: s.label, records: kept });
  }
  // ---------- Enrichment: company characteristics, a source like the others, last ----------
  // It never adds a contact: only fields on contacts already known through the other sources.
  const enrichRows = enrichRecords(ctx);
  if (enrichRows.length) {
    const known = new Set(batches.flatMap((b) => b.records.map((r) => r.email)));
    const kept = enrichRows.filter((r) => known.has(r.email));
    enriched[ENRICH.sourceId] = kept.length;
    batches.push({ sourceLabel: ENRICH_TEXT.sourceLabel, records: kept });
  }
  const merged = mergeSources(batches);
  const now = ctx.deps.now();
  // Dictionary and axes computed on first read: a lookup of one person (workflows, events) does not pay for them.
  let dictionary: Dictionary | undefined;
  let axes: Axis[] | undefined;
  const data: AudienceData = {
    profiles: merged.profiles,
    get dictionary() {
      return (dictionary ??= buildDictionary(merged.profiles, merged.attrSources));
    },
    get axes() {
      return (axes ??= detectAxes(this.dictionary, merged.profiles, now));
    },
    conflicts: merged.conflicts,
    base: platformRecords.length ? "platform" : sources.length ? "sources" : "none",
    enriched,
  };
  remember(ctx.workspace.id, data);
  return data;
}

// Does the workspace use the example data (example software or example source connected)? Their fields then
// get a label in the interface language (EXAMPLE_ATTRIBUTE_LABELS).
// Read on every request: the provider only, never the encrypted configuration (an imported CSV can weigh
// about twenty MB there).
export function usesExampleData(ctx: Ctx): boolean {
  return ctx.scope
    .prepare("SELECT provider FROM connections WHERE workspace_id = @ws")
    .all<{ provider: string }>()
    .some((c) => isExampleProvider(c.provider));
}

// Sendable audience: without the exclusions (unsubscribed people included); for a newsletter with a category,
// also without the people unsubscribed from that category.
export function sendableAudience(ctx: Ctx, categoryId?: string | null) {
  const data = loadAudience(ctx);
  const exclusions = loadExclusions(ctx.scope, categoryId);
  const kept = data.profiles.filter((p) => !exclusions.has(p.email));
  return { profiles: kept, excluded: data.profiles.length - kept.length, total: data.profiles.length };
}

// "Ce que nous savons de vos contacts" screen (what we know about your contacts).
export function knowledge(ctx: Ctx) {
  const data = loadAudience(ctx);
  const aud = sendableAudience(ctx);
  return {
    total: data.profiles.length,
    sendable: aud.profiles.length,
    excluded: aud.excluded,
    base: data.base,
    axes: data.axes,
    dictionary: data.dictionary.entries.map((e) => ({ ...e, topValues: e.pii ? [] : e.topValues })),
    // How many contacts of the base each source enriched.
    sources: ctx.scope
      .all(T.connections, eq(T.connections.kind, "source"), [asc(T.connections.position)])
      .map((c) => ({ id: c.id, provider: c.provider, label: c.label, status: c.status, records: c.recordCount, enriched: data.enriched[c.id] ?? 0 }))
      // Enrichment: one more source, without a connection.
      .concat(
        data.enriched[ENRICH.sourceId]
          ? [
              {
                id: ENRICH.sourceId,
                provider: ENRICH.sourceId,
                label: ENRICH_TEXT.sourceLabel,
                status: "ok",
                records: data.enriched[ENRICH.sourceId],
                enriched: data.enriched[ENRICH.sourceId],
              },
            ]
          : [],
      ),
  };
}

// A few contacts for the Contacts screen (no personal values other than the email).
export function contactsPage(ctx: Ctx, input: { offset?: number; limit?: number; q?: string }) {
  const data = loadAudience(ctx);
  const exclusions = loadExclusions(ctx.scope);
  const q = String(input.q ?? "")
    .trim()
    .toLowerCase()
    .slice(0, LIMITS.contactsQueryChars);
  const filtered = q ? data.profiles.filter((p) => p.email.includes(q)) : data.profiles;
  const offset = Math.max(0, Number(input.offset) || 0);
  const limit = Math.min(100, Math.max(1, Number(input.limit) || 50));
  return {
    total: filtered.length,
    items: filtered.slice(offset, offset + limit).map((p) => ({ email: p.email, attrs: p.attrs, excluded: exclusions.reason(p.email) })),
  };
}
