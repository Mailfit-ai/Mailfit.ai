import { afterEach, describe, expect, it } from "vitest";
import { DemoProvider } from "../server/ai/provider.js";
import { encryptJson } from "../server/security/crypto.js";
import { systemContext } from "../server/accounts/service.js";
import { automationIdle, tickAutomation } from "../server/automation/engine.js";
import { createEnrichRuntime, readEnrichEnv } from "../server/enrich/service.js";
import { simulatedLead } from "../server/enrich/provider.js";
import { drainQuick } from "../server/enrich/quick.js";
import { orgMonthlyRows, usageOf } from "../server/enrich/store.js";
import { AUTOMATION, EXAMPLE, PLANS } from "../shared/config.js";
import { orgPlan, setOrgPlan } from "../server/billing/quota.js";
import { makeWorld, type Client, type World } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";
import { apiClient } from "./helpers/api.js";

// Workflow safeguards (marketing consent, restricted keys, link addresses,
// Stripe polling, chain depth, IP address behind the proxy). Injected clock, simulated Resend: no
// real email.

let world: World;
afterEach(async () => {
  await automationIdle();
  await world?.close();
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let clock = Date.parse("2026-12-23T10:00:00Z");
const now = () => new Date(clock);
const MIN = 60_000;

// Simulated Resend; failNext: the next sends answer 429 (clean refusal, nothing was sent).
function fakeNet() {
  const state = { sent: [] as any[], failNext: 0 };
  const fn = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.host !== "api.resend.com") return json({}, 404);
    if (url.pathname === "/domains") return json({ data: [{ name: EXAMPLE.domain, status: "verified" }] });
    if (url.pathname === "/contacts") return json({ data: [], has_more: false });
    if (url.pathname === "/emails" && init.method === "POST") {
      if (state.failNext > 0) {
        state.failNext--;
        return json({ name: "rate_limit_exceeded", message: "Too many requests" }, 429);
      }
      state.sent.push(JSON.parse(String(init.body)));
      return json({ id: `re_${state.sent.length}` });
    }
    return json({}, 404);
  }) as typeof fetch;
  return { fn, state };
}

let net: ReturnType<typeof fakeNet>;

async function org(email: string, name: string) {
  const c = world.client();
  await c.register(email, { name });
  await c.ok("POST", "/api/onboarding/example");
  await c.ok("POST", "/api/brand/proposal/accept");
  const acc = await c.ok("GET", "/api/account");
  setOrgPlan(world.db, acc.organization.id, [...PLANS].filter((p) => !p.free).sort((a, b) => b.personalizationsPerMonth - a.personalizationsPerMonth)[0].id);
  world.db.$client
    .prepare("UPDATE connections SET provider = 'resend', config_enc = ? WHERE workspace_id = ? AND kind = 'platform'")
    .run(encryptJson({ apiKey: "re_test" }, world.services.masterKey), acc.workspace.id);
  const source = (await c.ok("GET", "/api/connections?kind=source"))[0];
  await c.ok("PUT", "/api/subscribers/rule", { connectionId: source.id });
  const api = apiClient(world, (await c.ok("POST", "/api/api-keys", { name: "Produit", scopes: ["lecture", "ecriture", "envoi", "modeles"] })).key);
  return { c, acc, api };
}

async function ready(opts: { flags?: any; runtime?: Record<string, unknown> } = {}) {
  clock = Date.parse("2026-12-23T10:00:00Z");
  net = fakeNet();
  world = await makeWorld({
    ai: new DemoProvider(fixtures()),
    deps: { fetch: net.fn, now },
    runtime: { featuresForce: opts.flags ? [] : ["automation"], ...(opts.runtime ?? {}) },
    ...(opts.flags ? { flags: opts.flags } : {}),
  });
}

