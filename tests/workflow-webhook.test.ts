import crypto from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { DemoProvider } from "../server/ai/provider.js";
import { encryptJson } from "../server/security/crypto.js";
import { automationIdle, tickAutomation } from "../server/automation/engine.js";
import { ANALYTICS, AUTOMATION, EXAMPLE, PLANS } from "../shared/config.js";
import { redactUrl } from "../shared/analytics.js";
import { setOrgPlan } from "../server/billing/quota.js";
import { makeWorld, type World } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";
import { apiClient } from "./helpers/api.js";

// Trigger by webhook: a workflow's own incoming address. Secret in the address (wrong, revoked, rotated), optional
// signature, replay, body too large, burst, missing address field, injection in the fields, workflow not active,
// reserved names. Injected clock, simulated Resend: no real email.

let world: World;
afterEach(async () => {
  await automationIdle();
  await world?.close();
});

const H = AUTOMATION.webhookTrigger;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let clock = Date.parse("2026-12-23T10:00:00Z");
const now = () => new Date(clock);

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

async function setup() {
  clock = Date.parse("2026-12-23T10:00:00Z");
  const net = fakeNet();
  world = await makeWorld({ ai: new DemoProvider(fixtures()), deps: { fetch: net.fn, now }, runtime: { featuresForce: ["automation"] } });
  const c = world.client();
  await c.register("owner@example.com", { name: "Exemple SAS" });
  await c.ok("POST", "/api/onboarding/example");
  await c.ok("POST", "/api/brand/proposal/accept");
  const acc = await c.ok("GET", "/api/account");
  setOrgPlan(world.db, acc.organization.id, [...PLANS].filter((p) => !p.free).sort((a, b) => b.personalizationsPerMonth - a.personalizationsPerMonth)[0].id);
  world.db.$client
    .prepare("UPDATE connections SET provider = 'resend', config_enc = ? WHERE workspace_id = ? AND kind = 'platform'")
    .run(encryptJson({ apiKey: "re_test" }, world.services.masterKey), acc.workspace.id);
  const api = apiClient(world, (await c.ok("POST", "/api/api-keys", { name: "Produit", scopes: ["lecture", "ecriture", "envoi", "modeles"] })).key);
  const n = await api.ok("POST", "/v1/newsletters", { name: "Bienvenue", brief: "On annonce les modèles partagés et l'export." });
  await api.ok("POST", `/v1/newsletters/${n.id}/messages`, { text: "Oui, inclus dans l'offre Équipe. 30 est juste." });
  await api.ok("POST", `/v1/newsletters/${n.id}/versions/actifs/validate`, { figures: ["30"] });
  const templateId = (await api.ok("POST", "/v1/templates", { newsletterId: n.id, name: "Bienvenue", kind: "transactional" })).id as string;
  return { c, acc, api, templateId, net };
}

// The path of an address (the test server answers on its own origin).
const pathOf = (url: string) => new URL(url).pathname;
const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  world.app
    .inject({
      method: "POST",
      url: pathOf(url),
      headers: { "content-type": "application/json", ...headers },
      payload: typeof body === "string" ? body : JSON.stringify(body),
    })
    .then((r) => ({ status: r.statusCode, json: r.body ? JSON.parse(r.body) : null, headers: r.headers }));
const settle = async () => {
  await automationIdle();
  await tickAutomation(world.services, { force: true });
  await automationIdle();
};

async function activeHookWorkflow(c: Awaited<ReturnType<typeof setup>>["c"], templateId: string) {
  const w = await c.ok("POST", "/api/workflows", {
    settings: { trigger: { source: "webhook" } },
    graph: {
      start: "s1",
      steps: [
        { id: "s1", type: "send", templateId, next: "fin" },
        { id: "fin", type: "exit" },
      ],
    },
  });
  const sim = await c.ok("POST", `/api/workflows/${w.id}/simulate`, { email: "sim@atelier.example" });
  expect(sim.ok, JSON.stringify(sim.timeline)).toBe(true);
  await c.ok("POST", `/api/workflows/${w.id}/activate`);
  const hook = await c.ok("GET", `/api/workflows/${w.id}/hook`);
  return { id: w.id as string, url: hook.url as string };
}

describe("draft without a trigger", () => {
  it("a new workflow without a name or a trigger is saved with a dated name, and the checklist blocks it", async () => {
    const { c } = await setup();
    const w = await c.ok("POST", "/api/workflows", {});
    expect(w.name).toMatch(/^Workflow du /);
    expect(w.status).toBe("draft");
    expect(w.settings.trigger.event).toBe("");
    const second = await c.ok("POST", "/api/workflows", {});
    expect(second.name).toBe(`${w.name} (2)`);
    const d = await c.ok("GET", `/api/workflows/${w.id}`);
    expect(d.checklist.items.find((i: any) => i.id === "trigger").ok).toBe(false);
    expect((await c.post(`/api/workflows/${w.id}/activate`)).status).toBe(409);
  });
});

