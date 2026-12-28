import { and, eq, ne } from "drizzle-orm";
import { AUTOMATION, PROVIDERS, SOURCE_LIMITS, TRUNCATE } from "../../shared/config.js";
import { AUTOMATION_ERR } from "../../shared/messages.js";
import { BUILDING_SHOWCASES, T } from "../db/scope.js";
import { UserError, type Ctx, type Services } from "../context.js";
import { requirePermission, systemContext } from "../accounts/service.js";
import { configOf, safeError } from "../connections/service.js";
import { httpJson, type Config } from "../connectors/types.js";
import { hogString, posthogQuery } from "../connectors/sources/posthog.js";
import { stripeHeaders } from "../connectors/sources/stripe.js";
import { normalizeEmail } from "../cohorts/profiles.js";
import { recordAudit } from "../accounts/audit.js";
import { ingestEvent } from "./events.js";
import { featureEnabled } from "../accounts/features.js";

// Event sources of a workspace: Stripe and PostHog (periodic polls from a cursor) and Mailfit itself
// (send_events and the contact book, also from a cursor).
// CRITICAL RULE: enabling a source NEVER replays the past. The cursor is set at the moment of activation (and
// of each reactivation: what happened while it was off is the past). The real connectors are called only
// with a connected integration. The demo, and development without an integration, read a simulator.

const EVENT_SOURCE_IDS = ["stripe", "posthog", "internal"] as const;
export interface RawEvent {
  name: string;
  email: string | null;
  properties: Record<string, unknown>;
  occurredAt: string;
  dedupKey: string;
  // Depth in a chain of workflows (email from a journey opened or clicked: the journey's depth plus one).
  depth?: number;
}

export interface SourceRow {
  workspace_id: string;
  source: string;
  connection_id: string | null;
  enabled: number;
  events: string;
  cursor: string | null;
  activated_at: string | null;
  last_poll_at: string | null;
  last_count: number;
  last_error: string | null;
}

interface ReadResult {
  events: RawEvent[];
  cursor: string;
  // Events read without a person's address (nothing can be sent): counted, never guessed.
  skipped: number;
}

export interface EventReader {
  read(ctx: Ctx, row: SourceRow, config: Config | null, chosen: string[]): Promise<ReadResult>;
  names?(ctx: Ctx, config: Config | null): Promise<string[]>;
}

const S = AUTOMATION.sources;

// ---------- Stripe ----------
// docs.stripe.com/api/events/list (read on 2026-12-23): GET /v1/events, filters created[gt] and types[] (20 at most),
// limit 1 to 100, starting_after pagination, newest to oldest. The list only goes back 30 days.
// A restricted key must have read access to events: TO TRY ON A REAL ACCOUNT (the restricted keys page does not
// name this permission explicitly).
const stripeName = (type: string) => S.stripe[type] ?? null;

function stripePlan(sub: any) {
  const price = sub?.items?.data?.[0]?.price;
  return price ? (price.nickname ?? price.lookup_key ?? price.id ?? null) : null;
}

function stripeProperties(type: string, obj: any, previous: any): Record<string, unknown> {
  if (type.startsWith("customer.subscription.")) {
    const price = obj?.items?.data?.[0]?.price;
    return {
      subscriptionId: obj?.id ?? null,
      status: obj?.status ?? null,
      plan: stripePlan(obj),
      amount: typeof price?.unit_amount === "number" ? price.unit_amount / 100 : null,
      currency: price?.currency ?? null,
      interval: price?.recurring?.interval ?? null,
      trialEnd: obj?.trial_end ? new Date(obj.trial_end * 1000).toISOString() : null,
      cancelAtPeriodEnd: obj?.cancel_at_period_end ?? null,
      previousPlan: previous?.items ? stripePlan(previous) : null,
      previousStatus: previous?.status ?? null,
    };
  }
  if (type.startsWith("invoice."))
    return {
      invoiceId: obj?.id ?? null,
      amount: typeof obj?.amount_due === "number" ? obj.amount_due / 100 : null,
      currency: obj?.currency ?? null,
      attemptCount: obj?.attempt_count ?? null,
    };
  return { customerId: obj?.id ?? null, country: obj?.address?.country ?? null };
}

