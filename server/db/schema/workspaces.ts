import { sqliteTable, text, integer, primaryKey } from "drizzle-orm/sqlite-core";

// Workspaces, organization profiles, version usage, onboarding and the audit log.

export const workspaces = sqliteTable("workspaces", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  // Better Auth team that carries access to this workspace (one workspace = one team).
  teamId: text("team_id").notNull().unique(),
  name: text("name").notNull(),
  fromName: text("from_name"),
  fromEmail: text("from_email"),
  replyTo: text("reply_to"),
  createdAt: text("created_at").notNull(),
  // Workspace time zone (scheduling). DEFAULT_TIMEZONE if empty.
  timezone: text("timezone"),
  // Direct send: who is subscribed (JSON SubscriberRule). Without a rule, no direct send.
  subscriberRule: text("subscriber_rule"),
  // Languages (migration 12): workspace language, "fr-FR". Empty = default language.
  language: text("language"),
  // Product badge (migration 16): 1 = shown. Only read on a paid plan (forced on the free plan).
  showBadge: integer("show_badge").notNull().default(1),
});

export const orgProfiles = sqliteTable("org_profiles", {
  orgId: text("org_id").primaryKey(),
  type: text("type").notNull(), // company | agency
  // Plan: id of a tier in PLANS (shared/config/plans.ts).
  plan: text("plan").notNull().default("v10"),
  createdAt: text("created_at").notNull(),
});

// Versions used: one row per (newsletter, cohort) sent. The unique key prevents counting
// a resume again. Counted per organization and per calendar month (UTC).
export const versionUsage = sqliteTable(
  "version_usage",
  {
    orgId: text("org_id").notNull(),
    month: text("month").notNull(), // YYYY-MM
    workspaceId: text("workspace_id").notNull(),
    newsletterId: text("newsletter_id").notNull(),
    cohortId: text("cohort_id").notNull(),
    createdAt: text("created_at").notNull(),
    // Free plan: sender domain and sending account fingerprint (shared quota).
    fromDomain: text("from_domain"),
    accountKey: text("account_key"),
    free: integer("free").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.newsletterId, t.cohortId] })],
);

// Active workspace of each Better Auth session.
export const sessionWorkspaces = sqliteTable("session_workspaces", {
  sessionId: text("session_id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  updatedAt: text("updated_at").notNull(),
});

// Audit log: who launched which send, sent which test, connected or removed which integration, invited
// or removed whom. Per organization. The workspace is noted when the action concerns it.
export const auditLog = sqliteTable("audit_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  orgId: text("org_id").notNull(),
  workspaceId: text("workspace_id"),
  userId: text("user_id").notNull(),
  action: text("action").notNull(),
  target: text("target"),
  createdAt: text("created_at").notNull(),
});

export const workspaceOnboarding = sqliteTable("workspace_onboarding", {
  workspaceId: text("workspace_id").primaryKey(),
  arrivalSeenAt: text("arrival_seen_at"),
});
