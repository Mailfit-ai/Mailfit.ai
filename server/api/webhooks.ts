import crypto from "node:crypto";
import { trackWebhook } from "../analytics/events.js";
import { desc, eq, isNull } from "drizzle-orm";
import { API, TRUNCATE } from "../../shared/config.js";
import { API_ERR, API_TEXT } from "../../shared/messages.js";
import { schema } from "../db/index.js";
import { Scope, T } from "../db/scope.js";
import type { Ctx, Services } from "../context.js";
import { requirePermission } from "../accounts/service.js";
import { recordAudit } from "../accounts/audit.js";
import { decrypt, encrypt } from "../security/crypto.js";
import { assertPublicHost } from "../security/hosts.js";
import { fetchPublic } from "../security/safe-fetch.js";
import { progressOf } from "../sending/engine.js";
import { ApiError } from "./http.js";
import { DEMO_NETWORK_REFUSED, isDemoWorkspace } from "../demo/guard.js";
import { tokenId } from "../lib/ids.js";

// Outgoing webhooks (CONCEPTION.md "API et MCP").
// - Events: version ready, send finished, unsubscribe, bounce (API.webhooks.events).
// - Collected by a loop (tick) that reads the tables: an event has a deterministic identifier, it is
//   never emitted twice; nothing is added to the send path.
// - Body signed with HMAC-SHA256 ("timestamp.body") with the webhook's secret, shown once.
// - Spaced retries (API.webhooks.retryDelaysSeconds), delivery log available.
// - Never toward a private or local address, except a host allowed in development (ALLOW_PRIVATE_HOSTS).

type WebhookEvent = (typeof API.webhooks.events)[number];
type HookRow = typeof schema.apiWebhooks.$inferSelect;

function view(r: HookRow) {
  return { id: r.id, url: r.url, events: JSON.parse(r.events) as WebhookEvent[], createdAt: r.createdAt, active: !r.disabledAt };
}

// A demo workspace only accepts an address on a reserved domain (RFC 2606),
// without DNS resolution, and its deliveries are simulated (no network call).
const DEMO_HOOK_HOST = /\.example$/;

async function checkUrl(s: Pick<Services, "runtime"> & { demo?: boolean }, raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ApiError(400, "webhookUrl", API_ERR.webhookUrl);
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const allowed = s.runtime.allowPrivateHosts.includes(host);
  // https required, except a local host explicitly allowed in development.
  if (url.protocol !== "https:" && !(allowed && url.protocol === "http:")) throw new ApiError(400, "webhookUrl", API_ERR.webhookUrl);
  if (url.username || url.password || raw.length > API.webhooks.urlChars) throw new ApiError(400, "webhookUrl", API_ERR.webhookUrl);
  if (s.demo) {
    if (!DEMO_HOOK_HOST.test(host)) throw new ApiError(400, "webhookUrl", API_ERR.webhookUrl);
    return url;
  }
  try {
    await assertPublicHost(host, s.runtime.allowPrivateHosts);
  } catch {
    throw new ApiError(400, "webhookUrl", API_ERR.webhookUrl);
  }
  return url;
}

export function listWebhooks(ctx: Ctx) {
  return ctx.scope.all(T.apiWebhooks, undefined, [desc(T.apiWebhooks.createdAt)]).map(view);
}

