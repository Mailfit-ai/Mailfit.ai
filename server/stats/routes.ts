import type { Route } from "../http/route.js";
import * as stats from "./service.js";

// Routes of the statistics of sent newsletters. Registered by server/app.ts.

export function registerStatsRoutes(route: Route) {
  // Statistics
  route("get", "/api/stats", (ctx) => stats.listSent(ctx));
  route("get", "/api/stats/overview", (ctx) => stats.statsOverview(ctx));
  route("get", "/api/stats/:id", (ctx, req) => stats.newsletterStats(ctx, req.params.id, req.query?.refresh === "1"));
}
