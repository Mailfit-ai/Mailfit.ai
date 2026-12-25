import { sqliteTable, text, integer, primaryKey, uniqueIndex } from "drizzle-orm/sqlite-core";

// API and MCP (migration 10, CONCEPTION.md "API et MCP"): keys, idempotency, models, webhooks, events.

// API key of a workspace: SHA-256 fingerprint only (the key is shown only when created).
export const apiKeys = sqliteTable("api_keys", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  orgId: text("org_id").notNull(),
  createdBy: text("created_by").notNull(),
  name: text("name").notNull(),
  prefix: text("prefix").notNull(),
  hash: text("hash").notNull(),
  scopes: text("scopes").notNull(),
  createdAt: text("created_at").notNull(),
  lastUsedAt: text("last_used_at"),
  revokedAt: text("revoked_at"),
  // Migration 21: allowed templates (JSON, null = all) and allowed IP addresses (JSON, null = all).
  templateIds: text("template_ids"),
  allowedIps: text("allowed_ips"),
});

// Response kept for an Idempotency-Key header (per API key).
export const apiIdempotency = sqliteTable(
  "api_idempotency",
  {
    workspaceId: text("workspace_id").notNull(),
    keyId: text("key_id").notNull(),
    idemKey: text("idem_key").notNull(),
    method: text("method").notNull(),
    path: text("path").notNull(),
    bodyHash: text("body_hash").notNull(),
    status: integer("status"),
    response: text("response"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.keyId, t.idemKey] })],
);

// Contacts received through the API: one audience source (like an integration).
export const apiContacts = sqliteTable(
  "api_contacts",
  {
    workspaceId: text("workspace_id").notNull(),
    email: text("email").notNull(),
    attrs: text("attrs").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.email] })],
);

// Transactional email template with versions: groups (rules) and versions frozen at creation.
export const apiModels = sqliteTable("api_models", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  newsletterId: text("newsletter_id").notNull(),
  name: text("name").notNull(),
  cohorts: text("cohorts").notNull(),
  fromEmail: text("from_email").notNull(),
  fromName: text("from_name").notNull(),
  replyTo: text("reply_to").notNull(),
  createdBy: text("created_by").notNull(),
  createdAt: text("created_at").notNull(),
  archivedAt: text("archived_at"),
  // Migration 21.
  kind: text("kind").notNull().default("marketing"),
  variables: text("variables").notNull().default("[]"),
  allowedDomains: text("allowed_domains").notNull().default("[]"),
  categoryId: text("category_id"),
  revision: integer("revision").notNull().default(1),
  updatedAt: text("updated_at"),
  // Migration 25: zones open to the AI at send time (JSON, docs/personalization.md).
  personalization: text("personalization").notNull().default("{}"),
});

// Each state of a template (revisions): the history stays.
export const apiModelRevisions = sqliteTable(
  "api_model_revisions",
  {
    workspaceId: text("workspace_id").notNull(),
    modelId: text("model_id").notNull(),
    revision: integer("revision").notNull(),
    snapshot: text("snapshot").notNull(),
    note: text("note"),
    createdBy: text("created_by").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.modelId, t.revision] })],
);

export const apiModelVersions = sqliteTable(
  "api_model_versions",
  {
    workspaceId: text("workspace_id").notNull(),
    modelId: text("model_id").notNull(),
    cohortId: text("cohort_id").notNull(),
    cohortName: text("cohort_name").notNull(),
    lang: text("lang").notNull(),
    subject: text("subject").notNull(),
    // Frozen content of the version (rendered blocks): brand and plan badge applied at each send.
    content: text("content").notNull(),
    textBody: text("text_body").notNull(),
    replyTo: text("reply_to"),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.modelId, t.cohortId] })],
);

export const apiModelSends = sqliteTable("api_model_sends", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  modelId: text("model_id").notNull(),
  cohortId: text("cohort_id").notNull(),
  email: text("email").notNull(),
  status: text("status").notNull(),
  providerMessageId: text("provider_message_id"),
  error: text("error"),
  createdAt: text("created_at").notNull(),
  // Migration 21.
  source: text("source").notNull().default("api"),
  keyId: text("key_id"),
  ip: text("ip"),
  revision: integer("revision"),
  reason: text("reason"),
  dedupHash: text("dedup_hash"),
  idemKey: text("idem_key"),
  runId: text("run_id"),
  stepKey: text("step_key"),
  kind: text("kind"),
});

// Outgoing webhooks: address, events followed, signing secret (encrypted).
export const apiWebhooks = sqliteTable("api_webhooks", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  url: text("url").notNull(),
  events: text("events").notNull(),
  secretEnc: text("secret_enc").notNull(),
  createdBy: text("created_by").notNull(),
  createdAt: text("created_at").notNull(),
  disabledAt: text("disabled_at"),
});

// Recorded events (deterministic id: an event is never emitted twice).
export const apiEvents = sqliteTable("api_events", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  type: text("type").notNull(),
  payload: text("payload").notNull(),
  createdAt: text("created_at").notNull(),
});

// Delivery of an event to a webhook: attempts, last status, next attempt.
export const apiDeliveries = sqliteTable(
  "api_deliveries",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    webhookId: text("webhook_id").notNull(),
    eventId: text("event_id").notNull(),
    type: text("type").notNull(),
    status: text("status").notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextAt: text("next_at"),
    lastStatus: integer("last_status"),
    lastError: text("last_error"),
    createdAt: text("created_at").notNull(),
    deliveredAt: text("delivered_at"),
  },
  (t) => [uniqueIndex("api_deliveries_unique").on(t.webhookId, t.eventId)],
);