export async function createWebhook(ctx: Ctx, input: { url: string; events: string[] }) {
  requirePermission(ctx.role, "manageIntegrations");
  const url = await checkUrl(ctx, input.url);
  const events = API.webhooks.events.filter((e) => input.events.includes(e));
  if (events.length === 0) throw new ApiError(400, "webhookEvents", `${API_ERR.webhookEvents}${API.webhooks.events.join(", ")}`);
  if (ctx.scope.all(T.apiWebhooks, isNull(T.apiWebhooks.disabledAt)).length >= API.webhooks.maxPerWorkspace)
    throw new ApiError(409, "webhookLimit", API_ERR.webhookLimit);
  const secret = `${API.webhooks.secretPrefix}${crypto.randomBytes(24).toString("base64url")}`;
  const id = tokenId("whk");
  ctx.scope.insert(T.apiWebhooks, {
    id,
    url: url.toString(),
    events: JSON.stringify(events),
    secretEnc: encrypt(secret, ctx.masterKey),
    createdBy: ctx.userId,
    createdAt: ctx.deps.now().toISOString(),
    disabledAt: null,
  });
  recordAudit(ctx, "api.webhook.create", url.host);
  // The secret appears only here.
  return { ...view(ctx.scope.one(T.apiWebhooks, eq(T.apiWebhooks.id, id))!), secret };
}

function hookRow(ctx: Ctx, id: string): HookRow {
  const row = ctx.scope.one(T.apiWebhooks, eq(T.apiWebhooks.id, String(id)));
  if (!row) throw new ApiError(404, "notFound", API_ERR.notFound);
  return row;
}

export function deleteWebhook(ctx: Ctx, id: string) {
  requirePermission(ctx.role, "manageIntegrations");
  const row = hookRow(ctx, id);
  ctx.scope.transaction(() => {
    ctx.scope.delete(T.apiDeliveries, eq(T.apiDeliveries.webhookId, row.id));
    ctx.scope.delete(T.apiWebhooks, eq(T.apiWebhooks.id, row.id));
  });
  recordAudit(ctx, "api.webhook.delete", new URL(row.url).host);
  return { deleted: true, id: row.id };
}

// Delivery log of a webhook (the most recent ones).
export function webhookDeliveries(ctx: Ctx, id: string) {
  const row = hookRow(ctx, id);
  return ctx.scope
    .all(T.apiDeliveries, eq(T.apiDeliveries.webhookId, row.id), [desc(T.apiDeliveries.createdAt)])
    .slice(0, API.webhooks.logSize)
    .map((d) => ({
      id: d.id,
      eventId: d.eventId,
      type: d.type,
      status: d.status,
      attempts: d.attempts,
      lastStatus: d.lastStatus,
      lastError: d.lastError,
      nextAt: d.nextAt,
      createdAt: d.createdAt,
      deliveredAt: d.deliveredAt,
    }));
}

// ---------- Signature ----------

