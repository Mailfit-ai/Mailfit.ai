// Product audience analytics (PostHog), server side: the ONLY module that talks to PostHog.
// Without a key (development, tests, e2e), nothing is created: each function does nothing and no request goes out.
// A PostHog outage breaks and slows nothing: batched sends in the background, bounded timeouts, bounded
// queue, and no exception leaves this module.
// Limits (shared/config/analytics.ts, ANALYTICS): never a secret, never a client's contact.
import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import { PostHog } from "posthog-node";
import { ANALYTICS, TRUNCATE } from "../../shared/config.js";
import { allowedProps, redactDeep, redactText, redactUrl, type EventProps, type ProductEvent } from "../../shared/analytics.js";
import type { Db } from "../db/index.js";
import { currentLocale } from "../i18n.js";

export type Channel = "interface" | "api" | "mcp" | "system";

export interface Who {
  userId?: string | null;
  orgId?: string | null;
  workspaceId?: string | null;
}

// What the current request knows about itself (filled in as the request goes: session, organization, workspace).
export interface RequestFacts extends Who {
  requestId: string;
  // Trace identifier shared by the AI calls of the same request.
  traceId: string;
  channel: Channel;
  // Newsletter targeted by the request (chat thread, versions): session of the AI calls.
  newsletterId?: string | null;
  keyId?: string | null;
  locale?: string | null;
  // Plan of the organization, read by the rate control of the API and the MCP.
  plan?: string | null;
}

export interface AnalyticsOptions {
  key: string;
  host: string;
  environment: string;
  db?: Db;
  release?: string;
  // Tests: transport replaced (nothing leaves the machine) and immediate send.
  fetch?: (url: string, options: any) => Promise<any>;
  flushAt?: number;
  flushIntervalMs?: number;
}

const requests = new AsyncLocalStorage<RequestFacts>();
let client: PostHog | null = null;
// Separate client for the MCP server (posthog.com/docs/mcp-analytics: instrument() marks everything its
// client sends as MCP traffic).
let mcp: PostHog | null = null;
let options: AnalyticsOptions | null = null;
// PostHog errors (network, full queue): counted, never raised.
let failures = 0;

export function analyticsEnabled(): boolean {
  return client !== null;
}

export function analyticsFailures(): number {
  return failures;
}

export function analyticsOptions(): AnalyticsOptions | null {
  return options;
}

export function mcpAnalyticsClient(): PostHog | null {
  return mcp;
}

// Everything that goes out is masked here first (events, persons, groups, errors, AI).
function beforeSend(event: any) {
  try {
    if (!event) return event;
    const keep = event.event === "$identify" || event.event === "$set" ? ["$set.email", "$set_once.email"] : [];
    const isError = event.event === "$exception";
    event.properties = redactDeep(event.properties ?? {}, { keep, longTokens: isError });
    if (event.properties.$current_url) event.properties.$current_url = redactUrl(String(event.properties.$current_url), ANALYTICS.readerPaths);
    event.properties.environment ??= options?.environment;
    return event;
  } catch {
    return null;
  }
}

function beforeSendLog(record: any) {
  try {
    record.body = redactText(String(record.body ?? ""), { longTokens: true }).slice(0, ANALYTICS.logs.maxBodyChars);
    record.attributes = redactDeep(record.attributes ?? {}, { longTokens: true });
    return record;
  } catch {
    return null;
  }
}

function baseOptions(o: AnalyticsOptions) {
  return {
    host: o.host,
    flushAt: o.flushAt ?? ANALYTICS.flushAt,
    flushInterval: o.flushIntervalMs ?? ANALYTICS.flushIntervalMs,
    requestTimeout: ANALYTICS.requestTimeoutMs,
    maxQueueSize: ANALYTICS.maxQueueSize,
    captureMaxRetries: ANALYTICS.retries,
    fetchRetryCount: ANALYTICS.retries,
    enableLocalEvaluation: false,
    ...(o.fetch ? { fetch: o.fetch } : {}),
    beforeSend,
  };
}

