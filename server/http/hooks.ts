import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { API, SECURITY, UNSUBSCRIBE, WEBHOOKS, securityHeaders } from "../../shared/config.js";
import { API_ERR, ERR } from "../../shared/messages.js";
import { authErrorMessage } from "../accounts/auth-errors.js";
import { AiTaskError } from "../ai/tasks.js";
import { trackServerError } from "../analytics/http.js";
import { ConnectorError } from "../connectors/types.js";
import { type Services, UserError } from "../context.js";
import { requestLocale, runInLocale } from "../i18n.js";
import { shortRef } from "../lib/ids.js";

// What every request goes through: security headers, the error handler, the language of the request and the
// CSRF check. Registered by server/app.ts, in this order, before any route.

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function registerHttpHooks(app: FastifyInstance, s: Services, opts: { logger?: boolean }) {
  const allowedOrigins = new Set(s.runtime.allowedOrigins);
  const headers = securityHeaders(SECURITY.apiCsp, s.runtime.https);

  app.addHook("onSend", async (_req, reply, payload) => {
    // A route that sets its own policy (unsubscribe page) keeps it.
    for (const [k, v] of Object.entries(headers)) if (!(k === "Content-Security-Policy" && reply.getHeader(k))) reply.header(k, v);
    return payload;
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof UserError) return reply.status(err.status).send({ error: err.message, code: err.code });
    if (err instanceof AiTaskError) return reply.status(502).send({ error: `${ERR.aiPrefix}${err.message}` });
    if (err instanceof ConnectorError) return reply.status(502).send({ error: err.message });
    if (err instanceof z.ZodError) {
      const fields = [...new Set(err.issues.map((i) => i.path.join(".")))].slice(0, 5).join(", ");
      return reply.status(400).send({ error: `${ERR.invalidInput}${fields}`, code: "invalidInput" });
    }
    const e = err as { statusCode?: number; code?: string; message?: string; body?: { message?: string } };
    if (e.statusCode === 413 || e.code === "FST_ERR_CTP_BODY_TOO_LARGE") return reply.status(413).send({ error: ERR.bodyTooLarge });
    // Better Auth errors (APIError) and Fastify errors (unreadable JSON...): HTTP status and message.
    // The English Better Auth messages are translated through their code.
    if (typeof e.statusCode === "number" && e.statusCode < 500) {
      const code = (e.body as { code?: string } | undefined)?.code;
      return reply.status(e.statusCode).send({ error: code ? authErrorMessage(code) : (e.body?.message ?? e.message), ...(code ? { code } : {}) });
    }
    // The details stay in the server log; the browser gets a reference.
    const ref = shortRef();
    req.log.error({ err, ref }, "erreur interne");
    trackServerError(err, req, ref);
    if (!opts.logger) console.error(`[erreur ${ref}]`, err);
    return reply.status(500).send({ error: `${ERR.internal}${ref}`, ref });
  });

  // Languages: each request runs in its language (server/i18n.ts). done() is called inside the context: the
  // following hooks and the route inherit it.
  app.addHook("onRequest", (req, _reply, done) => {
    runInLocale(requestLocale(req.headers), done);
  });

  // CSRF protection: SameSite=Lax cookie and, for every write (Better Auth included), a known origin.
  app.addHook("onRequest", async (req, reply) => {
    if (!MUTATING.has(req.method)) return;
    // One-click unsubscribe (mail clients) and provider notifications: no browser origin,
    // protected by a random token or a signature.
    const path = req.url.split("?")[0];
    if (path.startsWith(`${UNSUBSCRIBE.path}/`) || path.startsWith(`${WEBHOOKS.path}/`)) return;
    // API and MCP: authenticated by a key (Authorization: Bearer), never by cookie; /mcp checks the origin
    // itself (a present and unknown origin is refused).
    if (path === API.basePath || path.startsWith(`${API.basePath}/`) || path === API.mcpPath) return;
    const origin = req.headers.origin;
    if (!origin || !allowedOrigins.has(origin)) return reply.status(403).send({ error: API_ERR.mcpOrigin });
  });
}
