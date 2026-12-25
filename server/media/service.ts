import { languageOf } from "../../shared/locales.js";
import crypto from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { IMAGES, isApiMode } from "../../shared/config.js";
import { ERR, IMAGE_ERRORS } from "../../shared/messages.js";
import { T } from "../db/scope.js";
import { UserError, type Ctx, type Services } from "../context.js";
import { memoryStorage, type MediaStorage } from "./storage.js";
import { sniffImage } from "./sniff.js";
import { suggestImageAlt } from "../ai/tasks.js";
import { aiLogger } from "../ai/log.js";
import { getBrand } from "../brand/service.js";
import { fillPlaceholders } from "../lib/text.js";

// Uploaded images (brand logo, newsletter images).
// The text stays HTML around or over the image, never baked into it: an image carries only pixels.

// Without a configured driver (tests): in memory, one per database (the context of a request is another object).
const fallback = new WeakMap<object, MediaStorage>();
export function storageOf(s: Services): MediaStorage {
  if (s.media) return s.media;
  if (!fallback.has(s.db)) fallback.set(s.db, memoryStorage());
  return fallback.get(s.db)!;
}

type MediaUsage = "logo" | "newsletter";
const USAGES: MediaUsage[] = ["logo", "newsletter"];

export function mediaUrl(s: Services, id: string): string {
  return `${s.runtime.publicUrl}${IMAGES.path}/${id}`;
}

// Preview only: our images keep the public address of the day the HTML was rendered (send, logo). If the
// product has been served elsewhere since (another port, another domain), the preview reloads them from the current address;
// the HTML that was sent does not change.
export function rebaseMedia(html: string, publicUrl: string): string {
  const escaped = IMAGES.path.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  return html.replace(new RegExp(`https?://[^"'\\s<>/]+${escaped}/`, "g"), (m) => (m.startsWith(publicUrl) ? m : `${publicUrl}${IMAGES.path}/`));
}

type Row = typeof T.media.$inferSelect;
function view(s: Services, r: Row) {
  return {
    id: r.id,
    url: mediaUrl(s, r.id),
    usage: r.usage,
    newsletterId: r.newsletterId,
    cohortId: r.cohortId,
    mime: r.mime,
    bytes: r.bytes,
    width: r.width,
    height: r.height,
    alt: r.alt,
    altSource: r.altSource,
    createdAt: r.createdAt,
  };
}
function cleanAlt(v: unknown): string {
  return String(v ?? "")
    .replace(/\s+/g, " ")
    .replace(/\s*[\u2014\u2013]\s*/g, ", ")
    .trim()
    .slice(0, IMAGES.altMaxChars);
}

// Checks the received file: size, real type (first bytes), dimensions.
function checkImage(data: Buffer) {
  if (!data.length) throw new UserError(IMAGE_ERRORS.type, 400, "imageType");
  if (data.length > IMAGES.maxBytes)
    throw new UserError(
      fillPlaceholders(IMAGE_ERRORS.tooHeavy, { kb: Math.ceil(data.length / 1024), max: Math.floor(IMAGES.maxBytes / 1024) }),
      413,
      "imageTooHeavy",
    );
  const info = sniffImage(data);
  if (!info || !(IMAGES.types as readonly string[]).includes(info.mime)) throw new UserError(IMAGE_ERRORS.type, 400, "imageType");
  if (!info.width || !info.height || info.width * info.height > IMAGES.maxPixels)
    throw new UserError(fillPlaceholders(IMAGE_ERRORS.tooLarge, { w: info.width, h: info.height }), 400, "imageTooLarge");
  return info;
}

function checkQuota(ctx: Ctx) {
  if (ctx.scope.all(T.media).length >= IMAGES.maxPerWorkspace)
    throw new UserError(fillPlaceholders(IMAGE_ERRORS.quota, { max: IMAGES.maxPerWorkspace }), 409, "imageQuota");
}

function decode(input: unknown): Buffer {
  const raw = String(input ?? "").replace(/^data:[^,]*,/, "");
  if (!/^[A-Za-z0-9+/=\s]*$/.test(raw)) throw new UserError(IMAGE_ERRORS.type, 400, "imageType");
  return Buffer.from(raw, "base64");
}

export async function uploadImage(ctx: Ctx, input: { data?: unknown; alt?: unknown; usage?: unknown; newsletterId?: unknown; cohortId?: unknown }) {
  const usage = (USAGES as string[]).includes(String(input.usage)) ? (input.usage as MediaUsage) : "newsletter";
  // An image attached to a newsletter: the newsletter must belong to the workspace (never the identifier of another one).
  if (input.newsletterId && !ctx.scope.one(T.newsletters, eq(T.newsletters.id, String(input.newsletterId)))) throw new UserError(ERR.newsletterNotFound, 404);
  const data = decode(input.data);
  const info = checkImage(data);
  checkQuota(ctx);
  let alt = cleanAlt(input.alt);
  let altSource = "user";
  // Alt text required: proposed by the AI when the mode allows it (image reading), always editable.
  if (!alt && isApiMode(ctx.ai.mode)) {
    const brand = getBrand(ctx).profile;
    alt = await suggestImageAlt(
      ctx.ai,
      { mime: info.mime, base64: data.toString("base64") },
      { usage, brandName: brand.brandName, language: languageOf(ctx.workspace.language) },
      aiLogger(ctx),
    ).catch(() => "");
    altSource = "ai";
  }
  if (!alt) throw new UserError(IMAGE_ERRORS.altMissing, 400, "altMissing");
  return saveImage(ctx, data, info, {
    usage,
    alt,
    altSource,
    newsletterId: input.newsletterId ? String(input.newsletterId) : null,
    cohortId: input.cohortId ? String(input.cohortId) : null,
  });
}

