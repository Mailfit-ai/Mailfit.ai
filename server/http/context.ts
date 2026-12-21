import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AI_LIMITS, SHOWCASE } from "../../shared/config.js";
import { ERR } from "../../shared/messages.js";
import * as accounts from "../accounts/service.js";
import * as audience from "../audience/service.js";
import { type Ctx, type Services, UserError } from "../context.js";
import { markExampleData, markFieldLabels } from "../i18n.js";
import { fieldLabels } from "../audience/labels.js";
import { RateWindow } from "../security/rate.js";
import { headersOf } from "./headers.js";
import type { Req, Route } from "./route.js";

// The ONLY place that links a request to a workspace: the session read from the cookie gives the context
// (organization, workspace, role); a route never receives a workspace id from the browser. createRoute() gives the
// `route` helper that every domain's routes use.

export function createRoute(app: FastifyInstance, s: Services): Route {
  // Rate of the routes that call the AI, per user.
  const aiRate = new RateWindow(AI_LIMITS.routeWindowSeconds * 1000, AI_LIMITS.routeMaxRequests);

  async function withCtx(req: FastifyRequest): Promise<Ctx> {
    const { ctx, session } = await accounts.resolveContext(s, headersOf(req));
    if (!session) throw new UserError(ERR.unauthenticated, 401, "unauthenticated");
    if (!ctx) throw new UserError(ERR.noOrganization, 409, "noOrganization");
    markExampleData(audience.usesExampleData(ctx));
    markFieldLabels(() => fieldLabels(ctx));
    return ctx;
  }

  // ai: the route calls the AI (rate limited per user). bodyLimit: import routes.
  return (
    method: "get" | "post" | "put" | "patch" | "delete",
    url: string,
    fn: (ctx: Ctx, req: Req, reply: FastifyReply) => unknown,
    o: { ai?: boolean; bodyLimit?: number } = {},
  ) =>
    app[method](url, { ...(o.bodyLimit ? { bodyLimit: o.bodyLimit } : {}) }, async (req: any, reply) => {
      const ctx = await withCtx(req);
      // The shared showcase is read-only: only reads, and the renderings and simulations listed in SHOWCASE.readRoutes.
      if (ctx.showcase && method !== "get" && !SHOWCASE.readRoutes.includes(url)) throw new UserError(ERR.showcaseReadOnly, 403, "showcaseReadOnly");
      if (o.ai && !aiRate.take(ctx.userId)) throw new UserError(ERR.aiTooFast, 429, "aiTooFast");
      return fn(ctx, req, reply);
    });
}
