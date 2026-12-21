import { sqliteTable, text, integer, primaryKey } from "drizzle-orm/sqlite-core";

// Direct send: contact book, unsubscribe, notifications.

// Contact book of the workspace (direct send). Status: CONTACT_STATUSES (shared/config/sending.ts).
export const contacts = sqliteTable(
  "contacts",
  {
    workspaceId: text("workspace_id").notNull(),
    email: text("email").notNull(),
    status: text("status").notNull(),
    // Source that brought the person in (integration label).
    source: text("source"),
    firstSeenAt: text("first_seen_at").notNull(),
    statusChangedAt: text("status_changed_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.email] })],
);

// History of a contact's status changes.
export const contactEvents = sqliteTable("contact_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  workspaceId: text("workspace_id").notNull(),
  email: text("email").notNull(),
  fromStatus: text("from_status"),
  toStatus: text("to_status").notNull(),
  reason: text("reason"),
  at: text("at").notNull(),
});

// Snapshot at each sync (curve of the number of contacts).
export const contactSnapshots = sqliteTable("contact_snapshots", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  workspaceId: text("workspace_id").notNull(),
  at: text("at").notNull(),
  total: integer("total").notNull(),
  subscribed: integer("subscribed").notNull(),
  unsubscribed: integer("unsubscribed").notNull(),
  bounced: integer("bounced").notNull(),
  complained: integer("complained").notNull(),
  excluded: integer("excluded").notNull(),
  bySource: text("by_source").notNull().default("{}"),
});

// Unsubscribe token: random, specific to one person of one workspace, with no personal data.
export const unsubscribeTokens = sqliteTable("unsubscribe_tokens", {
  token: text("token").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  email: text("email").notNull(),
  createdAt: text("created_at").notNull(),
});

// Events received from providers (direct send): delivered, opened, clicked, bounced, complained.
export const sendEvents = sqliteTable("send_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  workspaceId: text("workspace_id").notNull(),
  newsletterId: text("newsletter_id").notNull(),
  cohortId: text("cohort_id").notNull(),
  email: text("email").notNull(),
  type: text("type").notNull(),
  at: text("at").notNull(),
  providerEventId: text("provider_event_id").notNull(),
  detail: text("detail"),
});

// Address that receives notifications from a sending tool (one per integration).
export const webhookEndpoints = sqliteTable("webhook_endpoints", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  connectionId: text("connection_id").notNull(),
  provider: text("provider").notNull(),
  // Resend: signing secret (encrypted). SES: expected SNS topic (TopicArn).
  secretEnc: text("secret_enc"),
  topicArn: text("topic_arn"),
  confirmedAt: text("confirmed_at"),
  lastEventAt: text("last_event_at"),
  createdAt: text("created_at").notNull(),
});
