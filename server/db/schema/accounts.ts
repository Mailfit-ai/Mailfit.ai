import { sqliteTable, text, integer, primaryKey } from "drizzle-orm/sqlite-core";

// Preferences, terms acceptances, product emails, single-use links.

// A user's preferences: language of the UI and of product emails, last organization opened.
export const userPrefs = sqliteTable("user_prefs", {
  userId: text("user_id").primaryKey(),
  locale: text("locale"),
  lastOrgId: text("last_org_id"),
  updatedAt: text("updated_at").notNull(),
});

// Terms acceptance at signup: version of the legal pages (LEGAL.termsVersion) and date.
export const termsAcceptances = sqliteTable(
  "terms_acceptances",
  {
    userId: text("user_id").notNull(),
    version: text("version").notNull(),
    acceptedAt: text("accepted_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.version] })],
);

// Log of product emails in development ("journal" driver), readable at /dev/emails.
export const productMailLog = sqliteTable("product_mail_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind").notNull(),
  toEmail: text("to_email").notNull(),
  lang: text("lang").notNull(),
  subject: text("subject").notNull(),
  html: text("html").notNull(),
  text: text("text").notNull(),
  createdAt: text("created_at").notNull(),
});

// Signed links already served (token fingerprint): a link works only once.
export const usedLinks = sqliteTable("used_links", {
  hash: text("hash").primaryKey(),
  kind: text("kind").notNull(),
  usedAt: text("used_at").notNull(),
});
