import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DemoProvider } from "../server/ai/provider.js";
import { encryptJson } from "../server/security/crypto.js";
import { clearFeatureCache } from "../server/accounts/features.js";
import { systemContext } from "../server/accounts/service.js";
import { automationIdle, tickAutomation } from "../server/automation/engine.js";
import { testCondition, type Facts } from "../server/automation/conditions.js";
import { AUTOMATION, DEFAULT_PLAN, EXAMPLE, PLANS } from "../shared/config.js";
import { setOrgPlan } from "../server/billing/quota.js";
import { makeWorld, type Client, type World } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";
import { apiClient } from "./helpers/api.js";

// Workflows, batch 3: engine (entries, waits, conditions, goal, lease, internal send key, resume, pause,
// lateness tolerance, caps), checklist, simulation, wait for enrichment (added on 23/12),
// condition catalog. Injected clock; simulated Resend: no real email.

let world: World;
afterEach(async () => {
  await automationIdle();
  await world?.close();
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let clock = Date.parse("2026-12-23T10:00:00Z");
const now = () => new Date(clock);
const advance = (ms: number) => (clock += ms);
const MIN = 60_000;
const DAY = 86_400_000;

function fakeNet() {
  const sent: any[] = [];
  const fn = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.host !== "api.resend.com") return json({}, 404);
    if (url.pathname === "/domains") return json({ data: [{ name: EXAMPLE.domain, status: "verified" }] });
    if (url.pathname === "/contacts") return json({ data: [], has_more: false });
    if (url.pathname === "/emails" && init.method === "POST") {
      sent.push(JSON.parse(String(init.body)));
      return json({ id: `re_${sent.length}` });
    }
    return json({}, 404);
  }) as typeof fetch;
  return { fn, sent };
}

let net: ReturnType<typeof fakeNet>;
let c: Client;
let acc: any;
let api: ReturnType<typeof apiClient>;

// The organization goes back to the free plan, without the flag.
function closeFeature() {
  setOrgPlan(world.db, acc.organization.id, DEFAULT_PLAN);
  world.services.runtime.featuresForce = [];
  clearFeatureCache();
}

async function ready() {
  clock = Date.parse("2026-12-23T10:00:00Z");
  net = fakeNet();
  world = await makeWorld({ ai: new DemoProvider(fixtures()), deps: { fetch: net.fn, now }, runtime: { featuresForce: ["automation"] } });
  c = world.client();
  await c.register("owner@example.com", { name: "Exemple SAS" });
  await c.ok("POST", "/api/onboarding/example");
  await c.ok("POST", "/api/brand/proposal/accept");
  acc = await c.ok("GET", "/api/account");
  nl = null;
  setOrgPlan(world.db, acc.organization.id, [...PLANS].filter((p) => !p.free).sort((a, b) => b.personalizationsPerMonth - a.personalizationsPerMonth)[0].id);
  world.db.$client
    .prepare("UPDATE connections SET provider = 'resend', config_enc = ? WHERE workspace_id = ? AND kind = 'platform'")
    .run(encryptJson({ apiKey: "re_test" }, world.services.masterKey), acc.workspace.id);
  const source = (await c.ok("GET", "/api/connections?kind=source"))[0];
  await c.ok("PUT", "/api/subscribers/rule", { connectionId: source.id });
  api = apiClient(world, (await c.ok("POST", "/api/api-keys", { name: "Produit", scopes: ["lecture", "ecriture", "envoi", "modeles"] })).key);
}

let nl: string | null = null;
async function template(name: string, kind: "transactional" | "marketing" = "transactional") {
  if (!nl) {
    const n = await api.ok("POST", "/v1/newsletters", { name: "Bienvenue", brief: "On annonce les modèles partagés et l'export." });
    await api.ok("POST", `/v1/newsletters/${n.id}/messages`, { text: "Oui, inclus dans l'offre Équipe. 30 est juste." });
    await api.ok("POST", `/v1/newsletters/${n.id}/versions/actifs/validate`, { figures: ["30"] });
    nl = n.id;
  }
  return (await api.ok("POST", "/v1/templates", { newsletterId: nl, name, kind })).id as string;
}