async function template(api: ReturnType<typeof apiClient>, name: string, kind: "transactional" | "marketing" = "transactional") {
  const n = await api.ok("POST", "/v1/newsletters", { name, brief: "On annonce les modèles partagés et l'export." });
  await api.ok("POST", `/v1/newsletters/${n.id}/messages`, { text: "Oui, inclus dans l'offre Équipe. 30 est juste." });
  await api.ok("POST", `/v1/newsletters/${n.id}/versions/actifs/validate`, { figures: ["30"] });
  return (await api.ok("POST", "/v1/templates", { newsletterId: n.id, name, kind })).id as string;
}

const settle = async () => {
  await automationIdle();
  await tickAutomation(world.services, { force: true });
  await automationIdle();
};
const sentTo = (to: string) => net.state.sent.filter((m) => m.to === to || (Array.isArray(m.to) && m.to.includes(to)));
const runOf = (email: string) => world.db.$client.prepare("SELECT * FROM workflow_runs WHERE email = ? ORDER BY entered_at DESC").get(email) as any;
const send = (id: string, templateId: string, next: string | null) => ({ id, type: "send", templateId, next });
const exit = { id: "fin", type: "exit" };

async function workflow(c: Client, settings: any, graph: any) {
  const w = await c.ok("POST", "/api/workflows", { name: "Relecture", settings, graph });
  const sim = await c.ok("POST", `/api/workflows/${w.id}/simulate`, { email: "sim@atelier.example" });
  expect(sim.ok, JSON.stringify(sim.timeline)).toBe(true);
  await c.ok("POST", `/api/workflows/${w.id}/activate`);
  return w.id as string;
}

describe("IP address behind the proxy (production setting: TRUST_PROXY=127.0.0.1)", () => {
  it("an X-Forwarded-For forged by the client does not change the address read for the IP restriction", async () => {
    await ready({ runtime: { trustProxy: ["127.0.0.1"] } });
    const { c } = await org("owner@example.com", "Exemple SAS");
    const k = (await c.ok("POST", "/api/api-keys", { name: "IP", scopes: ["lecture"], allowedIps: ["203.0.113.7"] })).key;
    const call = (remoteAddress: string, xff?: string) =>
      world.app
        .inject({ method: "GET", url: "/v1/me", remoteAddress, headers: { authorization: `Bearer ${k}`, ...(xff ? { "x-forwarded-for": xff } : {}) } })
        .then((r) => r.statusCode);
    // Through the proxy, for the right client: allowed.
    expect(await call("127.0.0.1", "203.0.113.7")).toBe(200);
    // Through the proxy, client from another address: refused.
    expect(await call("127.0.0.1", "203.0.113.9")).toBe(403);
    // The client forges the allowed address first, the proxy adds the real one: the real one is read, refused.
    expect(await call("127.0.0.1", "203.0.113.7, 203.0.113.9")).toBe(403);
    // Without the proxy (direct connection): the header is not trusted, the connection address prevails.
    expect(await call("198.51.100.4", "203.0.113.7")).toBe(403);
    expect(await call("203.0.113.7", "198.51.100.4")).toBe(200);
  });
});