describe("trigger by webhook", () => {
  it("the address starts the workflow for one person; the other fields become the event's properties", async () => {
    const { c, templateId, net } = await setup();
    const { id, url } = await activeHookWorkflow(c, templateId);
    expect(url).toMatch(new RegExp(`/v1${H.path}/wh_[A-Za-z0-9_-]+/[A-Za-z0-9_-]{40,}$`));
    const r = await post(url, { email: "Ana@Forge.example", plan: "pro", seats: 3 });
    expect([r.status, r.json]).toEqual([202, { accepted: true }]);
    await settle();
    const run = world.db.$client.prepare("SELECT * FROM workflow_runs WHERE workflow_id = ?").get(id) as any;
    expect(run.email).toBe("ana@forge.example");
    const ev = world.db.$client.prepare("SELECT * FROM automation_events WHERE id = ?").get(run.event_id) as any;
    expect([ev.source, ev.name, JSON.parse(ev.properties)]).toEqual(["webhook", `webhook.${id}`, { plan: "pro", seats: 3 }]);
    expect(net.sent.length).toBe(1);
    const calls = (await c.ok("GET", `/api/workflows/${id}/hook`)).calls;
    expect(calls[0]).toMatchObject({ status: 202, outcome: "accepted", email: "ana@forge.example" });
  });

  it("wrong secret, unknown address, rotated and revoked secret: 404, nothing recorded", async () => {
    const { c, templateId } = await setup();
    const { id, url } = await activeHookWorkflow(c, templateId);
    const body = { email: "ana@forge.example" };
    const wrong = url.replace(/\/[^/]+$/, `/${"A".repeat(43)}`);
    expect((await post(wrong, body)).status).toBe(404);
    expect((await post(url.replace(/wh_[^/]+/, "wh_inconnu"), body)).status).toBe(404);
    const rotated = (await c.ok("POST", `/api/workflows/${id}/hook/rotate`)).url as string;
    expect(rotated).not.toBe(url);
    expect((await post(url, body)).status).toBe(404);
    expect((await post(rotated, body)).status).toBe(202);
    const revoked = await c.ok("POST", `/api/workflows/${id}/hook/revoke`);
    expect(revoked.url).toBeNull();
    expect((await post(rotated, body)).status).toBe(404);
    const d = await c.ok("GET", `/api/workflows/${id}`);
    expect(d.checklist.items.find((i: any) => i.id === "trigger").ok).toBe(false);
    const n = world.db.$client.prepare("SELECT COUNT(*) AS n FROM automation_events WHERE source = 'webhook'").get() as { n: number };
    expect(n.n).toBe(1);
  });

  it("a replayed call with the same id is recorded once; a missing address field is a 400 that says which field", async () => {
    const { c, templateId } = await setup();
    const { id, url } = await activeHookWorkflow(c, templateId);
    const body = { email: "ana@forge.example", order: "1042" };
    expect((await post(url, body, { [H.idHeader]: "cmd-1042" })).status).toBe(202);
    expect((await post(url, body, { [H.idHeader]: "cmd-1042" })).status).toBe(202);
    await settle();
    expect((world.db.$client.prepare("SELECT COUNT(*) AS n FROM workflow_runs WHERE workflow_id = ?").get(id) as { n: number }).n).toBe(1);
    const missing = await post(url, { mail: "ana@forge.example" });
    expect([missing.status, missing.json.code]).toEqual([400, "invalidEmail"]);
    expect(missing.json.error).toContain("email");
    // Field set in the panel: a dot path.
    await c.ok("PATCH", `/api/workflows/${id}/hook`, { emailPath: "data.customer.email" });
    expect((await post(url, { data: { customer: { email: "bea@forge.example" } } })).status).toBe(202);
    expect((await c.patch(`/api/workflows/${id}/hook`, { emailPath: "a..b" })).status).toBe(400);
    const outcomes = (await c.ok("GET", `/api/workflows/${id}/hook`)).calls.map((x: any) => x.outcome);
    expect(outcomes).toEqual(["accepted", "noEmail", "duplicate", "accepted"]);
  });

  it("not JSON, not an object, body too large: refused without recording anything", async () => {
    const { c, templateId } = await setup();
    const { url } = await activeHookWorkflow(c, templateId);
    expect((await post(url, "pas du json")).status).toBe(400);
    expect((await post(url, [{ email: "ana@forge.example" }])).status).toBe(400);
    const big = await post(url, { email: "ana@forge.example", blob: "x".repeat(H.bodyBytes + 10) });
    expect(big.status).toBe(413);
    expect((world.db.$client.prepare("SELECT COUNT(*) AS n FROM automation_events WHERE source = 'webhook'").get() as { n: number }).n).toBe(0);
  });

  it("a burst beyond the rate per workflow gets 429, written once in the log", async () => {
    const { c, templateId } = await setup();
    const { id, url } = await activeHookWorkflow(c, templateId);
    const statuses: number[] = [];
    for (let i = 0; i < H.perMinute + 5; i++) statuses.push((await post(url, { mail: `x${i}@forge.example` })).status);
    expect(statuses.filter((s) => s === 429).length).toBe(5);
    const limited = (
      world.db.$client.prepare("SELECT COUNT(*) AS n FROM workflow_hook_calls WHERE workflow_id = ? AND outcome = 'rateLimited'").get(id) as { n: number }
    ).n;
    expect(limited).toBe(1);
    // The log keeps the latest calls only.
    expect((world.db.$client.prepare("SELECT COUNT(*) AS n FROM workflow_hook_calls WHERE workflow_id = ?").get(id) as { n: number }).n).toBe(H.callsKept);
    clock += 61_000;
    expect((await post(url, { email: "ana@forge.example" })).status).toBe(202);
  });

  it("injection in the fields: no prototype pollution, texts kept as plain data", async () => {
    const { c, templateId } = await setup();
    const { url } = await activeHookWorkflow(c, templateId);
    const raw = `{"email":"ana@forge.example","__proto__":{"polluted":"oui"},"constructor":{"prototype":{"polluted":"oui"}},"name":"<script>alert(1)</script>","q":"'; DROP TABLE workflows; --"}`;
    expect((await post(url, raw)).status).toBe(202);
    expect(({} as any).polluted).toBeUndefined();
    const ev = world.db.$client.prepare("SELECT properties FROM automation_events WHERE source = 'webhook'").get() as { properties: string };
    const props = JSON.parse(ev.properties);
    expect(Object.keys(props).sort()).toEqual(["name", "q"]);
    expect(props.name).toBe("<script>alert(1)</script>");
    expect(world.db.$client.prepare("SELECT COUNT(*) AS n FROM workflows").get()).toEqual({ n: 1 });
    // A path cannot reach the prototype.
    const { id } = { id: (world.db.$client.prepare("SELECT id FROM workflows").get() as { id: string }).id };
    await c.ok("PATCH", `/api/workflows/${id}/hook`, { emailPath: "constructor.name" });
    expect((await post(url, { email: "ana@forge.example" })).status).toBe(400);
  });

  it("signature required: unsigned, wrong, stale refused; a signed call replayed is recorded once", async () => {
    const { c, templateId } = await setup();
    const { id, url } = await activeHookWorkflow(c, templateId);
    const view = await c.ok("PATCH", `/api/workflows/${id}/hook`, { signing: true });
    const secret = view.signing.secret as string;
    expect(view.signing.required).toBe(true);
    const body = JSON.stringify({ email: "ana@forge.example" });
    const sign = (ts: number, b = body, key = secret) => ({
      [H.timestampHeader]: String(ts),
      [H.signatureHeader]: `sha256=${crypto.createHmac("sha256", key).update(`${ts}.${b}`).digest("hex")}`,
    });
    const ts = Math.floor(clock / 1000);
    expect((await post(url, body)).status).toBe(401);
    expect((await post(url, body, sign(ts, body, "autre-secret"))).status).toBe(401);
    expect((await post(url, body, sign(ts - H.toleranceSeconds - 5))).status).toBe(401);
    expect((await post(url, body, sign(ts))).status).toBe(202);
    expect((await post(url, body, sign(ts))).status).toBe(202);
    await settle();
    expect((world.db.$client.prepare("SELECT COUNT(*) AS n FROM workflow_runs WHERE workflow_id = ?").get(id) as { n: number }).n).toBe(1);
    // Turned off: the signing secret is forgotten.
    expect((await c.ok("PATCH", `/api/workflows/${id}/hook`, { signing: false })).signing).toEqual({ required: false, secret: null });
  });

  it("a workflow in pause answers 202 without starting anything, nor adding the person", async () => {
    const { c, templateId } = await setup();
    const { id, url } = await activeHookWorkflow(c, templateId);
    await c.ok("POST", `/api/workflows/${id}/pause`);
    expect((await post(url, { email: "nouvelle@forge.example" })).status).toBe(202);
    await settle();
    expect(world.db.$client.prepare("SELECT COUNT(*) AS n FROM automation_events WHERE source = 'webhook'").get()).toEqual({ n: 0 });
    expect(world.db.$client.prepare("SELECT COUNT(*) AS n FROM api_contacts WHERE email = 'nouvelle@forge.example'").get()).toEqual({ n: 0 });
    expect((await c.ok("GET", `/api/workflows/${id}/hook`)).calls[0].outcome).toBe("inactive");
  });

  it("the reserved names never come from POST /v1/events, nor from an event trigger", async () => {
    const { c, api, templateId } = await setup();
    const { id } = await activeHookWorkflow(c, templateId);
    const keyed = apiClient(world, (await c.ok("POST", "/api/api-keys", { name: "E", scopes: ["ecriture"] })).key);
    const r = await keyed.call("POST", "/v1/events", { name: `webhook.${id}`, email: "ana@forge.example" });
    expect([r.status, r.json.error.code]).toEqual([400, "invalidEventName"]);
    expect((await c.post("/api/workflows", { settings: { trigger: { event: `webhook.${id}` } } })).status).toBe(400);
    void api;
  });

  it("the secret of an address is masked in what is written to the logs", () => {
    const masked = redactUrl(`/v1${H.path}/wh_abc/${"s".repeat(43)}`, ANALYTICS.readerPaths);
    expect(masked).not.toContain("s".repeat(43));
  });
});
