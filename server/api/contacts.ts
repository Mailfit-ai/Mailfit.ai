import { eq } from "drizzle-orm";
import { API } from "../../shared/config.js";
import { API_ERR, REASON } from "../../shared/messages.js";
import type { AttrValue } from "../../shared/types.js";
import { T } from "../db/scope.js";
import { UserError, type Ctx } from "../context.js";
import { normalizeEmail } from "../cohorts/profiles.js";
import { slugAttr } from "../connectors/sources/csv.js";
import { loadAudience, invalidateAudience } from "../audience/service.js";
import { loadExclusions } from "../sending/engine.js";
import { requirePermission } from "../accounts/service.js";
import { eraseContact, grantMarketingConsent } from "../subscribers/service.js";
import { invalidateGraph, contactCard } from "../graph/service.js";
import { ApiError, paginate } from "./http.js";
import { autoEnrichNew } from "../enrich/quick.js";
import { kickEnrich } from "../enrich/runner.js";
import { recordInternalEvent } from "../automation/events.js";
import { nowIso } from "../lib/time.js";

// API contacts: the list comes from the audience (sending software, sources, contacts received through the
// API), the status from the contact book (direct send) and the exclusions. Contacts received through the API
// form a source like the others (api_contacts table, read by loadAudience): with software that lists its
// contacts, they enrich those; without a list (SES, Resend without contacts), they form the audience.

function statusMap(ctx: Ctx) {
  return new Map(ctx.scope.all(T.contacts).map((c) => [c.email, c.status]));
}

export function listContacts(ctx: Ctx, input: { q?: string; status?: string; cursor?: string; limit?: number }) {
  const aud = loadAudience(ctx);
  const statuses = statusMap(ctx);
  const exclusions = loadExclusions(ctx.scope);
  const q = String(input.q ?? "")
    .trim()
    .toLowerCase();
  const rows = aud.profiles
    .filter((p) => !q || p.email.includes(q))
    .map((p) => ({ email: p.email, attributes: p.attrs, status: statuses.get(p.email) ?? null, excluded: exclusions.reason(p.email) }))
    .filter((r) => !input.status || r.status === input.status || (input.status === "excluded" && r.excluded));
  const page = paginate(rows, (r) => r.email, input.cursor, input.limit);
  return { ...page, total: rows.length };
}

export function countContacts(ctx: Ctx, input: { q?: string; status?: string }) {
  return { total: listContacts(ctx, { ...input, limit: 1 }).total };
}

export function getContact(ctx: Ctx, emailRaw: string) {
  const email = String(emailRaw ?? "")
    .trim()
    .toLowerCase();
  const p = loadAudience(ctx).profiles.find((x) => x.email === email);
  if (!p) throw new ApiError(404, "notFound", API_ERR.notFound);
  let graph: { sources: string[]; traits: { key: string; name: string; value: string }[] } | null = null;
  try {
    const card = contactCard(ctx, email);
    graph = { sources: card.sources, traits: card.traits.filter((t) => t.inGraph).map((t) => ({ key: t.key, name: t.name, value: t.value })) };
  } catch {
    graph = null;
  }
  return { email, attributes: p.attrs, status: statusMap(ctx).get(email) ?? null, excluded: loadExclusions(ctx.scope).reason(email), graph };
}

function cleanValue(v: unknown): AttrValue | undefined {
  if (v === null) return null;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "string") return v.slice(0, API.attributeValueChars);
  return undefined;
}

// Bulk create or update. An attribute set to null is removed. subscribe: the person enters the contact book
// as a subscriber, unless already there (an unsubscribe, a bounce or a complaint is never erased).
export function upsertContacts(ctx: Ctx, input: { contacts: { email: string; attributes?: Record<string, unknown> }[]; subscribe?: boolean }) {
  requirePermission(ctx.role, "manageIntegrations");
  if (input.contacts.length > API.contactsPerRequest)
    throw new ApiError(400, "contactsTooMany", API_ERR.contactsTooMany.replace("{n}", String(API.contactsPerRequest)));
  const invalid: string[] = [];
  let created = 0;
  let updated = 0;
  let subscribed = 0;
  const createdEmails: string[] = [];
  const existing = new Map(ctx.scope.all(T.apiContacts).map((r) => [r.email, JSON.parse(r.attrs) as Record<string, AttrValue>]));
  // "Created": a person unknown until now (neither in the audience nor sent through the API); otherwise "updated".
  const known = new Set(loadAudience(ctx).profiles.map((p) => p.email));
  const statuses = statusMap(ctx);
  ctx.scope.transaction(() => {
    for (const c of input.contacts) {
      const email = normalizeEmail(String(c.email ?? ""));
      if (!email) {
        invalid.push(String(c.email ?? "").slice(0, 80));
        continue;
      }
      const before = existing.get(email);
      const attrs: Record<string, AttrValue> = { ...(before ?? {}) };
      for (const [k, v] of Object.entries(c.attributes ?? {}).slice(0, API.attributesPerContact)) {
        const key = slugAttr(k).slice(0, 64);
        if (!key || key === "email") continue;
        const value = cleanValue(v);
        if (value === undefined) continue;
        if (value === null) delete attrs[key];
        else attrs[key] = value;
      }
      ctx.scope.upsert(T.apiContacts, { email, attrs: JSON.stringify(attrs), updatedAt: nowIso() }, [T.apiContacts.workspaceId, T.apiContacts.email], {
        attrs: JSON.stringify(attrs),
        updatedAt: nowIso(),
      });
      existing.set(email, attrs);
      if (before || known.has(email)) updated++;
      else {
        created++;
        createdEmails.push(email);
      }
      known.add(email);
      if (
        input.subscribe &&
        !statuses.has(email) &&
        grantMarketingConsent(ctx.scope, email, REASON.consent(API.contactsSourceLabel), API.contactsSourceLabel)
      ) {
        statuses.set(email, "subscribed");
        subscribed++;
      }
    }
  });
  invalidateAudience(ctx.workspace.id);
  invalidateGraph(ctx.workspace.id);
  // New contacts: automatic enrichment (if the workspace asked for it) and internal "contact created" event.
  if (autoEnrichNew(ctx, createdEmails)) kickEnrich(ctx);
  for (const e of createdEmails.slice(0, API.contactsPerRequest)) recordInternalEvent(ctx, "contactCreated", e, { source: "api" });
  return { created, updated, subscribed, invalid };
}

// Permanent deletion (GDPR request): same path as the interface, API contacts included.
export function deleteContact(ctx: Ctx, emailRaw: string) {
  const email = String(emailRaw ?? "")
    .trim()
    .toLowerCase();
  if (!normalizeEmail(email)) throw new UserError(`${API_ERR.contactEmail}${email.slice(0, 80)}`, 400, "invalidEmail");
  eraseContact(ctx, email);
  ctx.scope.delete(T.apiContacts, eq(T.apiContacts.email, email));
  invalidateAudience(ctx.workspace.id);
  invalidateGraph(ctx.workspace.id);
  return { erased: true, email };
}
