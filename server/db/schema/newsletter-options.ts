import { sqliteTable, text, integer, primaryKey, index } from "drizzle-orm/sqlite-core";

// Versions, single version, per-contact send time.

// Send settings specific to a newsletter (wanted number of versions, single version, per-contact send time).
export const newsletterOptions = sqliteTable("newsletter_options", {
  newsletterId: text("newsletter_id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  // AI sentence that justifies the proposed number of versions; number wanted by the client (null: the AI's).
  countReason: text("count_reason"),
  versionTarget: integer("version_target"),
  holdoutEnabled: integer("holdout_enabled").notNull().default(1),
  holdoutShare: integer("holdout_share_pm").notNull().default(100), // per mille
  // Seed of the single-version draw (stable: the same person stays on the same side).
  holdoutSeed: text("holdout_seed").notNull(),
  windowDays: integer("window_days").notNull().default(7),
  timingMode: text("timing_mode").notNull().default("same"), // same | local | best
  localTime: text("local_time").notNull().default("09:00"),
  // Local time: chosen day (YYYY-MM-DD). Best moment: start of the window (ISO) and duration (days).
  localDay: text("local_day"),
  bestStart: text("best_start"),
  bestWindowDays: integer("best_window_days").notNull().default(2),
  // Chosen variation axis (JSON: axis ids, reason, who chose it, other axes and their reasons).
  axis: text("axis"),
  updatedAt: text("updated_at").notNull(),
});

// Time zone and usage slot of each person, recomputed at sync (bounded aggregates).
export const contactTiming = sqliteTable(
  "contact_timing",
  {
    workspaceId: text("workspace_id").notNull(),
    email: text("email").notNull(),
    timezone: text("timezone").notNull(),
    tzSource: text("tz_source").notNull(), // timezone | city | country | countryMulti | workspace
    // Usage slot in local time (null: not enough activity); preferred days (1 = Monday), JSON.
    bestHour: integer("best_hour"),
    bestDays: text("best_days"),
    events: integer("events").notNull().default(0),
    computedAt: text("computed_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.email] })],
);

// Plan of each recipient, frozen at launch: send time, wave, side (single version or not),
// origin group and reasons (for "why this version").
export const sendPlan = sqliteTable(
  "send_plan",
  {
    workspaceId: text("workspace_id").notNull(),
    newsletterId: text("newsletter_id").notNull(),
    email: text("email").notNull(),
    dueAt: text("due_at").notNull(),
    wave: text("wave").notNull(),
    holdout: integer("holdout").notNull().default(0),
    originCohortId: text("origin_cohort_id").notNull(),
    reason: text("reason").notNull(), // JSON
  },
  (t) => [primaryKey({ columns: [t.newsletterId, t.email] }), index("send_plan_due").on(t.newsletterId, t.dueAt)],
);

// Single-version measurement: result frozen once the window closes; finding proposed to memory once.
export const holdoutResults = sqliteTable("holdout_results", {
  newsletterId: text("newsletter_id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  data: text("data").notNull(), // JSON
  final: integer("final").notNull().default(0),
  memoryProposed: integer("memory_proposed").notNull().default(0),
  computedAt: text("computed_at").notNull(),
});
