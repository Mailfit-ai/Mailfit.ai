import { EXAMPLE } from "../../shared/config.js";
import { EXTRA_ERR } from "../../shared/messages.js";
import * as accounts from "../accounts/service.js";
import * as brand from "../brand/service.js";
import * as connections from "../connections/service.js";
import { UserError } from "../context.js";
import type { Route } from "../http/route.js";
import * as exampleData from "./example-reset.js";
import { seedExampleHistory } from "./example-seed.js";

// Routes of the example data: connect it during onboarding, preview and remove it. Registered by server/app.ts.

export function registerExampleDataRoutes(route: Route) {
  // Example data: the platform and the "Exemple" ("Example") source, then the style learned from their campaigns.
  route(
    "post",
    "/api/onboarding/example",
    async (ctx) => {
      // Never fake records in a workspace that already has a real tool.
      exampleData.assertNoRealTool(ctx);
      if (!connections.platformRow(ctx)) await connections.createConnection(ctx, { provider: "example", label: EXAMPLE.companyName });
      if (!connections.listConnections(ctx, "source").some((c) => c.provider === "example_source"))
        await connections.createConnection(ctx, { provider: "example_source", label: `${EXAMPLE.companyName} (clients)` });
      if (!ctx.workspace.fromEmail) accounts.updateSenderDefaults(ctx, { fromName: EXAMPLE.companyName, fromEmail: `newsletter@${EXAMPLE.domain}` });
      // Three past newsletters with a single version (results, cumulative gain, journeys).
      const exPlatform = connections.platformRow(ctx);
      if (exPlatform?.provider === "example") seedExampleHistory(ctx, exPlatform.id);
      // The style learned from past campaigns: an AI failure does not block the onboarding (to redo in Brand).
      let brandError = "";
      const current = brand.getBrand(ctx);
      if (!current.analyzed && !current.proposal) await brand.learnBrandFromPlatform(ctx).catch((e: Error) => (brandError = e.message));
      return { ok: true, brandError };
    },
    { ai: true },
  );
  // Removing the example data: what would be deleted (confirmation), then the removal.
  route("get", "/api/workspace/example-data", (ctx) => exampleData.previewReset(ctx));
  route("post", "/api/workspace/example-data/remove", (ctx, req) => {
    if (req.body?.confirm !== true) throw new UserError(EXTRA_ERR.exampleConfirm, 400, "confirmRequired");
    return exampleData.resetWorkspace(ctx);
  });
}
