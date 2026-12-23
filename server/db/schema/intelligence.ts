import { sqliteTable, text, integer, uniqueIndex, index } from "drizzle-orm/sqlite-core";

// Intelligence and account memory (CONCEPTION.md, section 4).

// Data map of a workspace: the fingerprint of the sources that produced it (recomputed only if it changes).
export const dataMaps = sqliteTable("data_maps", {
  workspaceId: text("workspace_id").primaryKey(),
  fingerprint: text("fingerprint").notNull(),
  status: text("status").notNull(), // ok | error
  error: text("error"),
  overview: text("overview").notNull().default(""),
  aiMode: text("ai_mode"),
  generatedAt: text("generated_at").notNull(),
});

// Personalization levers: proposed by the AI (origin = ai) or described by the client (origin = client).
// Group sizes are never stored: the code computes them on read.
export const levers = sqliteTable(
  "levers",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    key: text("key").notNull(),
    origin: text("origin").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull(),
    kind: text("kind").notNull(),
    fields: text("fields").notNull(), // JSON string[]
    examples: text("examples").notNull(), // JSON { name, rule }[]
    confidence: text("confidence").notNull(),
    enabled: integer("enabled").notNull().default(1),
    // The client corrected the name or the meaning: a recompute does not overwrite them.
    edited: integer("edited").notNull().default(0),
    ambiguities: text("ambiguities").notNull().default("[]"), // JSON LeverAmbiguity[]
    clientText: text("client_text"),
    // Language the lever was written in (the UI language at the time of writing).
    lang: text("lang").notNull().default("fr"),
    position: integer("position").notNull().default(0),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [uniqueIndex("levers_ws_key").on(t.workspaceId, t.key)],
);

// Memory: facts, answers, vocabulary, instructions. status = proposed (proposed by the AI, pending) | active.
export const memoryItems = sqliteTable(
  "memory_items",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    kind: text("kind").notNull(),
    text: text("text").notNull(),
    status: text("status").notNull(),
    newsletterId: text("newsletter_id"),
    newsletterName: text("newsletter_name"),
    // Language the item was written in.
    lang: text("lang").notNull().default("fr"),
    proposedBy: text("proposed_by").notNull(), // ai | client
    createdAt: text("created_at").notNull(),
    validatedBy: text("validated_by"),
    validatedByName: text("validated_by_name"),
    validatedAt: text("validated_at"),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [index("memory_items_ws").on(t.workspaceId, t.status)],
);
