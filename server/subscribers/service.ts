// Deletion of a person.
import { invalidateAudience } from "../audience/service.js";
import { and, desc, eq, ne } from "drizzle-orm";
import { COMMERCE, CONTACT_STATUSES, INTEGRATIONS, LIMITS, type ContactStatus, TRUNCATE } from "../../shared/config.js";
import { isCommerceSource, platformSpec } from "../../shared/integrations.js";
import { ERR, REASON } from "../../shared/messages.js";
import { schema } from "../db/index.js";
import { T, type Scope } from "../db/scope.js";
import { UserError, type Ctx } from "../context.js";
import { requirePermission } from "../accounts/service.js";
import { recordAudit } from "../accounts/audit.js";
import { loadExclusions } from "../sending/engine.js";
import { nowIso } from "../lib/time.js";

// Contact book of the workspace (direct send, SES and Resend): who is subscribed, who no longer is, and why.
// - The client DESIGNATES who is subscribed: an integration (source or sending software), and optionally a
//   consent field with its "yes" values. Without this designation: no direct send.
// - A status other than "subscribed" is sticky: a sync never resubscribes anyone. Only the
//   person resubscribes, on our unsubscribe page.
// - Each status change is recorded in history; each sync leaves a snapshot (chart).

export interface SubscriberRule {
  connectionId: string;
  // Consent field; null = every person of this integration is subscribed (subscriber list).
  field: string | null;
  // Values that mean "subscribed" (compared in lower case).
  values: string[];
}

export function directMode(ctx: Ctx): boolean {
  // The sending software in service: a disconnected integration no longer counts.
  const row = ctx.scope.one(T.connections, and(eq(T.connections.kind, "platform"), ne(T.connections.status, "disconnected"))!);
  return !!row && platformSpec(row.provider)?.capabilities.send === "direct";
}

export function getRule(ctx: Ctx): SubscriberRule | null {
  const row = ctx.db.select({ r: schema.workspaces.subscriberRule }).from(schema.workspaces).where(eq(schema.workspaces.id, ctx.workspace.id)).get();
  if (!row?.r) return null;
  try {
    const rule = JSON.parse(row.r) as SubscriberRule;
    // A rule that targets a removed integration is no longer worth anything.
    return ctx.scope.one(T.connections, eq(T.connections.id, rule.connectionId)) ? rule : null;
  } catch {
    return null;
  }
}

export function setRule(ctx: Ctx, input: { connectionId?: unknown; field?: unknown; values?: unknown }) {
  requirePermission(ctx.role, "manageIntegrations");
  const connectionId = String(input.connectionId ?? "");
  if (!ctx.scope.one(T.connections, eq(T.connections.id, connectionId))) throw new UserError(ERR.connectionNotFound, 404);
  const field = input.field ? String(input.field).trim().toLowerCase().slice(0, LIMITS.nameChars) : null;
  const values = (Array.isArray(input.values) ? input.values : [])
    .map((v) =>
      String(v ?? "")
        .trim()
        .toLowerCase(),
    )
    .filter(Boolean)
    .slice(0, 20);
  if (field && values.length === 0) throw new UserError(ERR.consentValuesRequired);
  // Online store: a buyer is never subscribed just because of a purchase; only their consent counts.
  const conn = ctx.scope.one(T.connections, eq(T.connections.id, connectionId))!;
  if (isCommerceSource(conn.provider) && (field !== COMMERCE.attrs.consent || values.join() !== "true"))
    throw new UserError(ERR.commerceConsentOnly, 400, "commerceConsentOnly");
  const rule: SubscriberRule = { connectionId, field, values };
  ctx.db
    .update(schema.workspaces)
    .set({ subscriberRule: JSON.stringify(rule) })
    .where(eq(schema.workspaces.id, ctx.workspace.id))
    .run();
  recordAudit(ctx, "subscribers.rule", field ? `${field} = ${values.join(", ")}` : "toute l'intégration");
  return syncAddressBook(ctx);
}

function matches(rule: SubscriberRule, attrs: Record<string, unknown>): boolean | null {
  if (!rule.field) return true;
  const v = attrs[rule.field];
  if (v === undefined || v === null || v === "") return null;
  return rule.values.includes(String(v).trim().toLowerCase());
}