export function startAnalytics(o: AnalyticsOptions): boolean {
  if (client || !ANALYTICS.keyPattern.test(o.key)) return false;
  try {
    options = o;
    mcp = new PostHog(o.key, baseOptions(o) as any);
    mcp.on("error", () => {
      failures++;
    });
    client = new PostHog(o.key, {
      host: o.host,
      flushAt: o.flushAt ?? ANALYTICS.flushAt,
      flushInterval: o.flushIntervalMs ?? ANALYTICS.flushIntervalMs,
      requestTimeout: ANALYTICS.requestTimeoutMs,
      captureAiRequestTimeoutMs: ANALYTICS.requestTimeoutMs * 3,
      maxQueueSize: ANALYTICS.maxQueueSize,
      captureMaxRetries: ANALYTICS.retries,
      fetchRetryCount: ANALYTICS.retries,
      // Uncaught process errors: sent to error tracking (masked by beforeSend).
      enableExceptionAutocapture: true,
      // No flags evaluated server side (no personal key): no background call.
      enableLocalEvaluation: false,
      ...(o.fetch ? { fetch: o.fetch } : {}),
      beforeSend,
      logs: {
        serviceName: ANALYTICS.serviceName,
        environment: o.environment,
        ...(o.release ? { serviceVersion: o.release } : {}),
        rateCap: { maxLogs: ANALYTICS.logs.maxPer10s, windowMs: 10_000 },
        beforeSend: beforeSendLog,
        ...(o.flushIntervalMs ? { flushIntervalMs: o.flushIntervalMs } : {}),
      },
    } as any);
    client.on("error", () => {
      failures++;
    });
    return true;
  } catch {
    client = null;
    mcp = null;
    options = null;
    return false;
  }
}

// Service shutdown: the queue is flushed, at most ANALYTICS.shutdownMs.
export async function stopAnalytics(): Promise<void> {
  const all = [client, mcp].filter((c): c is PostHog => !!c);
  client = null;
  mcp = null;
  options = null;
  await Promise.all(
    all.map((c) =>
      c.shutdown(ANALYTICS.shutdownMs).catch(() => {
        failures++;
      }),
    ),
  );
}

// Tests: sends right away what is waiting.
export async function flushAnalytics(): Promise<void> {
  try {
    await Promise.all([client?.flush(), mcp?.flush()]);
  } catch {
    failures++;
  }
}

// Feature flag evaluated by PostHog (server/accounts/features.ts). Without a client: null (off). No exception.
export async function evaluateFlag(
  flag: string,
  distinctId: string,
  personProperties: Record<string, string>,
  groups: Record<string, string>,
): Promise<boolean | null> {
  if (!client) return null;
  try {
    const v = await client.isFeatureEnabled(flag, distinctId, { personProperties, groups, sendFeatureFlagEvents: false } as any);
    return v === true ? true : v === false ? false : null;
  } catch {
    failures++;
    return null;
  }
}

// ---------- Current request ----------

export function runWithRequest<T>(facts: Omit<RequestFacts, "traceId"> & { traceId?: string }, fn: () => T): T {
  return requests.run({ traceId: crypto.randomUUID(), ...facts }, fn);
}

export function currentRequest(): RequestFacts | undefined {
  return requests.getStore();
}

// The session and the workspace of the request are known: they go with its events, its logs and its AI
// calls. The person and their groups are re-read at most once per hour (ANALYTICS.profileRefreshMs).
export function noteIdentity(who: Who): void {
  const facts = requests.getStore();
  if (facts) for (const [k, v] of Object.entries(who)) if (v) (facts as any)[k] = v;
  if (client) refreshProfiles(who);
}

// ---------- Persons and groups ----------

