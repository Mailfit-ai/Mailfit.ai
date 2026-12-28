// Audience analytics of HTTP requests: context of each request (person, groups, trace), product events
// emitted when a route succeeded (ROUTE_EVENTS table), public API calls, server errors, caps.
// No route is added; without a PostHog key, only the request context is set (nothing sent).
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ANALYTICS, API, LEGAL } from "../../shared/config.js";
import { apiErrorClass, type EventProps, type ProductEvent } from "../../shared/analytics.js";
import { OPERATIONS } from "../api/operations.js";
import { requestLocale } from "../i18n.js";
import type { Services } from "../context.js";
import {
  analyticsEnabled,
  captureError,
  currentRequest,
  identifyUser,
  noteIdentity,
  refreshNow,
  runWithRequest,
  track,
  type Channel,
  type RequestFacts,
  type Who,
} from "./index.js";

const FACTS = Symbol("analyticsFacts");
const RESULT = Symbol("analyticsResult");

interface Hit {
  params: any;
  body: any;
  query: any;
  result: any;
  status: number;
  ms: number;
}

type Emit = { event: ProductEvent; props?: Record<string, unknown>; who?: Who };
type Rule = (h: Hit) => Emit | Emit[] | null;

// A typed event (properties checked at compile time).
function ev<E extends ProductEvent>(event: E, props?: EventProps<E>, who?: Who): Emit {
  return { event, props: props as Record<string, unknown>, who };
}

const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : Number.isFinite(Number(v)) && v !== null && v !== "" ? Number(v) : null);

// Interface routes whose success (status < 400) is a product event. Only values chosen here are read
// from the request or the response (never a secret, never a contact).
export const ROUTE_EVENTS: Record<string, Rule> = {
  "POST /api/account/organization": (h) => {
    const who = { orgId: h.result?.organizationId, workspaceId: h.result?.workspaceId };
    return [ev("organization_created", { org_type: h.body?.type === "agency" ? "agency" : "company" }, who), ev("workspace_created", { kind: "first" }, who)];
  },
  "POST /api/clients": (h) => ev("workspace_created", { kind: "client" }, { workspaceId: h.result?.id }),
  "POST /api/team/invitations": (h) => ev("member_invited", { role: h.body?.role === "admin" ? "admin" : "member" }),
  "POST /api/invitations/:id/accept": () => ev("invitation_accepted"),
  "DELETE /api/team/members/:id": () => ev("member_removed"),
  "POST /api/connections": (h) => ev("connection_added", { provider: h.result?.provider, kind: h.result?.kind, duration_ms: h.ms }),
  "POST /api/connections/:id/reconnect": (h) => ev("connection_added", { provider: h.result?.provider, kind: h.result?.kind, duration_ms: h.ms }),
  "POST /api/connections/test": (h) =>
    h.result?.ok === false ? ev("connection_failed", { provider: String(h.body?.provider ?? ""), stage: "test", duration_ms: h.ms }) : null,
  "POST /api/connections/:id/disconnect": (h) => ev("connection_removed", { provider: h.result?.provider, kind: h.result?.kind, mode: "disconnect" }),
  "DELETE /api/connections/:id": () => ev("connection_removed", { mode: "forget" }),
  "POST /api/brand/learn": () => ev("brand_analyzed", { source: "platform" }),
  "POST /api/brand/analyze": () => ev("brand_analyzed", { source: "samples" }),
  "POST /api/brand/site": () => ev("brand_analyzed", { source: "site" }),
  "POST /api/newsletters": () => ev("newsletter_created", { author: "mailfit" }),
  "POST /api/newsletters/:id/messages": () => ev("chat_message_sent"),
  "GET /api/newsletters/:id/preflight": (h) =>
    [...new Set(((h.result?.checks ?? []) as { id: string; level: string }[]).filter((c) => c.level === "block").map((c) => c.id))].map((check) =>
      ev("send_check_blocking", { check }),
    ),
  "POST /api/newsletters/:id/test": () => ev("test_sent"),
  "POST /api/newsletters/:id/send": (h) => ev("send_launched", { recipients: n(h.body?.expectedCount) }),
  "POST /api/newsletters/:id/schedule": (h) => ev("send_scheduled", { recipients: n(h.body?.expectedCount) }),
  "POST /api/newsletters/:id/resume": () => ev("send_resumed"),
  "GET /api/stats/:id": (h) =>
    h.query?.refresh === "1" ? ev("results_measured", { versions: Array.isArray(h.result?.versions) ? h.result.versions.length : null }) : null,
  "POST /api/billing/checkout": (h) => ev("checkout_started", { plan: String(h.body?.planId ?? "") }),
  "POST /api/api-keys": (h) => ev("api_key_created", { scopes: Array.isArray(h.result?.scopes) ? h.result.scopes : [] }),
  "DELETE /api/api-keys/:id": () => ev("api_key_revoked"),
  "PATCH /api/sending": (h) => (typeof h.body?.badge === "boolean" ? ev("badge_toggled", { shown: h.body.badge }) : null),
  "POST /api/onboarding/example": () => ev("example_data_chosen"),
};

