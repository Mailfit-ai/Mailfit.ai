import { sqliteTable, text, integer, real, primaryKey, index } from "drizzle-orm/sqlite-core";

// Integrations: connections, their records, state, sync history and source events.

export const connections = sqliteTable("connections", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  kind: text("kind").notNull(), // platform | source
  provider: text("provider").notNull(),
  label: text("label").notNull(),
  // Encrypted configuration (AES-GCM), never returned in clear text.
  configEnc: text("config_enc").notNull(),
  status: text("status").notNull(), // new | ok | error
  lastError: text("last_error"),
  lastSyncAt: text("last_sync_at"),
  recordCount: integer("record_count").notNull().default(0),
  // Result of the test and of the sync (counts of contacts, lists, campaigns, enriched).
  summary: text("summary").notNull().default("{}"),
  position: integer("position").notNull().default(0),
  createdAt: text("created_at").notNull(),
});

export const sourceRecords = sqliteTable(
  "source_records",
  {
    workspaceId: text("workspace_id").notNull(),
    connectionId: text("connection_id").notNull(),
    email: text("email").notNull(),
    attrs: text("attrs").notNull(), // JSON
  },
  (t) => [primaryKey({ columns: [t.connectionId, t.email] }), index("source_records_ws").on(t.workspaceId)],
);

// State of an integration, next to the `connections` row (its status can also be "disconnected").
export const connectionState = sqliteTable("connection_state", {
  connectionId: text("connection_id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  // First error of the current series (cleared at the next success).
  errorSince: text("error_since"),
  // Cause of the error (credentials, permissions, rate...): see ErrorReason.
  errorReason: text("error_reason"),
  lastSuccessAt: text("last_success_at"),
  disconnectedAt: text("disconnected_at"),
  // Bounded read: the last sync hit a limit.
  truncated: integer("truncated").notNull().default(0),
});

// Sync history (kept on disconnect, found again on reconnect).
export const connectionSyncs = sqliteTable(
  "connection_syncs",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    connectionId: text("connection_id").notNull(),
    // manual | auto | connect | reconnect | key
    trigger: text("trigger").notNull(),
    startedAt: text("started_at").notNull(),
    finishedAt: text("finished_at").notNull(),
    ok: integer("ok").notNull(),
    records: integer("records").notNull().default(0),
    truncated: integer("truncated").notNull().default(0),
    reason: text("reason"),
    message: text("message"),
  },
  (t) => [index("connection_syncs_conn").on(t.connectionId, t.startedAt)],
);

// Dated events read from a source (Stripe payments): measures the results of a send.
export const sourceEvents = sqliteTable(
  "source_events",
  {
    workspaceId: text("workspace_id").notNull(),
    connectionId: text("connection_id").notNull(),
    email: text("email").notNull(),
    type: text("type").notNull(),
    at: text("at").notNull(),
    amount: real("amount"),
    currency: text("currency"),
    ref: text("ref").notNull(),
  },
  (t) => [primaryKey({ columns: [t.connectionId, t.ref] }), index("source_events_ws").on(t.workspaceId, t.email, t.at)],
);