const refreshed = new Map<string, number>();
function due(key: string): boolean {
  const now = Date.now();
  const last = refreshed.get(key) ?? 0;
  if (now - last < ANALYTICS.profileRefreshMs) return false;
  if (refreshed.size > 50_000) refreshed.clear();
  refreshed.set(key, now);
  return true;
}

function refreshProfiles(who: Who, force = false) {
  const db = options?.db;
  if (!db) return;
  const run = () => {
    try {
      if (who.userId && (force || due(`u:${who.userId}`))) identifyUser(db, who.userId);
      if (who.orgId && (force || due(`o:${who.orgId}`))) identifyOrganization(db, who.orgId);
      if (who.workspaceId && (force || due(`w:${who.workspaceId}`))) identifyWorkspace(db, who.workspaceId);
    } catch {
      failures++;
    }
  };
  setImmediate(run);
}

// Person, organization or workspace changed (plan, members, integrations): re-read right away.
export function refreshNow(who: Who): void {
  if (client) refreshProfiles(who, true);
}

function q<T>(db: Db, sql: string, ...args: unknown[]): T | undefined {
  return db.$client.prepare(sql).get(...args) as T | undefined;
}

function personProfile(db: Db, userId: string) {
  const u = q<{ id: string; email: string; name: string; createdAt: string | number; emailVerified: number }>(
    db,
    'SELECT id, email, name, createdAt, emailVerified FROM "user" WHERE id = ?',
    userId,
  );
  if (!u) return null;
  const prefs = q<{ locale: string | null; lastOrgId: string | null }>(db, "SELECT locale, last_org_id AS lastOrgId FROM user_prefs WHERE user_id = ?", userId);
  const orgs = db.$client
    .prepare(
      'SELECT m.organizationId AS orgId, m.role, p.plan FROM "member" m LEFT JOIN org_profiles p ON p.org_id = m.organizationId WHERE m.userId = ? ORDER BY m.createdAt',
    )
    .all(userId) as { orgId: string; role: string; plan: string | null }[];
  const main = orgs.find((o) => o.orgId === prefs?.lastOrgId) ?? orgs[0];
  const created = new Date(typeof u.createdAt === "number" ? u.createdAt : String(u.createdAt));
  return {
    email: u.email,
    name: u.name,
    locale: prefs?.locale ?? null,
    signed_up_at: Number.isNaN(created.getTime()) ? null : created.toISOString(),
    email_verified: !!u.emailVerified,
    plan: main?.plan ?? null,
    role: main?.role ?? null,
    organizations: orgs.length,
  };
}

export function identifyUser(db: Db, userId: string, setOnce: Record<string, string> = {}) {
  if (!client) return;
  try {
    const p = personProfile(db, userId);
    if (!p) return;
    client.identify({ distinctId: userId, properties: { $set: p, $set_once: { signed_up_at: p.signed_up_at, ...setOnce } } });
  } catch {
    failures++;
  }
}

function organizationProfile(db: Db, orgId: string) {
  const o = q<{ name: string; createdAt: string | number }>(db, 'SELECT name, createdAt FROM "organization" WHERE id = ?', orgId);
  if (!o) return null;
  const p = q<{ type: string; plan: string }>(db, "SELECT type, plan FROM org_profiles WHERE org_id = ?", orgId);
  const members = q<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM "member" WHERE organizationId = ?', orgId)?.n ?? 0;
  const workspaces = q<{ n: number }>(db, "SELECT COUNT(*) AS n FROM workspaces WHERE org_id = ?", orgId)?.n ?? 0;
  const demo = !!q<{ n: number }>(db, "SELECT 1 AS n FROM demo_orgs WHERE org_id = ?", orgId);
  return { name: o.name, plan: p?.plan ?? null, agency: p?.type === "agency", org_type: p?.type ?? null, members, workspaces, demo };
}

