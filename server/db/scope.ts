import { and, eq, type SQL } from "drizzle-orm";
import type { Db } from "./index.js";
import { schema } from "./index.js";
import { LIMITS } from "../../shared/config.js";

// The ONLY place in the code that filters data by workspace.
// A Scope is built per HTTP request from the session (server/http/context.ts).
// The rest of the code never receives a workspace id coming from the browser, and reads the data tables
// only through it. A resource from another workspace is simply not found.

const SCOPED_TABLES = {
  connections: schema.connections,
  sourceRecords: schema.sourceRecords,
  brandProfiles: schema.brandProfiles,
  newsletters: schema.newsletters,
  versions: schema.versions,
  exclusions: schema.exclusions,
  sends: schema.sends,
  campaignSends: schema.campaignSends,
  testCampaigns: schema.testCampaigns,
  campaignStats: schema.campaignStats,
  chatMessages: schema.chatMessages,
  aiCalls: schema.aiCalls,
  // Direct send
  contacts: schema.contacts,
  contactEvents: schema.contactEvents,
  contactSnapshots: schema.contactSnapshots,
  unsubscribeTokens: schema.unsubscribeTokens,
  sendEvents: schema.sendEvents,
  webhookEndpoints: schema.webhookEndpoints,
  // Intelligence and account memory.
  dataMaps: schema.dataMaps,
  levers: schema.levers,
  memoryItems: schema.memoryItems,
  // Versions, single version, per-contact send time.
  newsletterOptions: schema.newsletterOptions,
  contactTiming: schema.contactTiming,
  sendPlan: schema.sendPlan,
  holdoutResults: schema.holdoutResults,
  // Integration state and history, source events, images.
  connectionState: schema.connectionState,
  connectionSyncs: schema.connectionSyncs,
  sourceEvents: schema.sourceEvents,
  media: schema.media,
  integrationInterest: schema.integrationInterest,
  // Images placed in versions.
  newsletterImages: schema.newsletterImages,
  // Archived newsletters.
  newsletterArchives: schema.newsletterArchives,
  // Contact graph.
  graphTraits: schema.graphTraits,
  graphMeta: schema.graphMeta,
  workspaceOnboarding: schema.workspaceOnboarding,
  graphRuns: schema.graphRuns,
  graphContactTraits: schema.graphContactTraits,
  graphNames: schema.graphNames,
  graphOverrides: schema.graphOverrides,
  graphInsights: schema.graphInsights,
  graphRankings: schema.graphRankings,
  // ---------- API and MCP ----------
  apiKeys: schema.apiKeys,
  apiIdempotency: schema.apiIdempotency,
  apiContacts: schema.apiContacts,
  apiModels: schema.apiModels,
  apiModelVersions: schema.apiModelVersions,
  apiModelSends: schema.apiModelSends,
  apiModelRevisions: schema.apiModelRevisions,
  automationState: schema.automationState,
  automationEvents: schema.automationEvents,
  automationSources: schema.automationSources,
  automationEventLabels: schema.automationEventLabels,
  attributeLabels: schema.attributeLabels,
  enrichQuick: schema.enrichQuick,
  workflows: schema.workflows,
  workflowRevisions: schema.workflowRevisions,
  workflowRuns: schema.workflowRuns,
  workflowLog: schema.workflowLog,
  apiWebhooks: schema.apiWebhooks,
  apiEvents: schema.apiEvents,
  apiDeliveries: schema.apiDeliveries,
  // ---------- end of API and MCP ----------
  // Unsubscribe categories.
  categories: schema.categories,
  categoryUnsubscribes: schema.categoryUnsubscribes,
  categoryEvents: schema.categoryEvents,
} as const;

type ScopedTable = (typeof SCOPED_TABLES)[keyof typeof SCOPED_TABLES];
type Row<T extends ScopedTable> = T["$inferSelect"];
type NewRow<T extends ScopedTable> = Omit<T["$inferInsert"], "workspaceId">;
type Params = Record<string, unknown>;

