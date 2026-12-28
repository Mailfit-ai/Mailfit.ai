import { API, AUTOMATION, TIME } from "../../shared/config.js";
import { AUTOMATION_ERR, REASON } from "../../shared/messages.js";
import type { AttrValue } from "../../shared/types.js";
import type { Ctx, Services } from "../context.js";
import { normalizeEmail } from "../cohorts/profiles.js";
import { slugAttr } from "../connectors/sources/csv.js";
import { loadAudience, invalidateAudience } from "../audience/service.js";
import { invalidateGraph } from "../graph/service.js";
import { ApiError } from "../api/http.js";
import { autoEnrichNew } from "../enrich/quick.js";
import { kickEnrich } from "../enrich/runner.js";
import { grantMarketingConsent } from "../subscribers/service.js";
import { tokenId } from "../lib/ids.js";
import { sha256Hex } from "../lib/hash.js";
import { isWebhookEventName } from "../../shared/workflow.js";

// Workflow events: every trigger becomes a row in automation_events (workspace, name, person, properties,
// source, event date, dedup key unique per workspace). Sources: the API and the MCP (POST /v1/events),
// Stripe and PostHog (polled, sources.ts), Mailfit itself (contact created, email opened, link clicked,
// unsubscribe). An unknown person enters the contact book WITHOUT being subscribed: a sign-up is not
// consent to marketing sends.

// webhook: a call received on a workflow's own incoming address (webhook-trigger.ts).
export type EventOrigin = "api" | "mcp" | "stripe" | "posthog" | "internal" | "test" | "webhook";

export interface EventInput {
  name: string;
  email?: string | null;
  properties?: Record<string, unknown>;
  traits?: Record<string, unknown>;
  dedupKey?: string | null;
  occurredAt?: string | number | null;
  // Explicit consent to marketing emails, collected by the client's application (API and MCP only).
  subscribe?: boolean;
  // Depth in a chain of workflows (internal events produced by a journey).
  depth?: number;
}

export interface EventRow {
  id: string;
  name: string;
  email: string | null;
  properties: string;
  source: string;
  occurred_at: string;
  received_at: string;
  dedup_key: string;
  status: string;
  outcome: string;
  processed_at: string | null;
}

const E = AUTOMATION.events;
const newId = () => tokenId("evt");

// A property value: text, number, true/false or empty. An object becomes its JSON (length-capped).
function cleanProp(v: unknown): AttrValue | undefined {
  if (v === null || v === undefined) return null;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "string") return v.slice(0, E.propertyChars);
  try {
    return JSON.stringify(v).slice(0, E.propertyChars);
  } catch {
    return undefined;
  }
}