const settle = async () => {
  await automationIdle();
  await tickAutomation(world.services, { force: true });
  await automationIdle();
};
const sentTo = (to: string) => net.sent.filter((m) => m.to === to || (Array.isArray(m.to) && m.to.includes(to)));
const runOf = (email: string) => world.db.$client.prepare("SELECT * FROM workflow_runs WHERE email = ? ORDER BY entered_at DESC").get(email) as any;
const emit = (name: string, email: string, extra: Record<string, unknown> = {}) => api.ok("POST", "/v1/events", { name, email, ...extra });

async function workflow(settings: any, graph: any, opts: { activate?: boolean } = {}) {
  const w = await c.ok("POST", "/api/workflows", { name: "Bienvenue", settings, graph });
  const sim = await c.ok("POST", `/api/workflows/${w.id}/simulate`, { email: "sim@atelier.example" });
  expect(sim.ok, JSON.stringify(sim.timeline)).toBe(true);
  if (opts.activate !== false) await c.ok("POST", `/api/workflows/${w.id}/activate`);
  return w.id as string;
}

const send = (id: string, templateId: string, next: string | null) => ({ id, type: "send", templateId, next });
const wait = (id: string, amount: number, unit: string, next: string | null) => ({ id, type: "wait", wait: { mode: "duration", amount, unit }, next });
const exit = { id: "fin", type: "exit" };

describe("welcome sequence", () => {
  it("three spaced emails, exit through the goal; a duplicate event does nothing more", async () => {
    await ready();
    const [a, b, d] = [await template("Bienvenue 1"), await template("Bienvenue 2"), await template("Bienvenue 3")];
    await workflow(
      { trigger: { event: "user.signed_up" }, goal: { event: "project.created" } },
      { start: "m1", steps: [send("m1", a, "w1"), wait("w1", 2, "days", "m2"), send("m2", b, "w2"), wait("w2", 3, "days", "m3"), send("m3", d, "fin"), exit] },
    );
    await emit("user.signed_up", "jeanne@atelier-lumiere.example", { dedupKey: "u1" });
    await emit("user.signed_up", "jeanne@atelier-lumiere.example", { dedupKey: "u1" });
    await settle();
    expect(sentTo("jeanne@atelier-lumiere.example").length).toBe(1);
    advance(DAY);
    await settle();
    expect(sentTo("jeanne@atelier-lumiere.example").length).toBe(1);
    advance(DAY + MIN);
    await settle();
    expect(sentTo("jeanne@atelier-lumiere.example").length).toBe(2);
    // The goal is reached: nothing goes out anymore.
    await emit("project.created", "jeanne@atelier-lumiere.example");
    await settle();
    advance(4 * DAY);
    await settle();
    expect(sentTo("jeanne@atelier-lumiere.example").length).toBe(2);
    expect(runOf("jeanne@atelier-lumiere.example")).toMatchObject({ status: "goal" });
    // Screen: effect of the event, results.
    const ev = await c.ok("GET", "/api/automation/events?name=user.signed_up");
    expect(ev.recent[0].outcome[0]).toMatchObject({ started: true });
    const w = (await c.ok("GET", "/api/workflows")).data[0];
    const res = await c.ok("GET", `/api/workflows/${w.id}/results`);
    expect(res).toMatchObject({ entered: 1, goal: 1, goalRate: 1 });
    expect(res.steps.find((s: any) => s.id === "m1").sent).toBe(1);
    // A single person, a single entry ("une fois par personne", once per person).
    await emit("user.signed_up", "jeanne@atelier-lumiere.example", { dedupKey: "u2" });
    await settle();
    const again = await c.ok("GET", "/api/automation/events?name=user.signed_up");
    expect(again.recent[0].outcome[0]).toMatchObject({ started: false, reason: "alreadyEntered" });
    // Contact card: their events, their journey, their emails.
    const card = await c.ok("GET", "/api/automation/contact?email=jeanne@atelier-lumiere.example");
    expect(card.runs[0]).toMatchObject({ status: "goal" });
    expect(card.sends.length).toBe(2);
  });
});

