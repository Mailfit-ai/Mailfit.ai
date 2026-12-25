import { sqliteTable, text, integer, index } from "drizzle-orm/sqlite-core";

// Uploaded images and the images of newsletters.

// Imported images (brand and newsletters). The file lives in storage (server/media/storage.ts) under
// storage_key. The public address contains the random id, never guessable.
export const media = sqliteTable(
  "media",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    // logo | newsletter
    usage: text("usage").notNull(),
    // Image specific to a version (newsletter and cohort) or shared (null).
    newsletterId: text("newsletter_id"),
    cohortId: text("cohort_id"),
    mime: text("mime").notNull(),
    bytes: integer("bytes").notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    alt: text("alt").notNull(),
    // ai (proposed by the AI, possibly edited) | user
    altSource: text("alt_source").notNull(),
    sha256: text("sha256").notNull(),
    storageKey: text("storage_key").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("media_ws").on(t.workspaceId, t.createdAt)],
);

// Images placed in the versions of a newsletter (cohortId null: all versions).
export const newsletterImages = sqliteTable(
  "newsletter_images",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    newsletterId: text("newsletter_id").notNull(),
    mediaId: text("media_id").notNull(),
    cohortId: text("cohort_id"),
    // top | afterIntro | beforeButton | bottom (NEWSLETTER_IMAGES.positions)
    position: text("position").notNull(),
    href: text("href"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("newsletter_images_nl").on(t.workspaceId, t.newsletterId)],
);
