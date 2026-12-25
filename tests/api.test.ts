import { afterEach, describe, expect, it, vi } from "vitest";
import { Client as McpClient, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { DemoProvider } from "../server/ai/provider.js";
import { encryptJson } from "../server/security/crypto.js";
import { setOrgPlan } from "../server/billing/quota.js";
import { waitForRunner } from "../server/sending/service.js";
import { verifySignature, webhookTick } from "../server/api/webhooks.js";
import { API, EXAMPLE, PLANS, planOf } from "../shared/config.js";
import { makeWorld, type Client, type World } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";
import { apiClient, injectFetch } from "./helpers/api.js";

// Public API (/v1) and MCP server (/mcp): CONCEPTION.md, section "API et MCP".
// Everything goes through the real HTTP path (app.inject); simulated sending providers, recorded AI.

let world: World;
afterEach(async () => {
  vi.useRealTimers();
  await world?.close();
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// Simulated Resend (verified domain, send), and client webhooks received on hooks.example.test.
function fakeNet() {
  const sent: any[] = [];
  const hooks: { url: string; headers: Record<string, string>; body: string }[] = [];
  let hookStatus = 200;
  const fn = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.host === "hooks.example.test") {
      const h: Record<string, string> = {};
      new Headers(init.headers).forEach((v, k) => (h[k] = v));
      hooks.push({ url: url.toString(), headers: h, body: String(init.body) });
      return new Response("ok", { status: hookStatus });
    }
    if (url.host !== "api.resend.com") return json({}, 404);
    if (url.pathname === "/domains") return json({ data: [{ name: EXAMPLE.domain, status: "verified" }] });
    if (url.pathname === "/contacts") return json({ data: [], has_more: false });
    if (url.pathname === "/emails" && init.method === "POST") {
      sent.push(JSON.parse(String(init.body)));
      return json({ id: `re_${sent.length}` });
    }
    return json({}, 404);
  }) as typeof fetch;
  return { fn, sent, hooks, setHookStatus: (s: number) => (hookStatus = s) };
}

async function ready(opts: Parameters<typeof makeWorld>[0] = {}) {
  // Templates (transactional emails): "automation" feature open for these tests.
  world = await makeWorld({ ai: new DemoProvider(fixtures()), ...opts, runtime: { featuresForce: ["automation"], ...opts.runtime } });
  const c = world.client();
  await c.register("owner@example.com", { name: "Exemple SAS" });
  await c.ok("POST", "/api/onboarding/example");
  await c.ok("POST", "/api/brand/proposal/accept");
  return c;
}

async function newKey(c: Client, scopes: string[] = ["lecture", "ecriture", "envoi"], name = "Intégration") {
  const k = await c.ok("POST", "/api/api-keys", { name, scopes });
  return k.key as string;
}

async function useResend(c: Client) {
  const acc = await c.ok("GET", "/api/account");
  world.db.$client
    .prepare("UPDATE connections SET provider = ?, config_enc = ? WHERE workspace_id = ? AND kind = 'platform'")
    .run("resend", encryptJson({ apiKey: "re_test" }, world.services.masterKey), acc.workspace.id);
  const source = (await c.ok("GET", "/api/connections?kind=source"))[0];
  await c.ok("PUT", "/api/subscribers/rule", { connectionId: source.id });
  return acc;
}

// Newsletter written by the AI (recorded answers) through the API: brief, answer, validated figure.
async function apiNewsletter(api: ReturnType<typeof apiClient>) {
  const nl = await api.ok("POST", "/v1/newsletters", { name: "Décembre", brief: "On annonce les modèles partagés et l'export." });
  await api.ok("POST", `/v1/newsletters/${nl.id}/messages`, { text: "Oui, inclus dans l'offre Équipe. 30 est juste." });
  await api.ok("POST", `/v1/newsletters/${nl.id}/versions/actifs/validate`, { figures: ["30"] });
  return nl.id as string;
}

