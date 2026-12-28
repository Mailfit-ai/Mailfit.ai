import { sqliteTable, text, primaryKey } from "drizzle-orm/sqlite-core";

// Company enrichment: quick lookups.

export const enrichQuick = sqliteTable(
  "enrich_quick",
  {
    workspaceId: text("workspace_id").notNull(),
    orgId: text("org_id").notNull(),
    email: text("email").notNull(),
    domain: text("domain").notNull(),
    status: text("status").notNull(),
    reason: text("reason"),
    waitUntil: text("wait_until"),
    createdAt: text("created_at").notNull(),
    doneAt: text("done_at"),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.email] })],
);