describe("triggers", () => {
  it("new Stripe customer (simulated snapshot); event from before the activation and event too old: nothing", async () => {
    await ready();
    const a = await template("Bienvenue client");
    await c.ok("PUT", "/api/automation/sources/stripe", { enabled: true, events: ["customer.created"] });
    const id = await workflow({ trigger: { event: "stripe.customer_created" } }, { start: "m1", steps: [send("m1", a, "fin"), exit] });
    advance(MIN);
    await c.ok("POST", "/api/automation/dev/emit", { source: "stripe", type: "customer.created", email: "paul@forge.example" });
    await settle();
    expect(sentTo("paul@forge.example").length).toBe(1);
    // Dated before the activation (replay, delay from a source).
    await emit("stripe.customer_created", "vieux@forge.example", { occurredAt: new Date(clock - 2 * DAY).toISOString() });
    await settle();
    expect(sentTo("vieux@forge.example").length).toBe(0);
    let ev = (await c.ok("GET", "/api/automation/events?email=vieux@forge.example")).recent[0];
    expect(ev.outcome[0]).toMatchObject({ workflowId: id, started: false, reason: "beforeActivation" });
    // After the activation but too old (server outage): no welcome email hours later.
    advance(5 * 3_600_000);
    await emit("stripe.customer_created", "tard@forge.example", { occurredAt: new Date(clock - 3 * 3_600_000).toISOString() });
    await settle();
    ev = (await c.ok("GET", "/api/automation/events?email=tard@forge.example")).recent[0];
    expect(ev.outcome[0]).toMatchObject({ started: false, reason: "tooOld" });
  });

  it("wait for an event: arrived, or timeout (two exits)", async () => {
    await ready();
    const [ok, relance] = [await template("Bravo"), await template("Relance")];
    await workflow(
      { trigger: { event: "user.signed_up" } },
      {
        start: "w",
        steps: [
          { id: "w", type: "wait", wait: { mode: "event", event: "project.created", amount: 3, unit: "days" }, next: "bravo", timeoutNext: "relance" },
          send("bravo", ok, "fin"),
          send("relance", relance, "fin"),
          exit,
        ],
      },
    );
    await emit("user.signed_up", "a@forge.example");
    await emit("user.signed_up", "b@forge.example");
    await settle();
    advance(DAY);
    await emit("project.created", "a@forge.example");
    await settle();
    expect(sentTo("a@forge.example").map((m) => m.subject).length).toBe(1);
    expect(sentTo("b@forge.example").length).toBe(0);
    advance(2 * DAY + MIN);
    await settle();
    expect(sentTo("b@forge.example").length).toBe(1);
    const log = await c.ok("GET", `/api/workflows/runs/${runOf("b@forge.example").id}`);
    expect(log.log.map((l: any) => l.kind)).toContain("eventTimeout");
    expect((await c.ok("GET", `/api/workflows/runs/${runOf("a@forge.example").id}`)).log.map((l: any) => l.kind)).toContain("eventArrived");
  });
});

