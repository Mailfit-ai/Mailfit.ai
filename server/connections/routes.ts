import { type Route, importLimit } from "../http/route.js";
import * as connections from "./service.js";

// Routes of the integrations: connect, test, sync, disconnect, reconnect, history, help choosing fields. Registered by server/app.ts.

export function registerConnectionRoutes(route: Route) {
  route("get", "/api/connections", (ctx, req) => connections.listConnections(ctx, req.query.kind));
  route("post", "/api/connections/test", (ctx, req) => connections.testConnection(ctx, req.body ?? {}), importLimit);
  route("post", "/api/connections", (ctx, req) => connections.createConnection(ctx, req.body ?? {}), importLimit);
  route("patch", "/api/connections/:id", (ctx, req) => connections.updateConnection(ctx, req.params.id, req.body ?? {}), importLimit);
  route("delete", "/api/connections/:id", (ctx, req) => {
    connections.deleteConnection(ctx, req.params.id);
    return { ok: true };
  });
  route("post", "/api/connections/:id/sync", (ctx, req) => connections.syncConnection(ctx, req.params.id));
  route("post", "/api/connections/:id/disconnect", (ctx, req) => connections.disconnectConnection(ctx, req.params.id));
  route("post", "/api/connections/:id/reconnect", (ctx, req) => connections.reconnectConnection(ctx, req.params.id, req.body ?? {}), importLimit);
  route("get", "/api/connections/:id/history", (ctx, req) => connections.connectionHistory(ctx, req.params.id));
  route("post", "/api/connections/discover", (ctx, req) => connections.discoverConnection(ctx, req.body ?? {}));
  route("get", "/api/connections/policy", () => connections.DISCONNECT_POLICY);
}
