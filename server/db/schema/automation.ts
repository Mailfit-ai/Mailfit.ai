import { sqliteTable, text, integer, primaryKey } from "drizzle-orm/sqlite-core";

// Workflows and the events, sources and state they run on.

// Circuit breaker for the automated sends of a workspace (templates via API and workflows).
export const automationState = sqliteTable("automation_state", {
  workspaceId: text("workspace_id").primaryKey(),
  pausedAt: text("paused_at"),
  reason: text("reason"),
  detail: text("detail"),
  resumedAt: text("resumed_at"),
  resumedBy: text("resumed_by"),
  updatedAt: text("updated_at").notNull(),
});

// Migration 22: workflow events and their sources; fast lane for enrichment.
export const automationEvents = sqliteTable("automation_events", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  name: text("name").notNull(),
  email: text("email"),
  properties: text("properties").notNull().default("{}"),
  source: text("source").notNull(),
  occurredAt: text("occurred_at").notNull(),
  receivedAt: text("received_at").notNull(),
  dedupKey: text("dedup_key").notNull(),
  status: text("status").notNull().default("new"),
  outcome: text("outcome").notNull().default("[]"),
  processedAt: text("processed_at"),
  // Depth in a chain of workflows (0: came from outside).
  depth: integer("depth").notNull().default(0),
});

export const automationSources = sqliteTable(
  "automation_sources",
  {
    workspaceId: text("workspace_id").notNull(),
    source: text("source").notNull(),
    connectionId: text("connection_id"),
    enabled: integer("enabled").notNull().default(0),
    events: text("events").notNull().default("[]"),
    cursor: text("cursor"),
    activatedAt: text("activated_at"),
    lastPollAt: text("last_poll_at"),
    lastCount: integer("last_count").notNull().default(0),
    lastError: text("last_error"),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.source] })],
);

export const workflows = sqliteTable("workflows", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  name: text("name").notNull(),
  status: text("status").notNull().default("draft"),
  revision: integer("revision").notNull().default(1),
  activeRevision: integer("active_revision"),
  testedRevision: integer("tested_revision"),
  settings: text("settings").notNull(),
  graph: text("graph").notNull(),
  pausedReason: text("paused_reason"),
  description: text("description"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  activatedAt: text("activated_at"),
  archivedAt: text("archived_at"),
});

export const workflowRevisions = sqliteTable(
  "workflow_revisions",
  {
    workspaceId: text("workspace_id").notNull(),
    workflowId: text("workflow_id").notNull(),
    revision: integer("revision").notNull(),
    settings: text("settings").notNull(),
    graph: text("graph").notNull(),
    note: text("note"),
    createdBy: text("created_by"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.workflowId, t.revision] })],
);

export const workflowRuns = sqliteTable("workflow_runs", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  workflowId: text("workflow_id").notNull(),
  revision: integer("revision").notNull(),
  email: text("email").notNull(),
  status: text("status").notNull(),
  stepId: text("step_id"),
  visits: text("visits").notNull().default("{}"),
  wakeAt: text("wake_at"),
  waiting: text("waiting"),
  leaseUntil: text("lease_until"),
  leaseOwner: text("lease_owner"),
  eventId: text("event_id"),
  traits: text("traits").notNull().default("{}"),
  attempts: integer("attempts").notNull().default(0),
  sends: integer("sends").notNull().default(0),
  enteredAt: text("entered_at").notNull(),
  finishedAt: text("finished_at"),
  exitReason: text("exit_reason"),
  depth: integer("depth").notNull().default(0),
});

export const workflowLog = sqliteTable("workflow_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  workspaceId: text("workspace_id").notNull(),
  workflowId: text("workflow_id").notNull(),
  runId: text("run_id").notNull(),
  stepId: text("step_id"),
  kind: text("kind").notNull(),
  detail: text("detail").notNull().default("{}"),
  at: text("at").notNull(),
});

// Incoming address of a workflow (trigger by webhook): hook id and secret in the address.
export const workflowHooks = sqliteTable("workflow_hooks", {
  workflowId: text("workflow_id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  hookId: text("hook_id").notNull().unique(),
  // Null: address revoked (nothing is accepted any more).
  secretHash: text("secret_hash"),
  secretEnc: text("secret_enc"),
  signingEnc: text("signing_enc"),
  signingRequired: integer("signing_required").notNull().default(0),
  emailPath: text("email_path").notNull().default("email"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

// Latest calls received on a workflow's address (AUTOMATION.webhookTrigger.callsKept per workflow).
export const workflowHookCalls = sqliteTable("workflow_hook_calls", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  workspaceId: text("workspace_id").notNull(),
  workflowId: text("workflow_id").notNull(),
  receivedAt: text("received_at").notNull(),
  status: integer("status").notNull(),
  outcome: text("outcome").notNull(),
  email: text("email"),
  eventId: text("event_id"),
});

// Migration 30: names a workspace gives its own fields, shown instead of their technical names.
export const attributeLabels = sqliteTable(
  "attribute_labels",
  {
    workspaceId: text("workspace_id").notNull(),
    name: text("name").notNull(),
    label: text("label").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.name] })],
);

// Migration 28: names shown instead of the technical names of the events received through the API or a webhook.
export const automationEventLabels = sqliteTable(
  "automation_event_labels",
  {
    workspaceId: text("workspace_id").notNull(),
    name: text("name").notNull(),
    label: text("label").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.name] })],
);
