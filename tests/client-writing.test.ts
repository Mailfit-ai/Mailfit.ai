import { afterEach, describe, expect, it, vi } from "vitest";
import { Client as McpClient, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { DemoProvider, type AiProvider } from "../server/ai/provider.js";
import { encryptJson } from "../server/security/crypto.js";
import { waitForRunner } from "../server/sending/service.js";
import { badgeMarkers } from "../server/render/badge.js";
import { MCP_TEXT } from "../server/mcp/server.js";
import { API, EXAMPLE, HOLDOUT, UNLIMITED_PLAN, UNSUBSCRIBE } from "../shared/config.js";
import { makeWorld, type Client, type World } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";
import { apiClient, injectFetch } from "./helpers/api.js";
import { ENRICH_PROVIDER } from "./helpers/enrich-provider.js";

// "Votre IA" (Your AI): the client's assistant writes the versions itself through MCP or the API; Mailfit keeps the brand,
// the groups, the versions, the send and the results. Versions written by the client: outside the quota. Send
// safeguards: all of them, as for a version from our AI.

vi.setConfig({ testTimeout: 30_000 });

let world: World;
afterEach(async () => {
  vi.useRealTimers();
  await world?.close();
});

// Mailfit AI counted: the "vous écrivez" (you write) journey makes no call to it.
class CountingAi implements AiProvider {
  calls = 0;
  inner = new DemoProvider(fixtures());
  mode = this.inner.mode;
  generate<T>(req: any): Promise<T> {
    this.calls++;
    return this.inner.generate<T>(req);
  }
  chat(req: any) {
    this.calls++;
    return this.inner.chat(req);
  }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function fakeResend() {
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

async function ready(ai: AiProvider, opts: Parameters<typeof makeWorld>[0] = {}) {
  world = await makeWorld({ ai, ...opts, runtime: { featuresForce: ["automation"], ...opts.runtime } });
  const c = world.client();
  await c.register("owner@example.com", { name: "Exemple SAS" });
  await c.ok("POST", "/api/onboarding/example");
  await c.ok("POST", "/api/brand/proposal/accept");
  return c;
}

async function newKey(c: Client, scopes: string[] = ["lecture", "ecriture", "envoi"]) {
  return (await c.ok("POST", "/api/api-keys", { name: "Claude", scopes })).key as string;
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

async function mcp(key: string) {
  const client = new McpClient({ name: "claude-ai", version: "0.9.1" }, { versionNegotiation: { mode: "legacy" } });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${world.services.runtime.publicUrl}${API.mcpPath}`), {
      fetch: injectFetch(world),
      requestInit: { headers: { authorization: `Bearer ${key}` } },
    }),
  );
  return client;
}

const tool = async (client: McpClient, name: string, args: Record<string, unknown>) => {
  const r: any = await client.callTool({ name, arguments: args });
  if (r.isError) throw new Error(`${name} : ${r.content?.[0]?.text}`);
  return r.structuredContent;
};

// A clean version, written "by the client's assistant" (no figure, no new link).
const cleanVersion = (group: string) => ({
  subject: group ? "Du nouveau ce mois-ci" : "Du nouveau",
  preheader: "Ce qui change ce mois-ci",
  blocks: [
    { type: "heading", text: "Les modèles partagés arrivent" },
    { type: "paragraph", text: "Bonjour {{prenom|à vous}}, vos modèles se partagent maintenant avec **toute l'équipe**." },
    { type: "list", items: ["Un modèle pour tous", "Moins de copier-coller"] },
  ],
});

describe("Votre IA (Your AI): full journey through MCP, without the Mailfit AI", () => {
  it("free plan: context, draft, groups, versions, plan (cost 0, required notice), test, send, results", async () => {
    const ai = new CountingAi();
    const net = fakeResend();
    const c = await ready(ai, { deps: { fetch: net.fn } });
    await useResend(c);
    const key = await newKey(c);
    const client = await mcp(key);
    const before = ai.calls;

    const instructions = client.getInstructions() ?? "";
    expect(instructions).toContain("mailfit_write_version");
    expect(instructions).toMatch(/explicitly agreed/);
    expect(instructions.toLowerCase()).not.toMatch(/\bfree\b|unlimited/);

    const me = await tool(client, "mailfit_account", {});
    expect(me.quota.plan).toBe("free");
    const usedBefore = me.quota.used;

    const ctx = await tool(client, "mailfit_writing_context", {});
    expect(ctx.brand.name).toBeTruthy();
    expect(ctx.format.blocks.button).toMatch(/url/);
    expect(ctx.addedByMailfit).toMatchObject({ unsubscribeLink: true, productMention: true });
    expect(JSON.stringify(ctx)).not.toMatch(ENRICH_PROVIDER);

    const branches = await tool(client, "mailfit_propose_branches", { brief: "Les modèles partagés arrivent.", useAi: false });
    const axis = (branches.recommended ?? branches.candidates ?? [])[0]?.id ?? null;
    const draft = await tool(client, "mailfit_create_draft", {
      brief: "Les modèles partagés arrivent.",
      name: "Décembre (assistant)",
      ...(axis ? { axes: [axis] } : {}),
    });
    expect(draft.id).toMatch(/^nl_/);
    const groups = await tool(client, "mailfit_draft_groups", { newsletterId: draft.id });
    expect(groups.missing.length).toBeGreaterThan(0);
    for (const id of groups.missing) {
      const g = groups.groups.find((x: any) => x.cohortId === id);
      const w = await tool(client, "mailfit_write_version", { newsletterId: draft.id, cohortId: id, version: cleanVersion(g.name) });
      expect(w.version.author).toBe("client");
    }
    expect((await tool(client, "mailfit_draft_groups", { newsletterId: draft.id })).missing).toEqual([]);

    const plan = await tool(client, "mailfit_send_plan", { newsletterId: draft.id });
    expect(plan.problems).toEqual([]);
    expect(plan.quota.consume).toBe(0);
    const v = await tool(client, "mailfit_read_version", { newsletterId: draft.id, cohortId: groups.missing[0] });
    // Notice required by the free plan and unsubscribe link: in the rendered HTML.
    for (const m of badgeMarkers("fr", world.services.runtime.landingUrl)) expect(v.version.html).toContain(m);
    expect(v.version.html).toMatch(/unsubscribe|désinscri/i);

    await tool(client, "mailfit_send_test", { newsletterId: draft.id, cohortId: groups.missing[0], to: "moi@example.com" });
    // Without confirm: nothing goes out, zero cost.
    const dry = await tool(client, "mailfit_send", { newsletterId: draft.id, expectedCount: plan.recipientCount });
    expect(dry).toMatchObject({ sent: false, confirmRequired: true, cost: "Cost: none." });
    expect(net.sent.length).toBe(1);
    const first = await tool(client, "mailfit_send", { newsletterId: draft.id, expectedCount: plan.recipientCount, confirm: true });
    await waitForRunner(draft.id);
    expect(net.sent.length).toBe(plan.recipientCount + 1);
    // The assistant retries the call (lost response): the first response comes back, nothing goes out again.
    const again = await tool(client, "mailfit_send", { newsletterId: draft.id, expectedCount: plan.recipientCount, confirm: true });
    expect(again).toMatchObject({ ...first, replayed: true });
    // Even with another idempotency key: the newsletter is no longer a draft, refusal, nothing goes out again.
    const other: any = await client.callTool({
      name: "mailfit_send",
      arguments: { newsletterId: draft.id, expectedCount: plan.recipientCount, confirm: true, idempotencyKey: "autre-essai" },
    });
    expect(other.isError).toBe(true);
    await waitForRunner(draft.id);
    expect(net.sent.length).toBe(plan.recipientCount + 1);
    // Notice present in every email sent.
    for (const m of badgeMarkers("fr", world.services.runtime.landingUrl)) expect(net.sent.at(-1).html).toContain(m);
    const after = await tool(client, "mailfit_account", {});
    expect(after.quota.used).toBe(usedBefore);
    const results = await tool(client, "mailfit_results", { newsletterId: draft.id });
    expect(results).toBeTruthy();
    expect(ai.calls).toBe(before);
    await client.close();
  });
});

describe("Votre IA (Your AI): counting", () => {
  it("a client version does not count; edited by the Mailfit AI, it counts again; rewritten by the client, no longer", async () => {
    const ai = new CountingAi();
    // Edit by our AI: fixed response (the content matters little, only the author counts here).
    ai.generate = async <T>(req: any): Promise<T> => {
      ai.calls++;
      if (req.task === "retouch")
        return { subject: "Retouchée", preheader: "", blocks: [{ type: "paragraph", text: "Version plus courte.", title: "", url: "", items: [] }] } as T;
      return ai.inner.generate<T>(req);
    };
    const c = await ready(ai);
    const api = apiClient(world, await newKey(c));
    const d = await api.ok("POST", "/v1/newsletters/drafts", { brief: "Les modèles partagés arrivent." });
    const g = await api.ok("GET", `/v1/newsletters/${d.id}/groups`);
    for (const id of g.missing) await api.ok("PUT", `/v1/newsletters/${d.id}/versions/${id}`, cleanVersion("vous"));
    const plan = await api.ok("GET", `/v1/newsletters/${d.id}/send-plan`);
    expect(plan.quota.consume).toBe(0);
    expect((await api.ok("GET", `/v1/newsletters/${d.id}`)).personalizationCost.consume).toBe(0);
    // Our AI edits a version: its content is ours again, it counts.
    const first = g.missing.find((x: string) => x !== HOLDOUT.cohortId);
    const r = await api.ok("POST", `/v1/newsletters/${d.id}/versions/${first}/retouch`, { instruction: "Plus court" });
    expect(r.version.version.author).toBe("mailfit");
    expect((await api.ok("GET", `/v1/newsletters/${d.id}/send-plan`)).quota.consume).toBe(1);
    // Rewritten by the client: outside the quota again.
    await api.ok("PUT", `/v1/newsletters/${d.id}/versions/${first}`, cleanVersion("vous"));
    expect((await api.ok("GET", `/v1/newsletters/${d.id}/send-plan`)).quota.consume).toBe(0);
  });
});

describe("Votre IA (Your AI): send safeguards, all kept", () => {
  it("escaped HTML, http(s) button link only, size limits", async () => {
    const c = await ready(new DemoProvider(fixtures()));
    const api = apiClient(world, await newKey(c));
    const d = await api.ok("POST", "/v1/newsletters/drafts", { brief: "Annonce" });
    const id = (await api.ok("GET", `/v1/newsletters/${d.id}/groups`)).missing[0];
    const evil = {
      subject: "Salut <script>alert(1)</script>",
      blocks: [
        { type: "paragraph", text: '<img src=x onerror=alert(1)> </body><a href="javascript:alert(1)">x</a> [clic](javascript:alert(2))' },
        { type: "callout", title: "<b>gras</b>", text: "<!-- mention -->" },
      ],
    };
    await api.ok("PUT", `/v1/newsletters/${d.id}/versions/${id}`, evil);
    const v = (await api.ok("GET", `/v1/newsletters/${d.id}/versions?html=1`)).data.find((x: any) => x.cohortId === id).version;
    expect(v.html).not.toContain("<script>");
    expect(v.html).not.toContain("<img src=x");
    expect(v.html).not.toMatch(/href="javascript:/i);
    expect(v.html).not.toContain("<!-- mention -->");
    expect(v.html).toContain("&lt;script&gt;");
    // Button without an http(s) address: refused.
    const badButton = await api.call("PUT", `/v1/newsletters/${d.id}/versions/${id}`, {
      subject: "x",
      blocks: [{ type: "button", text: "Voir", url: "javascript:alert(1)" }],
    });
    expect(badButton.status).toBe(400);
    expect(badButton.json.error.code).toBe("invalidInput");
    // Limits: subject too long, too many blocks, body too long.
    const C = API.clientVersion;
    expect(
      (await api.call("PUT", `/v1/newsletters/${d.id}/versions/${id}`, { subject: "x".repeat(C.subjectChars + 1), blocks: [{ type: "paragraph", text: "a" }] }))
        .status,
    ).toBe(400);
    expect(
      (
        await api.call("PUT", `/v1/newsletters/${d.id}/versions/${id}`, {
          subject: "x",
          blocks: Array.from({ length: C.blocksMax + 1 }, () => ({ type: "divider" })),
        })
      ).status,
    ).toBe(400);
    const big = Array.from({ length: Math.ceil(C.bodyChars / C.blockChars) + 1 }, () => ({ type: "paragraph", text: "a".repeat(C.blockChars) }));
    expect((await api.call("PUT", `/v1/newsletters/${d.id}/versions/${id}`, { subject: "x", blocks: big })).status).toBe(400);
    expect((await api.call("PUT", `/v1/newsletters/${d.id}/versions/${id}`, { subject: " ", blocks: [{ type: "paragraph", text: "a" }] })).status).toBe(400);
    // One version per existing group, never more.
    const unknown = await api.call("PUT", `/v1/newsletters/${d.id}/versions/groupe-invente`, cleanVersion("x"));
    expect(unknown.status).toBe(404);
    expect(unknown.json.error.code).toBe("groupNotFound");
    // Long dashes removed as for our AI.
    await api.ok("PUT", `/v1/newsletters/${d.id}/versions/${id}`, { subject: "Un \u2014 deux", blocks: [{ type: "paragraph", text: "a \u2013 b" }] });
    const v2 = (await api.ok("GET", `/v1/newsletters/${d.id}/versions`)).data.find((x: any) => x.cohortId === id).version;
    expect(v2.subject).not.toMatch(/[\u2014\u2013]/);
  });

  it("figures and new link domains: blocking until validated", async () => {
    const c = await ready(new DemoProvider(fixtures()));
    const api = apiClient(world, await newKey(c));
    const d = await api.ok("POST", "/v1/newsletters/drafts", { brief: "Annonce" });
    const g = await api.ok("GET", `/v1/newsletters/${d.id}/groups`);
    for (const id of g.missing)
      await api.ok("PUT", `/v1/newsletters/${d.id}/versions/${id}`, {
        subject: "Offre",
        blocks: [
          { type: "paragraph", text: "Remise de 73 % jusqu'au 14 janvier." },
          { type: "button", text: "En profiter", url: "https://inconnu-du-client.example/offre" },
        ],
      });
    const w = (await api.ok("GET", `/v1/newsletters/${d.id}/groups`)).groups.find((x: any) => x.version);
    expect(w.version.blockingFigures.length).toBeGreaterThan(0);
    expect(w.version.blockingLinks).toContain("inconnu-du-client.example");
    const plan = await api.ok("GET", `/v1/newsletters/${d.id}/send-plan`);
    const blocks = plan.checks.filter((x: any) => x.level === "block").map((x: any) => x.id);
    expect(blocks).toEqual(expect.arrayContaining(["unvalidatedFigures", "unvalidatedLinks"]));
    expect(plan.ok).toBe(false);
    const s = await api.call("POST", `/v1/newsletters/${d.id}/send`, { confirm: true, expectedCount: plan.recipientCount });
    expect(s.status).toBeGreaterThanOrEqual(400);
    // Validated (the person confirmed): the block is lifted.
    for (const x of (await api.ok("GET", `/v1/newsletters/${d.id}/groups`)).groups.filter((y: any) => y.version))
      await api.ok("POST", `/v1/newsletters/${d.id}/versions/${x.cohortId}/validate`, { figures: x.version.blockingFigures, domains: x.version.blockingLinks });
    const after = await api.ok("GET", `/v1/newsletters/${d.id}/send-plan`);
    expect(after.checks.filter((x: any) => x.level === "block").map((x: any) => x.id)).not.toContain("unvalidatedFigures");
  });

  it("free plan: required notice, impossible to remove; unsubscribe link in every email", async () => {
    const net = fakeResend();
    const c = await ready(new DemoProvider(fixtures()), { deps: { fetch: net.fn } });
    await useResend(c);
    const r = await c.call("PATCH", "/api/sending", { badge: false });
    expect(r.status).toBeGreaterThanOrEqual(400);
    const api = apiClient(world, await newKey(c));
    const d = await api.ok("POST", "/v1/newsletters/drafts", { brief: "Annonce" });
    const g = await api.ok("GET", `/v1/newsletters/${d.id}/groups`);
    // The client tries to write a fake notice or to hide it: text escaped, the real one stays.
    for (const id of g.missing)
      await api.ok("PUT", `/v1/newsletters/${d.id}/versions/${id}`, {
        subject: "Annonce",
        blocks: [{ type: "paragraph", text: '<style>.badge{display:none}</style><div style="display:none">' }],
      });
    const plan = await api.ok("GET", `/v1/newsletters/${d.id}/send-plan`);
    expect(plan.badgeLocked).toBe(true);
    expect(plan.problems).toEqual([]);
    await api.ok("POST", `/v1/newsletters/${d.id}/send`, { confirm: true, expectedCount: plan.recipientCount });
    await waitForRunner(d.id);
    expect(net.sent.length).toBe(plan.recipientCount);
    for (const mail of net.sent) {
      for (const m of badgeMarkers("fr", world.services.runtime.landingUrl)) expect(mail.html).toContain(m);
      expect(mail.html).not.toContain("<style>.badge");
      expect(mail.html).toContain(`${UNSUBSCRIBE.path}/`);
    }
  });

  it("exclusions, required category, confirm and expectedCount", async () => {
    const net = fakeResend();
    const c = await ready(new DemoProvider(fixtures()), { deps: { fetch: net.fn } });
    await useResend(c);
    const cat = await c.ok("POST", "/api/categories", { name: "Nouveautés" });
    const api = apiClient(world, await newKey(c));
    const d = await api.ok("POST", "/v1/newsletters/drafts", { brief: "Annonce" });
    const g = await api.ok("GET", `/v1/newsletters/${d.id}/groups`);
    for (const id of g.missing) await api.ok("PUT", `/v1/newsletters/${d.id}/versions/${id}`, cleanVersion("vous"));
    // Category: blocking as long as it is missing.
    let plan = await api.ok("GET", `/v1/newsletters/${d.id}/send-plan`);
    expect(plan.checks.filter((x: any) => x.level === "block").map((x: any) => x.id)).toContain("noCategory");
    await api.ok("PUT", `/v1/newsletters/${d.id}/category`, { categoryId: cat.id });
    // A person unsubscribed through the API receives nothing.
    plan = await api.ok("GET", `/v1/newsletters/${d.id}/send-plan`);
    const victim = (await api.ok("GET", "/v1/contacts?limit=50")).data.find((x: any) => !x.excluded && x.status === "subscribed")?.email;
    expect(victim).toBeTruthy();
    await api.ok("POST", "/v1/unsubscribes", { email: victim });
    const plan2 = await api.ok("GET", `/v1/newsletters/${d.id}/send-plan`);
    expect(plan2.recipientCount).toBe(plan.recipientCount - 1);
    // confirm required, exact expectedCount.
    expect((await api.call("POST", `/v1/newsletters/${d.id}/send`, { expectedCount: plan2.recipientCount })).status).toBe(400);
    const wrong = await api.call("POST", `/v1/newsletters/${d.id}/send`, { confirm: true, expectedCount: plan2.recipientCount + 5 });
    expect(wrong.status).toBe(409);
    expect(net.sent.length).toBe(0);
    await api.ok("POST", `/v1/newsletters/${d.id}/send`, { confirm: true, expectedCount: plan2.recipientCount });
    await waitForRunner(d.id);
    expect(net.sent.length).toBe(plan2.recipientCount);
    expect(net.sent.map((m) => String(m.to)).join(",")).not.toContain(victim);
    // Sent: no more writing.
    const late = await api.call("PUT", `/v1/newsletters/${d.id}/versions/${g.missing[0]}`, cleanVersion("vous"));
    expect(late.status).toBeGreaterThanOrEqual(400);
  });
});

describe("rate limit per workspace", () => {
  it("50 per minute for all plans; shared between keys and between /v1 and /mcp; 429 with Retry-After; /v1/me returns it", async () => {
    // The plans of the hosted service; "unlimited" is the self edition (no plans), wider.
    for (const [id, r] of Object.entries(API.rateLimits)) if (id !== UNLIMITED_PLAN.id) expect(r.requestsPerMinute).toBe(50);
    vi.useFakeTimers({ toFake: ["Date"] });
    const c = await ready(new DemoProvider(fixtures()));
    const k1 = apiClient(world, await newKey(c, ["lecture"]));
    const k2Key = await newKey(c, ["lecture"]);
    const k2 = apiClient(world, k2Key);
    const max = API.rateLimits.free.requestsPerMinute;
    const me = await k1.ok("GET", "/v1/me");
    expect(me.rateLimit).toMatchObject({ appliesTo: "workspace", requestsPerMinute: max, remaining: max - 1 });
    const half = Math.floor(max / 2);
    for (let i = 1; i < half; i++) await k1.ok("GET", "/v1/me");
    // The other key of the same workspace sees the same counter.
    const r2 = await k2.call("GET", "/v1/me");
    expect(Number(r2.headers["ratelimit-remaining"])).toBe(max - half - 1);
    // The MCP counts too.
    const rpc = (id: number) =>
      world.app.inject({
        method: "POST",
        url: API.mcpPath,
        headers: { authorization: `Bearer ${k2Key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        payload: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list" }),
      });
    const m1 = await rpc(1);
    expect(Number(m1.headers["ratelimit-remaining"])).toBe(max - half - 2);
    let last: any;
    for (let i = half + 2; i < max; i++) last = await k1.call("GET", "/v1/me");
    expect(last.status).toBe(200);
    const over = await k2.call("GET", "/v1/me");
    expect(over.status).toBe(429);
    expect(Number(over.headers["retry-after"])).toBeGreaterThan(0);
    const overMcp = await rpc(2);
    expect(overMcp.statusCode).toBe(429);
    expect(Number(overMcp.headers["retry-after"])).toBeGreaterThan(0);
    // Another workspace is not affected (no global cap).
    const other = world.client();
    await other.register("autre@example.com", { name: "Autre" });
    expect((await apiClient(world, await newKey(other, ["lecture"])).call("GET", "/v1/me")).status).toBe(200);
    vi.setSystemTime(Date.now() + 61_000);
    expect((await k2.call("GET", "/v1/me")).status).toBe(200);
  });
});

