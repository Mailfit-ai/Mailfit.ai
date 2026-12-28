// Product events emitted outside a route: send (pause, end), sync, versions, billing, outgoing webhooks.
// Each function is a single call from the business code; nothing goes out without PostHog, and nothing
// can make the action fail (deferred read, no exception).
import type { Ctx } from "../context.js";
import type { Db } from "../db/index.js";
import { analyticsEnabled, refreshNow, track, whoForWorkspace, type Who } from "./index.js";
import { captureConnectorException, errorProps, toolProps, type Family } from "./connectors.js";

function later(fn: () => void) {
  if (!analyticsEnabled()) return;
  setImmediate(() => {
    try {
      fn();
    } catch {
      // never an exception toward the action
    }
  });
}

const whoOf = (ctx: Ctx): Who => ({ userId: ctx.userId, orgId: ctx.orgId, workspaceId: ctx.workspace.id });

// Newsletter status changed (server/sending/engine.ts): pause (with its reason), end, to be checked.
export function trackNewsletterStatus(db: Db, workspaceId: string, newsletterId: string, status: string, pauseReason?: string | null) {
  if (status !== "paused" && status !== "done" && status !== "attention") return;
  later(() => {
    const nl = db.$client
      .prepare("SELECT COALESCE(launched_by, created_by) AS author, platform_connection_id AS connectionId FROM newsletters WHERE id = ? AND workspace_id = ?")
      .get(newsletterId, workspaceId) as { author: string | null; connectionId: string | null } | undefined;
    if (!nl) return;
    const who = { ...whoForWorkspace(db, workspaceId, nl.author), channel: "system" as const };
    if (status === "paused") {
      const reason = String(pauseReason ?? "").split("|")[0] || null;
      track("send_paused", { reason, by: reason === "manual" ? "user" : "system" }, who);
      return;
    }
    const counts = db.$client
      .prepare(
        "SELECT COUNT(*) AS total, SUM(CASE WHEN status IN ('sent', 'delegated') THEN 1 ELSE 0 END) AS sent, COUNT(DISTINCT version_id) AS versions FROM sends WHERE workspace_id = ? AND newsletter_id = ?",
      )
      .get(workspaceId, newsletterId) as { total: number; sent: number | null; versions: number };
    const provider = nl.connectionId
      ? ((db.$client.prepare("SELECT provider FROM connections WHERE id = ?").get(nl.connectionId) as { provider: string } | undefined)?.provider ?? null)
      : null;
    track("send_completed", { status, recipients: counts.total, sent: counts.sent ?? 0, provider, versions: counts.versions }, who);
  });
}

// End of a sync (server/connections/service.ts, recordSync): reading the contacts at the tool
// (trigger "connect" = first read). Common connector properties (CONNECTOR_PROPS): family, step,
// tool never tried, HTTP code, error class, masked and truncated message (never the raw message).
export function trackSync(
  ctx: Ctx,
  connectionId: string,
  e: { trigger: string; startedAt: string; ok: boolean; records: number; truncated: boolean; reason?: string | null },
  error?: unknown,
) {
  const who = whoOf(ctx);
  later(() => {
    const row = ctx.db.$client.prepare("SELECT provider, kind FROM connections WHERE id = ?").get(connectionId) as
      { provider: string; kind: string } | undefined;
    const started = Date.parse(e.startedAt);
    const family = (row?.kind === "source" ? "source" : "platform") as Family;
    const step = e.trigger === "connect" ? "first_read" : "sync";
    track(
      "sync_completed",
      {
        ...(row ? toolProps(row.provider, family) : {}),
        provider: row?.provider ?? null,
        kind: row?.kind ?? null,
        step,
        ok: e.ok,
        records: e.records,
        count: e.records,
        trigger: e.trigger,
        duration_ms: Number.isFinite(started) ? Date.now() - started : null,
        reason: e.reason ?? null,
        truncated: e.truncated,
        ...(e.ok ? {} : errorProps(error)),
      },
      { ...who, channel: e.trigger === "manual" ? undefined : "system" },
    );
    if (!e.ok && row) captureConnectorException(error, row.provider, family, step, who);
    refreshNow({ workspaceId: who.workspaceId });
  });
}

// Versions written or rewritten by the AI (server/newsletters/service.ts).
export function trackVersions(ctx: Ctx, kind: "generate" | "rewrite", count: number, failed: number, startedAt: number, instructionKind?: string) {
  const who = whoOf(ctx);
  const ms = Date.now() - startedAt;
  if (kind === "generate") track("versions_generated", { count, failed, duration_ms: ms, author: "mailfit" }, who);
  else track("rewrite_requested", { kind: instructionKind ?? "instruction", count, duration_ms: ms }, who);
}