// Stripe cursor: the activation date (at), then the id of the last processed event (id). walk: descent in
// progress toward the oldest event after at, when no anchor before at exists. An old cursor (ISO date only)
// is read as { at }.
interface StripeCursor {
  at: string;
  id?: string | null;
  walk?: string | null;
}
function stripeCursor(raw: string | null | undefined): StripeCursor {
  if (raw && raw.startsWith("{")) {
    try {
      const c = JSON.parse(raw) as StripeCursor;
      if (typeof c.at === "string") return c;
    } catch {
      // unreadable: restart from now
    }
  }
  return { at: raw && !raw.startsWith("{") ? raw : new Date().toISOString() };
}

// The Stripe event list goes from newest to oldest. To lose nothing beyond one page, the poll moves forward
// from the last processed event (ending_before: the events just newer), page after page, from oldest to
// newest, at most maxPerPoll per poll. The rest is picked up at the next poll, and the cursor only moves over
// what was processed. First poll: anchor = the newest event before activation (one call). Without an anchor,
// descend to the oldest event after activation. Never tried on a real account (unverified): ending_before
// with types[] follows the documentation (docs.stripe.com/api/pagination).
export const stripeEvents: EventReader = {
  async read(ctx, row, config, chosen) {
    if (!config) throw new Error(AUTOMATION_ERR.sourceNoConnection);
    const cur = stripeCursor(row.cursor);
    const since = Math.floor(Date.parse(cur.at) / 1000);
    const types = (chosen.length ? chosen : Object.keys(S.stripe)).filter((t) => S.stripe[t]).slice(0, 20);
    const list = async (params: Record<string, string>): Promise<{ data: any[]; has_more: boolean }> => {
      const qs = new URLSearchParams({ limit: String(S.stripePageSize), ...params });
      for (const t of types) qs.append("types[]", t);
      const page = await httpJson(ctx.deps, `${PROVIDERS.stripe.apiBase}/events?${qs}`, { headers: stripeHeaders(config) }, "Stripe events", {
        pace: { key: `stripe:events:${String(config.apiKey).slice(-6)}`, ms: SOURCE_LIMITS.stripe.paceMs },
      });
      return { data: page.data ?? [], has_more: !!page.has_more };
    };
    // Anchor: id to move forward from (excluded), or null to start from the oldest event after at.
    let anchor = cur.id ?? null;
    let oldest: any[] | null = null;
    if (!anchor) {
      if (!cur.walk) {
        const before = await list({ "created[lte]": String(since), limit: "1" });
        if (before.data[0]) anchor = before.data[0].id;
      }
      if (!anchor) {
        // Descent toward the oldest event after at (bounded per poll). Nothing is processed before it ends.
        let after = cur.walk ?? null;
        for (let i = 0; i < S.stripeWalkPages; i++) {
          const page = await list({ "created[gt]": String(since), ...(after ? { starting_after: after } : {}) });
          if (!page.data.length) {
            oldest = [];
            break;
          }
          after = page.data[page.data.length - 1].id;
          if (!page.has_more) {
            oldest = page.data;
            break;
          }
        }
        if (!oldest) return { events: [], cursor: JSON.stringify({ at: cur.at, walk: after } satisfies StripeCursor), skipped: 0 };
      }
    }
    // Events to process, from oldest to newest.
    const todo: any[] = oldest ? [...oldest].reverse() : [];
    let edge = oldest?.length ? oldest[0].id : anchor;
    while (edge && todo.length < S.maxPerPoll) {
      const page = await list({ ending_before: edge });
      todo.push(...[...page.data].reverse());
      if (!page.has_more || !page.data.length) break;
      edge = page.data[0].id;
    }
    const emails = new Map<string, string | null>();
    let lookups = 0;
    const customerEmail = async (id: string | null): Promise<string | null | undefined> => {
      if (!id) return null;
      if (emails.has(id)) return emails.get(id)!;
      // No more customer reads allowed: undefined, the event waits for the next poll.
      if (lookups >= S.stripeCustomersPerPoll) return undefined;
      lookups++;
      try {
        const c = await httpJson(
          ctx.deps,
          `${PROVIDERS.stripe.apiBase}/customers/${encodeURIComponent(id)}`,
          { headers: stripeHeaders(config) },
          "Stripe customer",
          { pace: { key: `stripe:customers:${String(config.apiKey).slice(-6)}`, ms: SOURCE_LIMITS.stripe.paceMs } },
        );
        const e = normalizeEmail(c?.email);
        emails.set(id, e);
        return e;
      } catch {
        emails.set(id, null);
        return null;
      }
    };
    const events: RawEvent[] = [];
    let skipped = 0;
    let lastId: string | null = anchor;
    for (const ev of todo.slice(0, S.maxPerPoll)) {
      const name = stripeName(ev.type);
      // Same second as the activation, but from before: never replayed.
      if (!name || (!cur.id && ev.created <= since)) {
        lastId = ev.id;
        continue;
      }
      const obj = ev.data?.object ?? {};
      const email =
        obj.object === "customer"
          ? normalizeEmail(obj.email)
          : (normalizeEmail(obj.customer_email) ?? (await customerEmail(typeof obj.customer === "string" ? obj.customer : (obj.customer?.id ?? null))));
      if (email === undefined) break;
      lastId = ev.id;
      if (!email) {
        skipped++;
        continue;
      }
      events.push({
        name,
        email,
        properties: stripeProperties(ev.type, obj, ev.data?.previous_attributes),
        occurredAt: new Date(ev.created * 1000).toISOString(),
        dedupKey: `stripe:${ev.id}`,
      });
    }
    const next: StripeCursor = lastId ? { at: cur.at, id: lastId } : { at: cur.at };
    return { events, cursor: JSON.stringify(next), skipped };
  },
};

