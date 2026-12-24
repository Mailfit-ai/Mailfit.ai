import { eq } from "drizzle-orm";
import { T } from "../db/scope.js";
import { requirePermission } from "../accounts/service.js";
import { addTraitFromText, currentInsights, deleteTrait, disableGender, enableGender, proposeTraits, refreshInsights, setOverride, updateTrait } from "./ai.js";
import { membersOf, rankBranches } from "./branches.js";
import { contactCard, ensureGraph, invalidateGraph } from "./service.js";
import { contactsCsv, contactsTable, emailAt, graphPoints } from "./table.js";
import type { Route } from "../http/route.js";
import { arrivalState, graphState } from "./state.js";

// Routes of the contact graph: state, arrival of the data, traits, insights, branches, contacts table. Registered by server/app.ts.

export function registerGraphRoutes(route: Route) {
  route("get", "/api/graph/arrival", (ctx) => arrivalState(ctx));
  route("post", "/api/graph/arrival/seen", (ctx) => {
    if (!ctx.scope.one(T.workspaceOnboarding, eq(T.workspaceOnboarding.workspaceId, ctx.workspace.id)))
      ctx.scope.insert(T.workspaceOnboarding, { arrivalSeenAt: new Date().toISOString() }, { ignoreConflict: true });
    return { ok: true };
  });
  route("get", "/api/graph", (ctx) => graphState(ctx));
  // Manual rerun of a snapshot.
  route("post", "/api/graph/rebuild", (ctx) => {
    requirePermission(ctx.role, "editNewsletters");
    invalidateGraph(ctx.workspace.id);
    ensureGraph(ctx, { trigger: "manual", forceRun: true });
    return graphState(ctx);
  });
  route("get", "/api/graph/points", (ctx, req) => graphPoints(ctx, req.query ?? {}));
  route("get", "/api/graph/contacts", (ctx, req) => contactsTable(ctx, req.query ?? {}));
  route("get", "/api/graph/contacts.csv", (ctx, req, reply) => {
    const csv = contactsCsv(ctx, req.query ?? {});
    return reply.header("Content-Type", "text/csv; charset=utf-8").header("Content-Disposition", 'attachment; filename="contacts.csv"').send(csv);
  });
  route("get", "/api/graph/contact", (ctx, req) => contactCard(ctx, req.query?.email !== undefined ? String(req.query.email) : emailAt(ctx, req.query?.i)));
  route("get", "/api/graph/members", (ctx, req) => {
    const emails = membersOf(ctx, String(req.query?.axis ?? ""), Number(req.query?.value));
    return { count: emails.length };
  });
  route("post", "/api/graph/branches", (ctx, req) => rankBranches(ctx, String(req.body?.brief ?? "")), { ai: true });
  route("post", "/api/graph/traits/propose", (ctx, req) => proposeTraits(ctx, { force: req.body?.force === true }), { ai: true });
  route("post", "/api/graph/traits", (ctx, req) => addTraitFromText(ctx, String(req.body?.text ?? "")), { ai: true });
  route("patch", "/api/graph/traits/:id", (ctx, req) => updateTrait(ctx, req.params.id, req.body ?? {}));
  route("delete", "/api/graph/traits/:id", (ctx, req) => {
    deleteTrait(ctx, req.params.id);
    return { ok: true };
  });
  route("get", "/api/graph/insights", (ctx) => currentInsights(ctx));
  route("post", "/api/graph/insights/refresh", (ctx, req) => refreshInsights(ctx, { force: req.body?.force === true }), { ai: true });
  route("post", "/api/graph/gender", (ctx) => enableGender(ctx), { ai: true });
  route("delete", "/api/graph/gender", (ctx) => disableGender(ctx));
  route("put", "/api/graph/overrides", (ctx, req) => setOverride(ctx, req.body ?? {}));
}