describe("robustness", () => {
  it("two overlapping passes: a single send; resume after a stop during a send: nothing duplicated", async () => {
    await ready();
    const [a, b] = [await template("Un"), await template("Deux")];
    await workflow(
      { trigger: { event: "user.signed_up" } },
      { start: "m1", steps: [send("m1", a, "w"), wait("w", 1, "days", "m2"), send("m2", b, "fin"), exit] },
    );
    await emit("user.signed_up", "lea@forge.example");
    await automationIdle();
    await Promise.all([
      tickAutomation(world.services, { force: true }),
      tickAutomation(world.services, { force: true }),
      tickAutomation(world.services, { force: true }),
    ]);
    expect(sentTo("lea@forge.example").length).toBe(1);
    // Server stops right after the send, before writing the next step: the resume replays the same key.
    const run = runOf("lea@forge.example");
    world.db.$client
      .prepare("UPDATE workflow_runs SET step_id = 'm1', visits = '{}', waiting = NULL, wake_at = ?, sends = 0 WHERE id = ?")
      .run(now().toISOString(), run.id);
    await settle();
    expect(sentTo("lea@forge.example").length).toBe(1);
    expect(runOf("lea@forge.example").step_id).toBe("w");
    // A lease held by a stopped process: nothing while it runs, then the resume.
    advance(DAY + MIN);
    world.db.$client
      .prepare("UPDATE workflow_runs SET lease_until = ?, lease_owner = 'mort' WHERE id = ?")
      .run(new Date(clock + AUTOMATION.engine.leaseMs).toISOString(), run.id);
    await settle();
    expect(sentTo("lea@forge.example").length).toBe(1);
    advance(AUTOMATION.engine.leaseMs + 1000);
    await settle();
    expect(sentTo("lea@forge.example").length).toBe(2);
    expect(runOf("lea@forge.example").status).toBe("done");
  });

  it("pause then resume: the wait continues; a send late beyond the tolerance is skipped", async () => {
    await ready();
    const [a, b, d] = [await template("Un"), await template("Deux"), await template("Trois")];
    const id = await workflow(
      { trigger: { event: "user.signed_up" } },
      { start: "m1", steps: [send("m1", a, "w1"), wait("w1", 1, "hours", "m2"), send("m2", b, "w2"), wait("w2", 1, "days", "m3"), send("m3", d, "fin"), exit] },
    );
    await emit("user.signed_up", "zoe@forge.example");
    await settle();
    await c.ok("POST", `/api/workflows/${id}/pause`);
    advance(2 * 3_600_000);
    await settle();
    expect(sentTo("zoe@forge.example").length).toBe(1);
    // Resume within the tolerance: the send goes out.
    await c.ok("POST", `/api/workflows/${id}/resume`);
    await settle();
    expect(sentTo("zoe@forge.example").length).toBe(2);
    // Long pause: on resume, the send due for longer than the tolerance is skipped.
    await c.ok("POST", `/api/workflows/${id}/pause`);
    advance(DAY + AUTOMATION.workflowDefaults.lateSendToleranceMinutes * MIN + 5 * MIN);
    await c.ok("POST", `/api/workflows/${id}/resume`);
    await settle();
    expect(sentTo("zoe@forge.example").length).toBe(2);
    const log = await c.ok("GET", `/api/workflows/runs/${runOf("zoe@forge.example").id}`);
    expect(log.log.map((l: any) => l.kind)).toContain("lateSkip");
  });

  it("unsubscribe and bounce during the journey: the person exits, nothing goes out", async () => {
    await ready();
    const [a, b] = [await template("Nouveautés", "marketing"), await template("Suite", "marketing")];
    await workflow(
      { trigger: { event: "user.signed_up" } },
      { start: "m1", steps: [send("m1", a, "w"), wait("w", 1, "days", "m2"), send("m2", b, "fin"), exit] },
    );
    // Marketing templates: the people gave their consent (subscribe: true), otherwise the step is skipped.
    await emit("user.signed_up", "u@forge.example", { subscribe: true });
    await emit("user.signed_up", "r@forge.example", { subscribe: true });
    await settle();
    expect(sentTo("u@forge.example").length + sentTo("r@forge.example").length).toBe(2);
    await api.ok("POST", "/v1/unsubscribes", { email: "u@forge.example" });
    world.db.$client
      .prepare("INSERT INTO exclusions (id, workspace_id, kind, value, reason, created_at) VALUES ('ex_r', ?, 'email', 'r@forge.example', 'bounce', ?)")
      .run(acc.workspace.id, now().toISOString());
    advance(DAY + MIN);
    await settle();
    expect(sentTo("u@forge.example").length).toBe(1);
    expect(sentTo("r@forge.example").length).toBe(1);
    expect(runOf("u@forge.example")).toMatchObject({ status: "exited", exit_reason: "excluded" });
    expect(runOf("r@forge.example")).toMatchObject({ status: "exited", exit_reason: "excluded" });
  });

  it("back to the free plan: 403, workflows paused (nothing deleted), nothing goes out anymore", async () => {
    await ready();
    const [a, b] = [await template("Un"), await template("Deux")];
    const id = await workflow(
      { trigger: { event: "user.signed_up" } },
      { start: "m1", steps: [send("m1", a, "w"), wait("w", 1, "days", "m2"), send("m2", b, "fin"), exit] },
    );
    await emit("user.signed_up", "x@forge.example");
    await settle();
    closeFeature();
    advance(DAY + MIN);
    await settle();
    expect(sentTo("x@forge.example").length).toBe(1);
    expect(world.db.$client.prepare("SELECT status, paused_reason FROM workflows WHERE id = ?").get(id) as any).toEqual({
      status: "paused",
      paused_reason: "feature",
    });
    expect(runOf("x@forge.example").status).toBe("running");
    expect((await c.call("GET", "/api/workflows")).status).toBe(403);
    expect((await c.call("GET", `/api/workflows/${id}`)).json.code).toBe("planRequired");
    expect((await api.call("POST", "/v1/events", { name: "user.signed_up", email: "y@forge.example" })).status).toBe(403);
    expect((await c.ok("GET", "/api/account")).features ?? []).not.toContain("automation");
  });
});

