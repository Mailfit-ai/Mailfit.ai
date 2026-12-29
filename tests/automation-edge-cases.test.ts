import { afterEach, describe, expect, it } from "vitest";
import { DemoProvider } from "../server/ai/provider.js";
import { encryptJson } from "../server/security/crypto.js";
import { clearFeatureCache, featureEnabled } from "../server/accounts/features.js";
import { systemContext } from "../server/accounts/service.js";
import { advanceRun, automationIdle, tickAutomation } from "../server/automation/engine.js";
import { applyResults, createEnrichRuntime, readEnrichEnv } from "../server/enrich/service.js";
import { simulatedLead } from "../server/enrich/provider.js";
import { enrichContactNow } from "../server/enrich/quick.js";
import { writeCache } from "../server/enrich/store.js";
import { DEFAULT_PLAN, EXAMPLE, PLANS } from "../shared/config.js";
import { setOrgPlan } from "../server/billing/quota.js";
import { makeWorld, type Client, type World } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";
import { apiClient } from "./helpers/api.js";

// Workflows and transactional emails, edge cases: every known defect has its test. Injected clock, simulated Resend:
// no real email.

let world: World;
afterEach(async () => {
  await automationIdle();
  await world?.close();
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let clock = Date.parse("2026-12-23T10:00:00Z");
const now = () => new Date(clock);
const MIN = 60_000;
const DAY = 86_400_000;

// Simulated Resend; failNext: the next sends answer 429 (clean refusal, nothing was sent).
function fakeNet() {
  const state = { sent: [] as any[], failNext: 0 };
  const fn = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.host !== "api.resend.com") return json({}, 404);
    if (url.pathname === "/domains") return json({ data: [{ name: EXAMPLE.domain, status: "verified" }] });
    if (url.pathname === "/contacts") return json({ data: [], has_more: false });
    if (url.pathname === "/emails" && init.method === "POST") {
      if (state.failNext > 0) {
        state.failNext--;
        return json({ name: "rate_limit_exceeded", message: "Too many requests" }, 429);
      }
      state.sent.push(JSON.parse(String(init.body)));
      return json({ id: `re_${state.sent.length}` });
    }
    return json({}, 404);
  }) as typeof fetch;
  return { fn, state };
}

let net: ReturnType<typeof fakeNet>;

async function org(email: string, name: string) {
  const c = world.client();
  await c.register(email, { name });
  await c.ok("POST", "/api/onboarding/example");
  await c.ok("POST", "/api/brand/proposal/accept");
  const acc = await c.ok("GET", "/api/account");
  setOrgPlan(world.db, acc.organization.id, [...PLANS].filter((p) => !p.free).sort((a, b) => b.personalizationsPerMonth - a.personalizationsPerMonth)[0].id);
  world.db.$client
    .prepare("UPDATE connections SET provider = 'resend', config_enc = ? WHERE workspace_id = ? AND kind = 'platform'")
    .run(encryptJson({ apiKey: "re_test" }, world.services.masterKey), acc.workspace.id);
  const source = (await c.ok("GET", "/api/connections?kind=source"))[0];
  await c.ok("PUT", "/api/subscribers/rule", { connectionId: source.id });
  const api = apiClient(world, (await c.ok("POST", "/api/api-keys", { name: "Produit", scopes: ["lecture", "ecriture", "envoi", "modeles"] })).key);
  return { c, acc, api };
}

async function ready(opts: { flags?: any } = {}) {
  clock = Date.parse("2026-12-23T10:00:00Z");
  net = fakeNet();
  world = await makeWorld({
    ai: new DemoProvider(fixtures()),
    deps: { fetch: net.fn, now },
    runtime: { featuresForce: opts.flags ? [] : ["automation"] },
    ...(opts.flags ? { flags: opts.flags } : {}),
  });
}

async function template(api: ReturnType<typeof apiClient>, name: string, kind: "transactional" | "marketing" = "transactional") {
  const n = await api.ok("POST", "/v1/newsletters", { name, brief: "On annonce les modèles partagés et l'export." });
  await api.ok("POST", `/v1/newsletters/${n.id}/messages`, { text: "Oui, inclus dans l'offre Équipe. 30 est juste." });
  await api.ok("POST", `/v1/newsletters/${n.id}/versions/actifs/validate`, { figures: ["30"] });
  return (await api.ok("POST", "/v1/templates", { newsletterId: n.id, name, kind })).id as string;
}

