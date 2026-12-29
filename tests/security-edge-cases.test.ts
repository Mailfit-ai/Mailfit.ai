import { afterEach, describe, expect, it } from "vitest";
import { DemoProvider } from "../server/ai/provider.js";
import { encryptJson } from "../server/security/crypto.js";
import { openDb } from "../server/db/index.js";
import { Scope } from "../server/db/scope.js";
import { setNewsletterStatus } from "../server/sending/engine.js";
import { campaignRows, initCampaignSends, runCampaigns } from "../server/sending/campaigns.js";
import { brevoPlatform } from "../server/connectors/platforms/brevo.js";
import { mailchimpPlatform } from "../server/connectors/platforms/mailchimp.js";
import type { CampaignOps, ConnectorDeps } from "../server/connectors/types.js";
import { API, EXAMPLE } from "../shared/config.js";
import { makeWorld, type Client, type World } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";
import { apiClient } from "./helpers/api.js";

// Security, edge cases: repeated MCP call, alerts to a former member, figures introduced by the AI, failure at
// the moment of a campaign's send order. Each test asserts the safe behavior.

let world: World;
afterEach(async () => world?.close());

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const tick = () => new Promise((r) => setImmediate(r));

// Simulated Resend. timeoutOnce: the first send REACHES the provider, then the response is lost.
function fakeNet(opts: { timeoutOnce?: boolean } = {}) {
  const sent: any[] = [];
  let timedOut = false;
  const fn = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.host !== "api.resend.com") return json({}, 404);
    if (url.pathname === "/domains") return json({ data: [{ name: EXAMPLE.domain, status: "verified" }] });
    if (url.pathname === "/contacts") return json({ data: [], has_more: false });
    if (url.pathname === "/emails" && init.method === "POST") {
      sent.push(JSON.parse(String(init.body)));
      if (opts.timeoutOnce && !timedOut) {
        timedOut = true;
        throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
      }
      return json({ id: `re_${sent.length}` });
    }
    return json({}, 404);
  }) as typeof fetch;
  return { fn, sent };
}

async function ready(opts: Parameters<typeof makeWorld>[0] = {}) {
  world = await makeWorld({ ai: new DemoProvider(fixtures()), ...opts, runtime: { featuresForce: ["automation"], ...opts.runtime } });
  const c = world.client();
  await c.register("owner@example.com", { name: "Exemple SAS" });
  await c.ok("POST", "/api/onboarding/example");
  await c.ok("POST", "/api/brand/proposal/accept");
  const acc = await c.ok("GET", "/api/account");
  world.db.$client
    .prepare("UPDATE connections SET provider = 'resend', config_enc = ? WHERE workspace_id = ? AND kind = 'platform'")
    .run(encryptJson({ apiKey: "re_test" }, world.services.masterKey), acc.workspace.id);
  const source = (await c.ok("GET", "/api/connections?kind=source"))[0];
  await c.ok("PUT", "/api/subscribers/rule", { connectionId: source.id });
  return { c, workspaceId: acc.workspace.id as string };
}

// ---------- 1. MCP: repeated send of a template ----------

