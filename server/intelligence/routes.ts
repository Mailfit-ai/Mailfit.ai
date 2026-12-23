import type { Route } from "../http/route.js";
import * as newsletters from "../newsletters/service.js";
import * as intelligence from "./levers.js";
import * as memory from "./memory.js";

// Routes of the account intelligence: data map, levers, account memory and its proposals. Registered by server/app.ts.

export function registerIntelligenceRoutes(route: Route) {
  route("get", "/api/data-map", (ctx) => intelligence.getDataMap(ctx));
  route("post", "/api/data-map/refresh", (ctx, req) => intelligence.refreshDataMap(ctx, { force: req.body?.force === true }), { ai: true });
  route("post", "/api/levers", (ctx, req) => intelligence.addLeverFromText(ctx, String(req.body?.text ?? "")), { ai: true });
  route("patch", "/api/levers/:id", (ctx, req) => intelligence.updateLever(ctx, req.params.id, req.body ?? {}));
  route("delete", "/api/levers/:id", (ctx, req) => {
    intelligence.deleteLever(ctx, req.params.id);
    return { ok: true };
  });
  route("post", "/api/levers/:id/ambiguities/:ambId", (ctx, req) =>
    intelligence.answerAmbiguity(ctx, req.params.id, req.params.ambId, String(req.body?.answer ?? "")),
  );
  route("get", "/api/memory", (ctx) => memory.listMemory(ctx));
  route("post", "/api/memory", (ctx, req) => memory.addMemory(ctx, req.body ?? {}));
  route("patch", "/api/memory/:id", (ctx, req) => memory.updateMemory(ctx, req.params.id, req.body ?? {}));
  route("post", "/api/memory/:id/validate", (ctx, req) => memory.validateMemory(ctx, req.params.id, req.body ?? {}));
  route("delete", "/api/memory/:id", (ctx, req) => {
    memory.deleteMemory(ctx, req.params.id);
    return { ok: true };
  });
  route("get", "/api/newsletters/:id/memory-proposals", (ctx, req) => {
    newsletters.getNlRow(ctx, req.params.id);
    return memory.proposedFor(ctx, req.params.id);
  });
}