// Prepared once per database and reused: preparing the same query on every call cost about a fifth of the
// showcase build. Long queries (built with many placeholders) are not kept.
type Statement = ReturnType<Db["$client"]["prepare"]>;
const statements = new WeakMap<Db["$client"], Map<string, Statement>>();
function prepared(client: Db["$client"], query: string): Statement {
  if (query.length > LIMITS.statementCacheQueryChars) return client.prepare(query);
  let map = statements.get(client);
  if (!map) statements.set(client, (map = new Map()));
  let stmt = map.get(query);
  if (!stmt) {
    while (map.size >= LIMITS.statementCacheEntries) map.delete(map.keys().next().value!);
    stmt = client.prepare(query);
    map.set(query, stmt);
  }
  return stmt;
}

export class Scope {
  constructor(
    readonly db: Db,
    readonly workspaceId: string,
  ) {
    if (!workspaceId) throw new Error("Espace manquant");
  }

  private cond(t: ScopedTable, extra?: SQL): SQL {
    const ws = eq(t.workspaceId, this.workspaceId);
    return extra ? (and(ws, extra) as SQL) : ws;
  }

  all<T extends ScopedTable>(t: T, extra?: SQL, orderBy?: SQL[]): Row<T>[] {
    const q = (this.db.select().from(t as any) as any).where(this.cond(t, extra));
    return (orderBy?.length ? q.orderBy(...orderBy) : q).all() as Row<T>[];
  }

  one<T extends ScopedTable>(t: T, extra: SQL): Row<T> | undefined {
    return (this.db.select().from(t as any) as any).where(this.cond(t, extra)).get() as Row<T> | undefined;
  }

  insert<T extends ScopedTable>(t: T, values: NewRow<T>, opts: { ignoreConflict?: boolean } = {}): number {
    const q = this.db.insert(t as any).values({ ...(values as object), workspaceId: this.workspaceId } as any);
    return (opts.ignoreConflict ? (q as any).onConflictDoNothing() : q).run().changes;
  }

  upsert<T extends ScopedTable>(t: T, values: NewRow<T>, target: any[], set: Partial<NewRow<T>>): void {
    // The conflict can only target a row of this workspace: the update checks it.
    (this.db.insert(t as any).values({ ...(values as object), workspaceId: this.workspaceId } as any) as any)
      .onConflictDoUpdate({ target, set, where: eq(t.workspaceId, this.workspaceId) })
      .run();
  }

  update<T extends ScopedTable>(t: T, set: Partial<NewRow<T>>, extra: SQL): number {
    return (this.db.update(t as any).set(set as any) as any).where(this.cond(t, extra)).run().changes;
  }

  delete<T extends ScopedTable>(t: T, extra?: SQL): number {
    return (this.db.delete(t as any) as any).where(this.cond(t, extra)).run().changes;
  }

  // Raw SQL: a read, an update or a delete must filter by "workspace_id = @ws".
  // An insert must write @ws into workspace_id. The parameter is bound here, never by the caller.
  prepare(query: string) {
    const isInsert = /^\s*INSERT\b/i.test(query);
    const ok = isInsert ? /\bworkspace_id\b/.test(query) && /@ws\b/.test(query) : /workspace_id\s*=\s*@ws\b/.test(query);
    if (!ok) throw new Error("Requête sans filtre d'espace refusée");
    const stmt = prepared(this.db.$client, query);
    const bind = (p: Params = {}) => ({ ...p, ws: this.workspaceId });
    return {
      get: <R>(p?: Params) => stmt.get(bind(p)) as R | undefined,
      all: <R>(p?: Params) => stmt.all(bind(p)) as R[],
      run: (p?: Params) => stmt.run(bind(p)),
    };
  }

  transaction<R>(fn: () => R): R {
    return this.db.$client.transaction(fn)();
  }
}

// Workspaces of a shared showcase still being built (in its own process, under its
// simulated clock): the server's background loops leave them alone until the build writes its content hash. Demo off
// (MAILFIT_DEMO, read by showcase_on(), server/db/index.ts): every showcase workspace, built or not.
export const BUILDING_SHOWCASES = `(SELECT bw.id FROM workspaces bw JOIN demo_orgs bd ON bd.org_id = bw.org_id WHERE bd.dataset IS NOT NULL AND (bd.content_hash IS NULL OR showcase_on() = 0))`;

export { SCOPED_TABLES as T };