describe("API keys", () => {
  it("shown only once, stored as a hash, readable prefix, last use dated", async () => {
    const c = await ready();
    const created = await c.ok("POST", "/api/api-keys", { name: "Zapier", scopes: ["lecture"] });
    expect(created.key).toMatch(new RegExp(`^${API.keyPrefix}`));
    expect(created.prefix).toBe(created.key.slice(0, API.keyVisibleChars));
    const list = await c.ok("GET", "/api/api-keys");
    expect(JSON.stringify(list)).not.toContain(created.key);
    expect(list[0].lastUsedAt).toBeNull();
    const row = world.db.$client.prepare("SELECT hash FROM api_keys").get() as { hash: string };
    expect(row.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(world.db.$client.prepare("SELECT * FROM api_keys").all())).not.toContain(created.key);
    const api = apiClient(world, created.key);
    const me = await api.ok("GET", "/v1/me");
    expect(me.key).toEqual({ id: created.id, name: "Zapier", scopes: ["read"] });
    expect(JSON.stringify(me)).not.toContain(created.key);
    expect((await c.ok("GET", "/api/api-keys"))[0].lastUsedAt).toBeTruthy();
  });

  it("no key, wrong or revoked key: 401 with the uniform error", async () => {
    const c = await ready();
    const key = await newKey(c);
    expect((await apiClient(world, null).call("GET", "/v1/me")).json).toEqual({ error: { code: "missingKey", message: expect.any(String) } });
    expect((await apiClient(world, `${API.keyPrefix}${"x".repeat(32)}`).call("GET", "/v1/me")).status).toBe(401);
    const id = (await c.ok("GET", "/api/api-keys"))[0].id;
    await c.ok("DELETE", `/api/api-keys/${id}`);
    const r = await apiClient(world, key).call("GET", "/v1/me");
    expect(r.status).toBe(401);
    expect(r.json.error.code).toBe("invalidKey");
  });

  it("/v1 errors follow Accept-Language or x-mailfit-locale; the code stays stable", async () => {
    await ready();
    const anon = apiClient(world, null);
    const en = await anon.call("GET", "/v1/me", undefined, { "accept-language": "en-US,en;q=0.9" });
    expect(en.json.error).toEqual({ code: "missingKey", message: "Missing API key: Authorization: Bearer mf_live_… header." });
    const de = await anon.call("GET", "/v1/me", undefined, { "x-mailfit-locale": "de-DE", "accept-language": "en" });
    expect(de.json.error.code).toBe("missingKey");
    expect(de.json.error.message).toContain("API-Schlüssel fehlt");
    const fr = await anon.call("GET", "/v1/me", undefined, { "accept-language": "fr-FR" });
    expect(fr.json.error.message).toContain("Clé d'API manquante");
  });

  it("only an owner or an admin creates a key; a cookie alone does not open /v1", async () => {
    const c = await ready();
    const inv = await c.ok("POST", "/api/team/invitations", { email: "membre@example.com", role: "member" });
    const m = world.client();
    await m.signUp("membre@example.com");
    await m.ok("POST", `/api/invitations/${inv.id}/accept`);
    expect((await m.post("/api/api-keys", { name: "x", scopes: ["lecture"] })).status).toBe(403);
    // Browser session: no access to /v1 without a key.
    expect((await c.get("/v1/me")).status).toBe(401);
  });

  it('permissions: a read key creates nothing, a key without "send" sends nothing', async () => {
    const c = await ready();
    const read = apiClient(world, await newKey(c, ["lecture"]));
    const r = await read.call("POST", "/v1/newsletters", { brief: "Un brief" });
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe("scopeMissing");
    const write = apiClient(world, await newKey(c, ["lecture", "ecriture"]));
    const nls = await write.ok("GET", "/v1/newsletters");
    expect(Array.isArray(nls.data)).toBe(true);
    const s = await write.call("POST", `/v1/newsletters/nl_x/send`, { confirm: true, expectedCount: 1 });
    expect(s.status).toBe(403);
  });

  it("a key follows the current role of its creator: removed from the organization, the key no longer works", async () => {
    const c = await ready();
    const inv = await c.ok("POST", "/api/team/invitations", { email: "admin@example.com", role: "admin" });
    const a = world.client();
    await a.signUp("admin@example.com");
    await a.ok("POST", `/api/invitations/${inv.id}/accept`);
    const key = await newKey(a, ["lecture"]);
    expect((await apiClient(world, key).call("GET", "/v1/me")).status).toBe(200);
    const team = await c.ok("GET", "/api/team");
    const member = team.members.find((x: any) => x.email === "admin@example.com");
    await c.ok("DELETE", `/api/team/members/${member.id}`);
    const r = await apiClient(world, key).call("GET", "/v1/me");
    expect(r.status).toBe(401);
    expect(r.json.error.code).toBe("keyOwnerGone");
  });
});