describe("caps", () => {
  it("entries per hour, marketing emails per person and per day", async () => {
    await ready();
    const [a, b, d] = [await template("M1", "marketing"), await template("M2", "marketing"), await template("M3", "marketing")];
    await workflow(
      { trigger: { event: "user.signed_up" }, maxEntriesPerHour: 2 },
      { start: "m1", steps: [send("m1", a, "m2"), send("m2", b, "m3"), send("m3", d, "fin"), exit] },
    );
    for (const p of ["p1", "p2", "p3"]) await emit("user.signed_up", `${p}@forge.example`, { subscribe: true });
    await settle();
    const ev = await c.ok("GET", "/api/automation/events?email=p3@forge.example");
    expect(ev.recent[0].outcome[0]).toMatchObject({ started: false, reason: "hourlyCap" });
    // Three marketing emails in a row: two per day at most, the third one waits.
    expect(sentTo("p1@forge.example").length).toBe(AUTOMATION.marketingCap.perDay);
    expect(runOf("p1@forge.example").status).toBe("running");
    advance(DAY + MIN);
    await settle();
    expect(sentTo("p1@forge.example").length).toBe(3);
    // After the time, entries again.
    await emit("user.signed_up", "p4@forge.example");
    await settle();
    expect(runOf("p4@forge.example")).toBeTruthy();
  });

  it("send window at the person's time (marketing only)", async () => {
    await ready();
    const [m, t] = [await template("Promo", "marketing"), await template("Reçu", "transactional")];
    clock = Date.parse("2026-12-23T21:30:00Z");
    await workflow({ trigger: { event: "order.paid" } }, { start: "t", steps: [send("t", t, "m"), send("m", m, "fin"), exit] });
    await emit("order.paid", "nuit@forge.example", { traits: { timezone: "Europe/Paris" }, subscribe: true });
    await settle();
    // Transactional right away, marketing the next day at 8:00 (Paris time).
    expect(sentTo("nuit@forge.example").length).toBe(1);
    expect(runOf("nuit@forge.example").wake_at).toBe("2026-12-24T07:00:00.000Z");
  });
});