// ---------- PostHog ----------
// posthog.com/docs/api/queries: HogQL query on the events table (240 requests per minute, spaced out by
// posthogQuery). Events reach PostHog with a small delay: we read up to posthogLagSeconds before now
// (an event arriving later than that is lost: noted in PLUS-TARD.md).
const ISO_SECONDS = (d: Date) => d.toISOString().slice(0, 19).replace("T", " ");

export function buildPosthogEventsQuery(names: string[], fromIso: string, toIso: string, limit: number): string {
  const list = names.map(hogString).join(", ");
  return [
    "SELECT uuid, event, timestamp, lower(toString(person.properties.email)) AS email, properties",
    "FROM events",
    `WHERE event IN (${list})`,
    `  AND timestamp > toDateTime(${hogString(ISO_SECONDS(new Date(fromIso)))}, 'UTC')`,
    `  AND timestamp <= toDateTime(${hogString(ISO_SECONDS(new Date(toIso)))}, 'UTC')`,
    "ORDER BY timestamp",
    `LIMIT ${limit}`,
  ].join("\n");
}

function posthogProps(raw: unknown): Record<string, unknown> {
  let o: any = raw;
  if (typeof raw === "string") {
    try {
      o = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!o || typeof o !== "object") return {};
  // Application properties only (PostHog's own start with $).
  return Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith("$")));
}

export const posthogEvents: EventReader = {
  async read(ctx, row, config, chosen) {
    if (!config) throw new Error(AUTOMATION_ERR.sourceNoConnection);
    const names = chosen.slice(0, S.posthogEventsMax);
    if (!names.length) return { events: [], cursor: row.cursor!, skipped: 0 };
    const to = new Date(ctx.deps.now().getTime() - AUTOMATION.sources.posthogLagSeconds * 1000).toISOString();
    if (to <= row.cursor!) return { events: [], cursor: row.cursor!, skipped: 0 };
    const res = await posthogQuery(config, ctx.deps, buildPosthogEventsQuery(names, row.cursor!, to, S.maxPerPoll));
    const idx = (n: string) => res.cols.indexOf(n);
    const events: RawEvent[] = [];
    let skipped = 0;
    let last = row.cursor!;
    for (const r of res.rows) {
      const at = new Date(r[idx("timestamp")]).toISOString();
      if (at > last) last = at;
      const email = normalizeEmail(r[idx("email")]);
      if (!email) {
        skipped++;
        continue;
      }
      events.push({
        name: `posthog.${r[idx("event")]}`,
        email,
        properties: posthogProps(r[idx("properties")]),
        occurredAt: at,
        dedupKey: `posthog:${r[idx("uuid")]}`,
      });
    }
    // Complete poll: the cursor goes up to the bound read. Truncated: up to the last event read.
    return { events, cursor: res.rows.length >= S.maxPerPoll ? last : to, skipped };
  },
  async names(ctx, config) {
    if (!config) throw new Error(AUTOMATION_ERR.sourceNoConnection);
    const res = await posthogQuery(
      config,
      ctx.deps,
      `SELECT event, count() AS n FROM events WHERE timestamp > now() - INTERVAL ${S.posthogNamesDays} DAY GROUP BY event ORDER BY n DESC LIMIT ${S.posthogNamesListed}`,
    );
    return res.rows.map((r) => String(r[0])).filter(Boolean);
  },
};