describe("API /v1", () => {
  it("uniform errors, no CORS, unknown route, invalid body", async () => {
    const c = await ready();
    const api = apiClient(world, await newKey(c));
    const bad = await api.call("POST", "/v1/contacts", { contacts: "pas une liste" });
    expect(bad.status).toBe(400);
    expect(bad.json.error.code).toBe("invalidInput");
    expect(Array.isArray(bad.json.error.details)).toBe(true);
    const unknown = await api.call("GET", "/v1/nimporte-quoi");
    expect(unknown.json.error.code).toBe("routeNotFound");
    const pre = await api.call("OPTIONS", "/v1/me", undefined, { origin: "https://ailleurs.example", "access-control-request-method": "GET" });
    expect(pre.headers["access-control-allow-origin"]).toBeUndefined();
    const ok = await api.call("GET", "/v1/me", undefined, { origin: "https://ailleurs.example" });
    expect(ok.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("rate limit per key: remaining headers, 429 beyond, with Retry-After", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const c = await ready();
    const api = apiClient(world, await newKey(c, ["lecture"]));
    const max = API.rateLimits[planOf("free").id].requestsPerMinute;
    let last: any;
    for (let i = 0; i < max; i++) last = await api.call("GET", "/v1/me");
    expect(last.status).toBe(200);
    expect(last.headers["ratelimit-remaining"]).toBe("0");
    expect(last.headers["mailfit-personalizations-remaining"]).toBeDefined();
    const over = await api.call("GET", "/v1/me");
    expect(over.status).toBe(429);
    expect(over.json.error.code).toBe("rateLimited");
    expect(Number(over.headers["retry-after"])).toBeGreaterThan(0);
    vi.setSystemTime(Date.now() + 61_000);
    expect((await api.call("GET", "/v1/me")).status).toBe(200);
  });

  it("contacts: enrich the sending software base; without a base, they form the audience", async () => {
    const c = await ready();
    const api = apiClient(world, await newKey(c));
    const known = (await api.ok("GET", "/v1/contacts?limit=1")).data[0].email;
    await api.ok("POST", "/v1/contacts", { contacts: [{ email: known, attributes: { segment_api: "vip" } }, { email: "nouveau@client.example" }] });
    expect((await api.ok("GET", `/v1/contacts/${known}`)).attributes.segment_api).toBe("vip");
    // The sending software lists its contacts: an address it does not know does not enter the audience.
    expect((await api.call("GET", "/v1/contacts/nouveau@client.example")).status).toBe(404);
  });

  it("contacts: bulk creation, reading, cursor pagination, deletion", async () => {
    const c = await ready();
    const api = apiClient(world, await newKey(c));
    // Sending software without a contact list (SES, Resend): the API contacts form the audience.
    world.db.$client.prepare("DELETE FROM source_records WHERE connection_id IN (SELECT id FROM connections WHERE kind = 'platform')").run();
    const { invalidateAudience } = await import("../server/audience/service.js");
    invalidateAudience((await c.ok("GET", "/api/account")).workspace.id);
    const contacts = Array.from({ length: 5 }, (_, i) => ({
      email: `Api-${i}@Client.example`,
      attributes: { "Offre souscrite": i % 2 ? "pro" : "solo", score: i },
    }));
    const r = await api.ok("POST", "/v1/contacts", { contacts: [...contacts, { email: "pas-un-email" }] });
    expect(r).toMatchObject({ created: 5, updated: 0, invalid: ["pas-un-email"] });
    const one = await api.ok("GET", "/v1/contacts/api-1@client.example");
    expect(one.attributes).toMatchObject({ offre_souscrite: "pro", score: 1 });
    await api.ok("POST", "/v1/contacts", { contacts: [{ email: "api-1@client.example", attributes: { score: null, ville: "Lyon" } }] });
    const again = await api.ok("GET", "/v1/contacts/api-1@client.example");
    expect(again.attributes.score).toBeUndefined();
    expect(again.attributes.ville).toBe("Lyon");
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const p: any = await api.ok("GET", `/v1/contacts?q=client.example&limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      seen.push(...p.data.map((x: any) => x.email));
      cursor = p.nextCursor;
    } while (cursor);
    expect(seen).toEqual([0, 1, 2, 3, 4].map((i) => `api-${i}@client.example`));
    expect((await api.call("GET", "/v1/contacts?cursor=%%%")).json.error.code).toBe("invalidCursor");
    await api.ok("DELETE", "/v1/contacts/api-2@client.example");
    expect((await api.call("GET", "/v1/contacts/api-2@client.example")).status).toBe(404);
  });

  it("idempotency: same key and same body = same response without redoing; other body = 422", async () => {
    const c = await ready();
    const api = apiClient(world, await newKey(c));
    const h = { "idempotency-key": "creation-1" };
    const a = await api.call("POST", "/v1/newsletters", { name: "Une", brief: "On annonce les modèles partagés et l'export." }, h);
    expect(a.status).toBe(201);
    const b = await api.call("POST", "/v1/newsletters", { name: "Une", brief: "On annonce les modèles partagés et l'export." }, h);
    expect(b.status).toBe(201);
    expect(b.headers["idempotent-replayed"]).toBe("true");
    expect(b.json.id).toBe(a.json.id);
    expect((await api.ok("GET", "/v1/newsletters")).data.filter((n: any) => n.name.startsWith("Une")).length).toBe(1);
    const conflict = await api.call("POST", "/v1/newsletters", { name: "Autre", brief: "x" }, h);
    expect(conflict.status).toBe(422);
    expect(conflict.json.error.code).toBe("idempotencyConflict");
  });

  it("newsletter journey: brief, versions, branches, send plan, test, real send counted in the quota, results", async () => {
    const net = fakeNet();
    const c = await ready({ deps: { fetch: net.fn } });
    await useResend(c);
    const api = apiClient(world, await newKey(c));
    const id = await apiNewsletter(api);
    const nl = await api.ok("GET", `/v1/newsletters/${id}`);
    expect(nl.versions.filter((v: any) => v.version).length).toBeGreaterThan(1);
    expect((await api.ok("GET", `/v1/newsletters/${id}/branches`)).candidates.length).toBeGreaterThan(0);
    const before = (await api.ok("GET", "/v1/me")).quota.used;
    const plan = await api.ok("GET", `/v1/newsletters/${id}/send-plan`);
    expect(plan.problems).toEqual([]);
    const cohortId = nl.versions.find((v: any) => v.version).cohortId;
    await api.ok("POST", `/v1/newsletters/${id}/test`, { cohortId, to: "moi@example.com" });
    expect(net.sent.at(-1).subject).toMatch(/^\[Test\]/);
    // Without confirm: true, nothing goes out.
    expect((await api.call("POST", `/v1/newsletters/${id}/send`, { expectedCount: plan.recipientCount })).status).toBe(400);
    await api.ok("POST", `/v1/newsletters/${id}/send`, { confirm: true, expectedCount: plan.recipientCount });
    await waitForRunner(id);
    const after = (await api.ok("GET", "/v1/me")).quota.used;
    expect(after - before).toBe(plan.quota.consume);
    const res = await api.ok("GET", `/v1/newsletters/${id}/results`);
    expect(res.id).toBe(id);
  });

  it("quota: a key does not go beyond what the plan allows (same refusal as the interface)", async () => {
    const net = fakeNet();
    const c = await ready({ deps: { fetch: net.fn } });
    const acc = await useResend(c);
    const api = apiClient(world, await newKey(c));
    const id = await apiNewsletter(api);
    const plan = await api.ok("GET", `/v1/newsletters/${id}/send-plan`);
    world.db.$client
      .prepare("INSERT INTO version_usage (org_id, month, workspace_id, newsletter_id, cohort_id, created_at, free) VALUES (?, ?, ?, ?, ?, ?, 1)")
      .run(acc.organization.id, new Date().toISOString().slice(0, 7), acc.workspace.id, "nl_ancienne", "x", new Date().toISOString());
    const used = (await api.ok("GET", "/v1/me")).quota;
    for (let i = 0; used.remaining - i > plan.quota.consume - 1; i++)
      world.db.$client
        .prepare("INSERT INTO version_usage (org_id, month, workspace_id, newsletter_id, cohort_id, created_at, free) VALUES (?, ?, ?, ?, ?, ?, 1)")
        .run(acc.organization.id, new Date().toISOString().slice(0, 7), acc.workspace.id, `nl_rempli_${i}`, "x", new Date().toISOString());
    const r = await api.call("POST", `/v1/newsletters/${id}/send`, { confirm: true, expectedCount: plan.recipientCount });
    expect(r.status).toBe(409);
    expect(["quotaExceeded", "freeQuotaShared"]).toContain(r.json.error.code);
  });

  it("OpenAPI 3.1 served without a key, built from the routes", async () => {
    const c = await ready();
    const doc = await apiClient(world, null).ok("GET", "/v1/openapi.json");
    expect(doc.openapi).toBe("3.1.0");
    // Feature of the paid plans: in the public document as in the organization's one.
    expect(doc.paths["/v1/templates/{id}/send"]).toBeDefined();
    const own = await c.ok("GET", "/api/api-docs");
    expect(own.paths["/v1/templates/{id}/send"].post.parameters.find((p: any) => p.name === "Idempotency-Key").required).toBe(true);
    expect(doc.paths["/v1/contacts"].post.requestBody.content["application/json"].schema.properties.contacts).toBeDefined();
  });
});

describe("transactional email in versions (templates)", () => {
  it("writing the template uses versions once; sending it picks the version without AI and uses nothing", async () => {
    const net = fakeNet();
    const c = await ready({ deps: { fetch: net.fn } });
    await useResend(c);
    const api = apiClient(world, await newKey(c));
    const id = await apiNewsletter(api);
    const q0 = (await api.ok("GET", "/v1/me")).quota.used;
    // Marketing: unsubscribe applies (a transactional email ignores it, tests/security-templates.test.ts).
    const model = await api.ok("POST", "/v1/templates", {
      newsletterId: id,
      kind: "marketing",
      variables: [
        { name: "commande", type: "text" },
        { name: "total", type: "number" },
      ],
      name: "Bienvenue",
    });
    const q1 = (await api.ok("GET", "/v1/me")).quota.used;
    expect(q1 - q0).toBe(model.versions.length);
    // Choice for a person known in the audience: their version, with the reason.
    const person = (await api.ok("GET", "/v1/contacts?limit=1")).data[0];
    const choice = await api.ok("POST", `/v1/templates/${model.id}/choose`, { email: person.email });
    expect(model.versions.map((v: any) => v.cohortId)).toContain(choice.cohortId);
    // Send: Idempotency-Key required.
    expect((await api.call("POST", `/v1/templates/${model.id}/send`, { email: person.email })).json.error.code).toBe("idempotencyRequired");
    const aiCalls = (world.db.$client.prepare("SELECT COUNT(*) AS n FROM ai_usage").get() as { n: number }).n;
    const s1 = await api.ok(
      "POST",
      `/v1/templates/${model.id}/send`,
      { email: person.email, variables: { commande: "A-42" } },
      { "idempotency-key": "cmd-A-42" },
    );
    expect(s1.status).toBe("sent");
    expect(s1.version.cohortId).toBe(choice.cohortId);
    const again = await api.call(
      "POST",
      `/v1/templates/${model.id}/send`,
      { email: person.email, variables: { commande: "A-42" } },
      { "idempotency-key": "cmd-A-42" },
    );
    expect(again.json.id).toBe(s1.id);
    expect(net.sent.length).toBe(1);
    expect(net.sent[0].to).toEqual([person.email]);
    expect(net.sent[0].html).toContain("/api/u/");
    expect((world.db.$client.prepare("SELECT COUNT(*) AS n FROM ai_usage").get() as { n: number }).n).toBe(aiCalls);
    expect((await api.ok("GET", "/v1/me")).quota.used).toBe(q1);
    // An unsubscribed person receives nothing.
    await api.ok("POST", "/v1/unsubscribes", { email: person.email });
    const refused = await api.call("POST", `/v1/templates/${model.id}/send`, { email: person.email }, { "idempotency-key": "cmd-2" });
    expect(refused.status).toBe(409);
    expect(refused.json.error.code).toBe("excluded");
    expect(net.sent.length).toBe(1);
    const res = await api.ok("GET", `/v1/templates/${model.id}/results`);
    expect(res.totals.sent).toBe(1);
  });

  it("cancelling a scheduled send of the source newsletter does not give back the template versions", async () => {
    const net = fakeNet();
    const c = await ready({ deps: { fetch: net.fn } });
    const acc = await useResend(c);
    setOrgPlan(world.db, acc.organization.id, "v50");
    const api = apiClient(world, await newKey(c));
    const id = await apiNewsletter(api);
    const q0 = (await api.ok("GET", "/v1/me")).quota.used;
    const model = await api.ok("POST", "/v1/templates", { newsletterId: id, kind: "transactional" });
    const q1 = (await api.ok("GET", "/v1/me")).quota.used;
    expect(q1 - q0).toBe(model.versions.length);
    const plan = await api.ok("GET", `/v1/newsletters/${id}/send-plan`);
    expect(plan.quota.consume).toBeGreaterThan(0);
    const at = new Date(Date.now() + 3 * 86400_000).toISOString().slice(0, 10) + "T09:00";
    await api.ok("POST", `/v1/newsletters/${id}/schedule`, { confirm: true, expectedCount: plan.recipientCount, at });
    expect((await api.ok("GET", "/v1/me")).quota.used).toBe(q1 + plan.quota.consume);
    await api.ok("POST", `/v1/newsletters/${id}/cancel`);
    expect((await api.ok("GET", "/v1/me")).quota.used).toBe(q1);
  });

  it("traits given by the call: the group rule picks the version", async () => {
    const net = fakeNet();
    const c = await ready({ deps: { fetch: net.fn } });
    await useResend(c);
    const api = apiClient(world, await newKey(c));
    const id = await apiNewsletter(api);
    const model = await api.ok("POST", "/v1/templates", { newsletterId: id, kind: "transactional" });
    const fallback = await api.ok("POST", `/v1/templates/${model.id}/choose`, { traits: {} });
    expect(fallback.cohortId).toBeTruthy();
    expect(fallback.reason).toBeTruthy();
  });

  it("refuses a template without a direct sending software", async () => {
    const c = await ready();
    const api = apiClient(world, await newKey(c));
    const id = await apiNewsletter(api);
    const r = await api.call("POST", "/v1/templates", { newsletterId: id, kind: "transactional" });
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe("templateNotDirect");
  });

  it("paid plan: same path, the plan quota", async () => {
    const net = fakeNet();
    const c = await ready({ deps: { fetch: net.fn } });
    const acc = await useResend(c);
    setOrgPlan(world.db, acc.organization.id, PLANS.find((p) => !p.free)!.id);
    const api = apiClient(world, await newKey(c));
    const id = await apiNewsletter(api);
    const m = await api.ok("POST", "/v1/templates", { newsletterId: id, kind: "transactional" });
    expect(m.id).toMatch(/^mdl_/);
  });
});

describe("outgoing webhooks", () => {
  it("signed, delivered only once, retried after a failure, log available", async () => {
    const net = fakeNet();
    const c = await ready({ deps: { fetch: net.fn }, runtime: { allowPrivateHosts: ["hooks.example.test"] } });
    const api = apiClient(world, await newKey(c));
    const hook = await api.ok("POST", "/v1/webhooks", { url: "https://hooks.example.test/mailfit", events: ["contact.unsubscribed", "version.ready"] });
    expect(hook.secret).toMatch(/^whsec_/);
    expect(JSON.stringify(await api.ok("GET", "/v1/webhooks"))).not.toContain(hook.secret);
    await api.ok("POST", "/v1/unsubscribes", { email: "parti@example.com" });
    net.setHookStatus(500);
    await webhookTick(world.services);
    expect(net.hooks.length).toBe(1);
    let log = (await api.ok("GET", `/v1/webhooks/${hook.id}/deliveries`)).data;
    expect(log[0]).toMatchObject({ status: "pending", attempts: 1, lastStatus: 500, type: "contact.unsubscribed" });
    // Next poll: no duplicate; new attempt at the scheduled time.
    net.setHookStatus(200);
    await webhookTick(world.services);
    expect(net.hooks.length).toBe(1);
    world.db.$client.prepare("UPDATE api_deliveries SET next_at = ?").run(new Date(Date.now() - 1000).toISOString());
    await webhookTick(world.services);
    expect(net.hooks.length).toBe(2);
    log = (await api.ok("GET", `/v1/webhooks/${hook.id}/deliveries`)).data;
    expect(log[0]).toMatchObject({ status: "delivered", attempts: 2 });
    const h = net.hooks[1];
    expect(verifySignature(hook.secret, h.headers[API.webhooks.signatureHeader.toLowerCase()], h.body, Math.floor(Date.now() / 1000))).toBe(true);
    expect(verifySignature("whsec_autre", h.headers[API.webhooks.signatureHeader.toLowerCase()], h.body, Math.floor(Date.now() / 1000))).toBe(false);
    expect(JSON.parse(h.body)).toMatchObject({ type: "contact.unsubscribed", data: { email: "parti@example.com" } });
  });

  it("refuses a private or local address; refuses http", async () => {
    const c = await ready();
    const api = apiClient(world, await newKey(c));
    for (const url of ["https://127.0.0.1/x", "https://169.254.169.254/latest", "https://[::1]/x", "http://hooks.example.com/x", "https://10.0.0.5/x"]) {
      const r = await api.call("POST", "/v1/webhooks", { url, events: ["send.finished"] });
      expect(r.status, url).toBe(400);
      expect(r.json.error.code).toBe("webhookUrl");
    }
  });
});

describe("MCP server", () => {
  async function mcp(key: string, mode: "legacy" | "auto" = "legacy") {
    const client = new McpClient({ name: "test", version: "1.0.0" }, { versionNegotiation: { mode } });
    const transport = new StreamableHTTPClientTransport(new URL(`${world.services.runtime.publicUrl}${API.mcpPath}`), {
      fetch: injectFetch(world),
      requestInit: { headers: { authorization: `Bearer ${key}` } },
    });
    await client.connect(transport);
    return client;
  }

  it("lists tools according to the key permissions, with the cost in versions", async () => {
    const c = await ready();
    const all = await mcp(await newKey(c));
    const tools = (await all.listTools()).tools;
    expect(tools.map((t) => t.name)).toContain("mailfit_send");
    // Descriptions in English (for client AIs), each with its cost in versions.
    for (const t of tools) expect(t.description).toMatch(/Cost: /);
    await all.close();
    const ro = await mcp(await newKey(c, ["lecture"]));
    const names = (await ro.listTools()).tools.map((t) => t.name);
    expect(names).toContain("mailfit_count_contacts");
    expect(names).not.toContain("mailfit_send");
    expect(names).not.toContain("mailfit_create_newsletter");
    await ro.close();
  });

  for (const mode of ["legacy", "auto"] as const) {
    it(`tool call (${mode === "legacy" ? "client 2025" : "négociation 2026"})`, async () => {
      const c = await ready();
      const client = await mcp(await newKey(c), mode);
      const r: any = await client.callTool({ name: "mailfit_count_contacts", arguments: {} });
      expect(r.isError).toBeFalsy();
      expect(r.structuredContent.total).toBeGreaterThan(0);
      await client.close();
    });
  }

  it("refuses a real send without confirm: true (nothing goes out, the cost is returned)", async () => {
    const net = fakeNet();
    const c = await ready({ deps: { fetch: net.fn } });
    await useResend(c);
    const key = await newKey(c);
    const id = await apiNewsletter(apiClient(world, key));
    const client = await mcp(key);
    const plan: any = await client.callTool({ name: "mailfit_send_plan", arguments: { newsletterId: id } });
    const count = plan.structuredContent.recipientCount;
    const r: any = await client.callTool({ name: "mailfit_send", arguments: { newsletterId: id, expectedCount: count } });
    expect(r.structuredContent).toMatchObject({ sent: false, confirmRequired: true });
    expect(r.structuredContent.cost).toMatch(/personalization/);
    expect(net.sent.length).toBe(0);
    expect((await apiClient(world, key).ok("GET", `/v1/newsletters/${id}`)).status).toBe("draft");
    const ok: any = await client.callTool({ name: "mailfit_send", arguments: { newsletterId: id, expectedCount: count, confirm: true } });
    expect(ok.isError).toBeFalsy();
    await waitForRunner(id);
    expect(net.sent.length).toBe(count);
    await client.close();
  });

  it("no key: 401; unknown origin: 403", async () => {
    await ready();
    const noKey = await world.app.inject({ method: "POST", url: API.mcpPath, headers: { "content-type": "application/json" }, payload: "{}" });
    expect(noKey.statusCode).toBe(401);
    const c = world.client();
    await c.register("autre@example.com", { name: "Autre" });
    const key = await newKey(c, ["lecture"]);
    const bad = await world.app.inject({
      method: "POST",
      url: API.mcpPath,
      headers: { authorization: `Bearer ${key}`, origin: "https://attaque.example", "content-type": "application/json" },
      payload: "{}",
    });
    expect(bad.statusCode).toBe(403);
  });
});
