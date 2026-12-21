import * as categories from "../categories/service.js";
import type { Route } from "../http/route.js";
import * as chat from "./chat.js";
import * as newsletterImages from "./images.js";
import * as newsletters from "./service.js";

// Routes of the newsletters: list, creation, versions, cohorts, images placed in the versions, assistant thread. Registered by server/app.ts.

export function registerNewsletterRoutes(route: Route) {
  // Images placed in the versions of a newsletter (all of them, or a single one).
  route("get", "/api/newsletters/:id/images", (ctx, req) => newsletterImages.listNewsletterImages(ctx, req.params.id));
  route("post", "/api/newsletters/:id/images", (ctx, req) => newsletterImages.addNewsletterImage(ctx, req.params.id, req.body ?? {}));
  route("patch", "/api/newsletters/:id/images/:imageId", (ctx, req) =>
    newsletterImages.updateNewsletterImage(ctx, req.params.id, req.params.imageId, req.body ?? {}),
  );
  route("delete", "/api/newsletters/:id/images/:imageId", (ctx, req) => newsletterImages.removeNewsletterImage(ctx, req.params.id, req.params.imageId));
  route("get", "/api/newsletters", (ctx) => newsletters.listNewsletters(ctx));
  route("post", "/api/newsletters", (ctx, req) => newsletters.createNewsletter(ctx, req.body ?? {}));
  route("get", "/api/newsletters/:id", (ctx, req) => newsletters.getNewsletter(ctx, req.params.id));
  route("patch", "/api/newsletters/:id", (ctx, req) => {
    if (req.body?.name !== undefined) newsletters.renameNewsletter(ctx, req.params.id, String(req.body.name));
    if (req.body?.sender) newsletters.setSender(ctx, req.params.id, req.body.sender);
    if (req.body?.language !== undefined) newsletters.setNewsletterLanguage(ctx, req.params.id, req.body.language);
    if (req.body?.categoryId !== undefined) categories.setNewsletterCategory(ctx, req.params.id, req.body.categoryId ? String(req.body.categoryId) : null);
    return newsletters.getNewsletter(ctx, req.params.id);
  });
  route("delete", "/api/newsletters/:id", (ctx, req) => {
    newsletters.deleteNewsletter(ctx, req.params.id);
    return { ok: true };
  });
  route("get", "/api/newsletters/:id/versions", (ctx, req) => newsletters.listVersions(ctx, req.params.id));
  route("get", "/api/newsletters/:id/cohorts/:cohortId/sample", (ctx, req) => newsletters.sampleRecipients(ctx, req.params.id, req.params.cohortId));
  route("post", "/api/newsletters/:id/cohorts/edit", (ctx, req) => {
    newsletters.applyCohortEdits(ctx, req.params.id, req.body?.edits ?? []);
    return newsletters.getNewsletter(ctx, req.params.id);
  });
  route("post", "/api/newsletters/:id/versions/:cohortId/figures", (ctx, req) => {
    newsletters.validateFigures(ctx, req.params.id, req.params.cohortId, req.body?.figures ?? []);
    return { ok: true };
  });
  route("post", "/api/newsletters/:id/versions/:cohortId/links", (ctx, req) => {
    newsletters.validateLinks(ctx, req.params.id, req.params.cohortId, req.body?.domains ?? []);
    return { ok: true };
  });
  // Thread
  route("get", "/api/newsletters/:id/messages", (ctx, req) => chat.listMessages(ctx, req.params.id));
  route("post", "/api/newsletters/:id/messages", (ctx, req) => chat.sendMessage(ctx, req.params.id, req.body?.text), { ai: true });
  route("post", "/api/newsletters/:id/undo", (ctx, req) => chat.undoLast(ctx, req.params.id));
  route("get", "/api/newsletters/:id/messages/pending", (ctx, req) => chat.chatPending(ctx, req.params.id));
}
