import { afterEach, beforeEach, expect, it } from "vitest";
import { Client as McpClient, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { DemoProvider } from "../server/ai/provider.js";
import { OPERATIONS } from "../server/api/operations.js";
import { API, FEATURES, type ApiScope, type FeatureId } from "../shared/config.js";
import { makeWorld, type World } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";
import { apiClient, injectFetch } from "./helpers/api.js";

// Closed reserved feature: the public API document (/v1/openapi.json, no key), the one in Settings > API and
// MCP, the GET /v1/me response and what the MCP server says (instructions, tools) name nothing reserved.
// Words checked: those of the "automation" feature (templates, events, workflows) and, for every feature in FEATURES,
// the names taken from the tables (labels and paths of its operations, public names of its permissions).
// Justified exception: outgoing webhooks (/v1/webhooks) legitimately talk about "events" (version.ready,
// send.finished...); their part is removed before searching for "event", never before "template" or "workflow".

// The feature is in the paid plans today (access "paid", public): the mechanism is tested with access "flag".

let world: World;
const access = FEATURES.automation.access;
beforeEach(() => void (FEATURES.automation.access = "flag"));
afterEach(async () => {
  FEATURES.automation.access = access;
  await world?.close();
});

const FORBIDDEN = [/template/i, /workflow/i, /\bipInvalid\b/, /\bipNotAllowed\b/];

// Reserved names taken from the tables for a feature: a future reserved feature is covered automatically.
function reservedNames(f: FeatureId): string[] {
  const ops = OPERATIONS.filter((op) => op.feature === f);
  const scopes = (Object.entries(API.featureScopes) as [ApiScope, FeatureId][]).filter(([, x]) => x === f).map(([sc]) => API.publicScopes[sc]);
  const tags = ops.map((op) => op.tag).filter((t) => !OPERATIONS.some((o) => !o.feature && o.tag === t));
  const paths = ops.map((op) => op.path).filter((p) => !OPERATIONS.some((o) => !o.feature && o.path === p));
  return [
    ...new Set([
      ...scopes.map((x) => `"${x}"`),
      ...tags.map((x) => `"${x}"`),
      ...paths.map((x) => `"${x.replace(/:(\w+)/g, "{$1}")}"`),
      ...ops.map((op) => op.id),
    ]),
  ];
}

function expectClean(label: string, value: unknown, withoutWebhooks: unknown = value) {
  const text = JSON.stringify(value);
  for (const re of FORBIDDEN) expect(text.match(new RegExp(`.{0,60}${re.source}.{0,60}`, re.flags))?.[0] ?? null, `${label} : ${re}`).toBeNull();
  expect(JSON.stringify(withoutWebhooks).match(/.{0,60}event.{0,60}/i)?.[0] ?? null, `${label} : event`).toBeNull();
  // Outside webhooks too: "events" there is the name of a webhook field, not the reserved permission.
  const rest = JSON.stringify(withoutWebhooks);
  for (const f of Object.keys(FEATURES) as FeatureId[]) for (const name of reservedNames(f)) expect(rest.includes(name), `${label} : ${name}`).toBe(false);
}

function withoutWebhooks(doc: { paths: Record<string, unknown>; tags: { name: string }[] }) {
  const paths = Object.fromEntries(Object.entries(doc.paths).filter(([p]) => !p.startsWith("/v1/webhooks")));
  return { ...doc, paths, tags: doc.tags.filter((t) => t.name !== "Webhooks") };
}

async function ready(feature: boolean) {
  world = await makeWorld({ ai: new DemoProvider(fixtures()), runtime: { featuresForce: feature ? ["automation"] : [] } });
  const c = world.client();
  await c.register("owner@example.com", { name: "Exemple SAS" });
  return c;
}

async function mcp(k: string) {
  const client = new McpClient({ name: "test", version: "1.0.0" }, { versionNegotiation: { mode: "legacy" } });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${world.services.runtime.publicUrl}${API.mcpPath}`), {
      fetch: injectFetch(world),
      requestInit: { headers: { authorization: `Bearer ${k}` } },
    }),
  );
  const out = {
    instructions: client.getInstructions() ?? "",
    tools: (await client.listTools()).tools,
    account: await client.callTool({ name: "mailfit_account", arguments: {} }),
  };
  await client.close();
  return out;
}

it("closed feature: public document, /v1/me and MCP without any trace of a reserved item", async () => {
  const c = await ready(false);
  // Key requested with all permissions and an invalid IP address restriction: the screen offers neither the reserved
  // permissions nor the restriction without the feature; the server ignores them (never ipInvalid).
  const created = await c.ok("POST", "/api/api-keys", { name: "Tout", scopes: [...Object.keys(API.publicScopes)], allowedIps: ["pas-une-ip"] });
  expect(created.allowedIps).toBeNull();
  const k = created.key as string;

  const pub = await apiClient(world, null).ok("GET", API.openapiPath);
  expectClean("document public", pub, withoutWebhooks(pub));
  const docs = await c.ok("GET", "/api/api-docs");
  expectClean("document de Réglages", docs, withoutWebhooks(docs));

  const me = await apiClient(world, k).ok("GET", "/v1/me");
  expect(me.key.scopes).toEqual(["read", "write", "send"]);
  expect(Object.keys(me.rateLimit)).not.toContain("templateSendsPerHour");
  expectClean("GET /v1/me", me);

  const m = await mcp(k);
  expectClean("instructions MCP", m.instructions);
  const tools = m.tools.filter((t) => !/webhook/i.test(t.name));
  expectClean("outils MCP", m.tools, tools);
  expect(m.account.isError ?? false).toBe(false);
  expectClean("outil mailfit_account", m.account);
});

it("open feature: everything stays named (permissions, template send rate limit, operations, MCP instructions)", async () => {
  const c = await ready(true);
  const k = (await c.ok("POST", "/api/api-keys", { name: "Tout", scopes: [...Object.keys(API.publicScopes)] })).key as string;
  const me = await apiClient(world, k).ok("GET", "/v1/me");
  expect(me.key.scopes).toEqual(["read", "write", "send", "templates", "events"]);
  expect(typeof me.rateLimit.templateSendsPerHour).toBe("number");
  const docs = await c.ok("GET", "/api/api-docs");
  expect(docs.paths["/v1/me"].get.responses["200"].content["application/json"].schema.properties.rateLimit.properties.templateSendsPerHour).toBeTruthy();
  expect(docs.paths["/v1/templates/{id}/send"].post.responses["429"].description).toContain("templateSendRate");
  expect(Object.keys(docs.paths)).toContain("/v1/events");
  // The public document, for its part, stays without the feature.
  expect(Object.keys((await apiClient(world, null).ok("GET", API.openapiPath)).paths)).not.toContain("/v1/events");
  const m = await mcp(k);
  expect(m.instructions).toContain("(newsletter or template)");
  expect(m.tools.map((t) => t.name)).toContain("mailfit_send_template");
});
