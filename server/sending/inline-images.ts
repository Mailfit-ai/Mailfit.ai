import { eq } from "drizzle-orm";
import { IMAGES, LOCAL_SENDING } from "../../shared/config.js";
import type { LocalCoverage } from "../../shared/integrations.js";
import type { Ctx } from "../context.js";
import { T } from "../db/scope.js";
import type { InlineImage } from "../connectors/types.js";
import { storageOf } from "../media/service.js";

// Images uploaded to Mailfit, embedded in the email instead of loaded from this computer (local edition without a
// public address, provider with delivery.withoutPublicAddress.images). Each address of an uploaded image becomes
// cid:<content id>; an image given by an https address outside this computer stays a link.

const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif" };
const escaped = IMAGES.path.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const OUR_IMAGE = new RegExp(`https?://[^"'\\s<>()]+${escaped}/([A-Za-z0-9_-]{10,64})`, "g");

// The most the images of one email may weigh, before encoding: Mailfit's own cap and the provider's.
export function inlineLimitBytes(coverage: LocalCoverage): number {
  const provider = coverage.images ? Math.floor(coverage.images.maxEmailBytes / LOCAL_SENDING.base64Growth) : 0;
  return Math.min(LOCAL_SENDING.inlineImagesMaxBytes, provider);
}

// The HTML with its uploaded images as content ids, and the files to attach. An image missing from the workspace or
// from the storage throws: never an email with a broken image.
export async function inlineImages(ctx: Ctx, html: string): Promise<{ html: string; attachments: InlineImage[] }> {
  const ids = [...new Set([...html.matchAll(OUR_IMAGE)].map((m) => m[1]))];
  const attachments: InlineImage[] = [];
  for (const id of ids) {
    const row = ctx.scope.one(T.media, eq(T.media.id, id));
    const data = row ? await storageOf(ctx).get(row.storageKey) : null;
    if (!row || !data) throw new Error(`image ${id} introuvable`);
    attachments.push({ contentId: `${LOCAL_SENDING.contentIdPrefix}${id}`, filename: `${id}.${EXT[row.mime] ?? "img"}`, contentType: row.mime, data });
  }
  return { html: html.replace(OUR_IMAGE, (_, id: string) => `cid:${LOCAL_SENDING.contentIdPrefix}${id}`), attachments };
}