describe("checklist and simulation", () => {
  it("blocking: template, branches that lead somewhere, loop without a wait, simulation", async () => {
    await ready();
    const a = await template("Un");
    const w = await c.ok("POST", "/api/workflows", {
      name: "Brouillon",
      settings: { trigger: { event: "user.signed_up" } },
      graph: {
        start: "c",
        steps: [
          {
            id: "c",
            type: "condition",
            branches: [{ label: "Pro", conditions: [{ id: "addressType", params: { types: ["professional"] } }], next: "m" }],
            defaultNext: null,
          },
          send("m", a, "c"),
        ],
      },
    });
    const check = (await c.ok("GET", `/api/workflows/${w.id}`)).checklist;
    const failed = check.items.filter((i: any) => !i.ok).map((i: any) => i.id);
    expect(failed).toEqual(expect.arrayContaining(["paths", "loops", "simulated"]));
    expect((await c.call("POST", `/api/workflows/${w.id}/activate`)).status).toBe(409);
    // Fixed: default exit, no more loop.
    await c.ok("PATCH", `/api/workflows/${w.id}`, {
      graph: {
        start: "c",
        steps: [
          {
            id: "c",
            type: "condition",
            branches: [{ label: "Pro", conditions: [{ id: "addressType", params: { types: ["professional"] } }], next: "m" }],
            defaultNext: "fin",
          },
          send("m", a, "fin"),
          exit,
        ],
      },
    });
    expect((await c.ok("GET", `/api/workflows/${w.id}`)).checklist.items.find((i: any) => i.id === "simulated").ok).toBe(false);
    const sim = await c.ok("POST", `/api/workflows/${w.id}/simulate`, { email: "jeanne@gmail.com" });
    expect(sim.ok).toBe(true);
    expect(sim.timeline.find((x: any) => x.kind === "branch").detail.branch).toBe(-1);
    expect(sim.checklist.ready).toBe(true);
    await c.ok("POST", `/api/workflows/${w.id}/activate`);
    // Editing an active workflow: new revision (the saves before the activation rewrote the draft revision 1), the
    // live revision stays until the new activation, and the draft says what differs from it.
    const edited = await c.ok("PATCH", `/api/workflows/${w.id}`, { settings: { maxEntriesPerHour: 10 } });
    expect(edited).toMatchObject({ status: "active", unpublished: true, activeRevision: 1, revision: 2 });
    expect(edited.diff).toEqual({ added: [], removed: [], changed: [], settings: true });
    // Back to the live content: nothing left to publish.
    const back = await c.ok("PATCH", `/api/workflows/${w.id}`, { settings: edited.live.settings });
    expect(back).toMatchObject({ unpublished: false, diff: null });
  });

  it('enrichment in progress before the first send: bounded wait, reason in the log; personal address: "Tous les autres" without an error', async () => {
    await ready();
    const a = await template("Bienvenue");
    const id = await workflow({ trigger: { event: "user.signed_up" } }, { start: "m1", steps: [send("m1", a, "fin"), exit] });
    // Simulation of the "enrichment not finished in time" case.
    const sim = await c.ok("POST", `/api/workflows/${id}/simulate`, { email: "lea@boulangerie.example", enrichment: "timeout" });
    expect(sim.timeline.map((x: any) => x.kind)).toEqual(expect.arrayContaining(["enrichWait", "enrichTimeout", "sent"]));
    expect(sim.durationMs).toBeGreaterThanOrEqual(AUTOMATION.enrichWaitSeconds * 1000);
    // Engine: an enrichment queued for the person holds back the first send, for at most enrichWaitSeconds.
    const ctx = systemContext(world.services, acc.workspace.id, "system")!;
    ctx.scope
      .prepare(
        "INSERT INTO enrich_quick (workspace_id, org_id, email, domain, status, created_at) VALUES (@ws, @org, 'lea@boulangerie.example', 'boulangerie.example', 'queued', @at)",
      )
      .run({ org: ctx.orgId, at: now().toISOString() });
    await emit("user.signed_up", "lea@boulangerie.example");
    await settle();
    expect(sentTo("lea@boulangerie.example").length).toBe(0);
    advance(AUTOMATION.enrichWaitSeconds * 1000 + MIN);
    await settle();
    expect(sentTo("lea@boulangerie.example").length).toBe(1);
    const log = await c.ok("GET", `/api/workflows/runs/${runOf("lea@boulangerie.example").id}`);
    expect(log.log.map((l: any) => l.kind)).toEqual(expect.arrayContaining(["enrichWait", "enrichTimeout", "sent"]));
    // Personal address: fallback version, no error.
    await emit("user.signed_up", "jeanne@gmail.com");
    await settle();
    expect(sentTo("jeanne@gmail.com").length).toBe(1);
    const sent = (await c.ok("GET", `/api/workflows/runs/${runOf("jeanne@gmail.com").id}`)).log.find((l: any) => l.kind === "sent");
    expect(sent.detail.version).toBeTruthy();
  });
});

