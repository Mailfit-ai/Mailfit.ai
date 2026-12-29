import { afterEach, describe, expect, it } from "vitest";
import { DemoProvider } from "../server/ai/provider.js";
import { encryptJson } from "../server/security/crypto.js";
import { API, EXAMPLE } from "../shared/config.js";
import { makeWorld, type Client, type World } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";
import { apiClient } from "./helpers/api.js";

// Access and send security: public API /v1 and MCP server. Each test asserts the safe behavior.

let world: World;
afterEach(async () => world?.close());

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// Simulated Resend. timeoutOnce: the first send REACHES the provider (the email goes out), then the response is lost
// (timeout on the Mailfit side).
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
  return c;
}

async function newKey(c: Client) {
  return (await c.ok("POST", "/api/api-keys", { name: "Intégration", scopes: ["lecture", "ecriture", "envoi"] })).key as string;
}

async function model(api: ReturnType<typeof apiClient>) {
  const nl = await api.ok("POST", "/v1/newsletters", { name: "Décembre", brief: "On annonce les modèles partagés et l'export." });
  await api.ok("POST", `/v1/newsletters/${nl.id}/messages`, { text: "Oui, inclus dans l'offre Équipe. 30 est juste." });
  await api.ok("POST", `/v1/newsletters/${nl.id}/versions/actifs/validate`, { figures: ["30"] });
  return api.ok("POST", "/v1/templates", {
    newsletterId: nl.id,
    kind: "transactional",
    variables: [
      { name: "commande", type: "text" },
      { name: "total", type: "number" },
    ],
    name: "Bienvenue",
  });
}

describe("API: template send and Idempotency-Key", () => {
  it('after a timeout at the provider, the same Idempotency-Key does not resend the email ("uncertain" answer replayed, stable provider key)', async () => {
    const net = fakeNet({ timeoutOnce: true });
    // Idempotency keys passed to the provider, recorded on each send.
    const providerKeys: string[] = [];
    const fetchFn = (async (input: any, init: RequestInit = {}) => {
      if (String(input).endsWith("/emails") && init.method === "POST") providerKeys.push(String(new Headers(init.headers).get("idempotency-key")));
      return net.fn(input, init);
    }) as typeof fetch;
    const c = await ready({ deps: { fetch: fetchFn } });
    const api = apiClient(world, await newKey(c));
    const m = await model(api);
    const person = (await api.ok("GET", "/v1/contacts?limit=1")).data[0];
    const body = { email: person.email, variables: { commande: "A-42" } };
    // 1st call: the email went out at the provider, but the response is lost: uncertain outcome, reported as such.
    const first = await api.call("POST", `/v1/templates/${m.id}/send`, body, { "idempotency-key": "cmd-A-42" });
    expect(first.status).toBe(502);
    expect(first.json.error.code).toBe("sendUncertain");
    expect(net.sent.length).toBe(1);
    // The client repeats the call with the SAME key: the response is replayed, no second email.
    const retry = await api.call("POST", `/v1/templates/${m.id}/send`, body, { "idempotency-key": "cmd-A-42" });
    expect(retry.status).toBe(502);
    expect(retry.json.error.code).toBe("sendUncertain");
    expect(retry.headers["idempotent-replayed"]).toBe("true");
    expect(net.sent.length).toBe(1);
    // The key passed to the provider derives from the API one: stable for the same request, different for another.
    // Same content under another key, right after: a wanted duplicate must be asked for explicitly (allowDuplicate).
    await api.ok("POST", `/v1/templates/${m.id}/send`, { ...body, allowDuplicate: true }, { "idempotency-key": "cmd-A-43" });
    expect(net.sent.length).toBe(2);
    expect(providerKeys[0]).not.toContain("cmd-A-42");
    expect(providerKeys[1]).not.toBe(providerKeys[0]);
    // The send is marked "uncertain" in the template results, never "failed" (which would invite a resend).
    const sends = world.db.$client.prepare("SELECT status FROM api_model_sends ORDER BY created_at").all() as { status: string }[];
    expect(sends.map((x) => x.status)).toEqual(["uncertain", "sent"]);
  });
});

describe("MCP: rate limits specific to the tools", () => {
  async function rawPost(key: string, payload: string) {
    const res = await world.app.inject({
      method: "POST",
      url: API.mcpPath,
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      payload,
    });
    return { status: res.statusCode, body: res.body };
  }
  const call = (name: string, args: unknown, id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
  async function rawTool(key: string, name: string, args: unknown, escaped: boolean, id: number) {
    const payload = JSON.stringify(call(name, args, id));
    // "tools\/call": the same JSON once parsed, but body.includes('"tools/call"') did not see it.
    return rawPost(key, escaped ? payload.replace('"tools/call"', '"tools\\/call"') : payload);
  }

  it('escaped "tools\\/call" or JSON-RPC batch: the hourly cap on template sends applies', async () => {
    const net = fakeNet();
    const c = await ready({ deps: { fetch: net.fn } });
    const key = await newKey(c);
    const api = apiClient(world, key);
    const m = await model(api);
    const person = (await api.ok("GET", "/v1/contacts?limit=1")).data[0];
    const limits = (API as any).rateLimits.free;
    const saved = limits.modelSendsPerHour;
    limits.modelSendsPerHour = 2;
    try {
      const args = { templateId: m.id, email: person.email, confirm: true };
      // Control: written normally, the 3rd call of the hour is refused (429).
      const normal = [];
      for (let i = 0; i < 3; i++) normal.push(await rawTool(key, "mailfit_send_template", args, false, i + 1));
      expect(normal.map((r) => r.status)).toEqual([200, 200, 429]);
      const before = net.sent.length;
      // Same call, escaped method: refused too.
      for (let i = 0; i < 5; i++) expect((await rawTool(key, "mailfit_send_template", args, true, 10 + i)).status).toBe(429);
      expect(net.sent.length - before).toBe(0);
      // JSON-RPC batch with a fresh key (cap of 2): three calls at once are refused, no email goes out.
      const key2 = await newKey(c);
      const batch = await rawPost(
        key2,
        JSON.stringify([call("mailfit_send_template", args, 30), call("mailfit_send_template", args, 31), call("mailfit_send_template", args, 32)]),
      );
      expect(batch.status).toBe(429);
      expect(net.sent.length - before).toBe(0);
    } finally {
      limits.modelSendsPerHour = saved;
    }
  });
});

describe("API keys: permission to send", () => {
  it("a new key may send only if that permission is explicitly checked; without it, the agent cannot send", async () => {
    const net = fakeNet();
    const c = await ready({ deps: { fetch: net.fn } });
    // No permission chosen: refused (the server never grants permissions by default).
    expect((await c.call("POST", "/api/api-keys", { name: "Sans droit" })).status).toBe(400);
    // Read and write: no send.
    const k = await c.ok("POST", "/api/api-keys", { name: "Agent", scopes: ["lecture", "ecriture"] });
    expect(k.scopes).toEqual(["lecture", "ecriture"]);
    const api = apiClient(world, k.key);
    const person = (await api.ok("GET", "/v1/contacts?limit=1")).data[0];
    const full = apiClient(world, await newKey(c));
    const m = await model(full);
    const r = await api.call("POST", `/v1/templates/${m.id}/send`, { email: person.email });
    expect(r.status).toBe(403);
    expect(net.sent.length).toBe(0);
  });
});
