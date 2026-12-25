import { currentRequest, noteIdentity } from "../analytics/index.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AI_LIMITS, API, scopeAllows, TIME } from "../../shared/config.js";
import { API_ERR, AUTOMATION_ERR } from "../../shared/messages.js";
import { enabledFeatures, featureEnabled, publicFeatures } from "../accounts/features.js";
import type { Ctx, Services } from "../context.js";
import { orgPlan, quotaState } from "../billing/quota.js";
import { bearerOf, createApiKey, findKey, ipAllowed, keyContext, listApiKeys, revokeApiKey, touchKey, type KeyRow } from "./keys.js";
import {
  ApiError,
  KeyWindow,
  bodyHash,
  errorBody,
  idempotencyBegin,
  idempotencyFinish,
  rateFor,
  readIdempotencyKey,
  toApiError,
  type RateResult,
} from "./http.js";
import { OPERATIONS, assertFeature, checkTemplateAllowed, publicScope, type OpInput, type OpMeta, type Operation } from "./operations.js";
import { trackAuthRefused, trackRateLimited } from "../analytics/api.js";
import { openApiDocument } from "./openapi.js";
import { shortRef } from "../lib/ids.js";
import type { Route } from "../http/route.js";

// Public API /v1: key authentication (Authorization: Bearer), key permissions, per-key rate limiting,
// idempotency, uniform errors. No cookie read, no CORS header (no call from a third-party browser),
// bounded body. The routes are built from OPERATIONS (server/api/operations.ts).

export interface ApiAuth {
  key: KeyRow;
  ctx: Ctx;
  meta: OpMeta;
}

// Shared by /v1 and /mcp. Rates are counted per WORKSPACE (all its keys, /v1 and /mcp together), never per
// key: creating more keys gives no more rate. No global cap across workspaces.
export function createApiRuntime(s: Services) {
  const perMinute = new KeyWindow(TIME.minuteMs);
  const aiWindow = new KeyWindow(AI_LIMITS.routeWindowSeconds * 1000);
  const modelSends = new KeyWindow(TIME.hourMs);

  function authenticate(header: string | string[] | undefined, ip: string | null = null): ApiAuth {
    const secret = bearerOf(header);
    // Authentication refusal: counted (the code only, never the key).
    const refuse = (code: string, message: string) => {
      trackAuthRefused(code, 401);
      return new ApiError(401, code, message);
    };
    if (!secret) throw refuse("missingKey", API_ERR.missingKey);
    const key = findKey(s, secret);
    if (!key) throw refuse("invalidKey", API_ERR.invalidKey);
    const ctx = keyContext(s, key);
    if (!ctx) throw refuse("keyOwnerGone", API_ERR.keyOwnerGone);
    // IP addresses allowed for the key (optional): any other address is refused.
    const ips = key.allowedIps ? (JSON.parse(key.allowedIps) as string[]) : null;
    if (ips && !ipAllowed(ips, ip)) {
      trackAuthRefused("ipNotAllowed", 403);
      throw new ApiError(403, "ipNotAllowed", AUTOMATION_ERR.ipNotAllowed);
    }
    touchKey(s, key, s.deps.now());
    // Audience analytics: the person, the organization, the workspace and the key (its identifier, never its value).
    noteIdentity({ userId: ctx.userId, orgId: ctx.orgId, workspaceId: ctx.workspace.id });
    const facts = currentRequest();
    if (facts) facts.keyId = key.id;
    return {
      key,
      ctx,
      meta: {
        keyId: key.id,
        keyName: key.name,
        scopes: JSON.parse(key.scopes) as string[],
        templateIds: key.templateIds ? (JSON.parse(key.templateIds) as string[]) : null,
        ip,
      },
    };
  }

  // General rate of the workspace (requests per minute, API.rateLimits). The result is kept in auth.meta.rate
  // (GET /v1/me returns it); a refusal is counted.
  function limit(auth: ApiAuth): RateResult {
    const plan = orgPlan(s.db, auth.ctx.orgId, s.deps.now()).id;
    const r = perMinute.take(auth.ctx.workspace.id, rateFor(plan, s.runtime.apiRate).requestsPerMinute, s.deps.now().getTime());
    auth.meta.rate = r;
    const facts = currentRequest();
    if (facts) facts.plan = plan;
    if (!r.ok) trackRateLimited(auth, "workspace", r, plan);
    return r;
  }

  // Rates specific to an operation (AI, template sends).
  function limitOperation(auth: ApiAuth, op: Pick<Operation, "ai" | "modelSend">) {
    const now = s.deps.now().getTime();
    if (op.ai) {
      const r = aiWindow.take(auth.ctx.workspace.id, AI_LIMITS.routeMaxRequests, now);
      if (!r.ok) {
        trackRateLimited(auth, "ai", r);
        throw new ApiError(429, "rateLimited", API_ERR.rateLimited.replace("{seconds}", String(r.resetSeconds)), { retryAfter: r.resetSeconds });
      }
    }
    if (op.modelSend) {
      const plan = orgPlan(s.db, auth.ctx.orgId, s.deps.now()).id;
      const r = modelSends.take(auth.ctx.workspace.id, rateFor(plan, s.runtime.apiRate).modelSendsPerHour, now);
      if (!r.ok) {
        trackRateLimited(auth, "template_send", r, plan);
        throw new ApiError(429, "templateSendRate", API_ERR.modelSendRate, { retryAfter: r.resetSeconds });
      }
    }
  }

  function requireScope(auth: ApiAuth, scope: Operation["scope"]) {
    // Public name of the permission (read, write, send) in the message and the details.
    if (!scopeAllows(auth.meta.scopes, scope))
      throw new ApiError(403, "scopeMissing", API_ERR.scopeMissing.replace("{scope}", publicScope(scope)), { scope: publicScope(scope) });
  }

  return { authenticate, limit, limitOperation, requireScope };
}
export type ApiRuntime = ReturnType<typeof createApiRuntime>;