function identifyOrganization(db: Db, orgId: string) {
  if (!client) return;
  try {
    const p = organizationProfile(db, orgId);
    if (p) client.groupIdentify({ groupType: ANALYTICS.groups.organization, groupKey: orgId, properties: p });
  } catch {
    failures++;
  }
}

function workspaceProfile(db: Db, workspaceId: string) {
  const w = q<{ name: string; orgId: string; language: string | null; showBadge: number }>(
    db,
    "SELECT name, org_id AS orgId, language, show_badge AS showBadge FROM workspaces WHERE id = ?",
    workspaceId,
  );
  if (!w) return null;
  const rows = db.$client.prepare("SELECT kind, provider, status FROM connections WHERE workspace_id = ? AND status != 'disconnected'").all(workspaceId) as {
    kind: string;
    provider: string;
    status: string;
  }[];
  return {
    name: w.name,
    organization: w.orgId,
    language: w.language,
    badge: !!w.showBadge,
    sending_provider: rows.find((r) => r.kind === "platform")?.provider ?? null,
    sources: rows.filter((r) => r.kind === "source").map((r) => r.provider),
  };
}

function identifyWorkspace(db: Db, workspaceId: string) {
  if (!client) return;
  try {
    const p = workspaceProfile(db, workspaceId);
    if (p) client.groupIdentify({ groupType: ANALYTICS.groups.workspace, groupKey: workspaceId, properties: p });
  } catch {
    failures++;
  }
}

// Organization of a workspace and person to attach an event to when there is no session (scheduled tasks, Stripe):
// the author if known, else the owner of the organization.
export function whoForWorkspace(db: Db, workspaceId: string, userId?: string | null): Who {
  try {
    const w = q<{ orgId: string }>(db, "SELECT org_id AS orgId FROM workspaces WHERE id = ?", workspaceId);
    if (!w) return { workspaceId };
    return { workspaceId, orgId: w.orgId, userId: userId || ownerOf(db, w.orgId) };
  } catch {
    return { workspaceId };
  }
}

function ownerOf(db: Db, orgId: string): string | null {
  const rows = db.$client.prepare('SELECT userId, role FROM "member" WHERE organizationId = ? ORDER BY createdAt').all(orgId) as {
    userId: string;
    role: string;
  }[];
  return (rows.find((r) => r.role.split(",").includes("owner")) ?? rows[0])?.userId ?? null;
}

// ---------- Events ----------

function contextOf(who?: Who): { distinctId: string; groups: Record<string, string>; facts?: RequestFacts } {
  const facts = requests.getStore();
  const userId = who?.userId ?? facts?.userId ?? null;
  const orgId = who?.orgId ?? facts?.orgId ?? null;
  const workspaceId = who?.workspaceId ?? facts?.workspaceId ?? null;
  const groups: Record<string, string> = {};
  if (orgId) groups[ANALYTICS.groups.organization] = orgId;
  if (workspaceId) groups[ANALYTICS.groups.workspace] = workspaceId;
  // Without a person: the organization (never a client's contact, which is never an identifier here).
  const distinctId = userId ?? (orgId ? `organization:${orgId}` : workspaceId ? `workspace:${workspaceId}` : "mailfit-server");
  return { distinctId, groups, facts };
}

function locale(): string | null {
  try {
    return currentLocale();
  } catch {
    return null;
  }
}

// Product event: only the properties declared in shared/analytics.ts.
export function track<E extends ProductEvent>(event: E, props?: EventProps<E>, who?: Who & { channel?: Channel; locale?: string | null }): void {
  if (!client) return;
  try {
    const { distinctId, groups, facts } = contextOf(who);
    client.capture({
      distinctId,
      event,
      groups,
      properties: {
        ...allowedProps(event, props),
        locale: who?.locale ?? facts?.locale ?? locale(),
        channel: who?.channel ?? facts?.channel ?? "system",
        environment: options?.environment,
        ...(facts?.requestId ? { request_id: facts.requestId } : {}),
        ...(distinctId === (who?.userId ?? facts?.userId) ? {} : { $process_person_profile: false }),
      },
    });
  } catch {
    failures++;
  }
}