describe("MCP: the mailfit_send_template tool redone by the AI", () => {
  async function setup(net: ReturnType<typeof fakeNet>, clock: { now: Date }) {
    const { c } = await ready({ deps: { fetch: net.fn, now: () => clock.now } });
    const key = (await c.ok("POST", "/api/api-keys", { name: "Agent", scopes: ["lecture", "ecriture", "envoi"] })).key as string;
    const api = apiClient(world, key);
    const nl = await api.ok("POST", "/v1/newsletters", { name: "Décembre", brief: "On annonce les modèles partagés et l'export." });
    await api.ok("POST", `/v1/newsletters/${nl.id}/messages`, { text: "Oui, inclus dans l'offre Équipe. 30 est juste." });
    await api.ok("POST", `/v1/newsletters/${nl.id}/versions/actifs/validate`, { figures: ["30"] });
    const m = await api.ok("POST", "/v1/templates", {
      newsletterId: nl.id,
      kind: "transactional",
      variables: [
        { name: "commande", type: "text" },
        { name: "total", type: "number" },
      ],
      name: "Bienvenue",
    });
    const person = (await api.ok("GET", "/v1/contacts?limit=1")).data[0];
    let id = 0;
    const tool = async (args: Record<string, unknown>) => {
      const res = await world.app.inject({
        method: "POST",
        url: API.mcpPath,
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18",
        },
        payload: JSON.stringify({
          jsonrpc: "2.0",
          id: ++id,
          method: "tools/call",
          params: { name: "mailfit_send_template", arguments: { templateId: m.id, email: person.email, confirm: true, ...args } },
        }),
      });
      // JSON response, or an SSE stream with a single message ("data:" line).
      const raw = res.body.trimStart().startsWith("{")
        ? res.body
        : res.body
            .split("\n")
            .find((l) => l.startsWith("data: "))!
            .slice(6);
      const r = JSON.parse(raw).result;
      return { isError: !!r.isError, body: JSON.parse(r.content[0].text) };
    };
    return { tool };
  }

  it('after a timeout at the provider, the same call redone (without a key) does not resend the email: "uncertain" replayed', async () => {
    const net = fakeNet({ timeoutOnce: true });
    const clock = { now: new Date("2026-12-22T10:00:00Z") };
    const { tool } = await setup(net, clock);
    const first = await tool({ variables: { commande: "A-42" } });
    expect(first.isError).toBe(true);
    expect(first.body.error.code).toBe("sendUncertain");
    expect(net.sent.length).toBe(1);
    // The AI repeats the call, even beyond the short window: the uncertain outcome stays recorded, no second email.
    clock.now = new Date(clock.now.getTime() + (API.mcpSendDedupSeconds + 60) * 1000);
    const again = await tool({ variables: { commande: "A-42" } });
    expect(again.isError).toBe(true);
    expect(again.body.error.code).toBe("sendUncertain");
    expect(net.sent.length).toBe(1);
  });

  it("a successful send redone identically within the window returns the first answer; other content or a call after the window goes out", async () => {
    const net = fakeNet();
    const clock = { now: new Date("2026-12-22T10:00:00Z") };
    const { tool } = await setup(net, clock);
    const first = await tool({ variables: { commande: "A-42", total: 30 } });
    expect(first.isError).toBe(false);
    expect(net.sent.length).toBe(1);
    // Same call, variables written in another order: nothing goes out again, the response says so.
    const again = await tool({ variables: { total: 30, commande: "A-42" } });
    expect(again.isError).toBe(false);
    expect(again.body).toMatchObject({ id: first.body.id, replayed: true });
    expect(net.sent.length).toBe(1);
    // Another order: another email.
    await tool({ variables: { commande: "A-43", total: 30 } });
    expect(net.sent.length).toBe(2);
    // The same call well after the window: a wanted send, it goes out (fresh provider key).
    clock.now = new Date(clock.now.getTime() + (API.mcpSendDedupSeconds + 60) * 1000);
    await tool({ variables: { commande: "A-42", total: 30 } });
    expect(net.sent.length).toBe(3);
  });

  it("an idempotency key given by the AI protects for 24 h, like the Idempotency-Key header of /v1", async () => {
    const net = fakeNet();
    const clock = { now: new Date("2026-12-22T10:00:00Z") };
    const { tool } = await setup(net, clock);
    await tool({ idempotencyKey: "commande-A-42" });
    clock.now = new Date(clock.now.getTime() + 3 * 3_600_000);
    const again = await tool({ idempotencyKey: "commande-A-42" });
    expect(again.body.replayed).toBe(true);
    expect(net.sent.length).toBe(1);
    // Same key, different content: refused (conflict), nothing goes out.
    const other = await tool({ idempotencyKey: "commande-A-42", variables: { commande: "B" } });
    expect(other.isError).toBe(true);
    expect(other.body.error.code).toBe("idempotencyConflict");
    expect(net.sent.length).toBe(1);
  });
});

// ---------- 2. Send alerts: never to a former member ----------

