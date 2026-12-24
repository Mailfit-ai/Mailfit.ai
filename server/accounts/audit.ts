import { and, desc, eq, gte } from "drizzle-orm";
import { schema, type Db } from "../db/index.js";
import type { Ctx } from "../context.js";
import { requirePermission } from "./service.js";

// Minimal audit log: who, when, what, on what. Read by owners and administrators.

/** @public Source of the AuditAction type. */
export const AUDIT_ACTIONS = [
  "send.launch",
  "send.test",
  "integration.connect",
  "integration.disconnect",
  "integration.key",
  "integration.reconnect",
  "integration.forget",
  "member.invite",
  "member.remove",
  "invitation.cancel",
  // Send: contact book, scheduling, follow-ups.
  "subscribers.rule",
  "contact.erase",
  "send.schedule",
  "send.unschedule",
  "send.retry",
  "send.resolve",
  "sender.update",
  // Accounts, organization, clients, plan.
  "member.role",
  "member.access",
  "invitation.resend",
  "org.rename",
  "org.type",
  "client.create",
  "client.rename",
  "client.delete",
  "plan.request",
  "plan.cancel",
  "data.export",
  "account.email",
  "account.password",
  "newsletter.archive",
  // Stripe subscription (open payment, portal, plan changed by Stripe).
  "billing.checkout",
  "billing.portal",
  "billing.plan",
  // API and MCP: keys, outgoing webhooks, transactional email templates with variants.
  "api.key.create",
  "api.key.revoke",
  "api.webhook.create",
  "api.webhook.delete",
  "api.model.create",
  // Workflows and transactional emails ("automation" feature).
  "api.model.update",
  "api.model.kind",
  // Personalization per person at send time turned on or off, zones and fields changed.
  "api.model.personalization",
  "api.model.send",
  "automation.paused",
  "automation.resumed",
  "automation.source",
  "workflow.create",
  "workflow.update",
  "workflow.status",
  // Setting "the people who enter have agreed to receive your marketing emails" turned on or off.
  "workflow.consentOnEntry",
  "workflow.hook",
  // Example data removed; workspace reset (npm run workspace:reset -- --all).
  "example.remove",
  "workspace.reset",
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

const AUDIT_LIST_SIZE = 200;

export function recordAudit(ctx: Pick<Ctx, "db" | "orgId" | "userId"> & { workspace?: { id: string } }, action: AuditAction, target: string) {
  ctx.db
    .insert(schema.auditLog)
    .values({ orgId: ctx.orgId, workspaceId: ctx.workspace?.id ?? null, userId: ctx.userId, action, target, createdAt: new Date().toISOString() })
    .run();
}

export function countAudit(db: Db, orgId: string, action: AuditAction, since: Date): number {
  return db
    .select({ id: schema.auditLog.id })
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.orgId, orgId), eq(schema.auditLog.action, action), gte(schema.auditLog.createdAt, since.toISOString())))
    .all().length;
}

export function listAudit(ctx: Ctx) {
  requirePermission(ctx.role, "viewAudit");
  const rows = ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.orgId, ctx.orgId)).orderBy(desc(schema.auditLog.id)).limit(AUDIT_LIST_SIZE).all();
  const names = new Map(
    (
      ctx.db.$client.prepare('SELECT u.id, u.name FROM "user" u JOIN "member" m ON m.userId = u.id WHERE m.organizationId = ?').all(ctx.orgId) as {
        id: string;
        name: string;
      }[]
    ).map((u) => [u.id, u.name]),
  );
  return rows.map((r) => ({
    id: r.id,
    action: r.action,
    target: r.target,
    workspaceId: r.workspaceId,
    user: names.get(r.userId) ?? "",
    createdAt: r.createdAt,
  }));
}
