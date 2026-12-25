import { and, asc, eq } from "drizzle-orm";
import { NEWSLETTER_IMAGES, HOLDOUT, type ImagePosition } from "../../shared/config.js";
import { ERR, IMAGE_ERRORS } from "../../shared/messages.js";
import type { ImageRef, RenderBlock, VersionContent } from "../../shared/types.js";
import { T } from "../db/scope.js";
import { UserError, type Ctx } from "../context.js";
import { blocksForCohort, type RenderContent } from "../render/email.js";
import { mediaUrl } from "../media/service.js";
import { requirePermission } from "../accounts/service.js";
import { uuidId } from "../lib/ids.js";
import { fillPlaceholders } from "../lib/text.js";

// Images of the versions: an image is placed in one version, or in all of them
// (cohort null). The text written or edited by the AI never contains an image: they are added at render time
// (preview, test, send), at their position, then filtered per version (blocksForCohort).

export interface PlacedImage {
  id: string;
  mediaId: string;
  cohortId: string | null;
  position: ImagePosition;
  href: string | null;
  image: ImageRef;
  bytes: number;
}

function nlRow(ctx: Ctx, newsletterId: string) {
  const row = ctx.scope.one(T.newsletters, eq(T.newsletters.id, newsletterId));
  if (!row) throw new UserError(ERR.newsletterNotFound, 404);
  return row;
}

function editable(ctx: Ctx, newsletterId: string) {
  requirePermission(ctx.role, "editNewsletters");
  const row = nlRow(ctx, newsletterId);
  if (row.status !== "draft") throw new UserError(ERR.notEditable, 409);
  return row;
}

export function listNewsletterImages(ctx: Ctx, newsletterId: string): PlacedImage[] {
  nlRow(ctx, newsletterId);
  const rows = ctx.scope.all(T.newsletterImages, eq(T.newsletterImages.newsletterId, newsletterId), [asc(T.newsletterImages.createdAt)]);
  const out: PlacedImage[] = [];
  for (const r of rows) {
    const m = ctx.scope.one(T.media, eq(T.media.id, r.mediaId));
    if (!m) continue;
    out.push({
      id: r.id,
      mediaId: r.mediaId,
      cohortId: r.cohortId,
      position: r.position as ImagePosition,
      href: r.href,
      bytes: m.bytes,
      image: {
        mediaId: m.id,
        src: mediaUrl(ctx, m.id),
        alt: m.alt,
        width: m.width,
        height: m.height,
        cohortId: r.cohortId,
        ...(r.href ? { href: r.href } : {}),
      },
    });
  }
  return out;
}

function checkPosition(v: unknown): ImagePosition {
  const p = String(v ?? NEWSLETTER_IMAGES.defaultPosition);
  if (!(NEWSLETTER_IMAGES.positions as readonly string[]).includes(p)) throw new UserError(IMAGE_ERRORS.badPosition, 400);
  return p as ImagePosition;
}

function checkCohort(ctx: Ctx, newsletterId: string, cohortId: unknown): string | null {
  if (cohortId === null || cohortId === undefined || cohortId === "") return null;
  const id = String(cohortId);
  const known = ctx.scope.one(T.versions, and(eq(T.versions.newsletterId, newsletterId), eq(T.versions.cohortId, id))!);
  if (!known && id !== HOLDOUT.cohortId) throw new UserError(IMAGE_ERRORS.badVersion, 400);
  return id;
}

function checkHref(v: unknown): string | null {
  const s = String(v ?? "").trim();
  return /^https:\/\/[^\s"'<>`\\]+$/.test(s) ? s.slice(0, 2000) : null;
}

export function addNewsletterImage(ctx: Ctx, newsletterId: string, input: { mediaId?: unknown; cohortId?: unknown; position?: unknown; href?: unknown }) {
  editable(ctx, newsletterId);
  const media = ctx.scope.one(T.media, eq(T.media.id, String(input.mediaId ?? "")));
  if (!media) throw new UserError(IMAGE_ERRORS.notFound, 404, "imageNotFound");
  if (ctx.scope.all(T.newsletterImages, eq(T.newsletterImages.newsletterId, newsletterId)).length >= NEWSLETTER_IMAGES.maxPerNewsletter)
    throw new UserError(fillPlaceholders(IMAGE_ERRORS.tooMany, { max: NEWSLETTER_IMAGES.maxPerNewsletter }), 409);
  const id = uuidId("ni");
  ctx.scope.insert(T.newsletterImages, {
    id,
    newsletterId,
    mediaId: media.id,
    cohortId: checkCohort(ctx, newsletterId, input.cohortId),
    position: checkPosition(input.position),
    href: checkHref(input.href),
    createdAt: new Date().toISOString(),
  });
  return listNewsletterImages(ctx, newsletterId);
}

export function updateNewsletterImage(ctx: Ctx, newsletterId: string, id: string, input: { cohortId?: unknown; position?: unknown; href?: unknown }) {
  editable(ctx, newsletterId);
  const cond = and(eq(T.newsletterImages.newsletterId, newsletterId), eq(T.newsletterImages.id, id))!;
  if (!ctx.scope.one(T.newsletterImages, cond)) throw new UserError(IMAGE_ERRORS.notFound, 404, "imageNotFound");
  const set: Record<string, unknown> = {};
  if (input.position !== undefined) set.position = checkPosition(input.position);
  if (input.cohortId !== undefined) set.cohortId = checkCohort(ctx, newsletterId, input.cohortId);
  if (input.href !== undefined) set.href = checkHref(input.href);
  if (Object.keys(set).length) ctx.scope.update(T.newsletterImages, set, cond);
  return listNewsletterImages(ctx, newsletterId);
}

export function removeNewsletterImage(ctx: Ctx, newsletterId: string, id: string) {
  editable(ctx, newsletterId);
  const cond = and(eq(T.newsletterImages.newsletterId, newsletterId), eq(T.newsletterImages.id, id))!;
  if (!ctx.scope.one(T.newsletterImages, cond)) throw new UserError(IMAGE_ERRORS.notFound, 404, "imageNotFound");
  ctx.scope.delete(T.newsletterImages, cond);
  return listNewsletterImages(ctx, newsletterId);
}

// Places the images at their position: at the top, after the first paragraph, before the first button, at the bottom.
function placeImages(content: VersionContent, images: PlacedImage[], cohortId: string): RenderContent {
  const of = (p: ImagePosition): RenderBlock[] => images.filter((i) => i.position === p).map((i) => ({ type: "image", image: i.image }));
  const firstParagraph = content.blocks.findIndex((b) => b.type === "paragraph");
  const firstButton = content.blocks.findIndex((b) => b.type === "button");
  const out: RenderBlock[] = [...of("top"), ...(firstParagraph < 0 ? of("afterIntro") : [])];
  content.blocks.forEach((b, i) => {
    if (i === firstButton) out.push(...of("beforeButton"));
    out.push(b);
    if (i === firstParagraph) out.push(...of("afterIntro"));
  });
  if (firstButton < 0) out.push(...of("beforeButton"));
  out.push(...of("bottom"));
  return { ...content, blocks: blocksForCohort(out, cohortId) };
}

// Render-ready content of a version: the version's text and the newsletter's images.
export function withImages(ctx: Ctx, newsletterId: string, cohortId: string, content: VersionContent): RenderContent {
  const images = ctx.scope.all(T.newsletterImages, eq(T.newsletterImages.newsletterId, newsletterId));
  if (!images.length) return content;
  return placeImages(content, listNewsletterImages(ctx, newsletterId), cohortId);
}
