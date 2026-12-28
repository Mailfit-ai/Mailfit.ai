import { eq } from "drizzle-orm";
import { AUTOMATION, ROUTES, TIME } from "../../shared/config.js";
import { AUTOMATION_TEXT } from "../../shared/messages.js";
import { T } from "../db/scope.js";
import type { Ctx } from "../context.js";
import { workspaceMailRecipients } from "../accounts/service.js";
import { recordAudit } from "../accounts/audit.js";
import { isDemoWorkspace } from "../demo/guard.js";

// Circuit breaker for a workspace's automated sends (transactional emails via API or MCP, workflows). Over the sliding
// window AUTOMATION.breaker.windowHours, beyond minSends sends, a bounce or complaint rate above the threshold
// pauses EVERYTHING and notifies the owners by email. Newsletters are not affected.
// An owner resumes (resumeAutomation): the calculation restarts from the moment of the resume.

type BreakerCtx = Pick<Ctx, "scope" | "db" | "deps" | "workspace" | "orgId" | "userId" | "mail">;

export function automationState(ctx: Pick<Ctx, "scope">) {
  return ctx.scope.one(T.automationState, eq(T.automationState.workspaceId, ctx.scope.workspaceId)) ?? null;
}

export function automationPausedReason(ctx: Pick<Ctx, "scope">): string | null {
  const st = automationState(ctx);
  return st?.pausedAt ? (st.detail ?? st.reason ?? "paused") : null;
}

export function breakerStats(ctx: Pick<Ctx, "scope" | "deps">) {
  const st = automationState(ctx);
  const windowStart = new Date(ctx.deps.now().getTime() - AUTOMATION.breaker.windowHours * TIME.hourMs).toISOString();
  const since = st?.resumedAt && st.resumedAt > windowStart ? st.resumedAt : windowStart;
  const sends = ctx.scope
    .prepare(
      "SELECT COUNT(*) AS n FROM api_model_sends WHERE workspace_id = @ws AND created_at >= @since AND source != 'test' AND status IN ('sent', 'uncertain')",
    )
    .get<{ n: number }>({ since })!.n;
  const ev = ctx.scope
    .prepare(
      `SELECT SUM(CASE WHEN e.type = 'bounced' THEN 1 ELSE 0 END) AS bounces, SUM(CASE WHEN e.type = 'complained' THEN 1 ELSE 0 END) AS complaints
       FROM send_events e JOIN api_model_sends s ON s.workspace_id = e.workspace_id AND s.model_id = e.newsletter_id AND s.email = e.email
       WHERE e.workspace_id = @ws AND e.type IN ('bounced', 'complained') AND e.at >= @since AND s.created_at >= @since AND s.source != 'test'`,
    )
    .get<{ bounces: number | null; complaints: number | null }>({ since })!;
  return { sends, bounces: ev.bounces ?? 0, complaints: ev.complaints ?? 0, since };
}

const pct = (r: number) => `${(r * 100).toFixed(1)} %`;

// Checks the circuit breaker and trips it if needed. Returns the pause reason, or null.
export function checkBreaker(ctx: BreakerCtx): string | null {
  const { sends, bounces, complaints } = breakerStats(ctx);
  if (sends < AUTOMATION.breaker.minSends) return null;
  const b = AUTOMATION.breaker;
  let detail: string | null = null;
  let reason = "";
  if (bounces / sends > b.bounceRate) {
    reason = "bounces";
    detail = AUTOMATION_TEXT.breakerBounces
      .replace("{rate}", pct(bounces / sends))
      .replace("{sends}", String(sends))
      .replace("{hours}", String(b.windowHours));
  } else if (complaints / sends > b.complaintRate) {
    reason = "complaints";
    detail = AUTOMATION_TEXT.breakerComplaints
      .replace("{rate}", pct(complaints / sends))
      .replace("{sends}", String(sends))
      .replace("{hours}", String(b.windowHours));
  }
  if (!detail) return null;
  pauseAutomation(ctx, reason, detail);
  return detail;
}

function pauseAutomation(ctx: BreakerCtx, reason: string, detail: string) {
  const now = ctx.deps.now().toISOString();
  ctx.scope.upsert(T.automationState, { pausedAt: now, reason, detail, resumedAt: null, resumedBy: null, updatedAt: now }, [T.automationState.workspaceId], {
    pausedAt: now,
    reason,
    detail,
    updatedAt: now,
  });
  recordAudit(ctx, "automation.paused", detail);
  if (!ctx.mail || isDemoWorkspace(ctx.db, ctx.scope.workspaceId)) return;
  const users = workspaceMailRecipients({ db: ctx.db }, ctx.scope.workspaceId, null);
  const link = ctx.mail.link(`${ROUTES.app}${AUTOMATION.paths.unitEmails}`);
  for (const u of users)
    void ctx.mail.send("automationPaused", { to: u.email, userId: u.id, name: u.name, link, vars: { workspace: ctx.workspace.name, detail } });
}

export function resumeAutomation(ctx: BreakerCtx) {
  const now = ctx.deps.now().toISOString();
  const st = automationState(ctx);
  if (!st?.pausedAt) return;
  ctx.scope.update(
    T.automationState,
    { pausedAt: null, resumedAt: now, resumedBy: ctx.userId, updatedAt: now },
    eq(T.automationState.workspaceId, ctx.scope.workspaceId),
  );
  recordAudit(ctx, "automation.resumed", st.detail ?? "");
}