// ---------- Simulator (demo, development without an integration, tests) ----------
// In-memory queue per workspace: fake Stripe or PostHog events, read like the real poll (cursor included).
const SIMULATED = new Map<string, { source: string; event: RawEvent }[]>();
export const SIMULATED_POSTHOG_NAMES = ["signed_up", "onboarding_completed", "project_created", "invited_teammate", "upgraded_plan"];

export function emitSimulated(workspaceId: string, source: "stripe" | "posthog", event: RawEvent) {
  const list = SIMULATED.get(workspaceId) ?? [];
  list.push({ source, event });
  SIMULATED.set(workspaceId, list.slice(-1000));
}

const simulatedEvents: EventReader = {
  async read(ctx, row, _config, chosen) {
    const from = row.source === "stripe" ? stripeCursor(row.cursor).at : row.cursor!;
    const list = (SIMULATED.get(row.workspace_id) ?? []).filter((x) => x.source === row.source && x.event.occurredAt > from);
    const wanted = (e: RawEvent) =>
      row.source === "posthog"
        ? chosen.includes(e.name.replace(/^posthog\./, ""))
        : !chosen.length || Object.entries(S.stripe).some(([t, n]) => n === e.name && chosen.includes(t));
    const sorted = list
      .map((x) => x.event)
      .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))
      .slice(0, S.maxPerPoll);
    const cursor = sorted.length ? sorted[sorted.length - 1].occurredAt : from;
    return { events: sorted.filter(wanted), cursor, skipped: 0 };
  },
  async names() {
    return SIMULATED_POSTHOG_NAMES;
  },
};

// ---------- Internal (Mailfit) ----------
// send_events (opens, clicks, unsubscribes) by increasing id, and the contact book (first appearance),
// from the cursor set at activation.
interface InternalCursor {
  sendEventId: number;
  contactsAt: string;
}
const INTERNAL_TYPES: Record<string, keyof typeof S.internal> = { opened: "opened", clicked: "clicked", unsubscribed: "unsubscribed" };

const internalEvents: EventReader = {
  async read(ctx, row) {
    const cur = JSON.parse(row.cursor ?? "{}") as InternalCursor;
    const sends = ctx.scope
      .prepare(
        "SELECT id, newsletter_id, cohort_id, email, type, at, detail FROM send_events WHERE workspace_id = @ws AND id > @id AND type IN ('opened', 'clicked', 'unsubscribed') ORDER BY id LIMIT @n",
      )
      .all<{ id: number; newsletter_id: string; cohort_id: string; email: string; type: string; at: string; detail: string | null }>({
        id: cur.sendEventId ?? 0,
        n: S.maxPerPoll,
      });
    const contacts = ctx.scope
      .prepare("SELECT email, first_seen_at AS at, source FROM contacts WHERE workspace_id = @ws AND first_seen_at > @at ORDER BY first_seen_at LIMIT @n")
      .all<{ email: string; at: string; source: string | null }>({ at: cur.contactsAt ?? new Date().toISOString(), n: S.maxPerPoll });
    const events: RawEvent[] = [];
    // Journey that sent the email (the last send of this template to the person before the open or the click).
    const runDepth = ctx.scope.prepare(
      "SELECT r.depth FROM api_model_sends s JOIN workflow_runs r ON r.workspace_id = s.workspace_id AND r.id = s.run_id WHERE s.workspace_id = @ws AND s.model_id = @m AND s.email = @e AND s.created_at <= @at ORDER BY s.created_at DESC LIMIT 1",
    );
    for (const e of sends) {
      const kind = INTERNAL_TYPES[e.type];
      const from = runDepth.get<{ depth: number }>({ m: e.newsletter_id, e: e.email, at: e.at });
      events.push({
        name: S.internal[kind],
        email: e.email,
        properties: { emailId: e.newsletter_id, groupId: e.cohort_id, ...(e.type === "clicked" && e.detail ? { url: e.detail.slice(0, 500) } : {}) },
        occurredAt: e.at,
        dedupKey: `internal:send:${e.id}`,
        depth: from ? from.depth + 1 : 0,
      });
    }
    for (const c of contacts)
      events.push({
        name: S.internal.contactCreated,
        email: c.email,
        properties: { source: c.source ?? null },
        occurredAt: c.at,
        dedupKey: `internal:contact:${c.email}`,
      });
    const next: InternalCursor = {
      sendEventId: sends.length ? sends[sends.length - 1].id : (cur.sendEventId ?? 0),
      contactsAt: contacts.length ? contacts[contacts.length - 1].at : (cur.contactsAt ?? new Date().toISOString()),
    };
    return { events, cursor: JSON.stringify(next), skipped: 0 };
  },
};

