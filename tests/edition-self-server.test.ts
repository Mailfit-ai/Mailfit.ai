import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { resolveProvider, NoAiProvider } from "../server/ai/provider.js";
import { readRuntime, setEdition } from "../server/env.js";
import { serveInterface } from "../server/http/interface.js";
import { API, SECURITY } from "../shared/config.js";
import { EDITION_TEXT } from "../shared/messages.js";
import { makeWorld, type World } from "./helpers/world.js";
import { apiClient } from "./helpers/api.js";

// Self edition installed on a server (NODE_ENV=production): any AI or none yet, the interface served by the same
// process, the journal for product emails, TRUST_PROXY required behind HTTPS. The hosted edition keeps its rules.

const PROD = { NODE_ENV: "production", PUBLIC_URL: "https://mailfit.example.test", TRUST_PROXY: "127.0.0.1" };
const NO_KEYS = { anthropicApiKey: "", openrouterApiKey: "", compatible: { baseUrl: "", apiKey: "", model: "" } };

let world: World;
afterEach(async () => world?.close());
afterAll(() => setEdition("cloud"));

describe("self edition in production", () => {
  beforeAll(() => setEdition("self"));

  it("accepts any AI set up by the variables, and starts without one", () => {
    const compatible = { baseUrl: "http://127.0.0.1:11434/v1", apiKey: "", model: "llama" };
    expect(resolveProvider({ ...NO_KEYS, compatible, aiMode: "openai-compatible", production: true, anyAi: true }).mode).toBe("openai-compatible");
    expect(resolveProvider({ ...NO_KEYS, compatible, aiMode: "", production: true, anyAi: true }).mode).toBe("openai-compatible");
    expect(resolveProvider({ ...NO_KEYS, openrouterApiKey: "sk-or-test", aiMode: "openrouter", production: true, anyAi: true }).mode).toBe("openrouter");
    expect(resolveProvider({ ...NO_KEYS, aiMode: "demo", production: true, anyAi: true }).mode).toBe("demo");
    // Nothing set up: no recorded answers presented as a real AI.
    expect(resolveProvider({ ...NO_KEYS, aiMode: "", production: true, anyAi: true }).mode).toBe("none");
    expect(() => resolveProvider({ ...NO_KEYS, aiMode: "claude-cli", production: true, anyAi: true })).toThrow(/claude-cli/);
  });

  it("without any AI: calls say so, the account says so, the rest works", async () => {
    world = await makeWorld({ ai: new NoAiProvider(), runtime: readRuntime({ ...PROD }) });
    const c = world.client();
    expect(
      (await c.call("POST", "/api/auth/sign-up/email", { email: "o@example.com", password: "mot-de-passe-solide", name: "O", organizationName: "O" })).status,
    ).toBe(200);
    expect((await c.ok("GET", "/api/account")).aiMissing).toBe(true);
    expect((await c.ok("GET", "/api/meta")).aiMode).toBe("none");
    const example = await c.call("POST", "/api/onboarding/example");
    expect([200, 503], JSON.stringify(example.json)).toContain(example.status);
    const nl = await c.ok("POST", "/api/newsletters", { name: "Test" });
    const r = await c.call("POST", `/api/newsletters/${nl.id}/messages`, { text: "Bonjour" });
    // The thread shows why nothing was written.
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.json.at(-1).actions)).toContain(EDITION_TEXT.aiNone);
  });

  it("product emails go to the journal by default; TRUST_PROXY is required behind HTTPS; HOST is read", () => {
    expect(readRuntime({ ...PROD }).mail.driver).toBe("journal");
    expect(() => readRuntime({ ...PROD, TRUST_PROXY: "" })).toThrow(/TRUST_PROXY missing/);
    expect(readRuntime({ ...PROD }).host).toBe("127.0.0.1");
    expect(readRuntime({ ...PROD, HOST: "0.0.0.0" }).host).toBe("0.0.0.0");
  });
});

describe("hosted edition in production: unchanged", () => {
  beforeAll(() => setEdition("cloud"));

  it("an Anthropic or OpenRouter key is still required; no journal; no TRUST_PROXY check", () => {
    const compatible = { baseUrl: "http://127.0.0.1:11434/v1", apiKey: "", model: "llama" };
    expect(() => resolveProvider({ ...NO_KEYS, compatible, aiMode: "openai-compatible", production: true, anyAi: false })).toThrow(/ANTHROPIC_API_KEY/);
    expect(() => readRuntime({ ...PROD })).toThrow(/MAIL_DRIVER/);
    expect(readRuntime({ ...PROD, TRUST_PROXY: "", MAIL_DRIVER: "off" }).trustProxy).toBe(false);
  });
});

