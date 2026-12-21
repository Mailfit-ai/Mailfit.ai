import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { PERMISSIONS, type Permission, can, PRODUCT, PRODUCT_EMAIL } from "../../shared/config.js";
import { ACCOUNT_ERR, ERR } from "../../shared/messages.js";
import { aiUsage } from "../ai/budget.js";
import * as audience from "../audience/service.js";
import { fieldLabels } from "../audience/labels.js";
import { quotaState } from "../billing/quota.js";
import * as billing from "../billing/service.js";
import { betaOpenFor } from "../connections/closed-beta.js";
import { UserError, type Services } from "../context.js";
import { hasExampleHistory } from "../data/example-seed.js";
import { editionAllows } from "../env.js";
import { headersOf } from "../http/headers.js";
import type { Route } from "../http/route.js";
import * as staff from "../interest/staff.js";
import { escapeHtml } from "../lib/html.js";
import { journal } from "../mail/mailer.js";
import * as list from "../newsletters/list.js";
import * as sending from "../sending/settings.js";
import * as account from "./account.js";
import * as audit from "./audit.js";
import { enabledFeatures } from "./features.js";
import * as accounts from "./service.js";

// Routes for the account and the organization, the team and the clients, preferences, the plan, the newsletter list and the email log (development). Registered by
// server/app.ts (registerAccountRoutes), with its `route` helper (verified context).

