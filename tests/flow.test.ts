import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { DemoProvider } from "../server/ai/provider.js";
import { setOrgPlan } from "../server/billing/quota.js";
import { waitForRunner } from "../server/sending/service.js";
import { Scope } from "../server/db/scope.js";
import { openDb } from "../server/db/index.js";
import { initCampaignSends, runCampaigns, campaignRows } from "../server/sending/campaigns.js";
import { setNewsletterStatus } from "../server/sending/engine.js";
import { ConnectorError, type CampaignOps } from "../server/connectors/types.js";
import { makeWorld, type Client, type World } from "./helpers/world.js";
import { setSesClientFactory } from "../server/connectors/platforms/ses.js";
import { encryptJson } from "../server/security/crypto.js";
import { EXAMPLE, planOf, SEND } from "../shared/config.js";
import { fixtures } from "./helpers/fixtures.js";

// Full journey through the API, with the example data and hand-written AI answers
// (same schemas and same validation as the real model).

let world: World;
afterEach(async () => world?.close());

async function ready(email = "owner@example.com", org: Parameters<Client["register"]>[1] = { name: "Exemple SAS" }) {
  world ??= await makeWorld({ ai: new DemoProvider(fixtures()) });
  const c = world.client();
  await c.register(email, org);
  const onboarding = await c.ok("POST", "/api/onboarding/example");
  expect(onboarding.brandError).toBe("");
  // The brand proposed by the AI waits for the user's validation.
  await c.ok("POST", "/api/brand/proposal/accept");
  return c;
}

async function draftWithVersions(c: Client) {
  const nl = await c.ok("POST", "/api/newsletters", { name: "Décembre" });
  await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "On annonce les modèles partagés et l'export." });
  await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Oui, inclus dans l'offre Équipe." });
  return nl.id as string;
}