describe("variable in a link or button address", () => {
  it("a variable of a type other than link in an address is refused on save; of link type, accepted", async () => {
    await ready();
    const { api } = await org("owner@example.com", "Exemple SAS");
    const id = await template(api, "Mot de passe");
    const rows = world.db.$client.prepare("SELECT rowid AS r, content FROM api_model_versions WHERE model_id = ?").all(id) as { r: number; content: string }[];
    for (const row of rows) {
      const content = JSON.parse(row.content);
      content.blocks.push({ type: "button", text: "Ouvrir", url: "{{lien}}" });
      content.blocks.push({ type: "paragraph", text: "Ou [ce lien](https://compte.exemple-boutique.fr/r?c={{code}})." });
      world.db.$client.prepare("UPDATE api_model_versions SET content = ? WHERE rowid = ?").run(JSON.stringify(content), row.r);
    }
    const bad = await api.call("PATCH", `/v1/templates/${id}`, {
      variables: [
        { name: "lien", type: "text" },
        { name: "code", type: "number" },
      ],
      allowedDomains: ["exemple-boutique.fr"],
    });
    expect([bad.status, bad.json.error.code, bad.json.error.details?.variables]).toEqual([422, "variableNotLink", ["code", "lien"]]);
    const half = await api.call("PATCH", `/v1/templates/${id}`, {
      variables: [
        { name: "lien", type: "link" },
        { name: "code", type: "text" },
      ],
      allowedDomains: ["exemple-boutique.fr"],
    });
    expect([half.status, half.json.error.details?.variables]).toEqual([422, ["code"]]);
    const ok = await api.ok("PATCH", `/v1/templates/${id}`, {
      variables: [
        { name: "lien", type: "link" },
        { name: "code", type: "link" },
      ],
      allowedDomains: ["exemple-boutique.fr"],
    });
    expect(ok.revision).toBe(2);
    // A text variable outside an address stays allowed.
    for (const row of rows) {
      const content = JSON.parse(
        (world.db.$client.prepare("SELECT content FROM api_model_versions WHERE rowid = ?").get(row.r) as { content: string }).content,
      );
      content.blocks.push({ type: "paragraph", text: "Votre offre : {{offre}}." });
      world.db.$client.prepare("UPDATE api_model_versions SET content = ? WHERE rowid = ?").run(JSON.stringify(content), row.r);
    }
    await api.ok("PATCH", `/v1/templates/${id}`, {
      variables: [
        { name: "lien", type: "link" },
        { name: "code", type: "link" },
        { name: "offre", type: "text" },
      ],
    });
  });
});

