import { afterEach, describe, expect, it } from "vitest";
import { DemoProvider } from "../server/ai/provider.js";
import { encryptJson } from "../server/security/crypto.js";
import { automationIdle } from "../server/automation/engine.js";
import { setOrgPlan } from "../server/billing/quota.js";
import { EXAMPLE, PLANS } from "../shared/config.js";
import { makeWorld, type Client, type World } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";
import { apiClient } from "./helpers/api.js";

// What the public API and the workflow routes refuse, with a code and a message that say why (tester's report of
// 2026-12-23, points 8 and 11). Simulated Resend: no real email.

let world: World;
afterEach(async () => {
  await automationIdle();
  await world?.close();
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const sent: any[] = [];
const fetcher = (async (input: any, init: RequestInit = {}) => {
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

async function ready() {
  world = await makeWorld({ ai: new DemoProvider(fixtures()), deps: { fetch: fetcher }, runtime: { featuresForce: ["automation"] } });
  const c = world.client();
  await c.register("owner@example.com", { name: "Exemple SAS" });
  await c.ok("POST", "/api/onboarding/example");
  await c.ok("POST", "/api/brand/proposal/accept");
  const acc = await c.ok("GET", "/api/account");
  setOrgPlan(world.db, acc.organization.id, [...PLANS].filter((p) => !p.free).sort((a, b) => b.personalizationsPerMonth - a.personalizationsPerMonth)[0].id);
  world.db.$client
    .prepare("UPDATE connections SET provider = 'resend', config_enc = ? WHERE workspace_id = ? AND kind = 'platform'")
    .run(encryptJson({ apiKey: "re_test" }, world.services.masterKey), acc.workspace.id);
  const source = (await c.ok("GET", "/api/connections?kind=source"))[0];
  await c.ok("PUT", "/api/subscribers/rule", { connectionId: source.id });
  const key = (await c.ok("POST", "/api/api-keys", { name: "Produit", scopes: ["lecture", "ecriture", "envoi", "modeles", "evenements"] })).key;
  return { c, api: apiClient(world, key) };
}

async function newsletter(api: ReturnType<typeof apiClient>) {
  const n = await api.ok("POST", "/v1/newsletters", { name: "Bienvenue", brief: "On annonce les modèles partagés et l'export." });
  await api.ok("POST", `/v1/newsletters/${n.id}/messages`, { text: "Oui, inclus dans l'offre Équipe. 30 est juste." });
  await api.ok("POST", `/v1/newsletters/${n.id}/versions/actifs/validate`, { figures: ["30"] });
  return n.id as string;
}

async function activeWorkflow(c: Client, templateId: string) {
  const w = await c.ok("POST", "/api/workflows", {
    name: "Accueil",
    settings: { trigger: { event: "user.signed_up" } },
    graph: {
      start: "m1",
      steps: [
        { id: "m1", type: "send", templateId, next: "fin" },
        { id: "fin", type: "exit" },
      ],
    },
  });
  expect((await c.ok("POST", `/api/workflows/${w.id}/simulate`, { email: "sim@atelier.example" })).ok).toBe(true);
  await c.ok("POST", `/api/workflows/${w.id}/activate`);
  return w.id as string;
}

describe("public API validation", () => {
  it("a template without kind names the missing field", async () => {
    const { api } = await ready();
    const r = await api.call("POST", "/v1/templates", { newsletterId: await newsletter(api), name: "Bienvenue" });
    expect([r.status, r.json.error.code]).toEqual([400, "invalidInput"]);
    expect(r.json.error.message).toMatch(/kind/);
    expect(r.json.error.details.map((d: { path: string }) => d.path)).toContain("kind");
  });

  it("occurredAt that is not a date is refused; an ISO 8601 date is kept", async () => {
    const { api } = await ready();
    const bad = await api.call("POST", "/v1/events", { name: "user.signed_up", email: "lou@forge.example", occurredAt: "yesterday" });
    expect([bad.status, bad.json.error.code]).toEqual([400, "invalidOccurredAt"]);
    const ok = await api.call("POST", "/v1/events", { name: "user.signed_up", email: "lou@forge.example", occurredAt: "2026-12-01T09:30:00Z" });
    expect(ok.status).toBe(202);
    expect(ok.json.occurredAt).toBe("2026-12-01T09:30:00.000Z");
  });

  it("an amount takes the currency of its variable, EUR without one", async () => {
    const { api } = await ready();
    const t = await api.ok("POST", "/v1/templates", {
      newsletterId: await newsletter(api),
      name: "Reçu",
      kind: "transactional",
      variables: [
        { name: "total", type: "amount", currency: "USD" },
        { name: "frais", type: "amount" },
      ],
    });
    expect(t.variables.map((v: { currency?: string }) => v.currency)).toEqual(["USD", undefined]);
    expect(
      (
        await api.call("POST", "/v1/templates", {
          newsletterId: await newsletter(api),
          kind: "transactional",
          variables: [{ name: "x", type: "amount", currency: "dollars" }],
        })
      ).status,
    ).toBe(400);
    world.db.$client
      .prepare(
        "UPDATE api_model_versions SET subject = subject || ' {{total}} {{frais}}', content = replace(content, '\"subject\":\"', '\"subject\":\"{{total}} {{frais}} ')",
      )
      .run();
    const to = (await api.ok("GET", "/v1/contacts?limit=1")).data[0].email as string;
    sent.length = 0;
    await api.ok("POST", `/v1/templates/${t.id}/send`, { email: to, variables: { total: 12.5, frais: 3 } }, { "idempotency-key": "recu-1" });
    expect(sent[0].subject).toMatch(/\$/);
    expect(sent[0].subject).toMatch(/€/);
  });
});

describe("workflow and template states", () => {
  it("a negative wait is refused, not turned into zero", async () => {
    const { c } = await ready();
    const r = await c.call("POST", "/api/workflows", {
      name: "Relance",
      settings: { trigger: { event: "user.signed_up" } },
      graph: {
        start: "w",
        steps: [
          { id: "w", type: "wait", wait: { mode: "duration", amount: -5, unit: "days" }, next: "fin" },
          { id: "fin", type: "exit" },
        ],
      },
    });
    expect([r.status, r.json.code ?? r.json.error?.code]).toEqual([400, "workflowInvalid"]);
  });

  it('"Pause" on a draft is refused', async () => {
    const { c } = await ready();
    const w = await c.ok("POST", "/api/workflows", { name: "Brouillon", settings: { trigger: { event: "user.signed_up" } } });
    const r = await c.call("POST", `/api/workflows/${w.id}/pause`);
    expect([r.status, r.json.code ?? r.json.error?.code]).toEqual([409, "workflowNotActive"]);
  });

  it("a template sent by a running workflow cannot be archived; it names the workflow", async () => {
    const { c, api } = await ready();
    const t = await api.ok("POST", "/v1/templates", { newsletterId: await newsletter(api), name: "Bienvenue", kind: "transactional" });
    const wf = await activeWorkflow(c, t.id);
    const r = await api.call("DELETE", `/v1/templates/${t.id}`);
    expect([r.status, r.json.error.code]).toEqual([409, "templateInUse"]);
    expect(r.json.error.message).toContain("Accueil");
    await c.ok("DELETE", `/api/workflows/${wf}`);
    expect((await api.call("DELETE", `/v1/templates/${t.id}`)).status).toBe(200);
  });
});
