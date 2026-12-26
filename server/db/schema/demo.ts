import { sqliteTable, text, integer, real, primaryKey } from "drizzle-orm/sqlite-core";

// Demo account (migration 11).

// Demo organizations: every connector is simulated there (no network call, no real email).
// referenceAt: creation date of the demo, from which the dates of the simulated data start.
export const demoOrgs = sqliteTable("demo_orgs", {
  orgId: text("org_id").primaryKey(),
  referenceAt: text("reference_at").notNull(),
  // Size of the simulated customer base (tests use fewer).
  contacts: integer("contacts").notNull().default(3200),
  createdAt: text("created_at").notNull(),
  // Data set (migration 25): null for the demo account (Atelier Nordaline), one per language for the showcase.
  dataset: text("dataset"),
  // Hash of the showcase content it was built from: a different hash rebuilds it.
  contentHash: text("content_hash"),
});

// Demo client workspaces in a real organization (migration 18, npm run demo:client): only this workspace is
// simulated (simulated connectors, no network call, no real email) and counts neither in the personalization quota nor
// in the organization's AI cap. referenceAt and contacts: as in demo_orgs.
export const demoWorkspaces = sqliteTable("demo_workspaces", {
  workspaceId: text("workspace_id").primaryKey(),
  referenceAt: text("reference_at").notNull(),
  contacts: integer("contacts").notNull().default(3200),
  createdAt: text("created_at").notNull(),
});

// Simulated payments (module purchases) read by the demo's simulated Stripe, per workspace.
export const demoPayments = sqliteTable(
  "demo_payments",
  {
    workspaceId: text("workspace_id").notNull(),
    email: text("email").notNull(),
    at: text("at").notNull(),
    amount: real("amount").notNull(),
    ref: text("ref").notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.ref] })],
);

// Showcase sessions (migration 25): a signed-in session that opened the shared, read-only showcase. Removed when the
// person leaves it (or switches organization); the session's own workspace choice stays untouched.
export const showcaseSessions = sqliteTable("showcase_sessions", {
  sessionId: text("session_id").primaryKey(),
  createdAt: text("created_at").notNull(),
});