// ---------- State and activation ----------
export function sourceRow(ctx: Pick<Ctx, "scope">, source: string): SourceRow | undefined {
  return ctx.scope.prepare("SELECT * FROM automation_sources WHERE workspace_id = @ws AND source = @source").get<SourceRow>({ source });
}

// Connected integration for a source (Stripe or PostHog).
function connectionFor(ctx: Ctx, source: string) {
  return ctx.scope.all(T.connections, and(eq(T.connections.provider, source), eq(T.connections.kind, "source"), ne(T.connections.status, "disconnected"))!)[0];
}

// Simulator: demo, or development without an integration. Never in production.
const simulated = (ctx: Ctx, row: Pick<SourceRow, "connection_id">) => ctx.demo || (!ctx.runtime.production && !row.connection_id);

function readerFor(ctx: Ctx, row: SourceRow): EventReader {
  const over = ctx.eventReaders?.[row.source];
  if (over) return over;
  if (row.source === "internal") return internalEvents;
  if (simulated(ctx, row)) return simulatedEvents;
  return row.source === "stripe" ? stripeEvents : posthogEvents;
}

function initialCursor(ctx: Pick<Ctx, "scope" | "deps">, source: string): string {
  const now = ctx.deps.now().toISOString();
  if (source !== "internal") return now;
  const max = ctx.scope.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM send_events WHERE workspace_id = @ws").get<{ id: number }>()!.id;
  return JSON.stringify({ sendEventId: max, contactsAt: now } satisfies InternalCursor);
}

export function sourcesState(ctx: Ctx) {
  return EVENT_SOURCE_IDS.map((id) => {
    const row = sourceRow(ctx, id);
    const conn = id === "internal" ? null : connectionFor(ctx, id);
    return {
      id,
      enabled: !!row?.enabled,
      events: row ? (JSON.parse(row.events) as string[]) : [],
      activatedAt: row?.activated_at ?? null,
      lastPollAt: row?.last_poll_at ?? null,
      lastCount: row?.last_count ?? 0,
      lastError: row?.last_error ?? null,
      connected: id === "internal" || !!conn,
      simulated: id !== "internal" && (ctx.demo || (!ctx.runtime.production && !conn)),
    };
  });
}

export function setSource(ctx: Ctx, source: string, input: { enabled: boolean; events?: string[] }) {
  requirePermission(ctx.role, "manageIntegrations");
  if (!(EVENT_SOURCE_IDS as readonly string[]).includes(source)) throw new UserError(AUTOMATION_ERR.sourceUnknown, 404, "notFound");
  const conn = source === "internal" ? null : connectionFor(ctx, source);
  if (input.enabled && source !== "internal" && !conn && ctx.runtime.production && !ctx.demo)
    throw new UserError(AUTOMATION_ERR.sourceNoConnection, 409, "sourceNoConnection");
  const prev = sourceRow(ctx, source);
  let events = (input.events ?? (prev ? (JSON.parse(prev.events) as string[]) : [])).map((e) => String(e).trim()).filter(Boolean);
  if (source === "stripe") events = events.filter((e) => S.stripe[e]);
  if (source === "posthog") events = [...new Set(events.filter((e) => e.length <= AUTOMATION.events.nameChars))].slice(0, S.posthogEventsMax);
  if (source === "internal") events = [];
  const now = ctx.deps.now().toISOString();
  // Activation (or reactivation): cursor set to now, nothing from the past will be sent.
  const turningOn = input.enabled && !prev?.enabled;
  const cursor = turningOn ? initialCursor(ctx, source) : (prev?.cursor ?? null);
  ctx.scope
    .prepare(
      `INSERT INTO automation_sources (workspace_id, source, connection_id, enabled, events, cursor, activated_at, updated_at) VALUES (@ws, @source, @conn, @enabled, @events, @cursor, @act, @now)
       ON CONFLICT(workspace_id, source) DO UPDATE SET connection_id = excluded.connection_id, enabled = excluded.enabled, events = excluded.events, cursor = excluded.cursor, activated_at = excluded.activated_at, last_error = NULL, updated_at = excluded.updated_at`,
    )
    .run({
      source,
      conn: conn?.id ?? null,
      enabled: input.enabled ? 1 : 0,
      events: JSON.stringify(events),
      cursor,
      act: turningOn ? now : (prev?.activated_at ?? null),
      now,
    });
  if (turningOn !== !!prev?.enabled || input.enabled !== !!prev?.enabled) recordAudit(ctx, "automation.source", `${source} ${input.enabled ? "on" : "off"}`);
  return sourcesState(ctx);
}

