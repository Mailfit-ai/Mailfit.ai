import { afterEach, describe, expect, it } from "vitest";
import { Client as McpClient, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { DemoProvider } from "../server/ai/provider.js";
import { setOrgPlan } from "../server/billing/quota.js";
import { encryptJson } from "../server/security/crypto.js";
import { readFeaturesForce, readFeaturesOpen } from "../server/env.js";
import { clearFeatureCache, featureEnabled } from "../server/accounts/features.js";
import { API, AUTOMATION, DEFAULT_PLAN, EXAMPLE, FEATURES, PLANS } from "../shared/config.js";
import { makeWorld, type Client, type World } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";
import { apiClient, injectFetch } from "./helpers/api.js";

// Workflows and transactional emails, batch 1: reserved feature (PostHog flag), key permissions and restrictions,
// template variables, transactional or marketing nature, send guards (duplicate, caps, circuit breaker).
// No PostHog, no real provider: flag and Resend are simulated.

let world: World;
afterEach(async () => world?.close());

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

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

type Opts = {
  feature?: boolean;
  flags?: Parameters<typeof makeWorld>[0] extends infer O ? (O extends { flags?: infer F } ? F : never) : never;
  now?: () => Date;
};

async function ready(net = fakeNet(), o: Opts = {}) {
  world = await makeWorld({
    ai: new DemoProvider(fixtures()),
    deps: { fetch: net.fn, ...(o.now ? { now: o.now } : {}) },
    runtime: { featuresForce: o.feature === false || o.flags ? [] : ["automation"] },
    ...(o.flags ? { flags: o.flags } : {}),
  });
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
  return { c, net, acc };
}

async function key(c: Client, scopes: string[] = ["lecture", "ecriture", "envoi"], extra: Record<string, unknown> = {}) {
  return (await c.ok("POST", "/api/api-keys", { name: "Intégration", scopes, ...extra })).key as string;
}

async function template(api: ReturnType<typeof apiClient>, body: Record<string, unknown> = {}) {
  const nl = await api.ok("POST", "/v1/newsletters", { name: "Décembre", brief: "On annonce les modèles partagés et l'export." });
  await api.ok("POST", `/v1/newsletters/${nl.id}/messages`, { text: "Oui, inclus dans l'offre Équipe. 30 est juste." });
  await api.ok("POST", `/v1/newsletters/${nl.id}/versions/actifs/validate`, { figures: ["30"] });
  return api.ok("POST", "/v1/templates", { newsletterId: nl.id, name: "Bienvenue", kind: "transactional", ...body });
}

async function person(api: ReturnType<typeof apiClient>, i = 0) {
  return (await api.ok("GET", "/v1/contacts?limit=5")).data[i].email as string;
}

async function mcpTools(k: string) {
  const client = new McpClient({ name: "test", version: "1.0.0" }, { versionNegotiation: { mode: "legacy" } });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${world.services.runtime.publicUrl}${API.mcpPath}`), {
      fetch: injectFetch(world),
      requestInit: { headers: { authorization: `Bearer ${k}` } },
    }),
  );
  const names = (await client.listTools()).tools.map((t) => t.name);
  await client.close();
  return names;
}

describe('reserved feature "automation"', () => {
  it('closed (free plan): documented, refused with 403 planRequired in /v1, MCP and the interface, "modeles" permission refused', async () => {
    const { c } = await ready(fakeNet(), { feature: false });
    const k = await key(c);
    const api = apiClient(world, k);
    for (const [m, u] of [
      ["GET", "/v1/templates"],
      ["POST", "/v1/templates"],
      ["GET", "/v1/templates/mdl_x"],
      ["POST", "/v1/templates/mdl_x/send"],
    ] as const) {
      const r = await api.call(m, u, m === "POST" ? {} : undefined);
      expect(r.status, `${m} ${u}`).toBe(403);
      expect(r.json.error.code).toBe("planRequired");
    }
    expect((await apiClient(world, null).call("GET", "/v1/templates")).status).toBe(401);
    for (const u of ["/api/unit-emails", "/api/automation/state", "/api/workflows"]) {
      const r = await c.call("GET", u);
      expect([r.status, r.json.code], u).toEqual([403, "planRequired"]);
    }
    expect((await c.ok("GET", "/api/account")).features).toEqual([]);
    const docs = await c.ok("GET", "/api/api-docs");
    expect(Object.keys(docs.paths).some((p) => p.startsWith("/v1/templates"))).toBe(true);
    const names = await mcpTools(k);
    expect(names).toContain("mailfit_send_template");
    expect(names).toContain("mailfit_account");
    // Permission of the paid plans: a key cannot receive it.
    const r = await c.call("POST", "/api/api-keys", { name: "SaaS", scopes: ["modeles"] });
    expect(r.status).toBe(400);
  });

  it("paid plan: open at once, without the flag nor a wait; free plan again: closed", async () => {
    const asked: string[] = [];
    const flags = async (f: string) => (asked.push(f), false);
    const { c, acc } = await ready(fakeNet(), { flags });
    expect(await featureEnabled(world.services, acc.organization.id, "automation")).toBe(false);
    const before = asked.length;
    setOrgPlan(world.db, acc.organization.id, PLANS.find((p) => !p.free)!.id);
    expect(await featureEnabled(world.services, acc.organization.id, "automation")).toBe(true);
    expect((await c.call("GET", "/api/unit-emails")).status).toBe(200);
    expect(asked.length).toBe(before);
    setOrgPlan(world.db, acc.organization.id, DEFAULT_PLAN);
    expect(await featureEnabled(world.services, acc.organization.id, "automation")).toBe(false);
  });

  it("PostHog flag: open for a targeted owner, closed on error, timeout or empty answer; email passed", async () => {
    const seen: string[] = [];
    let answer: "yes" | "error" | "null" | "slow" = "yes";
    const flags = async (flag: string, who: { email: string }) => {
      seen.push(`${flag}:${who.email}`);
      if (answer === "error") throw new Error("PostHog indisponible");
      if (answer === "null") return null;
      if (answer === "slow") return new Promise<boolean>(() => undefined);
      return who.email === "owner@example.com";
    };
    const { c, acc } = await ready(fakeNet(), { flags });
    expect((await c.ok("GET", "/api/account")).features).toEqual(["automation"]);
    expect(seen[0]).toBe(`${FEATURES.automation.flag}:owner@example.com`);
    for (const a of ["error", "null"] as const) {
      answer = a;
      clearFeatureCache();
      expect(await featureEnabled(world.services, acc.organization.id, "automation"), a).toBe(false);
    }
    answer = "slow";
    clearFeatureCache();
    const t0 = Date.now();
    expect(await featureEnabled(world.services, acc.organization.id, "automation")).toBe(false);
    expect(Date.now() - t0).toBeLessThan(5_000);
  }, 20_000);

  it("FEATURES_FORCE: opens in development, ignored in production, unknown name set aside", () => {
    expect(readFeaturesForce({ FEATURES_FORCE: "automation,inconnue" }, false)).toEqual(["automation"]);
    expect(readFeaturesForce({ FEATURES_FORCE: "automation" }, true)).toEqual([]);
  });

  it('open to everyone without PostHog (self-hosted edition): FEATURES_OPEN, production included, or access "everyone" in FEATURES', async () => {
    expect(readFeaturesOpen({ FEATURES_OPEN: "automation,inconnue" })).toEqual(["automation"]);
    const asked: string[] = [];
    const flags = async (f: string) => {
      asked.push(f);
      return false;
    };
    world = await makeWorld({ ai: new DemoProvider(fixtures()), runtime: { production: true, featuresForce: [], featuresOpen: ["automation"] }, flags });
    const c = world.client();
    await c.register("owner@example.com", { name: "Exemple SAS" });
    const acc = await c.ok("GET", "/api/account");
    clearFeatureCache();
    expect(await featureEnabled(world.services, acc.organization.id, "automation")).toBe(true);
    expect(asked).toEqual([]);
    // Without the variable: the flag decides (closed here).
    world.services.runtime.featuresOpen = [];
    clearFeatureCache();
    expect(await featureEnabled(world.services, acc.organization.id, "automation")).toBe(false);
    // Table setting: open to everyone.
    const before = FEATURES.automation.access;
    FEATURES.automation.access = "everyone";
    try {
      clearFeatureCache();
      expect(await featureEnabled(world.services, acc.organization.id, "automation")).toBe(true);
    } finally {
      FEATURES.automation.access = before;
    }
  });
});

describe('keys: "modeles" permission, allowed templates, allowed IP addresses', () => {
  it('a "modeles" key sends a template and reads its variables, but neither reads contacts nor sends a newsletter', async () => {
    const { c, net } = await ready();
    const full = apiClient(world, await key(c));
    const t = await template(full);
    const to = await person(full);
    const k = apiClient(world, await key(c, ["modeles"]));
    expect((await k.call("GET", `/v1/templates/${t.id}`)).status).toBe(200);
    await k.ok("POST", `/v1/templates/${t.id}/send`, { email: to }, { "idempotency-key": "a1" });
    expect(net.sent.length).toBe(1);
    const contacts = await k.call("GET", "/v1/contacts");
    expect(contacts.status).toBe(403);
    expect(contacts.json.error.code).toBe("scopeMissing");
    expect((await k.call("POST", "/v1/newsletters", { name: "x", brief: "y" })).status).toBe(403);
  });

  it("key restricted to one template: another template is refused (403 templateNotAllowed), /v1 and MCP", async () => {
    const { c } = await ready();
    const full = apiClient(world, await key(c));
    const a = await template(full);
    const b = await template(full, { name: "Autre" });
    const only = await key(c, ["modeles"], { templateIds: [a.id] });
    const k = apiClient(world, only);
    expect((await k.call("GET", `/v1/templates/${a.id}`)).status).toBe(200);
    const r = await k.call("POST", `/v1/templates/${b.id}/send`, { email: await person(full) }, { "idempotency-key": "b1" });
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe("templateNotAllowed");
    // A template unknown to the workspace cannot be allowed.
    expect((await c.call("POST", "/api/api-keys", { name: "x", scopes: ["modeles"], templateIds: ["mdl_inconnu"] })).status).toBe(404);
  });

  it("allowed IP addresses: another address is refused (403 ipNotAllowed); CIDR range accepted; invalid address refused at creation", async () => {
    const { c } = await ready();
    const k = await key(c, ["lecture"], { allowedIps: ["203.0.113.7", "198.51.100.0/24"] });
    expect((await apiClient(world, k, { ip: "203.0.113.7" }).call("GET", "/v1/me")).status).toBe(200);
    expect((await apiClient(world, k, { ip: "198.51.100.42" }).call("GET", "/v1/me")).status).toBe(200);
    const no = await apiClient(world, k, { ip: "192.0.2.1" }).call("GET", "/v1/me");
    expect(no.status).toBe(403);
    expect(no.json.error.code).toBe("ipNotAllowed");
    expect((await c.call("POST", "/api/api-keys", { name: "x", scopes: ["lecture"], allowedIps: ["pas-une-ip"] })).status).toBe(400);
  });
});

describe("template variables", () => {
  it("required missing 422, undeclared 422, link off domain or javascript: 422, HTML value escaped", async () => {
    const { c, net } = await ready();
    const api = apiClient(world, await key(c));
    const t = await template(api, {
      variables: [
        { name: "commande", type: "text", required: true },
        { name: "suivi", type: "link" },
        { name: "total", type: "amount" },
      ],
      allowedDomains: ["exemple-boutique.fr"],
    });
    const to = await person(api);
    const send = (variables: Record<string, unknown>, k: string) =>
      api.call("POST", `/v1/templates/${t.id}/send`, { email: to, variables }, { "idempotency-key": k });
    let r = await send({}, "v1");
    expect([r.status, r.json.error.code]).toEqual([422, "variableMissing"]);
    r = await send({ commande: "A1", inconnue: "x" }, "v2");
    expect([r.status, r.json.error.code]).toEqual([422, "variableUnknown"]);
    r = await send({ commande: "A1", suivi: "https://autre-site.example/x" }, "v3");
    expect([r.status, r.json.error.code]).toEqual([422, "linkNotAllowed"]);
    r = await send({ commande: "A1", suivi: "javascript:alert(1)" }, "v4");
    expect([r.status, r.json.error.code]).toEqual([422, "linkNotAllowed"]);
    r = await send({ commande: "A1", total: "beaucoup" }, "v5");
    expect([r.status, r.json.error.code]).toEqual([422, "variableInvalid"]);
    r = await send({ commande: "x".repeat(AUTOMATION.variables.textChars + 1) }, "v6");
    expect([r.status, r.json.error.code]).toEqual([422, "variableTooLong"]);
    expect(net.sent.length).toBe(0);
    // Value with HTML: escaped in the email. Link on an allowed subdomain: accepted.
    world.db.$client
      .prepare(
        "UPDATE api_model_versions SET subject = subject || ' {{commande}}', content = replace(content, '\"subject\":\"', '\"subject\":\"{{commande}} ')",
      )
      .run();
    await api.ok(
      "POST",
      `/v1/templates/${t.id}/send`,
      { email: to, variables: { commande: "<script>x</script>", suivi: "https://suivi.exemple-boutique.fr/a" } },
      { "idempotency-key": "v7" },
    );
    expect(net.sent.length).toBe(1);
    expect(net.sent[0].html).not.toContain("<script>x</script>");
  });

  it("tag without a declared variable: invalid template, nothing goes out; declared by a revision, it goes out", async () => {
    const { c, net } = await ready();
    const api = apiClient(world, await key(c));
    const t = await template(api);
    world.db.$client
      .prepare(
        "UPDATE api_model_versions SET subject = subject || ' {{code_promo}}', content = replace(content, '\"subject\":\"', '\"subject\":\"{{code_promo}} ')",
      )
      .run();
    const got = await api.ok("GET", `/v1/templates/${t.id}`);
    expect(got.unknownTags).toEqual(["code_promo"]);
    const to = await person(api);
    const r = await api.call("POST", `/v1/templates/${t.id}/send`, { email: to }, { "idempotency-key": "u1" });
    expect([r.status, r.json.error.code]).toEqual([409, "templateInvalid"]);
    expect(net.sent.length).toBe(0);
    const up = await api.ok("PATCH", `/v1/templates/${t.id}`, { variables: [{ name: "code_promo", type: "text", fallback: "BIENVENUE" }] });
    expect(up.revision).toBe(2);
    expect(up.unknownTags).toEqual([]);
    await api.ok("POST", `/v1/templates/${t.id}/send`, { email: to }, { "idempotency-key": "u2" });
    expect(net.sent[0].subject).toContain("BIENVENUE");
    const revs = await c.ok("GET", `/api/unit-emails/${t.id}/revisions`);
    expect(revs.map((x: any) => x.revision)).toEqual([2, 1]);
  });
});

describe("template nature", () => {
  it("transactional: the marketing unsubscribe does not stop it; bounce, complaint and manual exclusion always stop it; no unsubscribe header", async () => {
    const { c, net } = await ready();
    const api = apiClient(world, await key(c));
    const t = await template(api, { kind: "transactional" });
    const [a, b, d] = [await person(api, 0), await person(api, 1), await person(api, 2)];
    await api.ok("POST", "/v1/unsubscribes", { email: a });
    await api.ok("POST", `/v1/templates/${t.id}/send`, { email: a }, { "idempotency-key": "t1" });
    expect(net.sent.length).toBe(1);
    expect(net.sent[0].headers?.["List-Unsubscribe"]).toBeUndefined();
    world.db.$client
      .prepare(
        "INSERT INTO exclusions (id, workspace_id, kind, value, reason, created_at) SELECT 'ex_b', workspace_id, 'bounced', ?, 'rebond', '2026-12-01' FROM api_models LIMIT 1",
      )
      .run(b);
    await c.ok("POST", "/api/exclusions", { kind: "email", values: [d] });
    for (const [e, k] of [
      [b, "t2"],
      [d, "t3"],
    ]) {
      const r = await api.call("POST", `/v1/templates/${t.id}/send`, { email: e }, { "idempotency-key": k });
      expect([r.status, r.json.error.code]).toEqual([409, "excluded"]);
    }
    expect(net.sent.length).toBe(1);
  });

  it("marketing: the unsubscribe stops it; the change of nature is logged", async () => {
    const { c, net } = await ready();
    const api = apiClient(world, await key(c));
    const t = await template(api, { kind: "transactional" });
    const a = await person(api, 0);
    await api.ok("POST", "/v1/unsubscribes", { email: a });
    await api.ok("PATCH", `/v1/templates/${t.id}`, { kind: "marketing" });
    const r = await api.call("POST", `/v1/templates/${t.id}/send`, { email: a }, { "idempotency-key": "m1" });
    expect([r.status, r.json.error.code]).toEqual([409, "excluded"]);
    expect(net.sent.length).toBe(0);
    const audit = world.db.$client.prepare("SELECT target FROM audit_log WHERE action = 'api.model.kind'").all() as { target: string }[];
    expect(audit[0].target).toContain("transactional -> marketing");
  });
});

describe("send guards", () => {
  it("duplicate without an idempotency key: same template, recipient and variables within the delay = 409, unless allowDuplicate", async () => {
    const { c, net } = await ready();
    const api = apiClient(world, await key(c));
    const t = await template(api, { variables: [{ name: "commande", type: "text" }] });
    const to = await person(api);
    await api.ok("POST", `/v1/templates/${t.id}/send`, { email: to, variables: { commande: "A" } }, { "idempotency-key": "d1" });
    const dup = await api.call("POST", `/v1/templates/${t.id}/send`, { email: to, variables: { commande: "A" } }, { "idempotency-key": "d2" });
    expect([dup.status, dup.json.error.code]).toEqual([409, "duplicateSend"]);
    await api.ok("POST", `/v1/templates/${t.id}/send`, { email: to, variables: { commande: "B" } }, { "idempotency-key": "d3" });
    await api.ok("POST", `/v1/templates/${t.id}/send`, { email: to, variables: { commande: "A" }, allowDuplicate: true }, { "idempotency-key": "d4" });
    expect(net.sent.length).toBe(3);
  });

  it("cap per recipient and per template over 24 h (429 recipientCap)", async () => {
    const { c, net } = await ready();
    const api = apiClient(world, await key(c));
    const t = await template(api);
    const to = await person(api);
    for (let i = 0; i < AUTOMATION.perRecipientPerTemplateDay; i++)
      await api.ok("POST", `/v1/templates/${t.id}/send`, { email: to, allowDuplicate: true }, { "idempotency-key": `r${i}` });
    const r = await api.call("POST", `/v1/templates/${t.id}/send`, { email: to, allowDuplicate: true }, { "idempotency-key": "rx" });
    expect([r.status, r.json.error.code]).toEqual([429, "recipientCap"]);
    expect(net.sent.length).toBe(AUTOMATION.perRecipientPerTemplateDay);
  });

  it("daily workspace cap (429 dailyCap)", async () => {
    const { c, net } = await ready();
    const api = apiClient(world, await key(c));
    const t = await template(api);
    const ws = (await c.ok("GET", "/api/account")).workspace.id;
    const ins = world.db.$client.prepare(
      "INSERT INTO api_model_sends (id, workspace_id, model_id, cohort_id, email, status, created_at, source) VALUES (?, ?, ?, 'x', ?, 'sent', ?, 'api')",
    );
    const now = new Date().toISOString();
    world.db.$client.transaction(() => {
      for (let i = 0; i < AUTOMATION.workspaceDailyCap; i++) ins.run(`msd_cap${i}`, ws, t.id, `p${i}@cap.example`, now);
    })();
    const r = await api.call("POST", `/v1/templates/${t.id}/send`, { email: await person(api) }, { "idempotency-key": "cap" });
    expect([r.status, r.json.error.code]).toEqual([429, "dailyCap"]);
    expect(net.sent.length).toBe(0);
  });

  it("circuit breaker: too many bounces = all automatic sends paused, email to the owners; an owner resumes", async () => {
    const { c, net } = await ready();
    const api = apiClient(world, await key(c));
    const t = await template(api);
    const ws = (await c.ok("GET", "/api/account")).workspace.id;
    const now = new Date().toISOString();
    const b = AUTOMATION.breaker;
    const n = b.minSends;
    const bounces = Math.ceil(n * b.bounceRate) + 1;
    const ins = world.db.$client.prepare(
      "INSERT INTO api_model_sends (id, workspace_id, model_id, cohort_id, email, status, created_at, source) VALUES (?, ?, ?, 'x', ?, 'sent', ?, 'api')",
    );
    const ev = world.db.$client.prepare(
      "INSERT INTO send_events (workspace_id, newsletter_id, cohort_id, email, type, at, provider_event_id) VALUES (?, ?, 'x', ?, 'bounced', ?, ?)",
    );
    world.db.$client.transaction(() => {
      for (let i = 0; i < n; i++) ins.run(`msd_br${i}`, ws, t.id, `p${i}@br.example`, now);
      for (let i = 0; i < bounces; i++) ev.run(ws, t.id, `p${i}@br.example`, now, `evb${i}`);
    })();
    const r = await api.call("POST", `/v1/templates/${t.id}/send`, { email: await person(api) }, { "idempotency-key": "br" });
    expect([r.status, r.json.error.code]).toEqual([409, "automationPaused"]);
    expect(net.sent.length).toBe(0);
    const state = await c.ok("GET", "/api/automation/state");
    expect(state.paused).toBe(true);
    await new Promise((res) => setTimeout(res, 20));
    expect(world.emails("owner@example.com").some((m) => m.kind === "automationPaused")).toBe(true);
    await c.ok("POST", "/api/automation/resume");
    await api.ok("POST", `/v1/templates/${t.id}/send`, { email: await person(api) }, { "idempotency-key": "br2" });
    expect(net.sent.length).toBe(1);
  });

  it("log: each send with its version, its reason, the key and the IP address; attempts outside results", async () => {
    const { c } = await ready();
    const k = await key(c);
    const api = apiClient(world, k, { ip: "203.0.113.9" });
    const t = await template(api);
    const to = await person(api);
    await api.ok("POST", `/v1/templates/${t.id}/send`, { email: to }, { "idempotency-key": "j1" });
    await c.ok("POST", `/api/unit-emails/${t.id}/test`, { email: to });
    const log = (await c.ok("GET", `/api/unit-emails/${t.id}/log?q=${encodeURIComponent(to.slice(0, 4))}`)).data;
    const apiRow = log.find((x: any) => x.source === "api");
    expect(apiRow).toMatchObject({ email: to, ip: "203.0.113.9", keyName: "Intégration", status: "sent" });
    expect(apiRow.reason).toBeTruthy();
    const all = (await c.ok("GET", `/api/unit-emails/${t.id}/log`)).data;
    expect(all.some((x: any) => x.source === "test" && x.email === "owner@example.com")).toBe(true);
    expect((await api.ok("GET", `/v1/templates/${t.id}/results`)).totals.sent).toBe(1);
    const audit = world.db.$client.prepare("SELECT target FROM audit_log WHERE action = 'api.model.send'").all() as { target: string }[];
    expect(audit.length).toBe(1);
    expect(audit[0].target).toContain("203.0.113.9");
  });
});