function sendError(req: FastifyRequest, reply: FastifyReply, err: unknown) {
  const e = toApiError(err);
  if (e) {
    const retry = (e.details as { retryAfter?: number } | undefined)?.retryAfter;
    if (e.status === 429 && retry) reply.header("retry-after", String(retry));
    return reply.status(e.status).send(errorBody(e.code, e.message, e.status === 429 ? undefined : e.details));
  }
  // The details stay in the server log (never the key: the Authorization header is masked).
  const ref = shortRef();
  req.log.error({ err, ref }, "erreur interne (API)");
  return reply.status(500).send(errorBody("internal", `${API_ERR.internal}${ref}`));
}

function rateHeaders(reply: FastifyReply, r: RateResult) {
  reply.header("ratelimit-limit", String(r.limit));
  reply.header("ratelimit-remaining", String(r.remaining));
  reply.header("ratelimit-reset", String(r.resetSeconds));
}

function quotaHeaders(reply: FastifyReply, ctx: Ctx) {
  const q = quotaState(ctx.db, ctx.orgId, ctx.deps.now());
  reply.header("mailfit-personalizations-limit", String(q.limit));
  reply.header("mailfit-personalizations-remaining", String(q.remaining));
}

export function registerApi(app: FastifyInstance, s: Services, rt: ApiRuntime) {
  app.register(
    async (v1) => {
      v1.setErrorHandler((err, req, reply) => sendError(req, reply, err));
      v1.setNotFoundHandler((_req, reply) => reply.status(404).send(errorBody("routeNotFound", API_ERR.routeNotFound)));
      // Announced server: the public host of the API (API_PUBLIC_URL). Its origin only, since the document's paths
      // already start with API.basePath.
      // Public document: without the operations of reserved features.
      const listed = publicFeatures();
      v1.get(API.openapiPath.slice(API.basePath.length), async () => openApiDocument(new URL(s.runtime.apiUrl).origin, listed));

      for (const op of OPERATIONS) {
        v1.route({
          method: op.method,
          url: op.path.slice(API.basePath.length),
          ...(op.bodyLimit ? { bodyLimit: op.bodyLimit } : {}),
          handler: async (req, reply) => {
            let auth: ApiAuth;
            try {
              auth = rt.authenticate(req.headers.authorization, req.ip);
            } catch (e) {
              // Reserved feature: without a valid key, the route does not exist.
              if (op.feature && !listed.includes(op.feature)) assertFeature(op.feature, {});
              throw e;
            }
            if (op.feature) {
              if (await featureEnabled(s, auth.ctx.orgId, op.feature)) auth.meta.features = [op.feature];
              assertFeature(op.feature, auth.meta);
            }
            auth.meta.channel = "api";
            const r = rt.limit(auth);
            rateHeaders(reply, r);
            if (!r.ok) throw new ApiError(429, "rateLimited", API_ERR.rateLimited.replace("{seconds}", String(r.resetSeconds)), { retryAfter: r.resetSeconds });
            rt.requireScope(auth, op.scope);
            rt.limitOperation(auth, op);
            const input: OpInput = {
              params: op.params ? op.params.parse(req.params ?? {}) : {},
              query: op.query ? op.query.parse(req.query ?? {}) : {},
              body: op.body ? op.body.parse(req.body ?? {}) : {},
            };
            checkTemplateAllowed(op, input, auth.meta);
            const idemKey = op.idempotency ? readIdempotencyKey(req.headers["idempotency-key"]) : null;
            if (op.idempotency === "required" && !idemKey) throw new ApiError(400, "idempotencyRequired", API_ERR.idempotencyRequired);
            const path = req.url.split("?")[0];
            if (idemKey) {
              const start = idempotencyBegin(auth.ctx, auth.key.id, idemKey, op.method, path, bodyHash(op.method, path, input));
              if (start.kind === "replay") {
                reply.header("idempotent-replayed", "true");
                quotaHeaders(reply, auth.ctx);
                return reply.status(start.status).send(start.body);
              }
            }
            const status = op.status ?? 200;
            let body: unknown;
            try {
              body = await op.run(auth.ctx, idemKey ? { ...input, idempotencyKey: idemKey } : input, auth.meta);
            } catch (err) {
              const e = toApiError(err);
              if (idemKey) {
                // Uncertain outcome (the email may have gone out): the response is kept, a new attempt gets it as is.
                if (e) idempotencyFinish(auth.ctx, auth.key.id, idemKey, e.status, errorBody(e.code, e.message, e.details), e.code === "sendUncertain");
                else idempotencyFinish(auth.ctx, auth.key.id, idemKey, 500, null);
              }
              throw err;
            }
            if (body === undefined || body === null) body = { ok: true };
            if (idemKey) idempotencyFinish(auth.ctx, auth.key.id, idemKey, status, body);
            quotaHeaders(reply, auth.ctx);
            return reply.status(status).send(body);
          },
        });
      }
    },
    { prefix: API.basePath },
  );
}

// Key management from the interface (session, owners and administrators): Settings > API and MCP.

export function registerApiKeyRoutes(route: Route) {
  route("get", "/api/api-keys", (ctx) => listApiKeys(ctx));
  route("post", "/api/api-keys", (ctx, req) => createApiKey(ctx, req.body ?? {}));
  // Route documentation for the interface: the public document, plus the reserved features the organization has.
  route("get", "/api/api-docs", async (ctx) =>
    openApiDocument(new URL(ctx.runtime.apiUrl).origin, [...new Set([...publicFeatures(), ...(await enabledFeatures(ctx, ctx.orgId))])]),
  );
  route("delete", "/api/api-keys/:id", (ctx, req) => revokeApiKey(ctx, req.params.id));
}