describe("journey with the example data", () => {
  it("knowledge, thread, blocking figures, test send, send, quota, statistics", async () => {
    world = await makeWorld({ ai: new DemoProvider(fixtures()) });
    const c = await ready();

    // What we know about the contacts: axes found on their own, with coverage.
    const k = await c.ok("GET", "/api/knowledge");
    expect(k.total).toBe(EXAMPLE.contacts);
    expect(k.base).toBe("platform");
    const axes = k.axes.map((a: any) => a.attr);
    expect(axes).toEqual(expect.arrayContaining(["plan", "subscription_status", "language"]));
    expect(k.sources.find((s: any) => s.provider === "example_source").enriched).toBeGreaterThan(1000);

    // Brand learned from past campaigns; the code wins over the AI for the colors it reads.
    const brand = await c.ok("GET", "/api/brand");
    expect(brand.profile.colors.accent).toBe("#0f766e");
    expect(brand.learnedFrom).toBe("platform");

    const id = await draftWithVersions(c);
    let msgs = await c.ok("GET", `/api/newsletters/${id}/messages`);
    expect(msgs.filter((m: any) => m.role === "assistant").map((m: any) => m.actions.map((a: any) => `${a.tool}:${a.ok}`))).toEqual([
      ["set_brief:true", "propose_cohorts:true"],
      ["answer_questions:true", "write_versions:true"],
    ]);
    const versions = await c.ok("GET", `/api/newsletters/${id}/versions`);
    // The single version (holdout group) comes after the groups; its readers are drawn from the other groups.
    expect(versions.map((v: any) => v.cohort.id)).toEqual(["resilies", "equipes", "actifs", "tous-les-autres", "version-unique"]);
    const sum = versions.filter((v: any) => v.cohort.id !== "version-unique").reduce((a: number, v: any) => a + v.cohort.count, 0);
    // Each person only once; unsubscribed people excluded. The badges count those who will receive each
    // version: the readers of the single version are removed from their group.
    const holdoutCount = versions.find((v: any) => v.cohort.id === "version-unique").cohort.count;
    expect(holdoutCount).toBeGreaterThan(0);
    expect(sum + holdoutCount).toBe(EXAMPLE.contacts - k.excluded);
    expect(versions.find((v: any) => v.cohort.id === "actifs").version.blockingFigures).toEqual(["30"]);

    // The made-up figure blocks the send.
    let pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect(pf.problems).toEqual(["unvalidatedFigures"]);
    expect(pf.figures).toEqual([{ cohortId: "actifs", name: "Clients actifs", figures: ["30"] }]);
    expect((await c.post(`/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount })).status).toBe(409);

    // The AI cannot validate a figure the user did not write.
    msgs = await c.ok("POST", `/api/newsletters/${id}/messages`, { text: "Tu peux valider le chiffre ?" });
    expect(msgs.at(-1).actions[0]).toMatchObject({ tool: "validate_figures", ok: false });
    msgs = await c.ok("POST", `/api/newsletters/${id}/messages`, { text: "Oui, 30 % est juste, c'est mesuré." });
    expect(msgs.at(-1).actions[0]).toMatchObject({ tool: "validate_figures", ok: true });

    // Action with a wrong schema: refused, never executed; the next one goes through; then undo.
    msgs = await c.ok("POST", `/api/newsletters/${id}/messages`, { text: "Renomme les actifs en clients fidèles." });
    expect(msgs.at(-1).actions.map((a: any) => a.ok)).toEqual([false, true]);
    expect((await c.ok("GET", `/api/newsletters/${id}`)).cohorts.find((x: any) => x.id === "actifs").name).toBe("Clients fidèles");
    msgs = await c.ok("POST", `/api/newsletters/${id}/undo`);
    expect((await c.ok("GET", `/api/newsletters/${id}`)).cohorts.find((x: any) => x.id === "actifs").name).toBe("Clients actifs");
    expect(msgs.some((m: any) => m.canUndo)).toBe(true);
    // Only the last turn that is not undone can be undone: the one before it (validation) stays undoable,
    // we keep it.

    pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect(pf.ok).toBe(true);
    expect(pf.mode ?? pf.platform.mode).toBe("campaigns");
    expect(pf.quota).toMatchObject({ limit: 10, used: 0, consume: 4, after: 6 });

    // Test send: one address, nothing counted, no recipients frozen.
    expect((await c.post(`/api/newsletters/${id}/test`, { cohortId: "actifs", to: "a@example.com, b@example.com" })).status).toBe(400);
    await c.ok("POST", `/api/newsletters/${id}/test`, { cohortId: "actifs", to: "moi@example.com" });
    await c.ok("POST", `/api/newsletters/${id}/test`, { cohortId: "actifs", to: "moi@example.com" });
    expect(world.db.$client.prepare("SELECT COUNT(*) AS n FROM test_campaigns").get()).toEqual({ n: 1 });
    expect(world.db.$client.prepare("SELECT COUNT(*) AS n FROM sends WHERE newsletter_id = ?").get(id)).toEqual({ n: 0 });
    expect((await c.ok("GET", "/api/account")).quota.used).toBe(0);

    // Real send: confirmation and exact headcount required.
    expect((await c.post(`/api/newsletters/${id}/send`, { confirm: false, expectedCount: pf.recipientCount })).status).toBe(400);
    expect((await c.post(`/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount + 1 })).status).toBe(409);
    await c.ok("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    await waitForRunner(id);
    const nl = await c.ok("GET", `/api/newsletters/${id}`);
    expect(nl.status).toBe("done");
    // One campaign per version, plus the one for the single version.
    expect(nl.campaigns.map((x: any) => x.status)).toEqual(["sent", "sent", "sent", "sent", "sent"]);
    // One list and one campaign per cohort, headcounts frozen at launch.
    expect(nl.campaigns.reduce((a: number, x: any) => a + x.recipients, 0)).toBe(pf.recipientCount);
    expect(fs.readdirSync(world.services.deps.outboxDir!).filter((f) => f.startsWith("campagne-")).length).toBe(6);
    // No second send.
    expect((await c.post(`/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount })).status).toBe(409);

    // Quota: 4 versions used (the single version does not count: HOLDOUT.countsInQuota).
    expect((await c.ok("GET", "/api/account")).quota).toMatchObject({ used: 4, remaining: 6 });

    // Statistics per cohort, read from the provider, flagged as example data.
    const st = await c.ok("GET", `/api/stats/${id}?refresh=1`);
    expect(st.example).toBe(true);
    expect(st.cohorts).toHaveLength(5);
    for (const row of st.cohorts) {
      expect(row.values.sent).toBe(row.recipients);
      expect(row.values.opens).toBeLessThanOrEqual(row.values.delivered);
    }
    // The most recent one first (the past example newsletters follow).
    expect((await c.ok("GET", "/api/stats"))[0].totals.sent).toBe(pf.recipientCount);
  });

  it("quota: blocks a send that goes over, shared between the clients of an agency", async () => {
    world = await makeWorld({ ai: new DemoProvider(fixtures()) });
    const c = await ready("agence@example.com", { name: "Agence", type: "agency", firstWorkspaceName: "Client Un" });
    const acc = await c.ok("GET", "/api/account");
    const orgId = acc.organization.id;
    // 8 versions already sent this month by another client.
    const client2 = await c.ok("POST", "/api/clients", { name: "Client Deux" });
    const month = new Date().toISOString().slice(0, 7);
    for (let i = 0; i < 8; i++) {
      world.db.$client
        .prepare("INSERT INTO version_usage (newsletter_id, cohort_id, org_id, workspace_id, month, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run("nl_autre", `c${i}`, orgId, client2.id, month, new Date().toISOString());
    }
    const id = await draftWithVersions(c);
    await c.ok("POST", `/api/newsletters/${id}/messages`, { text: "Tu peux valider le chiffre ?" });
    await c.ok("POST", `/api/newsletters/${id}/messages`, { text: "Oui, 30 % est juste, c'est mesuré." });
    let pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect(pf.quota).toMatchObject({ used: 8, limit: 10, consume: 4 });
    expect(pf.problems).toEqual(["quotaExceeded"]);
    const r = await c.post(`/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe("quotaExceeded");
    // Remove two cohorts from the send: they no longer count.
    await c.ok("POST", `/api/newsletters/${id}/cohorts/edit`, {
      edits: [
        { op: "skip", id: "resilies", skip: true },
        { op: "skip", id: "equipes", skip: true },
      ],
    });
    pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect(pf.quota.consume).toBe(2);
    expect(pf.ok).toBe(true);
    // Or change plan.
    setOrgPlan(world.db, orgId, "v50");
    await c.ok("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    await waitForRunner(id);
    const q = (await c.ok("GET", "/api/account")).quota;
    expect(q).toMatchObject({ plan: "v50", used: 10, limit: planOf("v50").personalizationsPerMonth });
    // The other client sees the same counter.
    await c.ok("POST", "/api/account/switch-workspace", { workspaceId: client2.id });
    expect((await c.ok("GET", "/api/account")).quota.used).toBe(10);
  });

  it("resuming an interrupted send: no recount", async () => {
    world = await makeWorld({ ai: new DemoProvider(fixtures()) });
    const c = await ready();
    const id = await draftWithVersions(c);
    await c.ok("POST", `/api/newsletters/${id}/messages`, { text: "Tu peux valider le chiffre ?" });
    await c.ok("POST", `/api/newsletters/${id}/messages`, { text: "Oui, 30 % est juste, c'est mesuré." });
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    await c.ok("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    await c.ok("POST", `/api/newsletters/${id}/pause`);
    await waitForRunner(id);
    const paused = await c.ok("GET", `/api/newsletters/${id}`);
    expect(["paused", "done"]).toContain(paused.status);
    if (paused.status === "paused") {
      await c.ok("POST", `/api/newsletters/${id}/resume`);
      await waitForRunner(id);
    }
    expect((await c.ok("GET", `/api/newsletters/${id}`)).status).toBe("done");
    expect((await c.ok("GET", "/api/account")).quota.used).toBe(4);
  });
});

describe("campaign engine: resume without duplicates", () => {
  function setup() {
    const db = openDb(":memory:");
    const scope = new Scope(db, "ws1");
    const now = new Date().toISOString();
    db.$client
      .prepare(
        "INSERT INTO newsletters (id, workspace_id, name, brief, cohorts, questions, status, created_at, updated_at) VALUES ('nl1', 'ws1', 'n', '{}', '[]', '[]', 'sending', ?, ?)",
      )
      .run(now, now);
    const cohorts = ["a", "b", "c"].map((id) => ({
      cohortId: id,
      listName: `N - ${id}`,
      emails: [`${id}1@example.com`, `${id}2@example.com`],
      content: { name: id, subject: "S", preheader: "", html: "<p>x</p>", text: "x", fromName: "M", fromEmail: "m@example.com", replyTo: "" },
    }));
    initCampaignSends(
      scope,
      "nl1",
      cohorts.map((x) => ({ cohortId: x.cohortId, recipients: 2 })),
    );
    const log: string[] = [];
    const ops: CampaignOps = {
      async createList(_c, _d, { name }) {
        log.push(`list:${name}`);
        return { listId: `L-${name}` };
      },
      async addContacts() {
        return { missing: 0 };
      },
      async createCampaign(_c, _d, content) {
        log.push(`camp:${content.name}`);
        return { campaignId: `C-${content.name}` };
      },
      async sendCampaign(_c, _d, id) {
        log.push(`send:${id}`);
      },
    };
    const base = { scope, newsletterId: "nl1", ops, config: {}, deps: { fetch, now: () => new Date() }, cohorts, sleep: async () => {} };
    return { db, scope, ops, log, base };
  }

  it("a campaign already created is never recreated or sent again", async () => {
    const { log, base, scope } = setup();
    await expect(runCampaigns({ ...base, crashAfterCampaigns: 2 })).rejects.toThrow(/arrêt simulé/);
    expect(log).toEqual(["list:N - a", "camp:a", "send:C-a", "list:N - b", "camp:b"]);
    await runCampaigns(base);
    expect(log.filter((l) => l.startsWith("camp:"))).toEqual(["camp:a", "camp:b", "camp:c"]);
    expect(log.filter((l) => l.startsWith("send:"))).toEqual(["send:C-a", "send:C-b", "send:C-c"]);
    expect(campaignRows(scope, "nl1").map((r) => r.status)).toEqual(["sent", "sent", "sent"]);
  });

  it("timeout on send: uncertain, never resent; manual mode: draft at the provider", async () => {
    const { base, scope, log } = setup();
    let first = true;
    const ops: CampaignOps = {
      ...base.ops,
      async sendCampaign(_c, _d, id) {
        if (first) {
          first = false;
          throw new ConnectorError("délai dépassé", "timeout");
        }
        log.push(`send:${id}`);
      },
    };
    await runCampaigns({ ...base, ops });
    expect(campaignRows(scope, "nl1").map((r) => r.status)).toEqual(["uncertain", "sent", "sent"]);
    setNewsletterStatus(scope, "nl1", "sending");
    await runCampaigns({ ...base, ops });
    expect(log.filter((l) => l === "send:C-a")).toHaveLength(0);

    const manual = setup();
    const { sendCampaign: _drop, ...noSend } = manual.ops;
    await runCampaigns({ ...manual.base, ops: noSend });
    expect(campaignRows(manual.scope, "nl1").map((r) => r.status)).toEqual(["draft_ready", "draft_ready", "draft_ready"]);
    expect(manual.db.$client.prepare("SELECT status FROM newsletters").get()).toEqual({ status: "awaiting_provider" });
  });
});

// Flaws 4, 11 and 14 from the security review of 21/12/2026 (full journeys).
describe("send security", () => {
  async function newsletter(c: Client, name = "Décembre") {
    const nl = await c.ok("POST", "/api/newsletters", { name });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "On annonce les modèles partagés et l'export." });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Oui, inclus dans l'offre Équipe. 30 est juste." });
    await c.ok("POST", `/api/newsletters/${nl.id}/versions/actifs/figures`, { figures: ["30"] });
    return nl.id as string;
  }

  it("11. the brand proposed by the AI waits for the user's validation", async () => {
    world = await makeWorld({ ai: new DemoProvider(fixtures()) });
    const c = world.client();
    await c.register("marque@example.com", { name: "Marque" });
    await c.ok("POST", "/api/onboarding/example");
    let b = await c.ok("GET", "/api/brand");
    expect(b.analyzed).toBe(false);
    expect(b.profile.colors.accent).toBe("#2563eb");
    expect(b.proposal.profile.colors.accent).toBe("#0f766e");
    expect(b.proposalPreview).toContain("#0f766e");
    await c.ok("DELETE", "/api/brand/proposal");
    expect((await c.post("/api/brand/proposal/accept")).status).toBe(409);
    await c.ok("POST", "/api/brand/learn");
    await c.ok("POST", "/api/brand/proposal/accept");
    b = await c.ok("GET", "/api/brand");
    expect(b).toMatchObject({ analyzed: true, proposal: null, learnedFrom: "platform" });
    expect(b.profile.colors.accent).toBe("#0f766e");
  });

  it("11. a link to a domain missing from the brief, the messages and the brand blocks its version", async () => {
    const fx = fixtures();
    (fx["write-version"] as any).actifs.blocks[1].url = "https://phishing.example/connexion";
    world = await makeWorld({ ai: new DemoProvider(fx) });
    const c = await ready();
    const id = await newsletter(c);
    const actifs = (await c.ok("GET", `/api/newsletters/${id}/versions`)).find((v: any) => v.cohort.id === "actifs").version;
    expect(actifs.blockingLinks).toEqual(["phishing.example"]);
    let pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect(pf.problems).toEqual(["unvalidatedLinks"]);
    expect(pf.links).toEqual([{ cohortId: "actifs", name: "Clients actifs", domains: ["phishing.example"] }]);
    expect((await c.post(`/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount })).status).toBe(409);
    // Only one domain of the version gets validated; after that, sending is possible.
    expect((await c.post(`/api/newsletters/${id}/versions/actifs/links`, { domains: ["autre.example"] })).status).toBe(400);
    await c.ok("POST", `/api/newsletters/${id}/versions/actifs/links`, { domains: ["phishing.example"] });
    pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect(pf.ok).toBe(true);
  });

  it("11. a domain written by the user in the thread is not flagged", async () => {
    const fx = fixtures();
    (fx["write-version"] as any).actifs.blocks[1].url = "https://www.partenaire.example/offre";
    world = await makeWorld({ ai: new DemoProvider(fx) });
    const c = await ready();
    const nl = await c.ok("POST", "/api/newsletters", { name: "Partenaire" });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "On annonce l'offre de partenaire.example et l'export." });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Oui, inclus." });
    const actifs = (await c.ok("GET", `/api/newsletters/${nl.id}/versions`)).find((v: any) => v.cohort.id === "actifs").version;
    expect(actifs.blockingLinks).toEqual([]);
  });

  it("14. test sends capped per hour and logged (who, when, to whom)", async () => {
    world = await makeWorld({ ai: new DemoProvider(fixtures()) });
    const c = await ready();
    const id = await newsletter(c);
    const statuses: number[] = [];
    for (let i = 0; i < SEND.testsPerHourPerOrg + 1; i++)
      statuses.push((await c.post(`/api/newsletters/${id}/test`, { cohortId: "actifs", to: `test${i}@example.com` })).status);
    expect(statuses.slice(0, SEND.testsPerHourPerOrg).every((st) => st === 200)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
    const log = await c.ok("GET", "/api/audit");
    const tests = log.filter((e: any) => e.action === "send.test");
    expect(tests).toHaveLength(SEND.testsPerHourPerOrg);
    expect(tests[0]).toMatchObject({ user: "owner", target: expect.stringContaining(`test${SEND.testsPerHourPerOrg - 1}@example.com`) });
  });

  it("4. direct send: three simultaneous launches do not exceed the quota", async () => {
    let sent = 0;
    setSesClientFactory(
      () =>
        ({
          async send(cmd: any) {
            const n = cmd.constructor.name;
            if (n === "GetAccountCommand") return { ProductionAccessEnabled: true, SendQuota: { MaxSendRate: 1000 } };
            if (n === "ListSuppressedDestinationsCommand") {
              await new Promise((r) => setTimeout(r, 100));
              return { SuppressedDestinationSummaries: [] };
            }
            if (n === "SendEmailCommand") return { MessageId: `m${++sent}` };
            if (n === "ListEmailIdentitiesCommand")
              return { EmailIdentities: [{ IdentityName: EXAMPLE.domain, IdentityType: "DOMAIN", VerificationStatus: "SUCCESS", SendingEnabled: true }] };
            return {};
          },
        }) as any,
    );
    world = await makeWorld({ ai: new DemoProvider(fixtures()) });
    const c = await ready();
    const acc = await c.ok("GET", "/api/account");
    const brand = (await c.ok("GET", "/api/brand")).profile;
    await c.ok("PUT", "/api/brand", { profile: { ...brand, unsubscribeUrl: "https://example.com/desinscription" } });
    world.db.$client
      .prepare("UPDATE connections SET provider='ses', config_enc=? WHERE workspace_id=? AND kind='platform'")
      .run(encryptJson({ accessKeyId: "AK", secretAccessKey: "SK", region: "eu-west-3", maxPerSecond: "1000" }, world.services.masterKey), acc.workspace.id);
    // Direct send: the client designates who is subscribed (here, the whole example source).
    const source = (await c.ok("GET", "/api/connections?kind=source"))[0];
    await c.ok("PUT", "/api/subscribers/rule", { connectionId: source.id });
    const ids = [await newsletter(c, "N1"), await newsletter(c, "N2"), await newsletter(c, "N3")];
    const pfs = await Promise.all(ids.map((id) => c.ok("GET", `/api/newsletters/${id}/preflight`)));
    expect(pfs.map((p) => p.problems)).toEqual([[], [], []]);
    const res = await Promise.all(ids.map((id, i) => c.post(`/api/newsletters/${id}/send`, { confirm: true, expectedCount: pfs[i].recipientCount })));
    expect(res.map((r) => r.status).sort()).toEqual([200, 200, 409]);
    await Promise.all(ids.map(waitForRunner));
    const quota = (await c.ok("GET", "/api/account")).quota;
    expect(quota.used).toBeLessThanOrEqual(quota.limit);
    // The refused launch stayed a draft, with no recipients frozen.
    const refused = ids[res.findIndex((r) => r.status === 409)];
    expect((await c.ok("GET", `/api/newsletters/${refused}`)).status).toBe("draft");
    expect(world.db.$client.prepare("SELECT COUNT(*) AS n FROM sends WHERE newsletter_id = ?").get(refused)).toEqual({ n: 0 });
    expect((await c.ok("GET", "/api/audit")).filter((e: any) => e.action === "send.launch")).toHaveLength(2);
  });

  it("4. a launch that fails before it starts gives its versions back", async () => {
    setSesClientFactory(
      () =>
        ({
          async send(cmd: any) {
            const n = cmd.constructor.name;
            if (n === "GetAccountCommand") return { ProductionAccessEnabled: true, SendQuota: { MaxSendRate: 1000 } };
            if (n === "ListSuppressedDestinationsCommand") throw Object.assign(new Error("panne"), { name: "ServiceUnavailable" });
            if (n === "ListEmailIdentitiesCommand")
              return { EmailIdentities: [{ IdentityName: EXAMPLE.domain, IdentityType: "DOMAIN", VerificationStatus: "SUCCESS", SendingEnabled: true }] };
            return {};
          },
        }) as any,
    );
    world = await makeWorld({ ai: new DemoProvider(fixtures()) });
    const c = await ready();
    const acc = await c.ok("GET", "/api/account");
    const brand = (await c.ok("GET", "/api/brand")).profile;
    await c.ok("PUT", "/api/brand", { profile: { ...brand, unsubscribeUrl: "https://example.com/desinscription" } });
    world.db.$client
      .prepare("UPDATE connections SET provider='ses', config_enc=? WHERE workspace_id=? AND kind='platform'")
      .run(encryptJson({ accessKeyId: "AK", secretAccessKey: "SK", region: "eu-west-3" }, world.services.masterKey), acc.workspace.id);
    const source = (await c.ok("GET", "/api/connections?kind=source"))[0];
    await c.ok("PUT", "/api/subscribers/rule", { connectionId: source.id });
    const id = await newsletter(c);
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect((await c.post(`/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount })).status).toBeGreaterThanOrEqual(500);
    expect((await c.ok("GET", "/api/account")).quota.used).toBe(0);
    expect((await c.ok("GET", `/api/newsletters/${id}`)).status).toBe("draft");
  });

  it("4. campaign mode: simultaneous launches, quota respected", async () => {
    world = await makeWorld({ ai: new DemoProvider(fixtures()) });
    const c = await ready();
    const ids = [await newsletter(c, "C1"), await newsletter(c, "C2"), await newsletter(c, "C3")];
    const pfs = await Promise.all(ids.map((id) => c.ok("GET", `/api/newsletters/${id}/preflight`)));
    const res = await Promise.all(ids.map((id, i) => c.post(`/api/newsletters/${id}/send`, { confirm: true, expectedCount: pfs[i].recipientCount })));
    expect(res.map((r) => r.status).sort()).toEqual([200, 200, 409]);
    await Promise.all(ids.map(waitForRunner));
    const quota = (await c.ok("GET", "/api/account")).quota;
    expect(quota).toMatchObject({ used: 8, limit: 10 });
  });
});