function signPayload(secret: string, timestamp: number, body: string): string {
  return `t=${timestamp},v1=${crypto.createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

// Client-side verification (documented, and used by the tests).
export function verifySignature(secret: string, header: string, body: string, nowSeconds: number, toleranceSeconds = 300): boolean {
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=") as [string, string]));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || Math.abs(nowSeconds - t) > toleranceSeconds || !parts.v1) return false;
  const expected = signPayload(secret, t, body).split("v1=")[1];
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(parts.v1, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------- Event collection ----------

interface Found {
  id: string;
  type: WebhookEvent;
  at: string;
  data: Record<string, unknown>;
}

function found(scope: Scope, since: string): Found[] {
  const out: Found[] = [];
  for (const v of scope
    .prepare("SELECT id, newsletter_id AS nl, cohort_id AS c, content, updated_at AS at FROM versions WHERE workspace_id = @ws AND updated_at >= @since")
    .all<{ id: string; nl: string; c: string; content: string; at: string }>({ since })) {
    let subject = "";
    try {
      subject = String((JSON.parse(v.content) as { subject?: string }).subject ?? "");
    } catch {
      subject = "";
    }
    out.push({ id: `version.ready:${v.id}:${v.at}`, type: "version.ready", at: v.at, data: { newsletterId: v.nl, cohortId: v.c, versionId: v.id, subject } });
  }
  for (const n of scope
    .prepare(
      "SELECT id, name, sent_at AS at, updated_at AS up FROM newsletters WHERE workspace_id = @ws AND status = 'done' AND COALESCE(sent_at, updated_at) >= @since",
    )
    .all<{ id: string; name: string; at: string | null; up: string }>({ since })) {
    const p = progressOf(scope, n.id);
    out.push({ id: `send.finished:${n.id}`, type: "send.finished", at: n.up, data: { newsletterId: n.id, name: n.name, progress: p } });
  }
  for (const e of scope
    .prepare(
      "SELECT id, kind, value, created_at AS at FROM exclusions WHERE workspace_id = @ws AND kind IN ('unsubscribed', 'bounced') AND created_at >= @since",
    )
    .all<{ id: string; kind: string; value: string; at: string }>({ since })) {
    const type: WebhookEvent = e.kind === "bounced" ? "contact.bounced" : "contact.unsubscribed";
    out.push({ id: `${type}:${e.id}`, type, at: e.at, data: { email: e.value, at: e.at } });
  }
  return out;
}

// Collects the events of workspaces that have an active webhook and prepares one delivery per subscribed webhook.
function collectEvents(s: Services, now = s.deps.now()): number {
  const hooks = s.db.select().from(schema.apiWebhooks).where(isNull(schema.apiWebhooks.disabledAt)).all();
  const byWs = new Map<string, HookRow[]>();
  for (const h of hooks) byWs.set(h.workspaceId, [...(byWs.get(h.workspaceId) ?? []), h]);
  let created = 0;
  for (const [ws, list] of byWs) {
    const scope = new Scope(s.db, ws);
    const since = list.map((h) => h.createdAt).sort()[0];
    for (const ev of found(scope, since)) {
      scope.transaction(() => {
        const fresh = scope.insert(
          T.apiEvents,
          { id: ev.id, type: ev.type, payload: JSON.stringify(ev.data), createdAt: now.toISOString() },
          { ignoreConflict: true },
        );
        if (!fresh) return;
        for (const h of list) {
          if (!(JSON.parse(h.events) as string[]).includes(ev.type) || ev.at < h.createdAt) continue;
          created += scope.insert(
            T.apiDeliveries,
            {
              id: tokenId("dlv"),
              webhookId: h.id,
              eventId: ev.id,
              type: ev.type,
              status: "pending",
              attempts: 0,
              nextAt: now.toISOString(),
              lastStatus: null,
              lastError: null,
              createdAt: now.toISOString(),
              deliveredAt: null,
            },
            { ignoreConflict: true },
          );
        }
      });
    }
  }
  return created;
}

// ---------- Delivery ----------

async function post(s: Services, hook: HookRow, eventId: string, type: string, data: unknown, deliveryId: string, now: Date, demo = false) {
  // Simulated response, never a call. One delivery in four fails a first time
  // (503), so that the log shows a retry.
  if (demo) {
    if (!DEMO_HOOK_HOST.test(new URL(hook.url).hostname)) throw new Error(DEMO_NETWORK_REFUSED);
    const first =
      (s.db.$client.prepare("SELECT attempts FROM api_deliveries WHERE id = ?").get(deliveryId) as { attempts: number } | undefined)?.attempts === 0;
    return first && crypto.createHash("sha1").update(deliveryId).digest()[0] % 4 === 0 ? 503 : 200;
  }
  const body = JSON.stringify({ id: eventId, type, createdAt: now.toISOString(), data });
  const ts = Math.floor(now.getTime() / 1000);
  const url = await checkUrl(s, hook.url);
  // No redirect followed; connection to the IP address checked at that very moment (no DNS rebinding).
  const res = await fetchPublic(s.deps.fetch, url.toString(), {
    method: "POST",
    maxRedirects: 0,
    timeoutMs: API.webhooks.timeoutMs,
    allow: s.runtime.allowPrivateHosts,
    headers: {
      "content-type": "application/json",
      "user-agent": "Mailfit-Webhooks/1",
      [API.webhooks.signatureHeader]: signPayload(decrypt(hook.secretEnc, s.masterKey), ts, body),
      [API.webhooks.eventHeader]: type,
      [API.webhooks.deliveryHeader]: deliveryId,
    },
    body,
  });
  return res.status;
}

function demoWorkspace(s: Services, workspaceId: string): boolean {
  return isDemoWorkspace(s.db, workspaceId);
}

async function deliverDue(s: Services, now = s.deps.now()): Promise<{ delivered: number; failed: number }> {
  const due = s.db.$client
    .prepare("SELECT * FROM api_deliveries WHERE status = 'pending' AND next_at <= ? ORDER BY next_at LIMIT ?")
    .all(now.toISOString(), API.webhooks.batchSize) as {
    id: string;
    workspace_id: string;
    webhook_id: string;
    event_id: string;
    type: string;
    attempts: number;
  }[];
  let delivered = 0;
  let failed = 0;
  for (const d of due) {
    const scope = new Scope(s.db, d.workspace_id);
    const hook = scope.one(T.apiWebhooks, eq(T.apiWebhooks.id, d.webhook_id));
    const ev = scope.one(T.apiEvents, eq(T.apiEvents.id, d.event_id));
    if (!hook || !ev || hook.disabledAt) {
      scope.update(T.apiDeliveries, { status: "cancelled", nextAt: null }, eq(T.apiDeliveries.id, d.id));
      continue;
    }
    let status: number | null = null;
    let error: string | null = null;
    try {
      status = await post(s, hook, ev.id, ev.type, JSON.parse(ev.payload), d.id, now, demoWorkspace(s, d.workspace_id));
    } catch (e) {
      error = String((e as Error).message || e).slice(0, TRUNCATE.shortErrorChars);
    }
    const attempts = d.attempts + 1;
    trackWebhook(s.db, d.workspace_id, d.type, status, status !== null && status >= 200 && status < 300, attempts);
    if (status !== null && status >= 200 && status < 300) {
      scope.update(
        T.apiDeliveries,
        { status: "delivered", attempts, lastStatus: status, lastError: null, nextAt: null, deliveredAt: now.toISOString() },
        eq(T.apiDeliveries.id, d.id),
      );
      delivered++;
      continue;
    }
    const delay = API.webhooks.retryDelaysSeconds[attempts - 1];
    scope.update(
      T.apiDeliveries,
      {
        status: delay === undefined ? "failed" : "pending",
        attempts,
        lastStatus: status,
        lastError: error ?? (status !== null ? `HTTP ${status}` : null),
        nextAt: delay === undefined ? null : new Date(now.getTime() + delay * 1000).toISOString(),
      },
      eq(T.apiDeliveries.id, d.id),
    );
    failed++;
  }
  return { delivered, failed };
}

// Sends a test event right away to a webhook (to check the address and the signature).
export async function testWebhook(ctx: Ctx, id: string) {
  const hook = hookRow(ctx, id);
  const deliveryId = tokenId("dlv");
  try {
    const status = await post(
      ctx,
      hook,
      `${API.webhooks.testEvent}:${deliveryId}`,
      API.webhooks.testEvent,
      { note: API_TEXT.testEventNote },
      deliveryId,
      ctx.deps.now(),
    );
    return { delivered: status >= 200 && status < 300, status };
  } catch (e) {
    return { delivered: false, status: null, error: String((e as Error).message).slice(0, TRUNCATE.shortErrorChars) };
  }
}

export async function webhookTick(s: Services) {
  collectEvents(s);
  return deliverDue(s);
}

// Loop of outgoing webhooks (server only; the tests call webhookTick directly).
export function startApiWebhooks(s: Services) {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    webhookTick(s)
      .catch((e) => console.error("Webhooks sortants :", (e as Error).message))
      .finally(() => {
        running = false;
      });
  }, API.webhooks.tickMs);
  timer.unref();
  return () => clearInterval(timer);
}