describe("send alerts: recipient", () => {
  async function member(owner: Client, email: string, role: "member" | "admin") {
    const inv = await owner.ok("POST", "/api/team/invitations", { email, role });
    const m = world.client();
    await m.signUp(email);
    await m.ok("POST", `/api/invitations/${inv.id}/accept`);
    return m;
  }

  it("the author left the organization: the pause alert goes to owners and administrators, never to them", async () => {
    const { c: owner, workspaceId } = await ready();
    const m = await member(owner, "stagiaire@example.com", "member");
    const nl = await m.ok("POST", "/api/newsletters", { name: "Lettre du stagiaire" });
    const uid = (await m.ok("GET", "/api/account")).user.id;
    world.db.$client.prepare("UPDATE newsletters SET status = 'sending', launched_by = ? WHERE id = ?").run(uid, nl.id);
    const team = await owner.ok("GET", "/api/team");
    await owner.ok("DELETE", `/api/team/members/${team.members.find((x: any) => x.email === "stagiaire@example.com").id}`);
    setNewsletterStatus(new Scope(world.db, workspaceId), nl.id, "paused", "sending", "author");
    await tick();
    expect(world.emails("stagiaire@example.com").filter((x) => x.kind === "sendPaused")).toHaveLength(0);
    const alert = world.emails("owner@example.com").find((x) => x.kind === "sendPaused");
    expect(alert?.subject).toContain("Lettre du stagiaire");
  });

  it("the end alert goes to the person who launched the send (still a member), not to the author of the draft", async () => {
    const { c: owner, workspaceId } = await ready();
    const col = await member(owner, "collegue@example.com", "admin");
    const nl = await owner.ok("POST", "/api/newsletters", { name: "Lettre de l'équipe" });
    const uid = (await col.ok("GET", "/api/account")).user.id;
    world.db.$client.prepare("UPDATE newsletters SET status = 'sending', launched_by = ? WHERE id = ?").run(uid, nl.id);
    setNewsletterStatus(new Scope(world.db, workspaceId), nl.id, "done");
    await tick();
    expect(world.emails("collegue@example.com").some((x) => x.kind === "sendDone")).toBe(true);
    expect(world.emails("owner@example.com").some((x) => x.kind === "sendDone")).toBe(false);
  });
});

// ---------- 3. Figures: only the client's sources count ----------

describe("figure check: what only the AI wrote stays to validate", () => {
  function aiFixtures() {
    const fx: any = fixtures();
    // The brief rephrased by the AI adds a price the client never wrote; the version repeats it.
    fx.chat.turn1.actions[0].input.text = "Annonce des nouveautés de décembre : modèles partagés à 19 € par mois et export.";
    fx["write-version"].equipes.blocks[0].text = "Bonjour {{prenom}}, vos modèles se partagent avec toute l'équipe pour 19 € par mois.";
    // The answer stored by the AI adds a discount the client did not give.
    fx.chat.turn2.actions[0].input.answers[0].answer = "Oui, inclus, avec 15 % de remise.";
    fx["write-version"].resilies.blocks[0].text = "Bonjour {{prenom}}, revenez avec 15 % de remise.";
    return fx;
  }
  const blocking = async (c: Client, id: string) =>
    Object.fromEntries(
      ((await c.ok("GET", `/api/newsletters/${id}/versions`)) as any[])
        .filter((v) => v.version)
        .map((v) => [v.cohort.id, v.version.blockingFigures as string[]]),
    );

  it("a price added by the AI's brief and a discount added to the stored answer block their version", async () => {
    const { c } = await ready({ ai: new DemoProvider(aiFixtures()) });
    const nl = await c.ok("POST", "/api/newsletters", { name: "Décembre" });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "On annonce les modèles partagés et l'export." });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Oui, inclus." });
    const b = await blocking(c, nl.id);
    expect(b.equipes.join(" ")).toContain("19");
    expect(b.resilies.join(" ")).toContain("15");
    const pf = await c.ok("GET", `/api/newsletters/${nl.id}/preflight`);
    expect(pf.problems).toContain("unvalidatedFigures");
  });

  it("the same figures written by the client in the thread (brief and answer) do not block", async () => {
    const { c } = await ready({ ai: new DemoProvider(aiFixtures()) });
    const nl = await c.ok("POST", "/api/newsletters", { name: "Décembre" });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "On annonce les modèles partagés, 19 € par mois, et l'export." });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Oui, inclus, avec 15 % de remise." });
    const b = await blocking(c, nl.id);
    expect(b.equipes).toEqual([]);
    expect(b.resilies).toEqual([]);
  });
});