const settle = async () => {
  await automationIdle();
  await tickAutomation(world.services, { force: true });
  await automationIdle();
};
const sentTo = (to: string) => net.state.sent.filter((m) => m.to === to || (Array.isArray(m.to) && m.to.includes(to)));
const runOf = (email: string) => world.db.$client.prepare("SELECT * FROM workflow_runs WHERE email = ? ORDER BY entered_at DESC").get(email) as any;
const send = (id: string, templateId: string, next: string | null) => ({ id, type: "send", templateId, next });
const exit = { id: "fin", type: "exit" };

async function workflow(c: Client, settings: any, graph: any) {
  const w = await c.ok("POST", "/api/workflows", { name: "Relecture", settings, graph });
  const sim = await c.ok("POST", `/api/workflows/${w.id}/simulate`, { email: "sim@atelier.example" });
  expect(sim.ok, JSON.stringify(sim.timeline)).toBe(true);
  await c.ok("POST", `/api/workflows/${w.id}/activate`);
  return w.id as string;
}

describe("journey send refused outright by the provider (429)", () => {
  it("the retry really sends the email: it is never counted as sent without having gone out", async () => {
    await ready();
    const { c, api } = await org("owner@example.com", "Exemple SAS");
    const a = await template(api, "Bienvenue");
    await workflow(c, { trigger: { event: "user.signed_up" } }, { start: "m1", steps: [send("m1", a, "fin"), exit] });
    net.state.failNext = 1;
    await api.ok("POST", "/v1/events", { name: "user.signed_up", email: "lou@forge.example" });
    await settle();
    expect(sentTo("lou@forge.example").length).toBe(0);
    expect(runOf("lou@forge.example").status).toBe("running");
    clock += 15 * MIN;
    await settle();
    expect(sentTo("lou@forge.example").length).toBe(1);
    const run = runOf("lou@forge.example");
    expect(run.status).toBe("done");
    const rows = world.db.$client.prepare("SELECT status FROM api_model_sends WHERE run_id = ? ORDER BY created_at").all(run.id) as { status: string }[];
    expect(rows.map((r) => r.status)).toEqual(["failed", "sent"]);
    // Nothing more afterwards.
    clock += DAY;
    await settle();
    expect(sentTo("lou@forge.example").length).toBe(1);
  });
});

describe("loop without a real wait", () => {
  it("a zero wait does not count as a wait: checklist blocked, and the engine stops before sending again", async () => {
    await ready();
    const { c, api } = await org("owner@example.com", "Exemple SAS");
    const a = await template(api, "Relance");
    const graph = { start: "m1", steps: [send("m1", a, "w0"), { id: "w0", type: "wait", wait: { mode: "duration", amount: 0, unit: "minutes" }, next: "m1" }] };
    const w = await c.ok("POST", "/api/workflows", { name: "Boucle", settings: { trigger: { event: "user.signed_up" } }, graph });
    const check = (await c.ok("GET", `/api/workflows/${w.id}`)).checklist;
    expect(check.items.find((i: any) => i.id === "loops").ok).toBe(false);
    // Even if it got through (wait until a date already past), the engine does not send the same email again.
    const dated = {
      start: "m1",
      steps: [send("m1", a, "wd"), { id: "wd", type: "wait", wait: { mode: "date", trait: "renewal_at", offsetDays: 0, hour: 9 }, next: "m1" }],
    };
    await c.ok("PATCH", `/api/workflows/${w.id}`, { graph: dated });
    expect((await c.ok("GET", `/api/workflows/${w.id}`)).checklist.items.find((i: any) => i.id === "loops").ok).toBe(false);
    // Engine: force activation in the database (bypasses the checklist) to check the guard at run time.
    world.db.$client
      .prepare("UPDATE workflows SET status = 'active', active_revision = revision, activated_at = ? WHERE id = ?")
      .run(new Date(clock - MIN).toISOString(), w.id);
    await api.ok("POST", "/v1/events", { name: "user.signed_up", email: "boucle@forge.example" });
    await settle();
    expect(sentTo("boucle@forge.example").length).toBe(1);
    expect(runOf("boucle@forge.example")).toMatchObject({ status: "exited", exit_reason: "loop" });
  });
});