describe("links offered by « A cliqué sur le lien »", () => {
  it("the editor gets the web addresses of each email, never the unsubscribe link", async () => {
    await ready();
    const a = await template("Tarifs");
    const v = world.db.$client.prepare("SELECT cohort_id, content FROM api_model_versions WHERE model_id = ? LIMIT 1").get(a) as any;
    const content = JSON.parse(v.content);
    content.blocks.push({
      ...content.blocks[0],
      type: "paragraph",
      text: "Voir [les tarifs](https://atelier.example/tarifs?utm_source=x). Se désinscrire : https://app.example/api/u/tok.",
    });
    world.db.$client.prepare("UPDATE api_model_versions SET content = ? WHERE model_id = ? AND cohort_id = ?").run(JSON.stringify(content), a, v.cohort_id);
    const links = (await c.ok("GET", "/api/workflows")).templates.find((m: any) => m.id === a).links as string[];
    expect(links).toContain("https://atelier.example/tarifs?utm_source=x");
    expect(links.some((u) => u.includes("/api/u/"))).toBe(false);
  });
});

describe("condition catalog", () => {
  const f = (traits: Record<string, unknown> = {}, extra: Partial<Facts> = {}): Facts => ({
    email: "jeanne@atelier-lumiere.fr",
    now: new Date("2026-12-23T10:00:00Z"),
    tz: "Europe/Paris",
    traits,
    runId: "run_x",
    workflowId: "wf_x",
    enteredAt: new Date("2026-12-20T10:00:00Z"),
    salt: "c1",
    ctx: null,
    sim: {},
    ...extra,
  });
  it("address, company, data, place, customer, time, draw", () => {
    expect(testCondition({ id: "addressType", params: { types: ["professional"] } }, f())).toBe(true);
    expect(testCondition({ id: "addressType", params: { types: ["personal"] } }, f({}, { email: "j@gmail.com" }))).toBe(true);
    expect(testCondition({ id: "addressType", params: { types: ["role"] } }, f({}, { email: "contact@atelier.fr" }))).toBe(true);
    expect(testCondition({ id: "companyFound", params: {} }, f({ company: "Atelier Lumière", company_identified: true }))).toBe(true);
    expect(testCondition({ id: "companyFound", params: {} }, f({ company_identified: false }))).toBe(false);
    expect(testCondition({ id: "companyTrait", params: { trait: "company_size", op: "gte", value: "50" } }, f({ company_size: 120 }))).toBe(true);
    expect(testCondition({ id: "companyTrait", params: { trait: "company_sector", op: "eq", value: "tech" } }, f({ company_sector: "Tech" }))).toBe(true);
    expect(testCondition({ id: "traitKnown", params: { trait: "prenom" } }, f({ prenom: "Jeanne" }))).toBe(true);
    expect(testCondition({ id: "traitUnknown", params: { trait: "prenom" } }, f({ prenom: "" }))).toBe(true);
    expect(testCondition({ id: "language", params: { values: ["fr"] } }, f({ language: "fr-FR" }))).toBe(true);
    expect(testCondition({ id: "country", params: { values: ["BE", "fr"] } }, f({ country: "FR" }))).toBe(true);
    expect(testCondition({ id: "activeSubscription", params: {} }, f({ subscription_status: "active" }))).toBe(true);
    expect(testCondition({ id: "activeSubscription", params: {} }, f({ subscription_status: "canceled" }))).toBe(false);
    expect(testCondition({ id: "trial", params: {} }, f({ subscription_status: "trialing" }))).toBe(true);
    expect(testCondition({ id: "plan", params: { values: "Équipe, Pro" } }, f({ plan: "pro" }))).toBe(true);
    expect(testCondition({ id: "customerSince", params: { op: "gte", days: 30 } }, f({ customer_since: "2026-10-01T00:00:00Z" }))).toBe(true);
    expect(testCondition({ id: "daysSinceEntry", params: { op: "gte", days: 3 } }, f())).toBe(true);
    expect(testCondition({ id: "daysSinceDate", params: { trait: "renewal_at", op: "lt", days: 0 } }, f({ renewal_at: "2027-01-10" }))).toBe(true);
    expect(testCondition({ id: "weekday", params: { days: [3] } }, f())).toBe(true);
    expect(
      testCondition({ id: "didEvent", params: { event: "project.created", times: 2, days: 30 } }, f({}, { sim: { events: { "project.created": 2 } } })),
    ).toBe(true);
    expect(testCondition({ id: "neverDid", params: { event: "project.created" } }, f({}, { sim: { events: {} } }))).toBe(true);
    expect(testCondition({ id: "openedJourney", params: {} }, f({}, { sim: { opened: true } }))).toBe(true);
    expect(testCondition({ id: "marketingConsent", params: {} }, f({ marketing_consent: false }))).toBe(false);
    // Draw: stable for a person, close to the requested share over many journeys.
    const r = (id: string) => testCondition({ id: "randomSplit", params: { percent: 30 } }, f({}, { runId: id }));
    expect(r("run_a")).toBe(r("run_a"));
    const share = Array.from({ length: 2000 }, (_, i) => r(`run_${i}`)).filter(Boolean).length / 2000;
    expect(share).toBeGreaterThan(0.25);
    expect(share).toBeLessThan(0.35);
    expect(testCondition({ id: "inconnue", params: {} }, f())).toBe(false);
  });
});