describe("the built interface served by the process", () => {
  let dist: string;
  beforeAll(() => {
    dist = fs.mkdtempSync(path.join(os.tmpdir(), "dist-"));
    fs.mkdirSync(path.join(dist, "assets"));
    fs.writeFileSync(path.join(dist, "index.html"), "<!doctype html><title>app</title>");
    fs.writeFileSync(path.join(dist, "assets", "app-1a2b.js"), "console.log(1)");
    fs.writeFileSync(path.join(dist, "..", "secret-next-to-dist.txt"), "no");
  });
  afterAll(() => fs.rmSync(dist, { recursive: true, force: true }));

  it("files, index.html for the app's addresses, the API untouched, nothing outside dist/", async () => {
    world = await makeWorld({ interfaceDir: dist, runtime: { https: true } });
    const c = world.client();
    for (const url of ["/", "/connexion", "/app/newsletters/nl_1?x=1"]) {
      const r = await c.call("GET", url);
      expect(r.status, url).toBe(200);
      expect(String(r.json)).toContain("<title>app</title>");
      expect(r.headers["content-security-policy"]).toBe(SECURITY.interfaceCsp);
      expect(r.headers["cache-control"]).toBe("no-cache");
    }
    const js = await c.call("GET", "/assets/app-1a2b.js");
    expect(js.headers["content-type"]).toMatch(/javascript/);
    expect(js.headers["cache-control"]).toMatch(/immutable/);
    expect((await c.call("GET", "/assets/old-9z.js")).status).toBe(404);
    expect((await c.call("GET", "/api/nothing-here")).status).toBe(404);
    expect((await c.call("GET", "/v1/me")).status).toBe(401);
    expect((await c.call("GET", "/api/health")).json).toEqual({ ok: true });
    for (const url of ["/../secret-next-to-dist.txt", "/%2e%2e/secret-next-to-dist.txt", "/assets/../../secret-next-to-dist.txt"])
      expect(String((await c.call("GET", url)).json), url).not.toBe("no");
  });

  it("no dist/: nothing registered", () => {
    expect(serveInterface(Fastify(), path.join(dist, "absent"), true)).toBe(false);
  });
});

describe("workflows and transactional emails in the public API", () => {
  const paths = async () => Object.keys((await apiClient(world, null).call("GET", API.openapiPath)).json.paths);
  const refused = async (key: string | null) => {
    const out: number[] = [];
    for (const [m, u] of [
      ["GET", "/v1/templates"],
      ["POST", "/v1/templates/mdl_x/send"],
      ["POST", "/v1/events"],
    ] as const)
      out.push((await apiClient(world, key).call(m, u, m === "POST" ? {} : undefined)).status);
    return out;
  };

  it("self edition (open to all): listed in /v1/openapi.json, 401 without a valid key", async () => {
    setEdition("self");
    world = await makeWorld({ runtime: { featuresOpen: ["automation"] } });
    const p = await paths();
    expect(p.some((x) => x.startsWith("/v1/templates"))).toBe(true);
    expect(p).toContain("/v1/events");
    expect(await refused(null)).toEqual([401, 401, 401]);
    expect(await refused("mf_live_wrong")).toEqual([401, 401, 401]);
  });

  it("hosted edition (paid plans): the same document, 401 without a valid key", async () => {
    setEdition("cloud");
    world = await makeWorld({ runtime: { featuresOpen: ["automation"] } });
    const p = await paths();
    expect(p.some((x) => x.startsWith("/v1/templates"))).toBe(true);
    expect(p).toContain("/v1/events");
    expect(await refused(null)).toEqual([401, 401, 401]);
  });
});

describe("API rates", () => {
  it("self edition: the wide rates of its table, changed by API_REQUESTS_PER_MINUTE and API_TEMPLATE_SENDS_PER_HOUR", async () => {
    setEdition("self");
    expect(readRuntime({}).apiRate).toEqual({ requestsPerMinute: undefined, modelSendsPerHour: undefined });
    expect(() => readRuntime({ API_REQUESTS_PER_MINUTE: "-3" })).toThrow(/API_REQUESTS_PER_MINUTE/);
    world = await makeWorld({ runtime: { featuresOpen: ["automation"], apiRate: { requestsPerMinute: 3 } } });
    const c = world.client();
    await c.ok("POST", "/api/auth/sign-up/email", { email: "owner@example.com", password: "mot-de-passe-solide", name: "Owner", organizationName: "Atelier" });
    const key = (await c.ok("POST", "/api/api-keys", { name: "k", scopes: ["lecture"] })).key as string;
    const api = apiClient(world, key);
    const me = await api.ok("GET", "/v1/me");
    expect(me.rateLimit).toMatchObject({ requestsPerMinute: 3, templateSendsPerHour: API.rateLimits.unlimited.modelSendsPerHour });
    await api.ok("GET", "/v1/me");
    await api.ok("GET", "/v1/me");
    expect((await api.call("GET", "/v1/me")).status).toBe(429);
  });

  it("hosted edition: the rates of the plans, whatever the variables", async () => {
    setEdition("cloud");
    world = await makeWorld({ runtime: { apiRate: { requestsPerMinute: 3 } } });
    const c = world.client();
    await c.register("owner@example.com", { name: "Atelier" });
    const key = (await c.ok("POST", "/api/api-keys", { name: "k", scopes: ["lecture"] })).key as string;
    expect((await apiClient(world, key).ok("GET", "/v1/me")).rateLimit.requestsPerMinute).toBe(API.rateLimits.free.requestsPerMinute);
  });
});
