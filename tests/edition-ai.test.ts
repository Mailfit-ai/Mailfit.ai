import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { readRuntime, setEdition } from "../server/env.js";
import { OpenAiCompatibleProvider, AiServiceError } from "../server/ai/openai-compatible.js";
import { SettingsAiProvider } from "../server/ai/settings.js";
import { DemoProvider } from "../server/ai/provider.js";
import { AiTaskError, run } from "../server/ai/tasks.js";
import { makeWorld, type World } from "./helpers/world.js";
import { AI } from "../shared/config.js";

// The user's own AI (local edition): any OpenAI-compatible service, simulated here. No network call.

beforeAll(() => setEdition("self"));

let world: World | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
});

const BASE = "http://127.0.0.1:9/v1";
const KEY = "sk-test-cle-secrete-0123456789";
const reply = (content: string, extra: Record<string, unknown> = {}) =>
  new Response(JSON.stringify({ model: "modele-local", choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }], ...extra }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
const error = (status: number, message: string) =>
  new Response(JSON.stringify({ error: { message } }), { status, headers: { "content-type": "application/json" } });

// A fake service: answers taken in order; every request is kept.
function fakeService(...answers: (Response | (() => Response) | Error)[]) {
  const requests: { url: string; headers: Record<string, string>; body: any }[] = [];
  const fn = (async (url: any, init: RequestInit = {}) => {
    requests.push({ url: String(url), headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
    const a = answers.length > 1 ? answers.shift()! : answers[0];
    if (a instanceof Error) throw a;
    return typeof a === "function" ? a() : a.clone();
  }) as typeof fetch;
  return { fn, requests };
}

const provider = (fn: typeof fetch, model = "modele-local") => new OpenAiCompatibleProvider({ baseUrl: BASE, apiKey: KEY, model }, fn, async () => {});
const Schema = z.object({ subject: z.string(), body: z.string() });
const req = { task: "write-version" as const, system: "Tu écris.", user: "Écris.", schema: Schema };
const noLog = () => {};

describe("OpenAI-compatible service", () => {
  it("good answer: JSON schema requested, key in header, answer validated", async () => {
    const s = fakeService(reply(JSON.stringify({ subject: "Bonjour", body: "Texte" })));
    expect(await provider(s.fn).generate(req)).toEqual({ subject: "Bonjour", body: "Texte" });
    expect(s.requests[0].url).toBe(`${BASE}/chat/completions`);
    expect(s.requests[0].headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(s.requests[0].body.response_format.type).toBe("json_schema");
  });

  it("structured output refused: JSON mode, then instruction in the message", async () => {
    const s = fakeService(
      error(400, "response_format json_schema is not supported"),
      error(400, "response_format json_object is not supported"),
      reply(`Voici : ${JSON.stringify({ subject: "A", body: "B" })}`),
    );
    expect(await provider(s.fn).generate(req)).toEqual({ subject: "A", body: "B" });
    expect(s.requests.map((r) => r.body.response_format?.type ?? "prompt")).toEqual(["json_schema", "json_object", "prompt"]);
  });

  it("unusable answer: one retry, then a message that names the model", async () => {
    const s = fakeService(reply("pas du JSON"), reply(JSON.stringify({ subject: "seul" })));
    const p = provider(s.fn, "petit-modele");
    const e = await run(p, req, noLog).catch((x) => x);
    expect(e).toBeInstanceOf(AiTaskError);
    expect(e.message).toContain("petit-modele");
    expect(s.requests.length).toBe(2);
  });

  it("editor thread: empty answer retried once, then a message that names the model", async () => {
    const chatReq = {
      system: "Tu aides.",
      messages: [{ role: "user" as const, text: "Bonjour" }],
      tools: [],
      execute: async () => ({ ok: true as const, result: "" }),
    };
    const ok = fakeService(reply(""), reply("Voici."));
    expect((await provider(ok.fn).chat(chatReq)).reply).toBe("Voici.");
    expect(ok.requests.length).toBe(2);
    const ko = fakeService(reply(""));
    const e = await provider(ko.fn, "petit-modele")
      .chat(chatReq)
      .catch((x) => x);
    expect(e.message).toContain("petit-modele");
    expect(ko.requests.length).toBe(2);
  });

  it("editor thread: a reply that is only JSON is never shown; an envelope gives its reply", async () => {
    const chatReq = {
      system: "Tu aides.",
      messages: [{ role: "user" as const, text: "Bonjour" }],
      tools: [],
      execute: async () => ({ ok: true as const, result: "" }),
    };
    const env = fakeService(reply('{"reply":"Voici la version.","actions":[]}'));
    expect((await provider(env.fn).chat(chatReq)).reply).toBe("Voici la version.");
    const raw = fakeService(reply('{"hello": "world"}'));
    const e = await provider(raw.fn, "petit-modele")
      .chat(chatReq)
      .catch((x) => x);
    expect(e.message).toContain("petit-modele");
    expect(e.message).not.toContain("hello");
  });

  it("refused key, unknown model, unreachable address: says what is wrong, never the key", async () => {
    const refused = await provider(fakeService(error(401, "Invalid API key")).fn)
      .ping()
      .catch((x) => x);
    expect(refused).toBeInstanceOf(AiServiceError);
    expect(refused.kind).toBe("keyRefused");
    const unknown = await provider(fakeService(error(404, "The model `gpt-9` does not exist")).fn, "gpt-9")
      .ping()
      .catch((x) => x);
    expect(unknown.kind).toBe("modelUnknown");
    expect(unknown.message).toContain("gpt-9");
    const down = await provider(fakeService(new TypeError("fetch failed")).fn)
      .ping()
      .catch((x) => x);
    expect(down.kind).toBe("unreachable");
    expect(down.message).toContain("127.0.0.1:9");
    for (const e of [refused, unknown, down]) expect(e.message).not.toContain(KEY);
    // No retry of the job: the same cause would give the same refusal.
    const s = fakeService(error(401, "Invalid API key"));
    await expect(run(provider(s.fn), req, noLog)).rejects.toBeInstanceOf(AiTaskError);
    expect(s.requests.length).toBe(1);
  });
});

describe("Settings > AI", () => {
  async function owner(net: ReturnType<typeof fakeService>) {
    world = await makeWorld({ runtime: readRuntime({}), deps: { fetch: net.fn } });
    world.services.ai = new SettingsAiProvider(world.db, world.services.masterKey, new DemoProvider(), net.fn);
    const c = world.client();
    await c.ok("POST", "/api/auth/sign-up/email", { email: "owner@example.com", password: "mot-de-passe-solide", name: "Owner", organizationName: "Atelier" });
    return c;
  }

  it('saved encrypted, never sent back; "Tester" (Test) makes a real small call; the chosen provider is used at once', async () => {
    const net = fakeService(reply("OK"));
    const c = await owner(net);
    const form = { kind: "openai-compatible", baseUrl: `${BASE}/chat/completions`, model: "modele-local", apiKey: KEY };
    expect(await c.ok("POST", "/api/instance/ai/test", form)).toEqual({ ok: true, model: "modele-local" });
    expect(net.requests[0].body.max_tokens).toBeLessThanOrEqual(16);
    const saved = await c.ok("PUT", "/api/instance/ai", form);
    expect(saved.ai.saved).toMatchObject({ kind: "openai-compatible", baseUrl: BASE, model: "modele-local", hasKey: true });
    expect(saved.ai.active).toEqual({ mode: "openai-compatible", model: "modele-local" });
    const row = world!.db.$client.prepare("SELECT value, secret FROM instance_settings WHERE key = 'ai'").get() as { value: string; secret: string };
    expect(row.value + row.secret).not.toContain(KEY);
    expect(JSON.stringify(await c.ok("GET", "/api/instance"))).not.toContain(KEY);
    expect(JSON.stringify(await c.ok("GET", "/api/meta"))).not.toContain(KEY);
    // Empty field: the kept key is still used.
    await c.ok("PUT", "/api/instance/ai", { ...form, apiKey: "" });
    await c.ok("POST", "/api/instance/ai/test", { ...form, apiKey: "" });
    expect(net.requests.at(-1)!.headers.Authorization).toBe(`Bearer ${KEY}`);
    // Back to the environment's mode.
    expect((await c.ok("DELETE", "/api/instance/ai")).ai.active.mode).toBe("demo");
  });

  it("OpenRouter: the key and the model, the address filled in, its privacy preferences on every request", async () => {
    const net = fakeService(reply("OK"));
    const c = await owner(net);
    expect((await c.call("PUT", "/api/instance/ai", { kind: "openrouter", model: "mistralai/mistral-large" })).json.code).toBe("aiKeyRequired");
    const form = { kind: "openrouter", model: "mistralai/mistral-large", apiKey: KEY, baseUrl: "https://ignored.example/v1" };
    expect(await c.ok("POST", "/api/instance/ai/test", form)).toEqual({ ok: true, model: "modele-local" });
    const sent = net.requests.at(-1)!;
    expect(sent.url).toBe(`${AI.openrouter.baseUrl}/chat/completions`);
    expect(sent.body).toMatchObject({ model: "mistralai/mistral-large", provider: { data_collection: "deny", zdr: true } });
    expect(sent.headers.Authorization).toBe(`Bearer ${KEY}`);
    const saved = await c.ok("PUT", "/api/instance/ai", form);
    expect(saved.ai.saved).toMatchObject({ kind: "openrouter", baseUrl: AI.openrouter.baseUrl, model: "mistralai/mistral-large", hasKey: true });
    expect(saved.ai.active).toEqual({ mode: "openrouter", model: "mistralai/mistral-large" });
    // Model left empty: the product's model.
    expect((await c.ok("PUT", "/api/instance/ai", { kind: "openrouter", apiKey: "" })).ai.saved.model).toBe(AI.openrouter.models.default);
  });

  it("the test says clearly: refused key, unreachable address, invalid address", async () => {
    const net = fakeService(error(401, "bad key"));
    const c = await owner(net);
    const form = { kind: "openai-compatible", baseUrl: BASE, model: "m", apiKey: KEY };
    expect(await c.ok("POST", "/api/instance/ai/test", form)).toMatchObject({ ok: false, kind: "keyRefused" });
    expect((await c.call("POST", "/api/instance/ai/test", { ...form, baseUrl: "ftp://x" })).json.code).toBe("aiBadAddress");
    expect((await c.call("PUT", "/api/instance/ai", { ...form, model: "" })).json.code).toBe("aiModelRequired");
    expect((await c.call("PUT", "/api/instance/ai", { kind: "anthropic" })).json.code).toBe("aiKeyRequired");
  });
});