describe('"Décrivez votre workflow" (Describe your workflow): draft proposed by the AI', () => {
  it("the draft becomes a workflow in draft, templates recognized by their name, never activated", async () => {
    await ready();
    const welcome = await template("Bienvenue");
    const recorded = JSON.parse(fs.readFileSync(path.join(process.cwd(), "server/ai/demo/fixtures.json"), "utf8"))["workflow-from-text"]["*"];
    const answer = structuredClone(recorded);
    answer.steps[0].templateId = "Bienvenue";
    answer.steps[3].templateId = "tpl_inexistant";
    world.services.ai = new DemoProvider({ ...fixtures(), "workflow-from-text": { "*": answer } });
    const r = await c.ok("POST", "/api/workflows/draft", {
      text: "À l'inscription, un e-mail de bienvenue, puis des conseils, et une relance sans premier projet.",
    });
    expect(r.missingTemplates.length).toBeGreaterThan(0);
    const w = await c.ok("GET", `/api/workflows/${r.workflow.id}`);
    expect(w.status).toBe("draft");
    expect(w.settings.trigger.event).toBe("user.signed_up");
    expect(w.settings.goal).toEqual({ event: "customer.created" });
    const byId = Object.fromEntries(w.graph.steps.map((s: any) => [s.id, s]));
    expect(byId.s1.templateId).toBe(welcome);
    expect(byId.s1.brief).toBeTruthy();
    expect(byId.s2.templateId).toBe("");
    expect(byId.c1.branches[0].conditions).toEqual([{ id: "addressType", params: { types: ["professional"] } }]);
    expect(byId.w2.wait).toMatchObject({ mode: "event", event: "project.created" });
    // Missing templates: the checklist blocks; nothing is activated.
    expect(w.checklist.ready).toBe(false);
    expect(w.checklist.items.find((i: any) => i.id === "templates").ok).toBe(false);
    expect((await c.call("POST", `/api/workflows/${w.id}/activate`)).status).toBe(409);
    // Empty or off-topic request: clear refusal.
    expect((await c.call("POST", "/api/workflows/draft", { text: "  " })).status).toBe(400);
    world.services.ai = new DemoProvider({
      ...fixtures(),
      "workflow-from-text": { "*": { ...answer, possible: false, reason: "Pas d’e-mails dans cette demande." } },
    });
    const no = await c.call("POST", "/api/workflows/draft", { text: "Quelle heure est-il ?" });
    expect(no.status).toBe(422);
    // Free plan: refused.
    closeFeature();
    expect((await c.call("POST", "/api/workflows/draft", { text: "x" })).status).toBe(403);
  });
});