export function setStatus(scope: Scope, email: string, to: ContactStatus, reason: string, source: string | null = null) {
  const e = email.trim().toLowerCase();
  const at = nowIso();
  const current = scope.one(T.contacts, eq(T.contacts.email, e));
  if (current?.status === to) return false;
  if (current) scope.update(T.contacts, { status: to, statusChangedAt: at }, eq(T.contacts.email, e));
  else scope.insert(T.contacts, { email: e, status: to, source, firstSeenAt: at, statusChangedAt: at });
  scope.insert(T.contactEvents, { email: e, fromStatus: current?.status ?? null, toStatus: to, reason: reason.slice(0, TRUNCATE.reasonChars), at });
  return true;
}

// Aligns the contact book with the rule and with the exclusions, then leaves a snapshot.
// Load handling: prepared statements (and not one query built per person: 37 seconds of blocked event
// loop to designate a list of 200,000 subscribers), in batches (INTEGRATIONS.writeChunkRows) in
// short transactions. Within the same batch, a person subscribed by the rule who has an exclusion
// (unsubscribe, bounce, complaint, manual exclusion) gets it right away: they are never visible
// as "subscribed" between two batches.
function* addressBookSteps(ctx: Ctx): Generator<void> {
  const rule = getRule(ctx);
  const at = nowIso();
  const existing = new Map(
    ctx.scope
      .prepare("SELECT email, status FROM contacts WHERE workspace_id = @ws")
      .all<{ email: string; status: string }>()
      .map((c) => [c.email, c.status]),
  );
  // The exclusions (unsubscribes, bounces, complaints, manual exclusions) take precedence over everything.
  const statusOf: Record<string, ContactStatus> = { unsubscribed: "unsubscribed", bounced: "bounced", complained: "complained", email: "excluded" };
  const excluded = new Map<string, { to: ContactStatus; reason: string }>();
  for (const ex of ctx.scope.all(T.exclusions)) {
    const to = statusOf[ex.kind];
    if (to && !excluded.has(ex.value)) excluded.set(ex.value, { to, reason: ex.reason || REASON.exclusion });
  }
  // A person who came in another way between two batches (sign-up, unsubscribe page) is never
  // overwritten: their status stays their own (OR IGNORE), and the rule never resubscribes anyone.
  const ins = ctx.scope.prepare(
    "INSERT OR IGNORE INTO contacts (workspace_id, email, status, source, first_seen_at, status_changed_at) VALUES (@ws, @email, @status, @source, @at, @at)",
  );
  // Change only from the status that was read: a status changed elsewhere between two batches is not overwritten.
  const upd = ctx.scope.prepare("UPDATE contacts SET status = @status, status_changed_at = @at WHERE workspace_id = @ws AND email = @email AND status = @from");
  const evt = ctx.scope.prepare(
    "INSERT INTO contact_events (workspace_id, email, from_status, to_status, reason, at) VALUES (@ws, @email, @from, @to, @reason, @at)",
  );
  const set = (email: string, to: ContactStatus, reason: string, source: string | null = null) => {
    const cur = existing.get(email);
    if (cur === to) return;
    const changed = cur ? upd.run({ email, status: to, at, from: cur }).changes : ins.run({ email, status: to, source, at }).changes;
    if (changed === 0) return;
    evt.run({ email, from: cur ?? null, to, reason: reason.slice(0, TRUNCATE.reasonChars), at });
    existing.set(email, to);
  };
  const applyExclusion = (email: string) => {
    const ex = excluded.get(email);
    if (ex && existing.get(email) === "subscribed") set(email, ex.to, ex.reason);
  };
  const step = INTEGRATIONS.writeChunkRows;
  if (rule) {
    const conn = ctx.scope.one(T.connections, eq(T.connections.id, rule.connectionId))!;
    // Defense in depth: on an online store, only the consent rule counts.
    const commerceOk = !isCommerceSource(conn.provider) || (rule.field === COMMERCE.attrs.consent && rule.values.join() === "true");
    const rows = ctx.scope
      .prepare("SELECT email, attrs FROM source_records WHERE workspace_id = @ws AND connection_id = @cid")
      .all<{ email: string; attrs: string }>({ cid: rule.connectionId });
    for (let i = 0; i < rows.length; i += step) {
      if (i > 0) yield;
      ctx.scope.transaction(() => {
        for (const r of rows.slice(i, i + step)) {
          const m = commerceOk ? matches(rule, JSON.parse(r.attrs)) : null;
          const status = existing.get(r.email);
          if (m === true && !status) set(r.email, "subscribed", REASON.rule(conn.label), conn.label);
          // The source says consent is withdrawn: the person is no longer subscribed.
          if (m === false && status === "subscribed") set(r.email, "unsubscribed", REASON.consentWithdrawn(conn.label));
          applyExclusion(r.email);
        }
      });
    }
  }
  // Exclusions of the other people in the contact book (subscribed another way).
  const rest = [...excluded.keys()].filter((e) => existing.get(e) === "subscribed");
  for (let i = 0; i < rest.length; i += step) {
    if (i > 0) yield;
    ctx.scope.transaction(() => {
      for (const email of rest.slice(i, i + step)) applyExclusion(email);
    });
  }
}

