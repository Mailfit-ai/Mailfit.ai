import { sqliteTable, text, integer, uniqueIndex, index } from "drizzle-orm/sqlite-core";

// Requests for upcoming integrations and their daily digest.

// Requests for an "upcoming" integration: one per user and provider (can be cancelled).
export const integrationInterest = sqliteTable(
  "integration_interest",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    provider: text("provider").notNull(),
    // Declared volume of emails sent per month (optional): a value from INTEREST.volumes.
    volume: text("volume"),
    // Free text of a "Mon outil n'y est pas" (my tool is not listed) request (provider = STAFF.otherProvider).
    note: text("note"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [uniqueIndex("integration_interest_user").on(t.userId, t.provider), index("integration_interest_ws").on(t.workspaceId)],
);

// Daily digests of integration requests already sent (one per UTC day).
export const interestDigests = sqliteTable("interest_digests", {
  day: text("day").primaryKey(),
  requests: integer("requests").notNull(),
  sentAt: text("sent_at").notNull(),
});