export function registerAccountRoutes(app: FastifyInstance, s: Services, route: Route) {
  const session = async (req: FastifyRequest) => {
    const r = await accounts.resolveContext(s, headersOf(req));
    if (!r.session) throw new UserError(ERR.unauthenticated, 401, "unauthenticated");
    return r;
  };

  app.get("/api/account", async (req) => {
    const { state, session, ctx } = await accounts.resolveContext(s, headersOf(req));
    if (!session) return { authenticated: false };
    return {
      authenticated: true,
      ...state,
      quota:
        ctx && !ctx.showcase && editionAllows("personalizationLimits")
          ? { ...quotaState(s.db, ctx.orgId, s.deps.now()), ai: aiUsage(s.db, ctx.orgId, s.deps.now()) }
          : null,
      // A free organization already exists for the address's domain (never its name nor its members).
      domainHasOrganization: state && editionAllows("signupChecks") ? sending.domainHasFreeOrganization(s, state.user.email, state.user.id) : false,
      // Failed payment banner and plan offer (without a call to Stripe).
      billing: ctx && !ctx.showcase && editionAllows("billing") ? billing.billingSummary(s.db, ctx.orgId, s.deps.now(), !!s.billing) : null,
      permissions: Object.fromEntries((Object.keys(PERMISSIONS) as Permission[]).map((p) => [p, can(state?.role, p)])),
      // Discreet mention of the demo data; link to the team screen.
      demo: !!ctx?.demo,
      // Example data connected: their fields have a label in the interface language.
      exampleData: ctx ? audience.usesExampleData(ctx) : false,
      // Names the workspace gave its own fields (Contacts tab).
      fieldLabels: ctx ? fieldLabels(ctx) : {},
      // Example data to remove (example integrations or example newsletters left over): "Retirer" ("Remove") button.
      exampleRemovable: ctx && !ctx.demo ? audience.usesExampleData(ctx) || hasExampleHistory(ctx) : false,
      staff: !!session.emailVerified && staff.isStaff(s.runtime, session.userEmail),
      // Closed beta: the organization can connect the "beta" tools.
      betaOpen: ctx ? betaOpenFor(s.runtime, ctx.orgId) : false,
      // Reserved features opened to the organization (PostHog feature flags, server/accounts/features.ts).
      features: ctx ? await enabledFeatures(s, ctx.orgId) : [],
      // Self edition on a server without any AI set up yet: the interface says so (Settings > AI).
      aiMissing: s.ai.mode === "none",
    };
  });
  app.post("/api/account/organization", async (req: any) => accounts.createOrganization(s, headersOf(req), req.body ?? {}));
  // Deletion of one's own account (password required).
  app.delete("/api/account", async (req: any) => {
    await accounts.deleteAccount(s, headersOf(req), String(req.body?.password ?? ""));
    return { ok: true };
  });
  app.post("/api/account/switch-organization", async (req: any) => {
    await accounts.switchOrganization(s, headersOf(req), String(req.body?.organizationId ?? ""));
    return { ok: true };
  });
  app.post("/api/account/switch-workspace", async (req: any) => {
    const { state, session } = await accounts.resolveContext(s, headersOf(req));
    if (!session || !state) throw new UserError(ERR.unauthenticated, 401);
    accounts.switchWorkspace(s, state, session.sessionId, String(req.body?.workspaceId ?? ""));
    return { ok: true };
  });
  app.post("/api/invitations/:id/accept", async (req: any) => {
    await accounts.acceptInvitation(s, headersOf(req), req.params.id);
    return { ok: true };
  });
  route("patch", "/api/organization", async (ctx, req) => {
    await accounts.updateOrganization(ctx, headersOf(req), req.body ?? {});
    return { ok: true };
  });
  // Deletion of the organization and all its data (owner, name typed to confirm).
  route("delete", "/api/organization", async (ctx, req) => {
    await accounts.deleteOrganization(ctx, String(req.body?.confirmName ?? ""));
    return { ok: true };
  });
  route("get", "/api/audit", (ctx) => audit.listAudit(ctx));
  route("patch", "/api/workspace", (ctx, req) => {
    accounts.updateSenderDefaults(ctx, req.body ?? {});
    return { ok: true };
  });

  // Team and clients
  route("get", "/api/team", (ctx, req) => accounts.listTeam(ctx, headersOf(req)));
  route("post", "/api/team/invitations", (ctx, req) => accounts.inviteMember(ctx, headersOf(req), req.body ?? {}));
  route("delete", "/api/team/invitations/:id", async (ctx, req) => {
    await accounts.cancelInvitation(ctx, headersOf(req), req.params.id);
    return { ok: true };
  });
  route("delete", "/api/team/members/:id", async (ctx, req) => {
    await accounts.removeMember(ctx, headersOf(req), req.params.id);
    return { ok: true };
  });
  route("patch", "/api/team/members/:id", async (ctx, req) => {
    if (req.body?.role) await accounts.updateMemberRole(ctx, headersOf(req), req.params.id, req.body.role);
    if (Array.isArray(req.body?.workspaceIds)) await accounts.setMemberWorkspaces(ctx, headersOf(req), req.params.id, req.body.workspaceIds);
    return { ok: true };
  });
  route("get", "/api/clients", (ctx) => accounts.listClientWorkspaces(ctx));
  route("post", "/api/clients", (ctx, req) => accounts.createClientWorkspace(ctx, headersOf(req), String(req.body?.name ?? "")));
  route("patch", "/api/clients/:id", async (ctx, req) => {
    await accounts.renameWorkspace(ctx, headersOf(req), req.params.id, String(req.body?.name ?? ""));
    return { ok: true };
  });

  // ---------- Preferences ----------
  app.get("/api/account/prefs", async (req) => {
    const { session: sess } = await session(req);
    return account.getPrefs(s, sess!.userId);
  });
  app.patch("/api/account/prefs", async (req: any) => {
    const { session: sess } = await session(req);
    return account.setLocale(s, sess!.userId, req.body?.locale);
  });

  // Languages: language of the active workspace (newsletters and graph), distinct from the user's.
  route("get", "/api/workspace/language", (ctx) => ({ language: ctx.workspace.language }));
  route("put", "/api/workspace/language", (ctx, req) => accounts.setWorkspaceLanguage(ctx, req.body?.language));

  // ---------- Email address and password ----------
  app.post("/api/account/email", async (req: any) => {
    const { ctx } = await session(req);
    return account.changeEmail(s, headersOf(req), ctx, req.body?.newEmail);
  });
  app.post("/api/account/password", async (req: any, reply) => {
    const { ctx } = await session(req);
    const h = await account.changePassword(s, headersOf(req), ctx, req.body ?? {});
    const cookies = h.getSetCookie?.() ?? [];
    if (cookies.length) reply.header("set-cookie", cookies);
    return { ok: true };
  });

  // ---------- Plan ----------
  route("get", "/api/account/plan", (ctx) => account.planOverview(ctx));
  route("post", "/api/account/plan-request", (ctx, req) => account.requestPlan(ctx, String(req.body?.plan ?? "")));
  route("delete", "/api/account/plan-request", (ctx) => {
    account.cancelPlanRequest(ctx);
    return { ok: true };
  });
  route("get", "/api/account/export", (ctx, _req, reply) => {
    const data = account.exportData(ctx);
    reply.header("content-disposition", `attachment; filename="${PRODUCT.slug}-export-${data.exportedAt.slice(0, 10)}.json"`);
    return data;
  });

  // ---------- Clients and invitations ----------
  route("delete", "/api/clients/:id", async (ctx, req) => {
    await accounts.deleteClientWorkspace(ctx, headersOf(req), req.params.id, String(req.body?.confirmName ?? ""));
    return { ok: true };
  });
  route("post", "/api/team/invitations/:id/resend", (ctx, req) => accounts.resendInvitation(ctx, headersOf(req), req.params.id));

  // ---------- Newsletter list ----------
  route("get", "/api/newsletters-archived", (ctx) => list.archivedIds(ctx));
  route("post", "/api/newsletters/:id/archive", (ctx, req) => {
    list.setArchived(ctx, req.params.id, req.body?.archived !== false);
    return { ok: true };
  });
  route("post", "/api/newsletters/:id/duplicate", (ctx, req) => list.duplicateNewsletter(ctx, req.params.id));

  // ---------- Product email journal (no email service) ----------
  // Only the signed-in account, and only the emails addressed to it: a reset link requested for someone else never
  // comes out over HTTP, whatever NODE_ENV or the proxy in front. Links for a person who cannot sign in (password
  // reset, address confirmation) are in the server's terminal and in data/product-emails.log (server/mail/mailer.ts).
  const ownJournal = async (req: FastifyRequest, reply: FastifyReply, limit: number) => {
    if (s.mail?.driver !== "journal") {
      reply.status(404).send({ error: ACCOUNT_ERR.devOnly });
      return null;
    }
    const { session: sess } = await accounts.resolveContext(s, headersOf(req));
    if (!sess) {
      reply.status(401).send({ error: ERR.unauthenticated, code: "unauthenticated" });
      return null;
    }
    const me = sess.userEmail.toLowerCase();
    return journal(s.db, limit).filter((m) => m.toEmail.toLowerCase() === me);
  };
  app.get(`${PRODUCT_EMAIL.journalPath}.json`, async (req, reply) => {
    const rows = await ownJournal(req, reply, 50);
    if (!rows) return reply;
    return rows.map((m) => ({ id: m.id, kind: m.kind, to: m.toEmail, lang: m.lang, subject: m.subject, text: m.text, createdAt: m.createdAt }));
  });
  app.get(`${PRODUCT_EMAIL.journalPath}/:id`, async (req: any, reply) => {
    const rows = await ownJournal(req, reply, PRODUCT_EMAIL.journalKeep);
    if (!rows) return reply;
    const m = rows.find((r) => r.id === Number(req.params.id));
    if (!m) return reply.status(404).send({ error: ERR.notFound });
    reply.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data: https:");
    return reply.type("text/html; charset=utf-8").send(m.html);
  });
  app.get(PRODUCT_EMAIL.journalPath, async (req, reply) => {
    const rows = await ownJournal(req, reply, 50);
    if (!rows) return reply;
    const items = rows
      .map(
        (m) => `<tr><td>${escapeHtml(m.createdAt.slice(0, 19).replace("T", " "))}</td><td>${escapeHtml(m.kind)}</td><td>${escapeHtml(m.toEmail)}</td>
<td><a href="${PRODUCT_EMAIL.journalPath}/${m.id}" target="_blank" rel="noopener">${escapeHtml(m.subject)}</a></td>
<td><details><summary>text</summary><pre>${escapeHtml(m.text)}</pre></details></td></tr>`,
      )
      .join("\n");
    reply.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'");
    return reply.type("text/html; charset=utf-8")
      .send(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(PRODUCT.name)}: product emails</title>
<style>body{font:14px/1.5 system-ui,sans-serif;margin:24px;color:#0a2540}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #e3eaf3;padding:8px;text-align:left;vertical-align:top}pre{white-space:pre-wrap;max-width:60ch}</style>
</head><body><h1>Product emails</h1><p>No email service is set up: nothing was sent. The latest ${rows.length} addressed to you.</p>
<table><thead><tr><th>Date</th><th>Kind</th><th>To</th><th>Subject</th><th>Text version</th></tr></thead><tbody>${items}</tbody></table></body></html>`);
  });
}