// Routes whose failure is an event (the error code, never the message).
const ROUTE_FAILURES: Record<string, Rule> = {
  "POST /api/connections": (h) =>
    ev("connection_failed", { provider: String(h.body?.provider ?? ""), stage: "create", reason: errorCode(h.result), duration_ms: h.ms }),
  "POST /api/connections/:id/reconnect": (h) => ev("connection_failed", { stage: "reconnect", reason: errorCode(h.result), duration_ms: h.ms }),
};

// Public API operations and MCP tools that are product actions.
const OPERATION_EVENTS: Record<string, (input: { params?: any; body?: any }, result: any) => Emit | null> = {
  createNewsletter: () => ev("newsletter_created", { author: "mailfit" }),
  // Draft whose versions are written by the client's AI; then each written version (numbers only).
  createDraft: (_i, r) => ev("newsletter_created", { author: "client", groups: Array.isArray(r?.groups) ? r.groups.length : null }),
  writeVersion: (_i, r) =>
    ev("version_written", {
      author: "client",
      replaced: !!r?.replaced,
      holdout: !!r?.holdout,
      blocks: n(r?.blocks),
      blocking_figures: Array.isArray(r?.version?.blockingFigures) ? r.version.blockingFigures.length : null,
      blocking_links: Array.isArray(r?.version?.blockingLinks) ? r.version.blockingLinks.length : null,
    }),
  replyNewsletter: () => ev("chat_message_sent"),
  sendTest: () => ev("test_sent"),
  launchSend: (i) => ev("send_launched", { recipients: n(i.body?.expectedCount) }),
  scheduleSend: (i) => ev("send_scheduled", { recipients: n(i.body?.expectedCount) }),
  getResults: () => null,
};

function errorCode(result: any): string | null {
  const c = result?.code ?? result?.error?.code;
  return typeof c === "string" ? c.slice(0, 60) : null;
}

function emit(list: Emit | Emit[] | null, facts: RequestFacts | undefined, channel?: Channel) {
  for (const e of [list ?? []].flat()) {
    const who: Who & { channel?: Channel; locale?: string | null } = {
      userId: e.who?.userId ?? facts?.userId,
      orgId: e.who?.orgId ?? facts?.orgId,
      workspaceId: e.who?.workspaceId ?? facts?.workspaceId,
      channel: channel ?? facts?.channel,
      locale: facts?.locale,
    };
    track(e.event, e.props as never, who);
    if (e.event === "organization_created" || e.event === "workspace_created") refreshNow(who);
  }
}

// Operation that succeeded through /v1 or through an MCP tool.
export function trackOperation(opId: string, input: { params?: any; body?: any }, result: unknown) {
  if (!analyticsEnabled()) return;
  try {
    const rule = OPERATION_EVENTS[opId];
    if (rule) emit(rule(input, result), currentRequest());
  } catch {
    // never an exception toward the request
  }
}

// Read at the first request (server/api/operations.ts imports this module: no read at load time).
let opByRoute: Map<string, string> | null = null;
function operationOf(key: string): string | null {
  opByRoute ??= new Map(OPERATIONS.map((o) => [`${o.method} ${o.path}`, o.id]));
  return opByRoute.get(key) ?? null;
}

function channelOf(path: string): Channel {
  if (path === API.mcpPath) return "mcp";
  if (path === API.basePath || path.startsWith(`${API.basePath}/`)) return "api";
  return "interface";
}

export function registerAnalytics(app: FastifyInstance, _s: Services) {
  // Request context: set BEFORE the other hooks (the route and its tasks inherit it).
  app.addHook("onRequest", (req, _reply, done) => {
    const path = req.url.split("?")[0];
    const url = req.routeOptions?.url ?? "";
    const params = (req.params ?? {}) as Record<string, string>;
    const facts = {
      requestId: String(req.id),
      channel: channelOf(path),
      locale: requestLocale(req.headers),
      newsletterId: /newsletters\/:id/.test(url) ? (params.id ?? null) : null,
    };
    runWithRequest(facts, () => {
      (req as any)[FACTS] = currentRequest();
      done();
    });
  });
  app.addHook("preSerialization", (req, _reply, payload, done) => {
    (req as any)[RESULT] = payload;
    done(null, payload);
  });
  app.addHook("onResponse", (req, reply, done) => {
    if (analyticsEnabled()) {
      try {
        afterResponse(req, reply);
      } catch {
        // never an exception toward the request
      }
    }
    done();
  });
}