// Test event (proof of receipt, scripts/analytics-check.ts): never called by the product.
export function captureRaw(event: string, distinctId: string, properties: Record<string, unknown>, groups: Record<string, string> = {}) {
  if (!client) return;
  try {
    client.capture({ distinctId, event, properties: { environment: options?.environment, ...properties }, groups });
  } catch {
    failures++;
  }
}

// Server error: error tracking, with the stack (message masked by beforeSend).
export function captureError(err: unknown, props: Record<string, unknown> = {}, who?: Who): void {
  if (!client) return;
  try {
    const { distinctId, groups, facts } = contextOf(who);
    client.captureException(err, {
      distinctId,
      properties: {
        ...props,
        channel: facts?.channel ?? "system",
        environment: options?.environment,
        ...(facts?.requestId ? { request_id: facts.requestId } : {}),
        $groups: groups,
      },
    });
  } catch {
    failures++;
  }
}

// AI call ("LLM analytics"): dedicated PostHog endpoint.
export function captureAi(event: "$ai_generation" | "$ai_trace" | "$ai_span", properties: Record<string, unknown>, who?: Who): void {
  if (!client) return;
  try {
    const { distinctId, groups, facts } = contextOf(who);
    client.captureAi({
      distinctId,
      event,
      groups,
      properties: { ...properties, channel: facts?.channel ?? "system", environment: options?.environment, $groups: groups },
    });
  } catch {
    failures++;
  }
}

// ---------- Logs ----------

const LEVELS: Record<number, "trace" | "debug" | "info" | "warn" | "error" | "fatal"> = {
  10: "trace",
  20: "debug",
  30: "info",
  40: "warn",
  50: "error",
  60: "fatal",
};

// pino JSON line (Fastify): copied to PostHog Logs with the level, the route, the request, the organization.
// The IP address is never copied (it may be a reader's on an unsubscribe page).
export function forwardLogLine(line: string): void {
  if (!client) return;
  try {
    const rec = JSON.parse(line) as Record<string, any>;
    const level = Number(rec.level) || 30;
    if (level < ANALYTICS.logs.minLevel) return;
    const facts = requests.getStore();
    const attributes: Record<string, string | number | boolean> = {};
    const put = (k: string, v: unknown) => {
      if (v !== undefined && v !== null && v !== "") attributes[k] = typeof v === "number" || typeof v === "boolean" ? v : String(v);
    };
    put("request_id", rec.reqId ?? facts?.requestId);
    put("method", rec.req?.method);
    if (rec.req?.url) put("url", redactUrl(String(rec.req.url), ANALYTICS.readerPaths));
    put("status", rec.res?.statusCode);
    put("duration_ms", typeof rec.responseTime === "number" ? Math.round(rec.responseTime) : undefined);
    put("ref", rec.ref);
    put("outcome", rec.outcome);
    put("channel", facts?.channel);
    put("organization", facts?.orgId);
    put("workspace", facts?.workspaceId);
    if (facts?.userId) {
      put("user_id", facts.userId);
      put("posthogDistinctId", facts.userId);
    }
    if (rec.err) {
      put("error_type", rec.err.type);
      put("error_message", rec.err.message);
      put("error_stack", String(rec.err.stack ?? "").slice(0, TRUNCATE.stackChars));
    }
    put("environment", options?.environment);
    client.captureLog({ body: String(rec.msg ?? ""), level: LEVELS[level] ?? "info", attributes });
  } catch {
    failures++;
  }
}

// Fastify log stream: standard output (journald) stays as is, a copy goes to PostHog.
export function logStream(out: { write(s: string): unknown } = process.stdout) {
  return {
    write(line: string) {
      out.write(line);
      if (client) forwardLogLine(line);
    },
  };
}
