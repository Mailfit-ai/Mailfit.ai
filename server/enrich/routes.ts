import type { FastifyInstance, FastifyRequest } from "fastify";
import { ERR } from "../../shared/messages.js";
import type { Services } from "../context.js";
import { cancelEnrich, enrichRuntime, enrichState, setAuto, startEnrich } from "./service.js";
import { kickEnrich } from "./runner.js";
import { usageReport } from "./store.js";
import { enrichContactNow, quickState } from "./quick.js";
import { requirePermission } from "../accounts/service.js";
import type { Route } from "../http/route.js";

const ENRICH_API = { base: "/api/enrich", admin: "/api/admin/enrich" } as const;

// Workspace routes (Contacts screen) and admin route (ADMIN_EMAILS only; "not found" otherwise).
export function registerEnrichRoutes(app: FastifyInstance, s: Services, route: Route, staffOnly: (req: FastifyRequest) => Promise<boolean>) {
  route("get", ENRICH_API.base, (ctx) => enrichState(ctx));
  route("post", ENRICH_API.base, (ctx) => {
    startEnrich(ctx);
    kickEnrich(s);
    return enrichState(ctx);
  });
  route("post", `${ENRICH_API.base}/cancel`, (ctx) => {
    cancelEnrich(ctx);
    return enrichState(ctx);
  });
  // A single contact (its record): quick path, cache first.
  route("post", `${ENRICH_API.base}/contact`, (ctx, req) => {
    requirePermission(ctx.role, "manageIntegrations");
    const email = String(req.body?.email ?? "")
      .trim()
      .toLowerCase();
    const status = enrichContactNow(ctx, email);
    if (status === "queued") kickEnrich(s);
    return { status, quick: quickState(ctx, email) };
  });
  route("get", `${ENRICH_API.base}/contact`, (ctx, req) => {
    const email = String(req.query?.email ?? "")
      .trim()
      .toLowerCase();
    const known = !!ctx.scope.prepare("SELECT 1 AS x FROM enrich_contacts WHERE workspace_id = @ws AND email = @email").get({ email });
    return { quick: quickState(ctx, email), enriched: known };
  });
  route("put", `${ENRICH_API.base}/auto`, (ctx, req) => {
    setAuto(ctx, req.body?.enabled === true);
    return enrichState(ctx);
  });
  app.get(ENRICH_API.admin, async (req, reply) => {
    if (!(await staffOnly(req))) return reply.status(404).send({ error: ERR.notFound });
    reply.header("cache-control", "no-store");
    return usageReport(s.db, enrichRuntime(s).limits, s.deps.now());
  });
}