describe("two passes, one reads the journey before the other moves it forward", () => {
  it("the second starts from the state read again after taking the lease: nothing is redone", async () => {
    await ready();
    const { c, api, acc } = await org("owner@example.com", "Exemple SAS");
    const a = await template(api, "Un");
    await workflow(
      c,
      { trigger: { event: "user.signed_up" } },
      {
        start: "m1",
        steps: [
          send("m1", a, "u"),
          { id: "u", type: "update", trait: "etape", value: "1", next: "w" },
          { id: "w", type: "wait", wait: { mode: "duration", amount: 1, unit: "days" }, next: "fin" },
          exit,
        ],
      },
    );
    // Event written without waking the engine, then processed by hand: the journey is created, due now.
    await automationIdle();
    const ctx = systemContext(world.services, acc.workspace.id, "system")!;
    const { processEvent } = await import("../server/automation/engine.js");
    const { ingestEvent } = await import("../server/automation/events.js");
    ingestEvent(ctx, { name: "user.signed_up", email: "eve@forge.example" }, "test");
    const ev = world.db.$client.prepare("SELECT * FROM automation_events WHERE email = 'eve@forge.example' AND name = 'user.signed_up'").get() as any;
    world.db.$client.prepare("UPDATE automation_events SET status = 'done' WHERE id = ?").run(ev.id);
    processEvent(ctx, ev, now());
    const stale = runOf("eve@forge.example");
    expect(await advanceRun(ctx, stale)).toBe(true);
    expect(sentTo("eve@forge.example").length).toBe(1);
    // The second pass, with its row read earlier: it must not redo anything.
    await advanceRun(ctx, stale);
    const log = (world.db.$client.prepare("SELECT kind FROM workflow_log WHERE run_id = ?").all(stale.id) as { kind: string }[]).map((l) => l.kind);
    expect(log.filter((k) => k === "sent").length).toBe(1);
    expect(log.filter((k) => k === "update").length).toBe(1);
    expect(runOf("eve@forge.example").step_id).toBe("w");
  });
});

describe("reserved feature: unconfirmed address", () => {
  it("an owner whose address is not confirmed does not open the feature", async () => {
    const flags = async (_f: string, who: { email: string }) => who.email === "fondateur@example.com";
    await ready({ flags });
    const { acc } = await org("fondateur@example.com", "Exemple SAS");
    setOrgPlan(world.db, acc.organization.id, DEFAULT_PLAN);
    expect(await featureEnabled(world.services, acc.organization.id, "automation")).toBe(true);
    world.db.$client.prepare('UPDATE "user" SET emailVerified = 0 WHERE email = ?').run("fondateur@example.com");
    clearFeatureCache();
    expect(await featureEnabled(world.services, acc.organization.id, "automation")).toBe(false);
  });
});