describe("API in English and complete OpenAPI", () => {
  it("English paths, public read/write/send permissions, every operation documented", async () => {
    const c = await ready(new DemoProvider(fixtures()));
    const api = apiClient(world, await newKey(c, ["lecture"]));
    // The public document lists the operations of the paid plans too: the same paths as the organization's one.
    const pub = await api.ok("GET", "/v1/openapi.json");
    expect(pub.paths["/v1/templates"]).toBeDefined();
    const doc = await c.ok("GET", "/api/api-docs");
    expect(Object.keys(pub.paths)).toEqual(Object.keys(doc.paths));
    const FRENCH =
      /\/(moi|graphe|categorie|regenerer|retoucher|valider|branche|plan-envoi|envoyer|programmer|annuler|resultats|modeles|choisir|desinscriptions|livraisons|ecriture|lecture)(\/|$)/;
    for (const [path, ops] of Object.entries<any>(doc.paths)) {
      expect(path).not.toMatch(FRENCH);
      for (const op of Object.values<any>(ops)) {
        expect(op["x-mailfit-scope"]).toMatch(/^(read|write|send|templates|events)( or (read|write|send|templates|events))*$/);
        expect(op.summary.length).toBeGreaterThan(10);
        expect(op.description).toContain("Returns:");
        for (const p of op.parameters) expect(p.description, `${path} ${p.name}`).toBeTruthy();
        expect(op.responses["429"].headers["Retry-After"]).toBeDefined();
      }
    }
    expect(doc.info.description).not.toMatch(/\b\d+ requests\b/);
    // No internal name (constant, file, configuration variable) in a public text.
    const INTERNAL = /\b[A-Z][A-Z_]{2,}\.|\bAPI\.[a-z]|\.ts\b|server\/|shared\/|HOLDOUT|process\.env/;
    const texts = [
      doc.info.description,
      ...Object.values<any>(doc.paths).flatMap((ops) =>
        Object.values<any>(ops).flatMap((op) => [op.summary, op.description, ...op.parameters.map((p: any) => p.description)]),
      ),
    ];
    for (const t of texts) expect(t, t).not.toMatch(INTERNAL);
    // Responses described (fields), not a plain object.
    for (const ops of Object.values<any>(doc.paths))
      for (const op of Object.values<any>(ops)) {
        const ok = op.responses["200"] ?? op.responses["201"] ?? op.responses["202"];
        expect(Object.keys(ok.content["application/json"].schema.properties ?? {}).length, op.operationId).toBeGreaterThan(0);
      }
    // createTemplate: exactly one of newsletterId or brief.
    const tpl = doc.paths["/v1/templates"].post.requestBody.content["application/json"].schema;
    expect(tpl.anyOf ?? tpl.oneOf).toHaveLength(2);
    for (const p of [
      "/v1/me",
      "/v1/writing-context",
      "/v1/newsletters/drafts",
      "/v1/newsletters/{id}/groups",
      "/v1/newsletters/{id}/versions/{cohortId}",
      "/v1/newsletters/{id}/send-plan",
      "/v1/templates",
      "/v1/unsubscribes",
    ])
      expect(doc.paths[p], p).toBeDefined();
    // Old path: unknown.
    expect((await api.call("GET", "/v1/moi")).json.error.code).toBe("routeNotFound");
    const denied = await api.call("POST", "/v1/newsletters/drafts", { brief: "x" });
    expect(denied.status).toBe(403);
    expect(denied.json.error.details).toEqual({ scope: "write" });
    expect(denied.json.error.message).toContain("write");
  });

  it("MCP tools: new names, announced cost, no commercial promise", async () => {
    const c = await ready(new DemoProvider(fixtures()));
    const client = await mcp(await newKey(c));
    const tools = (await client.listTools()).tools;
    const names = tools.map((t) => t.name);
    for (const n of [
      "mailfit_writing_context",
      "mailfit_create_draft",
      "mailfit_draft_groups",
      "mailfit_write_version",
      "mailfit_create_template",
      "mailfit_send_template",
    ])
      expect(names).toContain(n);
    for (const n of ["mailfit_create_model", "mailfit_send_model"]) expect(names).not.toContain(n);
    for (const t of tools) {
      expect(t.description).toMatch(/Cost: /);
      expect(t.description).not.toMatch(/\b[A-Z][A-Z_]{2,}\.|\bAPI\.[a-z]|\.ts\b|HOLDOUT/);
      expect(t.description!.toLowerCase()).not.toMatch(/\bfree\b|unlimited/);
    }
    expect(MCP_TEXT.instructions.toLowerCase()).not.toMatch(/\bfree\b|unlimited/);
    await client.close();
  });
});
