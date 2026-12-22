import { type Route, importLimit } from "../http/route.js";
import * as exclusions from "./service.js";

// Routes of the exclusion list (addresses and domains that never receive a newsletter). Registered by server/app.ts.

export function registerExclusionRoutes(route: Route) {
  // Exclusions
  route("get", "/api/exclusions", (ctx) => exclusions.listExclusions(ctx));
  route(
    "post",
    "/api/exclusions",
    (ctx, req) => exclusions.addExclusions(ctx, String(req.body?.kind ?? ""), req.body?.values ?? [], req.body?.reason ?? ""),
    importLimit,
  );
  route("delete", "/api/exclusions/:id", (ctx, req) => {
    exclusions.deleteExclusion(ctx, req.params.id);
    return { ok: true };
  });
}