function cleanProperties(raw: unknown): Record<string, AttrValue> {
  const out: Record<string, AttrValue> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (Object.keys(out).length >= E.propertiesMax) break;
    const key = k.trim().slice(0, 64);
    if (!key || key === "__proto__" || key === "constructor") continue;
    const value = cleanProp(v);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function occurredAtOf(raw: EventInput["occurredAt"], now: Date): string {
  if (raw === null || raw === undefined || raw === "") return now.toISOString();
  const t = typeof raw === "number" ? raw : Date.parse(String(raw));
  if (!Number.isFinite(t)) throw new ApiError(400, "invalidOccurredAt", AUTOMATION_ERR.eventDate);
  // Caller's clock running ahead: beyond a small skew, the reception date is authoritative.
  if (t > now.getTime() + E.futureSkewMinutes * TIME.minuteMs) return now.toISOString();
  return new Date(t).toISOString();
}

// The event's person: created if unknown (contacts received through the API, not subscribed). Their
// optional traits are merged. Returns true if the person was just created.
function ensurePerson(ctx: Ctx, email: string, traits: Record<string, unknown> | undefined): boolean {
  const row = ctx.scope.prepare("SELECT attrs FROM api_contacts WHERE workspace_id = @ws AND email = @email").get<{ attrs: string }>({ email });
  const known = !!row || loadAudience(ctx).profiles.some((p) => p.email === email);
  const entries = Object.entries(traits ?? {}).slice(0, API.attributesPerContact);
  if (known && !entries.length) return false;
  const attrs: Record<string, AttrValue> = row ? (JSON.parse(row.attrs) as Record<string, AttrValue>) : {};
  for (const [k, v] of entries) {
    const key = slugAttr(k).slice(0, 64);
    if (!key || key === "email") continue;
    const value = cleanProp(v);
    if (value === undefined) continue;
    if (value === null) delete attrs[key];
    else attrs[key] = typeof value === "string" ? value.slice(0, API.attributeValueChars) : value;
  }
  // Same traits as already known: nothing written, the audience stays as it is.
  if (known && row && JSON.stringify(attrs) === row.attrs) return false;
  const now = ctx.deps.now().toISOString();
  ctx.scope
    .prepare(
      "INSERT INTO api_contacts (workspace_id, email, attrs, updated_at) VALUES (@ws, @email, @attrs, @now) ON CONFLICT(workspace_id, email) DO UPDATE SET attrs = excluded.attrs, updated_at = excluded.updated_at",
    )
    .run({ email, attrs: JSON.stringify(attrs), now });
  invalidateAudience(ctx.workspace.id);
  invalidateGraph(ctx.workspace.id);
  return !known;
}

// Adds an event. A duplicate (same dedup key in the workspace) adds nothing and returns the existing row.
// The "never the past" rule lives in the engine (age tolerance per workflow) and in the sources (cursor).
export function ingestEvent(
  ctx: Ctx,
  input: EventInput,
  origin: EventOrigin,
): { id: string; duplicate: boolean; personCreated: boolean; subscribed: boolean; occurredAt: string } {
  const name = String(input.name ?? "").trim();
  if (!E.namePattern.test(name)) throw new ApiError(400, "invalidEventName", AUTOMATION_ERR.eventName);
  // The names of incoming addresses are reserved: only a call on the address itself records them.
  if (isWebhookEventName(name) !== (origin === "webhook")) throw new ApiError(400, "invalidEventName", AUTOMATION_ERR.eventName);
  const email = input.email === null || input.email === undefined || input.email === "" ? null : normalizeEmail(String(input.email));
  if (input.email && !email) throw new ApiError(400, "invalidEmail", AUTOMATION_ERR.eventEmail);
  if (!email && (origin === "api" || origin === "mcp" || origin === "webhook")) throw new ApiError(400, "invalidEmail", AUTOMATION_ERR.eventEmail);
  const properties = cleanProperties(input.properties);
  const now = ctx.deps.now();
  const occurredAt = occurredAtOf(input.occurredAt, now);
  const given = input.dedupKey ? String(input.dedupKey).slice(0, E.dedupChars) : null;
  // Without an id: same name, same person, same properties in the same window = the same event.
  const bucket = Math.floor(Date.parse(occurredAt) / (E.autoDedupSeconds * 1000));
  const sorted = Object.fromEntries(Object.entries(properties).sort(([a], [b]) => (a < b ? -1 : 1)));
  const dedupKey = given ? `${origin === "mcp" ? "api" : origin}:${given}` : `auto:${sha256Hex(JSON.stringify([name, email, sorted, bucket]))}`;
  const id = newId();
  const changes = ctx.scope
    .prepare(
      `INSERT INTO automation_events (id, workspace_id, name, email, properties, source, occurred_at, received_at, dedup_key, status, outcome, depth)
       VALUES (@id, @ws, @name, @email, @props, @source, @at, @now, @key, 'new', '[]', @depth) ON CONFLICT(workspace_id, dedup_key) DO NOTHING`,
    )
    .run({
      id,
      name,
      email,
      props: JSON.stringify(properties),
      source: origin,
      at: occurredAt,
      now: now.toISOString(),
      key: dedupKey,
      depth: Math.max(0, Math.floor(input.depth ?? 0)),
    }).changes;
  if (!changes) {
    const prev = ctx.scope
      .prepare("SELECT id, occurred_at FROM automation_events WHERE workspace_id = @ws AND dedup_key = @key")
      .get<{ id: string; occurred_at: string }>({ key: dedupKey })!;
    return { id: prev.id, duplicate: true, personCreated: false, subscribed: false, occurredAt: prev.occurred_at };
  }
  let personCreated = false;
  let subscribed = false;
  if (email && origin !== "internal") {
    personCreated = ensurePerson(ctx, email, input.traits);
    // Consent given explicitly by the call: the person is subscribed (source and date in the contact book), unless unsubscribed.
    if (input.subscribe === true && (origin === "api" || origin === "mcp"))
      subscribed = grantMarketingConsent(ctx.scope, email, REASON.consent(`${API.contactsSourceLabel} (${name})`), API.contactsSourceLabel);
    if (personCreated) {
      recordInternalEvent(ctx, "contactCreated", email, { source: origin }, undefined, (input.depth ?? 0) + 1);
      if (autoEnrichNew(ctx, [email])) kickEnrich(ctx);
    }
  }
  return { id, duplicate: false, personCreated, subscribed, occurredAt };
}

// Internal event (Mailfit): written only if the internal source is enabled in the workspace. Never throws.
// depth: depth of the chain (the journey that produced the opened email, plus one; for a contact created by an
// event: that event's depth plus one).
export function recordInternalEvent(
  ctx: Ctx,
  kind: keyof typeof AUTOMATION.sources.internal,
  email: string,
  properties: Record<string, unknown> = {},
  at?: string,
  depth = 0,
) {
  try {
    const on = ctx.scope.prepare("SELECT enabled FROM automation_sources WHERE workspace_id = @ws AND source = 'internal'").get<{ enabled: number }>();
    if (!on?.enabled) return;
    const name = AUTOMATION.sources.internal[kind];
    const key = kind === "contactCreated" ? `contact:${email}` : `${kind}:${email}:${sha256Hex(JSON.stringify(properties)).slice(0, 16)}:${at ?? ""}`;
    ingestEvent(ctx, { name, email, properties, dedupKey: key, occurredAt: at, depth }, "internal");
  } catch (e) {
    console.error("Événement interne :", (e as Error).message);
  }
}

export function eventsOf(ctx: Pick<Ctx, "scope">, q: { name?: string; email?: string; limit?: number } = {}): EventRow[] {
  const where = ["workspace_id = @ws"];
  if (q.name) where.push("name = @name");
  if (q.email) where.push("email = @email");
  return ctx.scope
    .prepare(`SELECT * FROM automation_events WHERE ${where.join(" AND ")} ORDER BY received_at DESC, rowid DESC LIMIT @limit`)
    .all<EventRow>({ name: q.name ?? null, email: q.email?.toLowerCase() ?? null, limit: q.limit ?? E.shown });
}

export function eventView(r: EventRow) {
  return {
    id: r.id,
    name: r.name,
    email: r.email,
    source: r.source,
    properties: JSON.parse(r.properties) as Record<string, AttrValue>,
    occurredAt: r.occurred_at,
    receivedAt: r.received_at,
    status: r.status,
    outcome: JSON.parse(r.outcome) as EventOutcome[],
  };
}

// What an event triggered, or why nothing (one line per workflow involved; empty: no workflow).
export interface EventOutcome {
  workflowId: string | null;
  workflowName: string | null;
  started: boolean;
  reason: string;
  runId?: string | null;
}

export function eventNames(ctx: Pick<Ctx, "scope">) {
  return ctx.scope
    .prepare(
      "SELECT name, COUNT(*) AS count, MAX(received_at) AS last, MIN(source) AS source FROM automation_events WHERE workspace_id = @ws GROUP BY name ORDER BY last DESC LIMIT @n",
    )
    .all<{ name: string; count: number; last: string; source: string }>({ n: E.namesShown });
}

// Retention cleanup (all workspaces, one batch): events received more than keepDays ago. Never an event not yet
// processed, nor the entry event of a run still in progress. Called by the workflow engine timer (engine.ts).
export function pruneEvents(s: Pick<Services, "db" | "deps">) {
  const before = new Date(s.deps.now().getTime() - E.keepDays * TIME.dayMs).toISOString();
  return s.db.$client
    .prepare(
      `DELETE FROM automation_events WHERE rowid IN (
         SELECT rowid FROM automation_events WHERE status IN ('done', 'processing') AND received_at < ?
           AND id NOT IN (SELECT event_id FROM workflow_runs WHERE status = 'running' AND event_id IS NOT NULL)
         LIMIT ?)`,
    )
    .run(before, E.pruneBatch).changes;
}

// Properties an event of this name usually carries, read on its latest receptions (lower case).
export function eventPropertyNames(ctx: Pick<Ctx, "scope">, name: string | null | undefined): string[] {
  if (!name) return [];
  const rows = ctx.scope
    .prepare("SELECT properties FROM automation_events WHERE workspace_id = @ws AND name = @name ORDER BY received_at DESC LIMIT @n")
    .all<{ properties: string }>({ name, n: E.propertiesSample });
  const out = new Set<string>();
  for (const r of rows) for (const k of Object.keys(JSON.parse(r.properties) as Record<string, unknown>)) out.add(k.toLowerCase());
  return [...out].sort();
}

// The properties of the latest event of this name (a simulation's entry event when none is given).
export function latestEventProperties(ctx: Pick<Ctx, "scope">, name: string | null | undefined): Record<string, unknown> {
  if (!name) return {};
  const r = ctx.scope
    .prepare("SELECT properties FROM automation_events WHERE workspace_id = @ws AND name = @name ORDER BY received_at DESC LIMIT 1")
    .get<{ properties: string }>({ name });
  return r ? (JSON.parse(r.properties) as Record<string, unknown>) : {};
}

// The properties of the event that started a journey (kept while the journey runs: pruneEvents spares it).
export function runEventProperties(ctx: Pick<Ctx, "scope">, runId: string): Record<string, unknown> {
  const r = ctx.scope
    .prepare(
      "SELECT e.properties FROM workflow_runs r JOIN automation_events e ON e.id = r.event_id AND e.workspace_id = r.workspace_id WHERE r.workspace_id = @ws AND r.id = @id",
    )
    .get<{ properties: string }>({ id: runId });
  return r ? (JSON.parse(r.properties) as Record<string, unknown>) : {};
}

// Names shown instead of the technical names of the events received through the API or a webhook.
export function eventLabels(ctx: Pick<Ctx, "scope">): Record<string, string> {
  const rows = ctx.scope.prepare("SELECT name, label FROM automation_event_labels WHERE workspace_id = @ws").all<{ name: string; label: string }>();
  return Object.fromEntries(rows.map((r) => [r.name, r.label]));
}

export function setEventLabel(ctx: Pick<Ctx, "scope" | "deps">, name: unknown, label: unknown) {
  const n = String(name ?? "").trim();
  if (!E.namePattern.test(n)) throw new ApiError(400, "invalidEventName", AUTOMATION_ERR.eventName);
  const l = String(label ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, E.labelChars);
  if (!l) ctx.scope.prepare("DELETE FROM automation_event_labels WHERE workspace_id = @ws AND name = @name").run({ name: n });
  else
    ctx.scope
      .prepare(
        "INSERT INTO automation_event_labels (workspace_id, name, label, updated_at) VALUES (@ws, @name, @label, @now) ON CONFLICT (workspace_id, name) DO UPDATE SET label = excluded.label, updated_at = excluded.updated_at",
      )
      .run({ name: n, label: l, now: ctx.deps.now().toISOString() });
  return eventLabels(ctx);
}