export async function posthogNames(ctx: Ctx): Promise<string[]> {
  const row =
    sourceRow(ctx, "posthog") ??
    ({ workspace_id: ctx.scope.workspaceId, source: "posthog", connection_id: connectionFor(ctx, "posthog")?.id ?? null } as SourceRow);
  const conn = connectionFor(ctx, "posthog");
  const r = readerFor(ctx, { ...row, connection_id: conn?.id ?? null });
  return r.names ? r.names(ctx, conn ? configOf(ctx, conn) : null) : [];
}

// One poll of a source: events added, cursor moved forward. An error is kept (message without secrets) and the
// cursor does not move (nothing is lost, nothing is replayed).
export async function pollSource(
  ctx: Ctx,
  row: SourceRow,
): Promise<{ read: number; added: number; duplicates: number; skipped: number; error: string | null }> {
  const conn = row.source === "internal" ? null : connectionFor(ctx, row.source);
  const config = conn ? configOf(ctx, conn) : null;
  const now = ctx.deps.now().toISOString();
  try {
    const reader = readerFor(ctx, { ...row, connection_id: conn?.id ?? null });
    const res = await reader.read(ctx, row, config, JSON.parse(row.events) as string[]);
    let added = 0;
    let duplicates = 0;
    for (const e of res.events) {
      const r = ingestEvent(
        ctx,
        { name: e.name, email: e.email, properties: e.properties, occurredAt: e.occurredAt, dedupKey: e.dedupKey.replace(/^[a-z]+:/, ""), depth: e.depth },
        row.source as "stripe" | "posthog" | "internal",
      );
      if (r.duplicate) duplicates++;
      else added++;
    }
    ctx.scope
      .prepare(
        "UPDATE automation_sources SET cursor = @cursor, last_poll_at = @now, last_count = @n, last_error = NULL WHERE workspace_id = @ws AND source = @source",
      )
      .run({ cursor: res.cursor, now, n: added, source: row.source });
    return { read: res.events.length, added, duplicates, skipped: res.skipped, error: null };
  } catch (e) {
    const msg = conn ? safeError(row.source, config ?? {}, e) : (e as Error).message.slice(0, TRUNCATE.errorChars);
    ctx.scope
      .prepare("UPDATE automation_sources SET last_poll_at = @now, last_error = @msg WHERE workspace_id = @ws AND source = @source")
      .run({ now, msg, source: row.source });
    return { read: 0, added: 0, duplicates: 0, skipped: 0, error: msg };
  }
}

// Poll of all sources that are due (at most once per S.pollEveryMs; force: right now). Only for organizations
// that have the feature.
export async function pollSources(s: Services, opts: { force?: boolean; workspaceId?: string } = {}) {
  const now = s.deps.now().getTime();
  const rows = s.db.$client
    .prepare(
      `SELECT * FROM automation_sources WHERE enabled = 1 ${opts.workspaceId ? "AND workspace_id = ?" : `AND workspace_id NOT IN ${BUILDING_SHOWCASES}`}`,
    )
    .all(...(opts.workspaceId ? [opts.workspaceId] : [])) as SourceRow[];
  let added = 0;
  for (const row of rows) {
    if (!opts.force && row.last_poll_at && now - Date.parse(row.last_poll_at) < S.pollEveryMs) continue;
    const ctx = systemContext(s, row.workspace_id, "system");
    if (!ctx) continue;
    if (!(await featureEnabled(s, ctx.orgId, "automation"))) continue;
    added += (await pollSource(ctx, row)).added;
  }
  return added;
}
