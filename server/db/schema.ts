// Product tables. The account tables (user, session, organization, member, invitation, team,
// teamMember...) belong to Better Auth, in the same database, and are not described here.
// Every data table carries a workspace_id: access goes through server/db/scope.ts, the only place
// that filters by workspace.
//
// One file per domain under server/db/schema/; this index re-exports them all.

export * from "./schema/workspaces.js";
export * from "./schema/newsletters.js";
export * from "./schema/sends.js";
export * from "./schema/ai.js";
export * from "./schema/contacts.js";
export * from "./schema/intelligence.js";
export * from "./schema/newsletter-options.js";
export * from "./schema/connections.js";
export * from "./schema/images.js";
export * from "./schema/interest.js";
export * from "./schema/accounts.js";
export * from "./schema/billing.js";
export * from "./schema/graph.js";
export * from "./schema/categories.js";
export * from "./schema/api.js";
export * from "./schema/automation.js";
export * from "./schema/enrich.js";
export * from "./schema/demo.js";
