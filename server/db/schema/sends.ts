import { sqliteTable, text, integer, primaryKey, uniqueIndex, index } from "drizzle-orm/sqlite-core";

// Sends: per-cohort campaigns, test campaigns and their statistics.

export const sends = sqliteTable(
  "sends",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    workspaceId: text("workspace_id").notNull(),
    newsletterId: text("newsletter_id").notNull(),
    email: text("email").notNull(),
    cohortId: text("cohort_id").notNull(),
    versionId: text("version_id").notNull(),
    // pending | sending | sent | failed | skipped | uncertain | delegated
    status: text("status").notNull(),
    providerMessageId: text("provider_message_id"),
    error: text("error"),
    attempts: integer("attempts").notNull().default(0),
    // Direct send: values of this person's personal fields (only those used by tags), JSON.
    vars: text("vars"),
    updatedAt: text("updated_at").notNull(),
  },
  // Never the same email twice to the same address for the same newsletter.
  (t) => [uniqueIndex("sends_newsletter_email").on(t.newsletterId, t.email), index("sends_status").on(t.newsletterId, t.status)],
);

// Campaign sending: one row per cohort, each step recorded so a resume makes no duplicate.
export const campaignSends = sqliteTable(
  "campaign_sends",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    newsletterId: text("newsletter_id").notNull(),
    cohortId: text("cohort_id").notNull(),
    // pending | list_ready | campaign_ready | sending | sent | draft_ready | failed | uncertain
    status: text("status").notNull(),
    listId: text("list_id"),
    campaignId: text("campaign_id"),
    recipients: integer("recipients").notNull().default(0),
    missing: integer("missing").notNull().default(0),
    error: text("error"),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [uniqueIndex("campaign_sends_unique").on(t.newsletterId, t.cohortId)],
);

// Test campaigns (one per cohort), separate from the real send.
export const testCampaigns = sqliteTable(
  "test_campaigns",
  {
    workspaceId: text("workspace_id").notNull(),
    newsletterId: text("newsletter_id").notNull(),
    cohortId: text("cohort_id").notNull(),
    campaignId: text("campaign_id").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.newsletterId, t.cohortId] })],
);

export const campaignStats = sqliteTable(
  "campaign_stats",
  {
    workspaceId: text("workspace_id").notNull(),
    newsletterId: text("newsletter_id").notNull(),
    cohortId: text("cohort_id").notNull(),
    data: text("data").notNull(), // JSON Partial<Record<StatKey, number>>
    fetchedAt: text("fetched_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.newsletterId, t.cohortId] })],
);
