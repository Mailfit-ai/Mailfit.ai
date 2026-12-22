import { LIMITS } from "../../shared/config.js";
import { BrandProfileSchema, type BrandProfile } from "../../shared/types.js";
import type { Route } from "../http/route.js";
import * as brand from "./service.js";

// Routes of the brand: reading it from past campaigns or the site, ready-made styles, live preview. Registered by server/app.ts.

export function registerBrandRoutes(route: Route) {
  route("get", "/api/brand", (ctx) => {
    const b = brand.getBrand(ctx);
    return { ...b, preview: brand.brandPreview(b.profile), proposalPreview: b.proposal ? brand.brandPreview(b.proposal.profile) : null };
  });
  route("post", "/api/brand/learn", (ctx) => brand.learnBrandFromPlatform(ctx), { ai: true });
  route("post", "/api/brand/analyze", (ctx, req) => brand.analyzeBrandSamples(ctx, req.body?.samples ?? []), { ai: true, bodyLimit: LIMITS.brandBodyBytes });
  route("put", "/api/brand", (ctx, req) => brand.saveBrand(ctx, BrandProfileSchema.parse(req.body?.profile) as BrandProfile));
  // A change proposed by the AI only applies after validation.
  route("post", "/api/brand/proposal/accept", (ctx, req) =>
    brand.acceptProposalParts(
      ctx,
      Array.isArray(req.body?.parts) ? req.body.parts.map(String) : undefined,
      req.body?.choice && typeof req.body.choice === "object" ? req.body.choice : undefined,
    ),
  );
  route("delete", "/api/brand/proposal", (ctx) => brand.dismissProposal(ctx));
  // Design without history: read the website, ready-made styles, live preview.
  route("get", "/api/brand/site-suggestion", (ctx) => brand.siteSuggestion(ctx));
  route("post", "/api/brand/site", (ctx, req) => brand.learnBrandFromSite(ctx, String(req.body?.url ?? "")), { ai: true });
  route("get", "/api/brand/styles", (ctx, req) => brand.styleGallery(ctx, req.query ?? {}));
  route("post", "/api/brand/styles/:id", (ctx, req) => brand.proposeStyle(ctx, req.params.id, req.body?.accent));
  route("post", "/api/brand/preview", (ctx, req) => ({ html: brand.livePreview(BrandProfileSchema.parse(req.body?.profile) as BrandProfile) }));
}
