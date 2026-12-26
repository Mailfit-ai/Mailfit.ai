import { eq } from "drizzle-orm";
import { schema, type Db } from "../db/index.js";
import type { Ctx } from "../context.js";
import type { ConnectorDeps } from "../connectors/types.js";
import { BudgetedProvider } from "../ai/budget.js";
import { DemoAccountProvider } from "./ai.js";

// Safeguard for the demo account.
// An organization listed in demo_orgs talks to no outside service:
// - its connectors are the simulators (server/demo/simulators.ts), chosen by the registry;
// - its fetch refuses every call (a real connector called by mistake fails without sending anything);
// - its DNS is offline, its links are not checked;
// - no product email (invitations, alerts) and no Stripe payment goes out from its actions;
// - its AI replays the recorded answers, never the real AI.

export const DEMO_NETWORK_REFUSED = "Compte de démonstration : aucun appel réseau";

const offline = async (): Promise<string[]> => {
  throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
};

function demoOrg(db: Db, orgId: string) {
  return db.select().from(schema.demoOrgs).where(eq(schema.demoOrgs.orgId, orgId)).get() ?? null;
}

function demoReference(db: Db, orgId: string): string | null {
  return demoOrg(db, orgId)?.referenceAt ?? null;
}

export function isDemoOrg(db: Db, orgId: string): boolean {
  return demoReference(db, orgId) !== null;
}

// Demo client in a real organization (npm run demo:client): only this workspace is simulated.
function demoWorkspace(db: Db, workspaceId: string) {
  return db.select().from(schema.demoWorkspaces).where(eq(schema.demoWorkspaces.workspaceId, workspaceId)).get() ?? null;
}

// A simulated workspace: demo client, or workspace of a demo organization.
export function isDemoWorkspace(db: Db, workspaceId: string): boolean {
  if (demoWorkspace(db, workspaceId)) return true;
  const ws = db.select({ orgId: schema.workspaces.orgId }).from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get();
  return !!ws && isDemoOrg(db, ws.orgId);
}

export const refusingFetch = (async () => {
  throw new Error(DEMO_NETWORK_REFUSED);
}) as typeof fetch;

function demoDeps(deps: ConnectorDeps, demo: NonNullable<ConnectorDeps["demo"]>): ConnectorDeps {
  return { ...deps, fetch: refusingFetch, dns: { txt: offline, cname: offline, mx: offline }, checkLinks: false, demo };
}

// Context of a demo organization: simulators, network cut off, no product email and no Stripe.
// Demo client (demo_workspaces): same safeguard, for this workspace only; its AI is not counted in the
// organization's cap (recorded answers, no real call) and its sends do not use up its quota.
export function guardDemo(ctx: Ctx): Ctx {
  const client = demoWorkspace(ctx.db, ctx.workspace.id);
  const row = client ?? demoOrg(ctx.db, ctx.orgId);
  if (!row) return ctx;
  const payments = () => ctx.db.select().from(schema.demoPayments).where(eq(schema.demoPayments.workspaceId, ctx.workspace.id)).all();
  // The AI too: recorded answers only, even when a key is configured.
  const dataset = client ? null : ((row as { dataset?: string | null }).dataset ?? null);
  const recorded = new DemoAccountProvider(dataset);
  const ai = client ? recorded : ctx.ai instanceof BudgetedProvider ? ctx.ai.withInner(recorded) : recorded;
  return {
    ...ctx,
    demo: true,
    demoClient: !!client,
    ai,
    deps: demoDeps(ctx.deps, { referenceAt: row.referenceAt, contacts: row.contacts, dataset, payments }),
    mail: undefined,
    billing: null,
  };
}