async function saveImage(
  ctx: Ctx,
  data: Buffer,
  info: { mime: string; width: number; height: number },
  meta: { usage: MediaUsage; alt: string; altSource: string; newsletterId: string | null; cohortId: string | null },
) {
  checkQuota(ctx);
  const id = crypto.randomBytes(IMAGES.idBytes).toString("base64url");
  const storageKey = `${ctx.workspace.id}/${id}`;
  await storageOf(ctx).put(storageKey, data, info.mime);
  ctx.scope.insert(T.media, {
    id,
    usage: meta.usage,
    newsletterId: meta.newsletterId,
    cohortId: meta.cohortId,
    mime: info.mime,
    bytes: data.length,
    width: info.width,
    height: info.height,
    alt: meta.alt,
    altSource: meta.altSource,
    sha256: crypto.createHash("sha256").update(data).digest("hex"),
    storageKey,
    createdBy: ctx.userId,
    createdAt: new Date().toISOString(),
  });
  return view(ctx, ctx.scope.one(T.media, eq(T.media.id, id))!);
}

// A logo found on the client's site, copied into the workspace's images (never a link to the site, which breaks).
// Checked like an upload; the same file read again gives back the same image.
export async function importLogo(ctx: Ctx, data: Buffer, alt: string) {
  const info = checkImage(data);
  const sha256 = crypto.createHash("sha256").update(data).digest("hex");
  const same = ctx.scope.one(T.media, and(eq(T.media.sha256, sha256), eq(T.media.usage, "logo"))!);
  if (same) return view(ctx, same);
  return saveImage(ctx, data, info, { usage: "logo", alt: cleanAlt(alt) || "logo", altSource: "site", newsletterId: null, cohortId: null });
}

// An image of this workspace, from its public address (a logo chosen on the screen after an upload).
export function imageByUrl(ctx: Ctx, url: string) {
  const id = String(url).split(`${IMAGES.path}/`)[1] ?? "";
  const r = /^[A-Za-z0-9_-]{10,64}$/.test(id) ? ctx.scope.one(T.media, eq(T.media.id, id)) : undefined;
  return r && mediaUrl(ctx, r.id) === url ? view(ctx, r) : null;
}

export function listImages(ctx: Ctx, q: { usage?: string; newsletterId?: string } = {}) {
  const conds = [q.usage ? eq(T.media.usage, q.usage) : undefined, q.newsletterId ? eq(T.media.newsletterId, q.newsletterId) : undefined].filter(
    Boolean,
  ) as any[];
  return ctx.scope.all(T.media, conds.length ? and(...conds) : undefined, [desc(T.media.createdAt)]).map((r) => view(ctx, r));
}

function own(ctx: Ctx, id: string): Row {
  const r = ctx.scope.one(T.media, eq(T.media.id, String(id)));
  if (!r) throw new UserError(IMAGE_ERRORS.notFound, 404, "imageNotFound");
  return r;
}

export function updateImage(ctx: Ctx, id: string, input: { alt?: unknown; cohortId?: unknown }) {
  const r = own(ctx, id);
  const set: Partial<Row> = {};
  if (input.alt !== undefined) {
    const alt = cleanAlt(input.alt);
    if (!alt) throw new UserError(IMAGE_ERRORS.altMissing, 400, "altMissing");
    set.alt = alt;
    set.altSource = "user";
  }
  // Specific to one version (cohort) or shared by all (null).
  if (input.cohortId !== undefined) set.cohortId = input.cohortId ? String(input.cohortId) : null;
  if (Object.keys(set).length) ctx.scope.update(T.media, set, eq(T.media.id, r.id));
  return view(ctx, own(ctx, id));
}

// An image in use (brand logo, version of a newsletter) is not deleted: emails already
// sent point to its address.
export async function deleteImage(ctx: Ctx, id: string) {
  const r = own(ctx, id);
  const inBrand = JSON.stringify(getBrand(ctx).profile).includes(r.id);
  const inVersion = ctx.db.$client
    .prepare("SELECT 1 FROM versions WHERE workspace_id = ? AND (content LIKE ? OR html LIKE ?) LIMIT 1")
    .get(ctx.workspace.id, `%${r.id}%`, `%${r.id}%`);
  const placed = ctx.scope.one(T.newsletterImages, eq(T.newsletterImages.mediaId, r.id));
  if (inBrand || inVersion || placed) throw new UserError(IMAGE_ERRORS.inUse, 409, "imageInUse");
  ctx.scope.delete(T.media, eq(T.media.id, r.id));
  await storageOf(ctx).remove(r.storageKey);
  return { ok: true };
}

// Public route: the random identifier is enough (it is the address that email clients read).
export async function readPublicImage(s: Services, id: string) {
  if (!/^[A-Za-z0-9_-]{10,64}$/.test(id)) return null;
  const r = s.db.$client.prepare("SELECT mime, storage_key AS storageKey FROM media WHERE id = ?").get(id) as { mime: string; storageKey: string } | undefined;
  if (!r) return null;
  const data = await storageOf(s).get(r.storageKey);
  return data ? { mime: r.mime, data } : null;
}

// Weight of a version's images (what the email client downloads): identifiers found in the HTML.
export function imagesWeight(ctx: Ctx, html: string): { bytes: number; count: number; heavy: boolean } {
  const ids = [...new Set([...html.matchAll(new RegExp(`${IMAGES.path}/([A-Za-z0-9_-]{10,64})`, "g"))].map((m) => m[1]))];
  let bytes = 0;
  for (const id of ids) bytes += ctx.scope.one(T.media, eq(T.media.id, id))?.bytes ?? 0;
  return { bytes, count: ids.length, heavy: bytes > IMAGES.emailImagesWarnBytes };
}
