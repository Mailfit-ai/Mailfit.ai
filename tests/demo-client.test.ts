import fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { makeWorld, type Client, type World } from "./helpers/world.js";
import { DemoBuildProvider } from "../server/demo/ai.js";
import { DemoClientError, demoClients, removeDemoClients, seedDemoClient, type DemoClientResult } from "../server/demo/client.js";
import { DEMO_NETWORK_REFUSED, isDemoWorkspace } from "../server/demo/guard.js";
import { resendSimulator } from "../server/demo/simulators.js";
import { getPlatform } from "../server/connectors/registry.js";
import { systemContext } from "../server/accounts/service.js";
import { resetWorkspace, workspaceTables } from "../server/data/example-reset.js";
import { runDueWaves } from "../server/sending/service.js";

// Demo client workspace in a real organization (npm run demo:client): the demo data set as one more
// client workspace, without any network call, without email, without consuming the organization's version quota or AI.

const CONTACTS = 400;
let w: World;
let owner: Client;
let realWs: string;
let orgId: string;
let first: DemoClientResult;
const fetchCalls: string[] = [];
const count = (sql: string, ...args: unknown[]) => (w.db.$client.prepare(sql).get(...args) as { n: number }).n;

beforeAll(async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    fetchCalls.push(String(url));
    throw new Error("réseau interdit dans ce test");
  });
  w = await makeWorld({ ai: new DemoBuildProvider() });
  owner = w.client();
  // A real organization, in business mode, on the free plan.
  const acc = await owner.register("fondateur@vrai-client.fr", { name: "Vrai client" });
  realWs = acc.workspace.id;
  orgId = acc.organization.id;
  first = await seedDemoClient(w.services, { orgId, contacts: CONTACTS });
}, 240_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await w?.close();
});

