import { sqliteTable, text, integer, real, primaryKey, uniqueIndex, index } from "drizzle-orm/sqlite-core";

// Contact graph (CONCEPTION.md, "Le graphe des contacts").

// Traits: stored definitions, executed by the code. origin = system (computed by the code from
// the fields), ai (proposed by the AI), client (described by the client). method + spec: see server/graph/traits.ts.
export const graphTraits = sqliteTable(
  "graph_traits",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    key: text("key").notNull(),
    origin: text("origin").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull(),
    kind: text("kind").notNull(),
    method: text("method").notNull(),
    spec: text("spec").notNull(), // JSON
    confidence: text("confidence").notNull(),
    enabled: integer("enabled").notNull().default(1),
    edited: integer("edited").notNull().default(0),
    clientText: text("client_text"),
    lang: text("lang").notNull().default("fr"),
    position: integer("position").notNull().default(0),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [uniqueIndex("graph_traits_ws_key").on(t.workspaceId, t.key)],
);

// Graph state of a workspace: inferred gender enabled or not, last trait proposal by the AI.
export const graphMeta = sqliteTable("graph_meta", {
  workspaceId: text("workspace_id").primaryKey(),
  genderEnabled: integer("gender_enabled").notNull().default(0),
  traitsFingerprint: text("traits_fingerprint"),
  traitsStatus: text("traits_status"),
  traitsError: text("traits_error"),
  traitsGeneratedAt: text("traits_generated_at"),
  traitsAiMode: text("traits_ai_mode"),
  updatedAt: text("updated_at").notNull(),
});

// Dated graph snapshots: axes and counts, notable crossings, movements since the previous snapshot.
export const graphRuns = sqliteTable(
  "graph_runs",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    at: text("at").notNull(),
    trigger: text("trigger").notNull(), // first | sync | weekly | manual | traits
    contacts: integer("contacts").notNull(),
    stamp: text("stamp").notNull(),
    axes: text("axes").notNull(),
    crossings: text("crossings").notNull(),
    movements: text("movements").notNull(),
    durationMs: integer("duration_ms").notNull().default(0),
  },
  (t) => [index("graph_runs_ws").on(t.workspaceId, t.at)],
);

// Traits of each contact at the last snapshot (compared with the next snapshot for movements).
export const graphContactTraits = sqliteTable(
  "graph_contact_traits",
  {
    workspaceId: text("workspace_id").notNull(),
    email: text("email").notNull(),
    traits: text("traits").notNull(), // JSON { key: label }
    runId: text("run_id").notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.email] })],
);

// Gender inferred per distinct first name (never per record): f, m or u (unknown), with the given confidence.
export const graphNames = sqliteTable(
  "graph_names",
  {
    workspaceId: text("workspace_id").notNull(),
    nameKey: text("name_key").notNull(),
    gender: text("gender").notNull(),
    confidence: real("confidence").notNull(),
    at: text("at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.nameKey] })],
);

// Manual corrections, contact by contact (inferred gender).
export const graphOverrides = sqliteTable(
  "graph_overrides",
  {
    workspaceId: text("workspace_id").notNull(),
    email: text("email").notNull(),
    traitKey: text("trait_key").notNull(),
    value: text("value").notNull(),
    byName: text("by_name"),
    at: text("at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.email, t.traitKey] })],
);

// "Ce que vos données disent" (what your data says): AI findings on the summarized graph, dated, with the signature of the graph read.
export const graphInsights = sqliteTable("graph_insights", {
  workspaceId: text("workspace_id").primaryKey(),
  runId: text("run_id").notNull(),
  signature: text("signature").notNull(),
  status: text("status").notNull(),
  error: text("error"),
  items: text("items").notNull().default("[]"),
  aiMode: text("ai_mode"),
  lang: text("lang").notNull().default("fr"),
  generatedAt: text("generated_at").notNull(),
});

// "Which branch to vary by?" rankings already computed (key = brief + snapshot).
export const graphRankings = sqliteTable(
  "graph_rankings",
  {
    workspaceId: text("workspace_id").notNull(),
    key: text("key").notNull(),
    result: text("result").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.key] })],
);