// ---------- 4. Campaign mode: failure at the moment of the send order ----------

describe("campaigns: send order without a clear answer", () => {
  type Handler = (url: URL, init: RequestInit) => { status?: number; body?: unknown } | Promise<{ status?: number; body?: unknown }>;
  function setup(handler: Handler) {
    const db = openDb(":memory:");
    const scope = new Scope(db, "ws");
    const t0 = new Date("2026-12-22T10:00:00Z");
    db.$client
      .prepare(
        "INSERT INTO newsletters (id, workspace_id, name, brief, cohorts, questions, status, created_at, updated_at) VALUES ('nl', 'ws', 'n', '{}', '[]', '[]', 'sending', ?, ?)",
      )
      .run(t0.toISOString(), t0.toISOString());
    const cohorts = [
      {
        cohortId: "a",
        listName: "a",
        emails: ["a@example.com"],
        content: { name: "a", subject: "S", preheader: "", html: "<p/>", text: "", fromName: "M", fromEmail: "m@example.com", replyTo: "" },
      },
    ];
    initCampaignSends(scope, "nl", [{ cohortId: "a", recipients: 1 }]);
    const calls: { method: string; path: string }[] = [];
    const clock = { now: t0 };
    const fetchFn = (async (input: any, init: RequestInit = {}) => {
      const url = new URL(String(input));
      calls.push({ method: String(init.method ?? "GET"), path: url.pathname });
      const r = await handler(url, init);
      return r.body === undefined ? new Response(null, { status: r.status ?? 204 }) : json(r.body, r.status ?? 200);
    }) as typeof fetch;
    const deps: ConnectorDeps = { fetch: fetchFn, now: () => clock.now, sleep: async () => {} };
    const status = () => db.$client.prepare("SELECT status, pause_reason AS reason FROM newsletters").get() as { status: string; reason: string | null };
    const run = (ops: CampaignOps, config: Record<string, string>) =>
      runCampaigns({ scope, newsletterId: "nl", ops, config, deps, cohorts, sleep: async () => {} });
    const resume = (ops: CampaignOps, config: Record<string, string>, afterSeconds: number) => {
      clock.now = new Date(t0.getTime() + afterSeconds * 1000);
      setNewsletterStatus(scope, "nl", "sending", "paused", null);
      return run(ops, config);
    };
    return { scope, calls, status, run, resume };
  }
  // List and campaign already ready (stubs); send order and status read: the real connectors, simulated HTTP.
  const prepared = (ops: CampaignOps): CampaignOps => ({
    ...ops,
    createList: async () => ({ listId: "41" }),
    addContacts: async () => ({ missing: 0 }),
    createCampaign: async () => ({ campaignId: "99" }),
    setContent: undefined,
  });

  it('Brevo answers 500 to sendNow: the campaign is "uncertain", never "ready"; on resume, Brevo says "sent": no second order', async () => {
    const { scope, calls, status, run, resume } = setup((url, init) => {
      if (url.pathname === "/v3/emailCampaigns/99/sendNow") return { status: 500, body: { code: "internal_error" } };
      if (url.pathname === "/v3/emailCampaigns/99" && (init.method ?? "GET") === "GET") return { body: { id: 99, status: "sent" } };
      return { status: 404, body: {} };
    });
    const ops = prepared(brevoPlatform.campaigns!);
    await run(ops, { apiKey: "k" });
    expect(campaignRows(scope, "nl")[0].status).toBe("uncertain");
    expect(status()).toEqual({ status: "paused", reason: "providerCheck" });
    await resume(ops, { apiKey: "k" }, 600);
    expect(calls.filter((x) => x.path.endsWith("/sendNow"))).toHaveLength(1);
    expect(calls.some((x) => x.method === "GET" && x.path === "/v3/emailCampaigns/99")).toBe(true);
    expect(campaignRows(scope, "nl")[0].status).toBe("sent");
    expect(status().status).toBe("done");
  });

  it('Mailchimp answers 503: read back too early, nothing goes out again; read back later as a draft ("save"), the order is given again once', async () => {
    let failSend = true;
    const { scope, calls, status, run, resume } = setup((url) => {
      if (url.pathname === "/3.0/campaigns/99/actions/send") return failSend ? { status: 503, body: { title: "Service Unavailable" } } : { status: 204 };
      if (url.pathname === "/3.0/campaigns/99") return { body: { status: "save" } };
      return { status: 404, body: {} };
    });
    const ops = prepared(mailchimpPlatform.campaigns!);
    const cfg = { apiKey: "k-us1", audienceId: "L1" };
    await run(ops, cfg);
    expect(campaignRows(scope, "nl")[0].status).toBe("uncertain");
    // Resume 30 s after the order: a draft does not prove anything yet. Nothing goes out again, still paused.
    await resume(ops, cfg, 30);
    expect(calls.filter((x) => x.path.endsWith("/actions/send"))).toHaveLength(1);
    expect(campaignRows(scope, "nl")[0].status).toBe("uncertain");
    expect(status()).toEqual({ status: "paused", reason: "providerCheck" });
    // Resume 10 minutes later: Mailchimp clearly says "draft", the order is given again only once.
    failSend = false;
    await resume(ops, cfg, 600);
    expect(calls.filter((x) => x.path.endsWith("/actions/send"))).toHaveLength(2);
    expect(campaignRows(scope, "nl")[0].status).toBe("sent");
    expect(status().status).toBe("done");
  });

  it('Brevo cleanly refuses the order (400): campaign "failed"; on resume, the order is given again once, with no content step missing at Brevo', async () => {
    let refuse = true;
    const { scope, calls, status, run, resume } = setup((url) => {
      if (url.pathname === "/v3/emailCampaigns/99/sendNow") return refuse ? { status: 400, body: { code: "invalid_parameter" } } : { status: 204 };
      return { status: 404, body: {} };
    });
    const ops = prepared(brevoPlatform.campaigns!);
    await run(ops, { apiKey: "k" });
    expect(campaignRows(scope, "nl")[0]).toMatchObject({ status: "failed", campaignId: "99" });
    expect(status().status).toBe("paused");
    refuse = false;
    await resume(ops, { apiKey: "k" }, 600);
    expect(calls.filter((x) => x.path.endsWith("/sendNow"))).toHaveLength(2);
    expect(campaignRows(scope, "nl")[0].status).toBe("sent");
    expect(status().status).toBe("done");
    // Once it has gone out, a new resume gives no order.
    await resume(ops, { apiKey: "k" }, 1200);
    expect(calls.filter((x) => x.path.endsWith("/sendNow"))).toHaveLength(2);
  });

  it("unreadable state at the provider: the campaign stays uncertain, to be checked by the client, never resent", async () => {
    const { scope, calls, status, run, resume } = setup((url) => {
      if (url.pathname === "/v3/emailCampaigns/99/sendNow") return { status: 502, body: {} };
      if (url.pathname === "/v3/emailCampaigns/99") return { status: 500, body: {} };
      return { status: 404, body: {} };
    });
    const ops = prepared(brevoPlatform.campaigns!);
    await run(ops, { apiKey: "k" });
    await resume(ops, { apiKey: "k" }, 600);
    expect(calls.filter((x) => x.path.endsWith("/sendNow"))).toHaveLength(1);
    expect(campaignRows(scope, "nl")[0].status).toBe("uncertain");
    expect(status()).toEqual({ status: "attention", reason: "uncertain" });
  });
});