function afterResponse(req: FastifyRequest, reply: FastifyReply) {
  const facts = (req as any)[FACTS] as RequestFacts | undefined;
  const url = req.routeOptions?.url ?? "";
  const key = `${req.method} ${url}`;
  const status = reply.statusCode;
  const hit: Hit = { params: req.params, body: req.body, query: req.query, result: (req as any)[RESULT], status, ms: Math.round(reply.elapsedTime) };
  if (facts?.channel === "api") {
    const op = operationOf(key);
    emit(
      ev("api_called", {
        route: url || "(inconnue)",
        method: req.method,
        status,
        duration_ms: hit.ms,
        key_id: facts.keyId ?? null,
        operation: op,
        plan: facts.plan ?? null,
        error_code: status >= 400 ? errorCode(hit.result) : null,
        error_class: apiErrorClass(status),
      }),
      facts,
    );
    if (op && status < 400) {
      const rule = OPERATION_EVENTS[op];
      if (rule) emit(rule({ params: req.params, body: req.body }, hit.result), facts);
    }
  }
  if (facts?.channel === "interface") {
    const rule = status < 400 ? ROUTE_EVENTS[key] : ROUTE_FAILURES[key];
    if (rule) emit(rule(hit), facts);
  }
  if (status >= 400) {
    const code = errorCode(hit.result);
    if (code && (ANALYTICS.quotaCodes as readonly string[]).includes(code)) emit(ev("quota_reached", { quota: code, status }), facts);
  }
}

// Server error (500): error tracking, with the stack and the reference given to the browser.
export function trackServerError(err: unknown, req: FastifyRequest, ref: string) {
  if (!analyticsEnabled()) return;
  const facts = (req as any)[FACTS] as RequestFacts | undefined;
  captureError(
    err,
    { ref, route: req.routeOptions?.url ?? null, method: req.method },
    { userId: facts?.userId, orgId: facts?.orgId, workspaceId: facts?.workspaceId },
  );
}

// ---------- Sign-in, sign-up, verification, sign-out (Better Auth) ----------

function userIdFromBody(text: string | null): string | null {
  try {
    const id = (JSON.parse(text ?? "") as { user?: { id?: unknown } })?.user?.id;
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

function userIdByEmail(s: Services, email: string): string | null {
  const row = s.db.$client.prepare('SELECT id FROM "user" WHERE lower(email) = lower(?)').get(email) as { id: string } | undefined;
  return row?.id ?? null;
}

// Address carried by a verification link already accepted by Better Auth (signed token): read, never sent.
function emailOfVerifyToken(token: string): string | null {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { email?: unknown };
    return typeof payload.email === "string" ? payload.email : null;
  } catch {
    return null;
  }
}

export function trackAuth(
  s: Services,
  a: { path: string; status: number; text: string | null; email?: string; priorUserId?: string | null; verifyToken?: string; verified?: boolean },
) {
  if (!analyticsEnabled()) return;
  try {
    const ok = a.status >= 200 && a.status < 300;
    if (a.path === "/sign-up/email" && ok) {
      const userId = userIdFromBody(a.text) ?? (a.email ? userIdByEmail(s, a.email) : null);
      if (!userId) return;
      noteIdentity({ userId });
      identifyUser(s.db, userId);
      track("user_signed_up", { method: "email" }, { userId });
      track("terms_accepted", { version: LEGAL.termsVersion }, { userId });
    } else if (a.path === "/sign-in/email" && ok) {
      const userId = userIdFromBody(a.text) ?? (a.email ? userIdByEmail(s, a.email) : null);
      if (!userId) return;
      noteIdentity({ userId });
      refreshNow({ userId });
      track("user_logged_in", { method: "email" }, { userId });
    } else if (a.path === "/sign-out" && ok && a.priorUserId) {
      track("user_logged_out", {}, { userId: a.priorUserId });
    } else if (a.path === "/verify-email" && a.verified && a.verifyToken) {
      const email = emailOfVerifyToken(a.verifyToken);
      const userId = email ? userIdByEmail(s, email) : null;
      if (!userId) return;
      refreshNow({ userId });
      track("email_verified", {}, { userId });
    }
  } catch {
    // never an exception toward the sign-in
  }
}