describe("isolation between two organizations", () => {
  it("templates, workflows, journeys, tries and keys: nothing from the other organization is readable or usable", async () => {
    await ready();
    const A = await org("owner@example.com", "Exemple SAS");
    const B = await org("autre@example.net", "Autre SARL");
    const tplA = await template(A.api, "Secret A");
    const wfA = await workflow(A.c, { trigger: { event: "user.signed_up" } }, { start: "m1", steps: [send("m1", tplA, "fin"), exit] });
    await A.api.ok("POST", "/v1/events", { name: "user.signed_up", email: "client-a@forge.example" });
    await settle();
    const runA = runOf("client-a@forge.example").id;
    // B's interface routes with A's identifiers.
    for (const [m, u, body] of [
      ["GET", `/api/unit-emails/${tplA}`],
      ["PATCH", `/api/unit-emails/${tplA}`, { name: "x" }],
      ["POST", `/api/unit-emails/${tplA}/try`, {}],
      ["POST", `/api/unit-emails/${tplA}/test`, {}],
      ["GET", `/api/unit-emails/${tplA}/log`],
      ["GET", `/api/workflows/${wfA}`],
      ["PATCH", `/api/workflows/${wfA}`, { name: "x" }],
      ["POST", `/api/workflows/${wfA}/pause`],
      ["POST", `/api/workflows/${wfA}/simulate`, {}],
      ["GET", `/api/workflows/runs/${runA}`],
    ] as const) {
      const r = await B.c.call(m as any, u, body as any);
      expect(r.status, `${m} ${u}`).toBe(404);
    }
    // B's API with A's template.
    expect((await B.api.call("GET", `/v1/templates/${tplA}`)).status).toBe(404);
    expect((await B.api.call("POST", `/v1/templates/${tplA}/send`, { email: "x@forge.example" }, { "idempotency-key": "k1" })).status).toBe(404);
    // B's key restricted to A's template: refused at creation.
    expect((await B.c.call("POST", "/api/api-keys", { name: "SaaS", scopes: ["modeles"], templateIds: [tplA] })).status).toBe(404);
    // B's workflow that cites A's template: checklist blocked, and nothing goes out even when forced.
    const w = await B.c.ok("POST", "/api/workflows", {
      name: "Emprunt",
      settings: { trigger: { event: "user.signed_up" } },
      graph: { start: "m1", steps: [send("m1", tplA, "fin"), exit] },
    });
    const item = (await B.c.ok("GET", `/api/workflows/${w.id}`)).checklist.items.find((i: any) => i.id === "templates");
    expect(item.ok).toBe(false);
    world.db.$client
      .prepare("UPDATE workflows SET status = 'active', active_revision = revision, activated_at = ? WHERE id = ?")
      .run(new Date(clock - MIN).toISOString(), w.id);
    await B.api.ok("POST", "/v1/events", { name: "user.signed_up", email: "client-b@forge.example" });
    await settle();
    expect(sentTo("client-b@forge.example").length).toBe(0);
    // Events and profile of one of A's contacts: invisible to B.
    const evB = await B.c.ok("GET", "/api/automation/events?email=client-a@forge.example");
    expect(evB.recent).toEqual([]);
    const card = await B.c.ok("GET", "/api/automation/contact?email=client-a@forge.example");
    expect(card).toMatchObject({ events: [], runs: [], sends: [] });
    // A's workflow is intact.
    expect(world.db.$client.prepare("SELECT status, name FROM workflows WHERE id = ?").get(wfA) as any).toEqual({ status: "active", name: "Relecture" });
  });
});

describe("enrichment: a profile enriched by the fast lane survives a file enrichment", () => {
  it("contact added by an event, served from the cache, absent from the audience: its profile stays", async () => {
    await ready();
    const { acc } = await org("owner@example.com", "Exemple SAS");
    world.services.enrich = createEnrichRuntime(readEnrichEnv({ ENRICH_API_KEY: "cle-de-test" }), {
      production: false,
      fetch: (async () => json({ success: true, total: 0, leads: [] })) as unknown as typeof fetch,
      wait: async () => {},
    });
    const ctx = systemContext(world.services, acc.workspace.id, "system")!;
    const domain = "menuiserie-roux.example";
    writeCache(world.db, new Map([[domain, simulatedLead(domain, now()) as any]]), now());
    expect(enrichContactNow(ctx, `nora@${domain}`)).toBe("done");
    const has = () => !!world.db.$client.prepare("SELECT 1 FROM enrich_contacts WHERE workspace_id = ? AND email = ?").get(acc.workspace.id, `nora@${domain}`);
    expect(has()).toBe(true);
    // File enrichment (results applied to the whole audience): the profile must not disappear.
    applyResults(ctx, now());
    expect(has()).toBe(true);
  });
});

