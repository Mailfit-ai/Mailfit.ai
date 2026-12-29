import { requirePermission } from "../accounts/service.js";
import { aiSettingsView, clearAiSettings, saveAiSettings, testAiSettings } from "../ai/settings.js";
import type { Ctx, Services } from "../context.js";
import { editionAllows } from "../env.js";
import { publicAddressView, savePublicAddress } from "../sending/local-address.js";
import { deleteSetting, hasSecret, writeSetting } from "./settings.js";
import type { Route } from "../http/route.js";

// Settings of the installation itself (self-hosted edition only; the hosted edition has no such route): the AI provider,
// the public address used in emails, the enrichment key. Owners and administrators only. Keys never come back.

const INSTANCE_API = "/api/instance";

export function registerInstanceRoutes(route: Route, s: Services) {
  if (!editionAllows("userAiSettings")) return;
  const view = (ctx: Ctx) => ({
    ai: aiSettingsView(ctx.db, s.ai),
    publicAddress: editionAllows("localAddressGuard") ? publicAddressView(ctx) : null,
    enrich: editionAllows("userEnrichKey") ? { hasKey: hasSecret(ctx.db, "enrich") } : null,
  });
  const owner = (ctx: Ctx) => requirePermission(ctx.role, "manageOrganization");

  route("get", INSTANCE_API, (ctx) => {
    owner(ctx);
    return view(ctx);
  });
  route("put", `${INSTANCE_API}/ai`, (ctx, req) => {
    owner(ctx);
    saveAiSettings(ctx.db, ctx.masterKey, req.body ?? {}, ctx.deps.now());
    return view(ctx);
  });
  route("delete", `${INSTANCE_API}/ai`, (ctx) => {
    owner(ctx);
    clearAiSettings(ctx.db);
    return view(ctx);
  });
  // A real tiny call with what the form holds, saved or not.
  route(
    "post",
    `${INSTANCE_API}/ai/test`,
    (ctx, req) => {
      owner(ctx);
      return testAiSettings(ctx.db, ctx.masterKey, req.body ?? {}, ctx.deps.fetch);
    },
    { ai: true },
  );
  route("put", `${INSTANCE_API}/public-address`, (ctx, req) => {
    owner(ctx);
    savePublicAddress(ctx.db, req.body?.url, ctx.deps.now());
    return view(ctx);
  });
  route("put", `${INSTANCE_API}/enrich-key`, (ctx, req) => {
    owner(ctx);
    const key = String(req.body?.apiKey ?? "")
      .trim()
      .slice(0, 500);
    if (key) writeSetting(ctx.db, "enrich", {}, { secret: key, masterKey: ctx.masterKey, now: ctx.deps.now() });
    else deleteSetting(ctx.db, "enrich");
    return view(ctx);
  });
}