export function syncAddressBook(ctx: Ctx) {
  for (const _ of addressBookSteps(ctx));
  return snapshot(ctx);
}

// After a sync: same batches, with the event loop getting control back between two.
export async function syncAddressBookInSteps(ctx: Ctx, between: () => Promise<void>) {
  for (const _ of addressBookSteps(ctx)) await between();
  return snapshot(ctx);
}

export function counts(scope: Scope) {
  const rows = scope.prepare("SELECT status, COUNT(*) AS n FROM contacts WHERE workspace_id = @ws GROUP BY status").all<{ status: string; n: number }>();
  const out = Object.fromEntries(CONTACT_STATUSES.map((s) => [s, 0])) as Record<ContactStatus, number>;
  for (const r of rows) if (r.status in out) out[r.status as ContactStatus] = r.n;
  const bySource = Object.fromEntries(
    scope
      .prepare("SELECT COALESCE(source, '') AS source, COUNT(*) AS n FROM contacts WHERE workspace_id = @ws AND status = 'subscribed' GROUP BY source")
      .all<{ source: string; n: number }>()
      .map((r) => [r.source, r.n]),
  );
  return { ...out, total: Object.values(out).reduce((a, b) => a + b, 0), bySource };
}

// Snapshot after each sync (another screen turns it into a chart).
function snapshot(ctx: Ctx) {
  const c = counts(ctx.scope);
  ctx.scope.insert(T.contactSnapshots, {
    at: nowIso(),
    total: c.total,
    subscribed: c.subscribed,
    unsubscribed: c.unsubscribed,
    bounced: c.bounced,
    complained: c.complained,
    excluded: c.excluded,
    bySource: JSON.stringify(c.bySource),
  });
  return c;
}

// Consent to marketing emails given another way than the rule (contact or event received through the API with
// explicit consent, workflow set to "the people who enter have agreed"): the person enters the contact book as
// subscribed, with the source and the date. Never if they are already in it (an unsubscribe, a bounce or a complaint is
// never erased, and an unsubscribed person is never resubscribed), nor if an exclusion targets them.
export function grantMarketingConsent(scope: Scope, email: string, reason: string, source: string): boolean {
  const e = email.trim().toLowerCase();
  if (scope.one(T.contacts, eq(T.contacts.email, e))) return false;
  if (loadExclusions(scope, null).reason(e) !== null) return false;
  return setStatus(scope, e, "subscribed", reason, source);
}

// Subscribed to marketing emails (contact book): the condition for a step that sends a marketing template.
export function isSubscribed(scope: Scope, email: string): boolean {
  return scope.one(T.contacts, eq(T.contacts.email, email.trim().toLowerCase()))?.status === "subscribed";
}

export function subscribedEmails(scope: Scope): Set<string> {
  return new Set(
    scope
      .prepare("SELECT email FROM contacts WHERE workspace_id = @ws AND status = 'subscribed'")
      .all<{ email: string }>()
      .map((r) => r.email),
  );
}

export function addressBook(ctx: Ctx, input: { q?: string; status?: string; offset?: number }) {
  const q = String(input.q ?? "")
    .trim()
    .toLowerCase()
    .slice(0, LIMITS.contactsQueryChars);
  const status = (CONTACT_STATUSES as readonly string[]).includes(String(input.status)) ? String(input.status) : null;
  const offset = Math.max(0, Number(input.offset) || 0);
  const items = ctx.scope
    .prepare(
      `SELECT email, status, source, first_seen_at AS firstSeenAt, status_changed_at AS statusChangedAt FROM contacts WHERE workspace_id = @ws${status ? " AND status = @status" : ""}${q ? " AND email LIKE @q" : ""} ORDER BY email LIMIT ${LIMITS.addressBookPage} OFFSET @offset`,
    )
    .all({ ...(status ? { status } : {}), ...(q ? { q: `%${q.replace(/[%_]/g, "")}%` } : {}), offset });
  return {
    rule: getRule(ctx),
    direct: directMode(ctx),
    counts: counts(ctx.scope),
    items,
    snapshots: ctx.scope
      .all(T.contactSnapshots, undefined, [desc(T.contactSnapshots.at)])
      .slice(0, 60)
      .reverse(),
  };
}

