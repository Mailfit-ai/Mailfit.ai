import type { Route } from "../http/route.js";
import * as categories from "./service.js";

// Routes of the unsubscribe categories. Registered by server/app.ts.

export function registerCategoryRoutes(route: Route) {
  // Unsubscribe categories of the workspace.
  route("get", "/api/categories", (ctx, req) => categories.listCategories(ctx, { archived: req.query?.archived === "1" }));
  route("post", "/api/categories", (ctx, req) => categories.createCategory(ctx, req.body ?? {}));
  route("patch", "/api/categories/:id", (ctx, req) => categories.updateCategory(ctx, req.params.id, req.body ?? {}));
  route("post", "/api/categories/:id/move", (ctx, req) => categories.moveCategory(ctx, req.params.id, Number(req.body?.delta) || 0));
  route("delete", "/api/categories/:id", (ctx, req) => categories.deleteCategory(ctx, req.params.id));
}
