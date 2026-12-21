import { sqliteTable, text, integer, uniqueIndex, index } from "drizzle-orm/sqlite-core";

// Brand, newsletters, their versions and archives, exclusions and the assistant thread.

export const brandProfiles = sqliteTable("brand_profiles", {
  workspaceId: text("workspace_id").primaryKey(),
  data: text("data").notNull(), // JSON BrandProfile
  samples: text("samples").notNull(), // JSON string[]
  learnedFrom: text("learned_from").notNull().default("manual"), // platform | manual
  updatedAt: text("updated_at").notNull(),
  // Profile proposed by the AI, applied only after the user validates it (JSON { profile, samples, learnedFrom }).
  proposal: text("proposal"),
});

export const newsletters = sqliteTable("newsletters", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  name: text("name").notNull(),
  brief: text("brief").notNull(), // JSON Brief
  cohorts: text("cohorts").notNull(), // JSON Cohort[]
  questions: text("questions").notNull(), // JSON CohortQuestion[]
  status: text("status").notNull(), // draft | scheduled | launching | sending | paused | awaiting_provider | attention | done
  platformConnectionId: text("platform_connection_id"),
  fromEmail: text("from_email"),
  fromName: text("from_name"),
  replyTo: text("reply_to"),
  sentAt: text("sent_at"),
  // Scheduling (UTC). Reason for the last pause (code, see PAUSE_REASONS).
  scheduledAt: text("scheduled_at"),
  pauseReason: text("pause_reason"),
  // 0: the sender follows the workspace settings. 1: customized for this newsletter.
  senderCustom: integer("sender_custom").notNull().default(0),
  // Categories (migration 14): category of the newsletter (unsubscribe per category, direct send).
  categoryId: text("category_id"),
  createdBy: text("created_by"),
  // Migration 17: who scheduled, launched or resumed the send; recipient count confirmed at scheduling.
  launchedBy: text("launched_by"),
  confirmedCount: integer("confirmed_count"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const versions = sqliteTable(
  "versions",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    newsletterId: text("newsletter_id").notNull(),
    cohortId: text("cohort_id").notNull(),
    content: text("content").notNull(), // JSON VersionContent
    html: text("html").notNull(),
    textBody: text("text_body").notNull(),
    // Figures computed by the AI that the user validated (JSON string[]).
    validatedFigures: text("validated_figures").notNull().default("[]"),
    // Link domains absent from the brief, the messages and the brand, validated by the user (JSON string[]).
    validatedLinks: text("validated_links").notNull().default("[]"),
    // "Reply to" specific to this version (otherwise the newsletter's).
    replyTo: text("reply_to"),
    updatedAt: text("updated_at").notNull(),
    // Who wrote the current content (migration 20): "mailfit" (our AI) or "client" (the client's AI).
    author: text("author").notNull().default("mailfit"),
  },
  (t) => [uniqueIndex("versions_newsletter_cohort").on(t.newsletterId, t.cohortId)],
);

export const exclusions = sqliteTable(
  "exclusions",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    kind: text("kind").notNull(), // email | domain | unsubscribed
    value: text("value").notNull(),
    reason: text("reason"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [uniqueIndex("exclusions_unique").on(t.workspaceId, t.kind, t.value)],
);

export const chatMessages = sqliteTable(
  "chat_messages",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    newsletterId: text("newsletter_id").notNull(),
    role: text("role").notNull(), // user | assistant
    text: text("text").notNull(),
    // Assistant action cards (JSON ActionCard[]).
    actions: text("actions").notNull().default("[]"),
    // Newsletter state before this message's actions, for "Undo".
    snapshot: text("snapshot"),
    undone: integer("undone").notNull().default(0),
    aiMode: text("ai_mode"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("chat_messages_nl").on(t.newsletterId)],
);

// Archived newsletters: hidden from the default list, nothing else changes.
export const newsletterArchives = sqliteTable(
  "newsletter_archives",
  {
    newsletterId: text("newsletter_id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    archivedAt: text("archived_at").notNull(),
    archivedBy: text("archived_by").notNull(),
  },
  (t) => [index("newsletter_archives_ws").on(t.workspaceId)],
);