describe("restricted keys: emitting events is a separate permission", () => {
  it('a key restricted to a template emits events only with the "evenements" permission; the template list shows only its own', async () => {
    await ready();
    const { c, api } = await org("owner@example.com", "Exemple SAS");
    const a = await template(api, "Un");
    const b = await template(api, "Deux");
    const mk = async (scopes: string[], templateIds?: string[]) =>
      apiClient(world, (await c.ok("POST", "/api/api-keys", { name: "K", scopes, ...(templateIds ? { templateIds } : {}) })).key);
    const ev = { name: "user.signed_up", email: "ana@forge.example" };
    // Restricted to template A, without the "evenements" permission (even with "ecriture"): refused.
    const r1 = await (await mk(["lecture", "ecriture", "modeles"], [a])).call("POST", "/v1/events", ev);
    expect([r1.status, r1.json.error.code, r1.json.error.details?.scope]).toEqual([403, "scopeMissing", "events"]);
    // With the permission given on purpose: allowed.
    expect((await (await mk(["modeles", "evenements"], [a])).call("POST", "/v1/events", ev)).status).toBe(202);
    // "modeles" alone no longer grants emitting events; "ecriture" without restriction does.
    expect((await (await mk(["modeles"])).call("POST", "/v1/events", ev)).status).toBe(403);
    expect((await (await mk(["ecriture"])).call("POST", "/v1/events", ev)).status).toBe(202);
    // Reading templates: only those of the key.
    const reader = await mk(["lecture", "modeles"], [a]);
    expect((await reader.ok("GET", "/v1/templates")).data.map((x: any) => x.id)).toEqual([a]);
    expect((await reader.call("GET", `/v1/templates/${b}`)).status).toBe(403);
    expect((await reader.call("GET", `/v1/templates/${b}/results`)).status).toBe(403);
    expect((await reader.call("POST", `/v1/templates/${b}/choose`, { email: "ana@forge.example" })).status).toBe(403);
    expect((await (await mk(["lecture"])).ok("GET", "/v1/templates")).data.map((x: any) => x.id).sort()).toEqual([a, b].sort());
  });

  it('migration: a "modeles" key without restriction keeps emitting events, a restricted key does not', async () => {
    const os = await import("node:os");
    const path = await import("node:path");
    const fs = await import("node:fs");
    const Database = (await import("better-sqlite3")).default;
    const { MIGRATIONS, openDb } = await import("../server/db/index.js");
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mf-mig-")), "app.sqlite");
    const raw = new Database(file);
    raw.exec("CREATE TABLE IF NOT EXISTS _app_migrations (n INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
    for (let i = 0; i < 24; i++) {
      raw.exec(MIGRATIONS[i]);
      raw.prepare("INSERT INTO _app_migrations (n, applied_at) VALUES (?, ?)").run(i, new Date().toISOString());
    }
    const cols = (raw.prepare("PRAGMA table_info(api_keys)").all() as { name: string; notnull: number; dflt_value: unknown }[]).filter(
      (x) => x.notnull && x.dflt_value === null && x.name !== "id",
    );
    const ins = (id: string, scopes: string[], templateIds: string[] | null) => {
      const row: Record<string, unknown> = Object.fromEntries(cols.map((x) => [x.name, `${id}-${x.name}`]));
      Object.assign(row, { id, scopes: JSON.stringify(scopes), template_ids: templateIds ? JSON.stringify(templateIds) : null });
      raw
        .prepare(
          `INSERT INTO api_keys (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row)
            .map((k) => `@${k}`)
            .join(", ")})`,
        )
        .run(row);
    };
    ins("k1", ["modeles"], null);
    ins("k2", ["envoi", "modeles"], ["mdl_a"]);
    ins("k3", ["lecture"], null);
    raw.close();
    const db = openDb(file);
    const scopes = Object.fromEntries(
      (db.$client.prepare("SELECT id, scopes FROM api_keys ORDER BY id").all() as { id: string; scopes: string }[]).map((r) => [r.id, JSON.parse(r.scopes)]),
    );
    expect(scopes).toEqual({ k1: ["modeles", "evenements"], k2: ["envoi", "modeles"], k3: ["lecture"] });
    db.$client.close();
  });
});

describe("marketing consent", () => {
  const logOf = (email: string) =>
    world.db.$client
      .prepare("SELECT l.step_id AS step, l.kind, l.detail FROM workflow_log l JOIN workflow_runs r ON r.id = l.run_id WHERE r.email = ? ORDER BY l.id")
      .all(email) as { step: string; kind: string; detail: string }[];
  const contact = (email: string) =>
    world.db.$client.prepare("SELECT status, source FROM contacts WHERE email = ?").get(email) as { status: string; source: string } | undefined;

  it("marketing template: only to a subscribed person; otherwise the step is skipped, reason in the log, the results and the simulation", async () => {
    await ready();
    const { c, api } = await org("owner@example.com", "Exemple SAS");
    const [m, t] = [await template(api, "Nouveautés", "marketing"), await template(api, "Reçu", "transactional")];
    const id = await workflow(c, { trigger: { event: "user.signed_up" } }, { start: "m", steps: [send("m", m, "t"), send("t", t, "fin"), exit] });
    // Checklist warning: a marketing step, nothing gives consent.
    const warn = (await c.ok("GET", `/api/workflows/${id}`)).checklist.warnings.find((w: any) => w.id === "marketingConsent");
    expect(warn?.detail.steps).toEqual(["m"]);
    // Without consent: the marketing step is skipped, the transactional one goes out.
    await api.ok("POST", "/v1/events", { name: "user.signed_up", email: "sans@forge.example" });
    // With explicit consent: subscribed (source and date kept), both go out.
    const r = await api.ok("POST", "/v1/events", { name: "user.signed_up", email: "avec@forge.example", subscribe: true });
    expect(r.subscribed).toBe(true);
    // Unsubscribed: the consent sent through the API does not resubscribe her.
    await api.ok("POST", "/v1/contacts", { contacts: [{ email: "partie@forge.example" }], subscribe: true });
    await api.ok("POST", "/v1/unsubscribes", { email: "partie@forge.example" });
    const again = await api.ok("POST", "/v1/events", { name: "user.signed_up", email: "partie@forge.example", subscribe: true });
    expect(again.subscribed).toBe(false);
    await settle();
    expect(sentTo("sans@forge.example").length).toBe(1);
    expect(logOf("sans@forge.example").find((l) => l.kind === "skip")).toMatchObject({ step: "m" });
    expect(JSON.parse(logOf("sans@forge.example").find((l) => l.kind === "skip")!.detail).reason).toBe("noMarketingConsent");
    expect(runOf("sans@forge.example").status).toBe("done");
    expect(sentTo("avec@forge.example").length).toBe(2);
    expect(contact("avec@forge.example")).toMatchObject({ status: "subscribed" });
    const history = world.db.$client.prepare("SELECT reason, at FROM contact_events WHERE email = ? ORDER BY id").all("avec@forge.example") as {
      reason: string;
      at: string;
    }[];
    expect(history.at(-1)?.reason).toMatch(/^@consent\|/);
    expect(history.at(-1)?.at).toBeTruthy();
    expect(contact("partie@forge.example")?.status).toBe("unsubscribed");
    expect(sentTo("partie@forge.example").length).toBe(0);
    expect(runOf("partie@forge.example")).toMatchObject({ status: "exited", exit_reason: "excluded" });
    // Results: one person skipped at the marketing step.
    const res = await c.ok("GET", `/api/workflows/${id}/results`);
    expect(res.steps.find((s: any) => s.id === "m")).toMatchObject({ sent: 1, noConsent: 1 });
    // Simulation: skipped for an unknown person, sent if she is subscribed.
    const s1 = await c.ok("POST", `/api/workflows/${id}/simulate`, { email: "nouvelle@forge.example" });
    expect(s1.subscribed).toBe(false);
    expect(s1.timeline.find((e: any) => e.kind === "skip")).toMatchObject({ stepId: "m", detail: { reason: "noMarketingConsent" } });
    const s2 = await c.ok("POST", `/api/workflows/${id}/simulate`, { email: "nouvelle@forge.example", subscribed: true });
    expect(s2.timeline.filter((e: any) => e.kind === "sent").length).toBe(2);
    const s3 = await c.ok("POST", `/api/workflows/${id}/simulate`, { email: "avec@forge.example" });
    expect(s3.subscribed).toBe(true);
  });

  it('setting "les personnes qui entrent ont accepté" (people who enter have consented): off by default, logged when turned on, subscribes on entry, never an unsubscribed person', async () => {
    await ready();
    const { c, api } = await org("owner@example.com", "Exemple SAS");
    const m = await template(api, "Nouveautés", "marketing");
    const id = await workflow(c, { trigger: { event: "user.signed_up" } }, { start: "m", steps: [send("m", m, "fin"), exit] });
    expect((await c.ok("GET", `/api/workflows/${id}`)).settings.consentOnEntry).toBe(false);
    await c.ok("POST", `/api/workflows/${id}/pause`);
    const out = await c.ok("PATCH", `/api/workflows/${id}`, { settings: { consentOnEntry: true } });
    expect(out.settings.consentOnEntry).toBe(true);
    expect(out.checklist.warnings.map((w: any) => w.id)).not.toContain("marketingConsent");
    // Audit log: who (the author) and when.
    const audit = await c.ok("GET", "/api/audit");
    const entry = (Array.isArray(audit) ? audit : audit.data).find((a: any) => a.action === "workflow.consentOnEntry");
    expect(entry).toMatchObject({ target: "Relecture : on" });
    expect(entry.user && entry.createdAt).toBeTruthy();
    await c.ok("POST", `/api/workflows/${id}/simulate`, { email: "sim@atelier.example" });
    await c.ok("POST", `/api/workflows/${id}/activate`);
    await api.ok("POST", "/v1/contacts", { contacts: [{ email: "partie@forge.example" }], subscribe: true });
    await api.ok("POST", "/v1/unsubscribes", { email: "partie@forge.example" });
    clock += MIN;
    await api.ok("POST", "/v1/events", { name: "user.signed_up", email: "entre@forge.example" });
    await api.ok("POST", "/v1/events", { name: "user.signed_up", email: "partie@forge.example" });
    await settle();
    expect(contact("entre@forge.example")?.status).toBe("subscribed");
    expect(sentTo("entre@forge.example").length).toBe(1);
    expect(logOf("entre@forge.example").map((l) => l.kind)).toContain("consentGranted");
    expect(contact("partie@forge.example")?.status).toBe("unsubscribed");
    expect(sentTo("partie@forge.example").length).toBe(0);
  });
});

describe("minor points", () => {
  const outcome = async (c: Client, email: string) => (await c.ok("GET", `/api/automation/events?email=${email}`)).recent[0].outcome[0];

  it("maximum event age settable per workflow, bounded by the global cap", async () => {
    await ready();
    const { c, api } = await org("owner@example.com", "Exemple SAS");
    const t = await template(api, "Reçu");
    const id = await workflow(c, { trigger: { event: "order.paid" }, maxEventAgeMinutes: 10 }, { start: "t", steps: [send("t", t, "fin"), exit] });
    clock += 30 * MIN;
    await api.ok("POST", "/v1/events", { name: "order.paid", email: "vieux@forge.example", occurredAt: new Date(clock - 20 * MIN).toISOString() });
    await api.ok("POST", "/v1/events", { name: "order.paid", email: "frais@forge.example", occurredAt: new Date(clock - 5 * MIN).toISOString() });
    await settle();
    expect(await outcome(c, "vieux@forge.example")).toMatchObject({ started: false, reason: "tooOld" });
    expect(await outcome(c, "frais@forge.example")).toMatchObject({ started: true });
    await c.ok("POST", `/api/workflows/${id}/pause`);
    const out = await c.ok("PATCH", `/api/workflows/${id}`, { settings: { maxEventAgeMinutes: 10 * AUTOMATION.workflowDefaults.maxEventAgeCapMinutes } });
    expect(out.settings.maxEventAgeMinutes).toBe(AUTOMATION.workflowDefaults.maxEventAgeCapMinutes);
  });

  it("workflow chain: each internal event carries the depth; beyond the cap, it lets nobody in", async () => {
    await ready();
    const { c, api, acc } = await org("owner@example.com", "Exemple SAS");
    const [x, y] = [await template(api, "Un"), await template(api, "Deux")];
    await workflow(c, { trigger: { event: "user.signed_up" } }, { start: "x", steps: [send("x", x, "fin"), exit] });
    await workflow(c, { trigger: { event: AUTOMATION.sources.internal.opened } }, { start: "y", steps: [send("y", y, "fin"), exit] });
    await c.ok("PUT", "/api/automation/sources/internal", { enabled: true });
    const opened = (email: string) =>
      world.db.$client
        .prepare("INSERT INTO send_events (workspace_id, newsletter_id, cohort_id, email, type, at, provider_event_id) VALUES (?, ?, 'c1', ?, 'opened', ?, ?)")
        .run(acc.workspace.id, x, email, now().toISOString(), `p_${email}`);
    for (const p of ["un", "deux"]) await api.ok("POST", "/v1/events", { name: "user.signed_up", email: `${p}@forge.example` });
    await settle();
    // The journey of "deux" is already at the chain cap.
    world.db.$client.prepare("UPDATE workflow_runs SET depth = ? WHERE email = 'deux@forge.example'").run(AUTOMATION.events.maxChainDepth);
    clock += MIN;
    opened("un@forge.example");
    opened("deux@forge.example");
    clock += MIN;
    await c.ok("POST", "/api/automation/sources/internal/poll");
    await settle();
    const depth = (email: string) =>
      world.db.$client.prepare("SELECT depth FROM automation_events WHERE email = ? AND name = ?").get(email, AUTOMATION.sources.internal.opened) as {
        depth: number;
      };
    expect(depth("un@forge.example").depth).toBe(1);
    expect(depth("deux@forge.example").depth).toBe(AUTOMATION.events.maxChainDepth + 1);
    expect(sentTo("un@forge.example").length).toBe(2);
    expect(
      (world.db.$client.prepare("SELECT depth FROM workflow_runs WHERE email = 'un@forge.example' ORDER BY entered_at DESC").get() as { depth: number }).depth,
    ).toBe(1);
    const ev = (await c.ok("GET", "/api/automation/events?email=deux@forge.example")).recent.find((e: any) => e.name === AUTOMATION.sources.internal.opened);
    expect(ev.outcome[0]).toMatchObject({ started: false, reason: "chainTooDeep" });
    expect(sentTo("deux@forge.example").length).toBe(1);
  });

  it("the fast enrichment queue never goes beyond the organization cap", async () => {
    await ready();
    const { acc } = await org("owner@example.com", "Exemple SAS");
    const bodies: any[] = [];
    world.services.enrich = createEnrichRuntime(readEnrichEnv({ ENRICH_API_KEY: "cle-de-test" }), {
      production: false,
      wait: async () => {},
      fetch: (async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        bodies.push(body);
        const leads = (body.filters.domain.include as string[]).map((d) => simulatedLead(d, new Date())).filter(Boolean);
        return new Response(JSON.stringify({ success: true, total: leads.length, leads }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const orgId = acc.organization.id;
    const limit = orgMonthlyRows(orgPlan(world.db, orgId, now()).id);
    const month = `m:${now().toISOString().slice(0, 7)}`;
    world.db.$client
      .prepare(
        "INSERT INTO enrich_usage (org_id, period, requests, rows_used) VALUES (?, ?, 0, ?) ON CONFLICT(org_id, period) DO UPDATE SET rows_used = excluded.rows_used",
      )
      .run(orgId, month, limit - 2);
    const ins = world.db.$client.prepare("INSERT INTO enrich_quick (workspace_id, org_id, email, domain, status, created_at) VALUES (?, ?, ?, ?, 'queued', ?)");
    for (let i = 1; i <= 6; i++) ins.run(acc.workspace.id, orgId, `p${i}@societe-${i}.example`, `societe-${i}.example`, new Date(clock + i).toISOString());
    await drainQuick(world.services);
    const asked = bodies.flatMap((b) => b.filters.domain.include as string[]);
    expect(asked.length).toBeLessThanOrEqual(2);
    expect(usageOf(world.db, orgId, month).rows).toBeLessThanOrEqual(limit);
    const waiting = world.db.$client.prepare("SELECT reason FROM enrich_quick WHERE workspace_id = ? AND status = 'waiting'").all(acc.workspace.id) as {
      reason: string;
    }[];
    expect(waiting.length).toBe(6 - asked.length);
    expect(new Set(waiting.map((w) => w.reason))).toEqual(new Set(["cap-org"]));
  });

  it("the simulation checks the member permissions like the rest", async () => {
    await ready();
    const { c, api, acc } = await org("owner@example.com", "Exemple SAS");
    const t = await template(api, "Reçu");
    const w = await c.ok("POST", "/api/workflows", {
      name: "Droits",
      settings: { trigger: { event: "order.paid" } },
      graph: { start: "t", steps: [send("t", t, "fin"), exit] },
    });
    const { simulateWorkflow } = await import("../server/automation/workflows.js");
    const ctx = systemContext(world.services, acc.workspace.id, "system")!;
    await expect(simulateWorkflow({ ...ctx, role: "lecteur" as never }, w.id, {})).rejects.toMatchObject({ status: 403 });
    expect((await simulateWorkflow(ctx, w.id, {})).ok).toBe(true);
  });
});
