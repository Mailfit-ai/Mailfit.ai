import type { Route } from "../http/route.js";
import { requirePermission } from "../accounts/service.js";
import * as audience from "./service.js";
import { setFieldLabel } from "./labels.js";
import { UserError } from "../context.js";
import { ERR } from "../../shared/messages.js";

// Routes of what is known of the contacts: knowledge summary and contacts page. Registered by server/app.ts.

export function registerAudienceRoutes(route: Route) {
  route("get", "/api/knowledge", (ctx) => audience.knowledge(ctx));
  route("get", "/api/contacts", (ctx, req) => audience.contactsPage(ctx, req.query ?? {}));
  route("put", "/api/contacts/fields/:name/label", (ctx, req) => {
    requirePermission(ctx.role, "editNewsletters");
    // Only a field the workspace's contacts carry (Contacts tab) is named.
    if (!audience.loadAudience(ctx).dictionary.entries.some((e) => e.name === req.params.name)) throw new UserError(ERR.notFound, 404);
    return { labels: setFieldLabel(ctx, req.params.name, (req.body as { label?: unknown } | undefined)?.label) };
  });
}
