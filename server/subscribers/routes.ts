import type { Route } from "../http/route.js";
import * as subscribers from "./service.js";

// Routes of the contact book of direct send: rule, list, history of a contact, erasure. Registered by server/app.ts.

export function registerSubscriberRoutes(route: Route) {
  route("put", "/api/subscribers/rule", (ctx, req) => subscribers.setRule(ctx, req.body ?? {}));
  route("get", "/api/subscribers", (ctx, req) => subscribers.addressBook(ctx, req.query ?? {}));
  route("get", "/api/subscribers/history", (ctx, req) => subscribers.contactHistory(ctx, String(req.query?.email ?? "")));
  route("post", "/api/subscribers/erase", (ctx, req) => {
    subscribers.eraseContact(ctx, String(req.body?.email ?? ""));
    return { ok: true };
  });
}
