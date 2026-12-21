import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";

// AI calls and monthly AI usage.

export const aiCalls = sqliteTable("ai_calls", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  workspaceId: text("workspace_id").notNull(),
  task: text("task").notNull(),
  mode: text("mode").notNull(),
  ok: integer("ok").notNull(),
  error: text("error"),
  createdAt: text("created_at").notNull(),
});

// AI calls reserved before they are made (monthly cap per organization, AI_LIMITS).
export const aiUsage = sqliteTable("ai_usage", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  orgId: text("org_id").notNull(),
  month: text("month").notNull(),
  workspaceId: text("workspace_id").notNull(),
  task: text("task").notNull(),
  createdAt: text("created_at").notNull(),
});
