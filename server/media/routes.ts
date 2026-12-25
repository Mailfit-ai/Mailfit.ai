import { IMAGES } from "../../shared/config.js";
import type { Route } from "../http/route.js";
import * as media from "./service.js";

// Routes of the image library of the workspace. Registered by server/app.ts.

export function registerMediaRoutes(route: Route) {
  // Images (brand and newsletters). Sent as base64 after resizing in the browser.
  const mediaLimit = { bodyLimit: Math.ceil(IMAGES.maxBytes * 1.4) + 4096, ai: true };
  route("post", "/api/media", (ctx, req) => media.uploadImage(ctx, req.body ?? {}), mediaLimit);
  route("get", "/api/media", (ctx, req) => media.listImages(ctx, req.query ?? {}));
  route("patch", "/api/media/:id", (ctx, req) => media.updateImage(ctx, req.params.id, req.body ?? {}));
  route("delete", "/api/media/:id", (ctx, req) => media.deleteImage(ctx, req.params.id));
}