describe("deleting a person (GDPR) in the middle of a journey", () => {
  it("nothing goes out any more, and their events, journeys and logs disappear", async () => {
    await ready();
    const { c, api, acc } = await org("owner@example.com", "Exemple SAS");
    const [a, b] = [await template(api, "Un"), await template(api, "Deux")];
    await workflow(
      c,
      { trigger: { event: "user.signed_up" } },
      {
        start: "m1",
        steps: [send("m1", a, "w"), { id: "w", type: "wait", wait: { mode: "duration", amount: 1, unit: "days" }, next: "m2" }, send("m2", b, "fin"), exit],
      },
    );
    await api.ok("POST", "/v1/events", { name: "user.signed_up", email: "efface@forge.example" });
    await settle();
    expect(sentTo("efface@forge.example").length).toBe(1);
    await api.ok("DELETE", "/v1/contacts/efface@forge.example");
    clock += DAY + MIN;
    await settle();
    expect(sentTo("efface@forge.example").length).toBe(1);
    const left = (t: string) =>
      (
        world.db.$client.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE workspace_id = ? AND email = ?`).get(acc.workspace.id, "efface@forge.example") as {
          n: number;
        }
      ).n;
    for (const t of ["automation_events", "workflow_runs", "enrich_quick"]) expect(left(t), t).toBe(0);
    const logs = (
      world.db.$client
        .prepare("SELECT COUNT(*) AS n FROM workflow_log l WHERE l.workspace_id = ? AND l.detail LIKE '%efface@forge.example%'")
        .get(acc.workspace.id) as { n: number }
    ).n;
    expect(logs).toBe(0);
  });
});

describe("an event subscribes nobody", () => {
  it("a person created by an event does not enter a newsletter send", async () => {
    await ready();
    const { api } = await org("owner@example.com", "Exemple SAS");
    const n = await api.ok("POST", "/v1/newsletters", { name: "Décembre", brief: "On annonce les modèles partagés et l'export." });
    await api.ok("POST", `/v1/newsletters/${n.id}/messages`, { text: "Oui, inclus dans l'offre Équipe. 30 est juste." });
    await api.ok("POST", `/v1/newsletters/${n.id}/versions/actifs/validate`, { figures: ["30"] });
    const before = await api.ok("GET", `/v1/newsletters/${n.id}/send-plan`);
    for (let i = 0; i < 5; i++)
      await api.ok("POST", "/v1/events", { name: "user.signed_up", email: `inscrit${i}@forge.example`, traits: { prenom: "Inscrit" } });
    const after = await api.ok("GET", `/v1/newsletters/${n.id}/send-plan`);
    expect(JSON.stringify(after)).not.toContain("inscrit0@forge.example");
    expect(before.recipientCount).toBeGreaterThan(0);
    expect(after.recipientCount).toBe(before.recipientCount);
  });
});

describe("link-type variable in a button", () => {
  it('the button leads to the given link (allowed domain), never to "#"; a link outside the domain is refused', async () => {
    await ready();
    const { c, api } = await org("owner@example.com", "Exemple SAS");
    const id = await template(api, "Mot de passe");
    await api.ok("PATCH", `/v1/templates/${id}`, {
      variables: [
        { name: "lien", type: "link", required: true },
        { name: "code", type: "text" },
      ],
      allowedDomains: ["exemple-boutique.fr"],
    });
    // A button whose address is the variable (what a password reset email does).
    const rows = world.db.$client.prepare("SELECT rowid AS r, content FROM api_model_versions WHERE model_id = ?").all(id) as { r: number; content: string }[];
    for (const row of rows) {
      const content = JSON.parse(row.content);
      content.blocks.push({ type: "button", text: "Choisir un mot de passe", url: "{{lien}}" });
      content.blocks.push({ type: "button", text: "Autre", url: "{{code}}" });
      world.db.$client.prepare("UPDATE api_model_versions SET content = ? WHERE rowid = ?").run(JSON.stringify(content), row.r);
    }
    const out = await c.ok("POST", `/api/unit-emails/${id}/try`, {
      email: "a@forge.example",
      variables: { lien: "https://compte.exemple-boutique.fr/reset?t=abc&u=1" },
    });
    expect(out.html).toContain('href="https://compte.exemple-boutique.fr/reset?t=abc&amp;u=1"');
    expect(out.text).toContain("https://compte.exemple-boutique.fr/reset?t=abc&u=1");
    // A text variable used as an address stays neutralized (never "javascript:" nor an arbitrary domain).
    const other = await c.ok("POST", `/api/unit-emails/${id}/try`, {
      email: "a@forge.example",
      variables: { lien: "https://compte.exemple-boutique.fr/r", code: "javascript:alert(1)" },
    });
    expect(other.html).not.toContain("javascript:");
    expect(other.html).toMatch(/href="#"[^>]*>Autre/);
    expect((await c.call("POST", `/api/unit-emails/${id}/try`, { email: "a@forge.example", variables: { lien: "https://pirate.example/x" } })).status).toBe(
      422,
    );
  });
});

describe("timer load", () => {
  it("ten thousand waiting journeys: an idle pass stays short, and only due journeys are read", async () => {
    await ready();
    const { c, api, acc } = await org("owner@example.com", "Exemple SAS");
    const a = await template(api, "Un");
    const id = await workflow(
      c,
      { trigger: { event: "user.signed_up" } },
      { start: "w", steps: [{ id: "w", type: "wait", wait: { mode: "duration", amount: 3, unit: "days" }, next: "m1" }, send("m1", a, "fin"), exit] },
    );
    const ins = world.db.$client.prepare(
      "INSERT INTO workflow_runs (id, workspace_id, workflow_id, revision, email, status, step_id, wake_at, waiting, entered_at) VALUES (?, ?, ?, 1, ?, 'running', 'w', ?, ?, ?)",
    );
    const wake = new Date(clock + 2 * DAY).toISOString();
    world.db.$client.transaction(() => {
      for (let i = 0; i < 10_000; i++)
        ins.run(
          `run_b${i}`,
          acc.workspace.id,
          id,
          `p${i}@forge.example`,
          wake,
          JSON.stringify({ stepId: "w", kind: "duration", until: wake, since: now().toISOString() }),
          now().toISOString(),
        );
    })();
    await settle();
    const t0 = performance.now();
    for (let i = 0; i < 5; i++) await tickAutomation(world.services, { force: true });
    const ms = (performance.now() - t0) / 5;
    expect(ms).toBeLessThan(200);
    const plan = world.db.$client
      .prepare(
        "EXPLAIN QUERY PLAN SELECT r.* FROM workflow_runs r JOIN workflows w ON w.id = r.workflow_id AND w.workspace_id = r.workspace_id WHERE r.status = 'running' AND w.status = 'active' AND r.wake_at <= ? AND (r.lease_until IS NULL OR r.lease_until < ?) ORDER BY r.wake_at LIMIT 200",
      )
      .all(now().toISOString(), now().toISOString()) as { detail: string }[];
    expect(plan.map((p) => p.detail).join(" | ")).toContain("workflow_runs_due");
    expect(sentTo("p1@forge.example").length).toBe(0);
  });
});

describe('"send me a test" after a simulation', () => {
  it("the simulation returns the variables set by the step, which the try reuses; without them the try is refused", async () => {
    await ready();
    const { c, api } = await org("owner@example.com", "Exemple SAS");
    const id = await template(api, "Commande");
    await api.ok("PATCH", `/v1/templates/${id}`, { variables: [{ name: "offre", type: "text", required: true }] });
    const w = await c.ok("POST", "/api/workflows", {
      name: "Relecture",
      settings: { trigger: { event: "user.signed_up" } },
      graph: { start: "m1", steps: [{ ...send("m1", id, "fin"), variables: { offre: "Atelier" } }, exit] },
    });
    const sim = await c.ok("POST", `/api/workflows/${w.id}/simulate`, { email: "sim@atelier.example" });
    const sent = sim.timeline.find((e: any) => e.kind === "sent");
    expect(sent.detail.variables).toEqual({ offre: "Atelier" });
    expect((await c.call("POST", `/api/unit-emails/${id}/test`, {})).status).toBe(422);
    await c.ok("POST", `/api/unit-emails/${id}/test`, { variables: sent.detail.variables });
  });
});

describe("a send step's variables filled by the entry event", () => {
  it("a property of the same name fills the variable (case ignored): no warning, the simulation and the send use it", async () => {
    await ready();
    const { c, api } = await org("owner@example.com", "Exemple SAS");
    const id = await template(api, "Commande");
    await api.ok("PATCH", `/v1/templates/${id}`, { variables: [{ name: "offre", type: "text", required: true, label: "Offre choisie" }] });
    expect((await c.ok("GET", `/api/unit-emails/${id}`)).variables[0].label).toBe("Offre choisie");
    // Before any event carries it, the step warns; once the event's properties are known, it no longer does.
    const settings = { trigger: { event: "order.paid" } };
    const graph = { start: "m1", steps: [send("m1", id, "fin"), exit] };
    const before = await c.ok("POST", "/api/workflows", { name: "Avant", settings, graph });
    expect((await c.ok("GET", `/api/workflows/${before.id}`)).checklist.warnings.some((w: any) => w.id === "variables")).toBe(true);
    await api.ok("POST", "/v1/events", { name: "order.paid", email: "first@forge.example", properties: { Offre: "Essai" } });
    const w = await c.ok("POST", "/api/workflows", { name: "Après", settings, graph });
    expect((await c.ok("GET", `/api/workflows/${w.id}`)).checklist.warnings.some((x: any) => x.id === "variables")).toBe(false);
    const sim = await c.ok("POST", `/api/workflows/${w.id}/simulate`, { email: "sim@atelier.example" });
    expect(sim.timeline.find((e: any) => e.kind === "sent").detail.variables).toEqual({ offre: "Essai" });
    expect((await c.ok("GET", `/api/workflows/${w.id}`)).eventProperties["order.paid"]).toEqual(["offre"]);
    await c.ok("POST", `/api/workflows/${w.id}/activate`);
    await api.ok("POST", "/v1/events", { name: "order.paid", email: "lou@forge.example", properties: { Offre: "Atelier" } });
    await settle();
    expect(sentTo("lou@forge.example").length).toBe(1);
    // Without the property, the required variable is missing: the journey stops on the email's error, nothing goes out.
    await api.ok("POST", "/v1/events", { name: "order.paid", email: "sans@forge.example", properties: {} });
    await settle();
    expect(sentTo("sans@forge.example").length).toBe(0);
  });

  it("a field of the same name on the contacts fills it too: no warning, the send reads the person's field", async () => {
    await ready();
    const { c, api } = await org("owner@example.com", "Exemple SAS");
    const id = await template(api, "Renouvellement");
    await api.ok("PATCH", `/v1/templates/${id}`, { variables: [{ name: "domaine", type: "text", required: true }] });
    const settings = { trigger: { event: "domain.due" } };
    const graph = { start: "m1", steps: [send("m1", id, "fin"), exit] };
    const before = await c.ok("POST", "/api/workflows", { name: "Avant", settings, graph });
    expect((await c.ok("GET", `/api/workflows/${before.id}`)).checklist.warnings.some((w: any) => w.id === "variables")).toBe(true);
    await api.ok("POST", "/v1/contacts", { contacts: [{ email: "lea@forge.example", attributes: { domaine: "forge.example" } }] });
    await api.ok("POST", "/v1/events", { name: "domain.due", email: "avant@forge.example" });
    const w = await c.ok("GET", `/api/workflows/${before.id}`);
    expect(w.checklist.warnings.some((x: any) => x.id === "variables")).toBe(false);
    expect(w.traitNames).toContain("domaine");
    const sim = await c.ok("POST", `/api/workflows/${before.id}/simulate`, { email: "lea@forge.example" });
    expect(sim.timeline.some((e: any) => e.kind === "sent")).toBe(true);
    await c.ok("POST", `/api/workflows/${before.id}/activate`);
    await api.ok("POST", "/v1/events", { name: "domain.due", email: "lea@forge.example" });
    await settle();
    expect(sentTo("lea@forge.example").length).toBe(1);
  });

  it("an event received through the API gets a name shown instead of its technical name", async () => {
    await ready();
    const { c } = await org("owner@example.com", "Exemple SAS");
    expect((await c.ok("PUT", "/api/automation/event-labels", { name: "order.paid", label: "  Commande payée " })).labels).toEqual({
      "order.paid": "Commande payée",
    });
    expect((await c.ok("GET", "/api/workflows")).eventLabels).toEqual({ "order.paid": "Commande payée" });
    expect((await c.ok("GET", "/api/automation/events")).labels["order.paid"]).toBe("Commande payée");
    expect((await c.ok("PUT", "/api/automation/event-labels", { name: "order.paid", label: "" })).labels).toEqual({});
    expect((await c.call("PUT", "/api/automation/event-labels", { name: "pas{valide}", label: "x" })).status).toBe(400);
  });
});