export function contactHistory(ctx: Ctx, email: string) {
  const e = String(email ?? "")
    .trim()
    .toLowerCase();
  return ctx.scope.all(T.contactEvents, eq(T.contactEvents.email, e), [desc(T.contactEvents.at)]);
}

// Permanent deletion of a person (GDPR request). Their data disappears from the contact book, the sources,
// the sends and the events. An unsubscribe or a complaint stays in the exclusions: this is what
// guarantees that a future sync will not write to them again.
export function eraseContact(ctx: Ctx, email: string) {
  requirePermission(ctx.role, "manageIntegrations");
  const e = String(email ?? "")
    .trim()
    .toLowerCase();
  if (!e) throw new UserError(ERR.oneEmail);
  ctx.scope.transaction(() => {
    ctx.scope.delete(T.contacts, eq(T.contacts.email, e));
    ctx.scope.delete(T.contactEvents, eq(T.contactEvents.email, e));
    ctx.scope.delete(T.unsubscribeTokens, eq(T.unsubscribeTokens.email, e));
    // Categories: the history disappears; the per-category unsubscribes stay (like the exclusions).
    ctx.scope.delete(T.categoryEvents, eq(T.categoryEvents.email, e));
    ctx.scope.delete(T.sourceRecords, eq(T.sourceRecords.email, e));
    ctx.scope.delete(T.sendEvents, eq(T.sendEvents.email, e));
    ctx.scope.delete(T.sends, eq(T.sends.email, e));
    // Time zone, slot and send plan of the person.
    ctx.scope.delete(T.contactTiming, eq(T.contactTiming.email, e));
    ctx.scope.delete(T.sendPlan, eq(T.sendPlan.email, e));
    ctx.scope.delete(T.exclusions, and(eq(T.exclusions.value, e), eq(T.exclusions.kind, "email"))!);
    ctx.scope.delete(T.exclusions, and(eq(T.exclusions.value, e), eq(T.exclusions.kind, "bounced"))!);
    // Characteristics and corrections of the graph.
    ctx.scope.delete(T.graphContactTraits, eq(T.graphContactTraits.email, e));
    ctx.scope.delete(T.graphOverrides, eq(T.graphOverrides.email, e));
    // API and MCP: contacts received through the API and template sends.
    ctx.scope.delete(T.apiContacts, eq(T.apiContacts.email, e));
    ctx.scope.delete(T.apiModelSends, eq(T.apiModelSends.email, e));
    // Enrichment: company characteristics of the person (the company record, shared, stays).
    ctx.scope.prepare("DELETE FROM enrich_contacts WHERE workspace_id = @ws AND email = @email").run({ email: e });
    ctx.scope.prepare("DELETE FROM enrich_quick WHERE workspace_id = @ws AND email = @email").run({ email: e });
    // Workflows: their events, their journeys (a journey in progress stops: nothing goes out anymore) and their log.
    ctx.scope
      .prepare("DELETE FROM workflow_log WHERE workspace_id = @ws AND run_id IN (SELECT id FROM workflow_runs WHERE workspace_id = @ws AND email = @email)")
      .run({ email: e });
    ctx.scope.prepare("DELETE FROM workflow_runs WHERE workspace_id = @ws AND email = @email").run({ email: e });
    ctx.scope.prepare("DELETE FROM automation_events WHERE workspace_id = @ws AND email = @email").run({ email: e });
    // Calls received on a workflow's incoming address.
    ctx.scope.prepare("DELETE FROM workflow_hook_calls WHERE workspace_id = @ws AND email = @email").run({ email: e });
  });
  // The cached audience (and the graph that reads it) forgets the person right away.
  invalidateAudience(ctx.workspace.id);
  recordAudit(ctx, "contact.erase", "une personne");
}
