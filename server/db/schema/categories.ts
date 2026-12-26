import { sqliteTable, text, integer, primaryKey } from "drizzle-orm/sqlite-core";

// Unsubscribe categories (migration 14).

// Migration 13: home arrival screen ("Voici ce que j'ai compris de vos contacts", here is what I understood about your contacts),
// seen once per workspace, does not come back.
// Chosen by the client ("Promotions", "Nouveautés du produit" (product updates)...): each newsletter carries one, and a
// reader can stop receiving just one category. Archived, never deleted once used.
export const categories = sqliteTable("categories", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  position: integer("position").notNull().default(0),
  archivedAt: text("archived_at"),
  createdAt: text("created_at").notNull(),
});

// Unsubscribes per category in force (an unsubscribe from everything stays in exclusions).
export const categoryUnsubscribes = sqliteTable(
  "category_unsubscribes",
  {
    workspaceId: text("workspace_id").notNull(),
    email: text("email").notNull(),
    categoryId: text("category_id").notNull(),
    reason: text("reason"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.email, t.categoryId] })],
);

// History: each unsubscribe and resubscribe of a category (newsletter statistics).
export const categoryEvents = sqliteTable("category_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  workspaceId: text("workspace_id").notNull(),
  email: text("email").notNull(),
  categoryId: text("category_id").notNull(),
  action: text("action").notNull(), // unsubscribed | resubscribed
  reason: text("reason"),
  at: text("at").notNull(),
});