describe("demo client workspace", { timeout: 60_000 }, () => {
  it("creates one more client workspace in the organization, switched to agency mode, with three months of history", async () => {
    expect(first.created).toBe(true);
    expect(first.switchedToAgency).toBe(true);
    expect(first.stats.contacts).toBeGreaterThan(CONTACTS * 0.8);
    expect(first.stats.sends).toBeGreaterThan(0);
    expect(isDemoWorkspace(w.db, first.workspaceId)).toBe(true);
    expect(isDemoWorkspace(w.db, realWs)).toBe(false);
    const statuses = w.db.$client.prepare("SELECT status, COUNT(*) AS n FROM newsletters WHERE workspace_id = ? GROUP BY status").all(first.workspaceId) as {
      status: string;
      n: number;
    }[];
    expect(Object.fromEntries(statuses.map((r) => [r.status, r.n]))).toEqual({ done: 9, scheduled: 1, draft: 1 });
    // No API key, no outgoing webhook, no invitation, no subscription: only the workspace content.
    expect(count("SELECT COUNT(*) AS n FROM api_keys WHERE workspace_id = ?", first.workspaceId)).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM api_webhooks WHERE workspace_id = ?", first.workspaceId)).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM "invitation" WHERE organizationId = ?', orgId)).toBe(0);
  });

  it("no network call, no email, neither the version quota nor the organization AI used", () => {
    expect(fetchCalls).toEqual([]);
    expect(fs.readdirSync(w.services.deps.outboxDir!)).toEqual([]);
    expect(count("SELECT COUNT(*) AS n FROM version_usage WHERE org_id = ?", orgId)).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM ai_usage WHERE org_id = ?", orgId)).toBe(0);
  });

  it("switch between the real client and the demo client: the notice appears only in the demo", async () => {
    const real = await owner.ok("GET", "/api/account");
    expect(real.organization.type).toBe("agency");
    expect(real.workspaces.map((x: any) => x.id).sort()).toEqual([realWs, first.workspaceId].sort());
    expect(real.demo).toBe(false);
    expect(real.quota.used).toBe(0);
    await owner.ok("POST", "/api/account/switch-workspace", { workspaceId: first.workspaceId });
    const demo = await owner.ok("GET", "/api/account");
    expect(demo.workspace.id).toBe(first.workspaceId);
    expect(demo.demo).toBe(true);
    expect(demo.exampleRemovable).toBe(false);
    const list = await owner.ok("GET", "/api/newsletters");
    expect(list.length).toBeGreaterThan(5);
    await owner.ok("POST", "/api/account/switch-workspace", { workspaceId: realWs });
    expect((await owner.ok("GET", "/api/account")).demo).toBe(false);
  });

  it("the demo client context cuts the network and forces the simulators; a test goes to the simulator", async () => {
    const ctx = systemContext(w.services, first.workspaceId, "system")!;
    expect(ctx.demo).toBe(true);
    expect(ctx.demoClient).toBe(true);
    expect(ctx.ai.mode).toBe("demo");
    await expect(ctx.deps.fetch("https://api.resend.com/emails")).rejects.toThrow(DEMO_NETWORK_REFUSED);
    expect(getPlatform("resend", ctx)).toBe(resendSimulator);
    // The real workspace of the same organization keeps the real connectors.
    const realCtx = systemContext(w.services, realWs, "system")!;
    expect(realCtx.demo).toBeFalsy();
    expect(getPlatform("resend", realCtx)).not.toBe(resendSimulator);

    await owner.ok("POST", "/api/account/switch-workspace", { workspaceId: first.workspaceId });
    const draft = w.db.$client.prepare("SELECT id FROM newsletters WHERE workspace_id = ? AND status = 'draft'").get(first.workspaceId) as { id: string };
    const res = await owner.ok("POST", `/api/newsletters/${draft.id}/test`, { cohortId: "avec-planning", to: "fondateur@vrai-client.fr" });
    expect(res.messageId).toMatch(/^demo-/);
    await owner.ok("POST", "/api/account/switch-workspace", { workspaceId: realWs });
    // Due waves of all workspaces go through (server scheduled task): still nothing to the network.
    await runDueWaves(w.services);
    expect(fetchCalls).toEqual([]);
    expect(fs.readdirSync(w.services.deps.outboxDir!)).toEqual([]);
    expect(count("SELECT COUNT(*) AS n FROM version_usage WHERE org_id = ?", orgId)).toBe(0);
  });

  it("sending the draft counts no version for the organization", async () => {
    await owner.ok("POST", "/api/account/switch-workspace", { workspaceId: first.workspaceId });
    const draft = w.db.$client.prepare("SELECT id FROM newsletters WHERE workspace_id = ? AND status = 'draft'").get(first.workspaceId) as { id: string };
    const pf = await owner.ok("GET", `/api/newsletters/${draft.id}/preflight`);
    expect(pf.quota.consume).toBe(0);
    await owner.ok("POST", "/api/account/switch-workspace", { workspaceId: realWs });
  });

  it("removing the example data refuses a demo workspace", async () => {
    const ctx = systemContext(w.services, first.workspaceId, "system")!;
    await expect(resetWorkspace(ctx, { all: true })).rejects.toThrow();
    expect(count("SELECT COUNT(*) AS n FROM newsletters WHERE workspace_id = ?", first.workspaceId)).toBe(11);
  });

  it("run again without --reset: touches nothing; with --reset: deletes the old client workspace and recreates it", async () => {
    const again = await seedDemoClient(w.services, { orgId, contacts: CONTACTS });
    expect(again).toMatchObject({ created: false, workspaceId: first.workspaceId });
    const realBefore = count("SELECT COUNT(*) AS n FROM workspaces WHERE id = ?", realWs);
    const reset = await seedDemoClient(w.services, { orgId, contacts: CONTACTS, reset: true });
    expect(reset.created).toBe(true);
    expect(reset.workspaceId).not.toBe(first.workspaceId);
    expect(demoClients(w.services, orgId).map((x) => x.id)).toEqual([reset.workspaceId]);
    // Not a single row of the old client workspace left (except the audit log), the real client workspace is intact.
    for (const t of workspaceTables(w.db.$client).filter((t) => t !== "audit_log"))
      expect(count(`SELECT COUNT(*) AS n FROM "${t}" WHERE workspace_id = ?`, first.workspaceId), t).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM workspaces WHERE id = ?", realWs)).toBe(realBefore);
    expect(fetchCalls).toEqual([]);
    first = reset;
  }, 240_000);

  it("refuses an unknown organization, and a business that has members (switch to agency first)", async () => {
    await expect(seedDemoClient(w.services, { orgId: "inconnue" })).rejects.toThrow(DemoClientError);
    const boss = w.client();
    const acc = await boss.register("patron@autre-client.fr", { name: "Autre" });
    const inv = await boss.ok("POST", "/api/team/invitations", { email: "salarie@autre-client.fr", role: "member" });
    const m = w.client();
    await m.signUp("salarie@autre-client.fr");
    await m.ok("POST", `/api/invitations/${inv.id}/accept`);
    await expect(seedDemoClient(w.services, { orgId: acc.organization.id })).rejects.toThrow(/mode agence/);
    expect(count("SELECT COUNT(*) AS n FROM workspaces WHERE org_id = ?", acc.organization.id)).toBe(1);
  });

  it("--remove: --dry-run counts and touches nothing; then removes the demo client without recreating it, the organization keeps its mode", async () => {
    const id = first.workspaceId;
    const dry = await removeDemoClients(w.services, { orgId, dryRun: true });
    expect(dry.removed).toEqual([{ id, name: "Démo", contacts: expect.any(Number), newsletters: 11 }]);
    expect(dry.removed[0].contacts).toBeGreaterThan(CONTACTS * 0.8);
    expect(demoClients(w.services, orgId).map((x) => x.id)).toEqual([id]);
    const done = await removeDemoClients(w.services, { orgId });
    expect(done.removed.map((x) => x.id)).toEqual([id]);
    expect(demoClients(w.services, orgId)).toEqual([]);
    for (const t of workspaceTables(w.db.$client).filter((t) => t !== "audit_log"))
      expect(count(`SELECT COUNT(*) AS n FROM "${t}" WHERE workspace_id = ?`, id), t).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM workspaces WHERE id = ?", id)).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM audit_log WHERE org_id = ? AND workspace_id = ? AND action = 'client.delete'", orgId, id)).toBe(1);
    // Still in agency mode, the real client workspace is there.
    const acc = await owner.ok("GET", "/api/account");
    expect(acc.organization.type).toBe("agency");
    expect(acc.workspaces.map((x: { id: string }) => x.id)).toEqual([realWs]);
    // Nothing left: said, nothing touched.
    expect((await removeDemoClients(w.services, { orgId })).removed).toEqual([]);
    await expect(removeDemoClients(w.services, { orgId: "inconnue" })).rejects.toThrow(DemoClientError);
  });
});