// Action of the newsletter assistant (server/newsletters/chat.ts): brief validated, groups proposed.
export function trackChatAction(ctx: Ctx, tool: string, ok: boolean, card?: Record<string, unknown> | null) {
  if (!ok || !analyticsEnabled()) return;
  const who = whoOf(ctx);
  if (tool === "set_brief") track("brief_validated", {}, who);
  else if (tool === "propose_cohorts" || tool === "reuse_cohorts")
    track(
      "groups_proposed",
      { groups: typeof card?.count === "number" ? card.count : null, questions: typeof card?.questions === "number" ? card.questions : null },
      who,
    );
}

// Plan changed (Stripe webhook or setting): DEFAULT_PLAN = cancellation.
export function trackPlan(db: Db, orgId: string, from: string | null, to: string, why: string, defaultPlan: string) {
  later(() => {
    const owner = db.$client.prepare('SELECT userId, role FROM "member" WHERE organizationId = ? ORDER BY createdAt').all(orgId) as {
      userId: string;
      role: string;
    }[];
    const userId = (owner.find((r) => r.role.split(",").includes("owner")) ?? owner[0])?.userId ?? null;
    const who = { userId, orgId, channel: "system" as const };
    if (from === to) return;
    if (to === defaultPlan && from) track("subscription_canceled", { from, why }, who);
    else track("plan_changed", { from, to, why }, who);
    refreshNow({ userId: userId ?? undefined, orgId });
  });
}

// Stripe invoice paid or failed (amount in units, currency).
export function trackPayment(db: Db, orgId: string, ok: boolean, amountCents: number | null, currency: string | null) {
  later(() => {
    const owner = db.$client.prepare('SELECT userId, role FROM "member" WHERE organizationId = ? ORDER BY createdAt').all(orgId) as {
      userId: string;
      role: string;
    }[];
    const userId = (owner.find((r) => r.role.split(",").includes("owner")) ?? owner[0])?.userId ?? null;
    const props = { amount: amountCents === null ? null : amountCents / 100, currency: currency ? currency.toUpperCase() : null };
    track(ok ? "payment_succeeded" : "payment_failed", props, { userId, orgId, channel: "system" });
  });
}

// Delivery of an outgoing webhook of the public API (HTTP status of the recipient, never its address).
export function trackWebhook(db: Db, workspaceId: string, type: string, status: number | null, ok: boolean, attempt: number) {
  later(() => track("webhook_delivered", { type: type.slice(0, 60), status, ok, attempt }, { ...whoForWorkspace(db, workspaceId), channel: "system" }));
}

// Direct send: one pass of the engine (server/sending/engine.ts, runSend), aggregated. Never an address: numbers, the
// error classes of failed or uncertain rows, the last HTTP code, the last masked and truncated message.
export interface WaveTally {
  started: number;
  sent: number;
  failed: number;
  uncertain: number;
  skipped: number;
  retried: number;
  classes: Set<string>;
  paused: string | null;
  http: number | null;
  lastError: unknown;
  // First unexpected exception of the pass (not a classified error): only one goes out as $exception.
  unexpected: unknown;
}

export function trackSendWave(t: { provider: string; userId?: string | null; orgId?: string | null; workspaceId: string }, w: WaveTally) {
  if (!analyticsEnabled()) return;
  const who: Who = { userId: t.userId ?? null, orgId: t.orgId ?? null, workspaceId: t.workspaceId };
  const bad = w.failed + w.uncertain > 0 || !!w.paused;
  const err = bad && w.lastError ? errorProps(w.lastError) : {};
  track(
    "send_wave",
    {
      ...toolProps(t.provider, "platform"),
      step: "send",
      ok: !bad,
      count: w.sent + w.failed + w.uncertain,
      duration_ms: Date.now() - w.started,
      sent: w.sent,
      failed: w.failed,
      uncertain: w.uncertain,
      skipped: w.skipped,
      retried: w.retried,
      failed_classes: [...w.classes].sort(),
      paused: w.paused,
      ...err,
      ...(w.http !== null && bad ? { http_status: w.http } : {}),
    },
    { ...who, channel: "system" },
  );
  if (w.unexpected) captureConnectorException(w.unexpected, t.provider, "platform", "send", who);
}

// Launch or scheduling reserved (server/sending/service.ts, reserveLaunch): versions that go out, those counted
// in the quota, those written by the client's AI (never counted). Numbers only.
export function trackVersionsCounted(ctx: Ctx, v: { status: string; active: number; billed: number; client: number }) {
  const who = whoOf(ctx);
  later(() => {
    const plan = (ctx.db.$client.prepare("SELECT plan FROM org_profiles WHERE org_id = ?").get(ctx.orgId) as { plan: string } | undefined)?.plan ?? null;
    track("versions_counted", { status: v.status, versions: v.active, billed: v.billed, client_versions: v.client, plan }, who);
  });
}
