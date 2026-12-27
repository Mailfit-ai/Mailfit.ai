import { afterEach, describe, expect, it } from "vitest";
import { DemoProvider } from "../server/ai/provider.js";
import { EXAMPLE } from "../shared/config.js";
import { previewReset, RESET_PLAN, resetWorkspace, workspaceTables } from "../server/data/example-reset.js";
import { systemContext } from "../server/accounts/service.js";
import { makeWorld, type World } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";

// Remove the example data from a workspace: a single server operation, in one transaction, that touches neither the
// account nor the other workspaces (same organization or not), and leaves no example row behind.

let world: World;
afterEach(async () => world?.close());

const all = (sql: string, ...args: unknown[]) => world.db.$client.prepare(sql).all(...args) as Record<string, unknown>[];
const count = (sql: string, ...args: unknown[]) => (world.db.$client.prepare(sql).get(...args) as { n: number }).n;

// Rows of each table of the workspace (fingerprint: to check that another workspace is intact, byte for byte).
function snapshot(ws: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const t of workspaceTables(world.db.$client)) out[t] = JSON.stringify(all(`SELECT * FROM "${t}" WHERE workspace_id = ? ORDER BY rowid`, ws));
  return out;
}

// Remaining example rows: any row of a workspace table (except kept tables) that mentions the example
// domain or an example integration.
function exampleLeftovers(ws: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of workspaceTables(world.db.$client)) {
    const rule = RESET_PLAN[t];
    if (rule && "keep" in rule) continue;
    const n = all(`SELECT * FROM "${t}" WHERE workspace_id = ?`, ws).filter((r) => {
      const text = JSON.stringify(r).toLowerCase();
      return text.includes(EXAMPLE.domain) || text.includes('"example"') || text.includes('"example_source"');
    }).length;
    if (n) out[t] = n;
  }
  return out;
}

async function exampleAccount(email: string, org: { name: string; type?: "company" | "agency" }) {
  const c = world.client();
  const acc = await c.register(email, org);
  await c.ok("POST", "/api/onboarding/example");
  await c.ok("POST", "/api/brand/proposal/accept");
  return { c, acc, ws: acc.workspace.id as string };
}

describe("removing the example data", { timeout: 60_000 }, () => {
  it("every table that carries workspace_id is classified (deleted or kept)", async () => {
    world = await makeWorld({ ai: new DemoProvider(fixtures()) });
    const missing = workspaceTables(world.db.$client).filter((t) => !RESET_PLAN[t]);
    expect(missing).toEqual([]);
  });

  it("empties the workspace of example data, keeps the account and leaves the other client workspace and the other organization intact", async () => {
    world = await makeWorld({ ai: new DemoProvider(fixtures()) });
    const { c, ws } = await exampleAccount("agence@vrai-client.fr", { name: "Agence", type: "agency" });
    // Kept settings: a category, an API key, an integration request.
    await c.ok("POST", "/api/categories", { name: "Produit", description: "Nouveautés" });
    await c.ok("POST", "/api/api-keys", { name: "Clé", scopes: ["lecture"] });
    // A second client workspace of the same organization, also on the example data.
    const other = await c.ok("POST", "/api/clients", { name: "Autre client" });
    await c.ok("POST", "/api/account/switch-workspace", { workspaceId: other.id });
    await c.ok("POST", "/api/onboarding/example");
    await c.ok("POST", "/api/account/switch-workspace", { workspaceId: ws });
    // Another organization.
    const { ws: foreign } = await exampleAccount("autre@autre-client.fr", { name: "Autre" });
    const before = { other: snapshot(other.id), foreign: snapshot(foreign) };
    const kept = {
      categories: count("SELECT COUNT(*) AS n FROM categories WHERE workspace_id = ?", ws),
      keys: count("SELECT COUNT(*) AS n FROM api_keys WHERE workspace_id = ?", ws),
      usage: count("SELECT COUNT(*) AS n FROM version_usage"),
    };
    expect(Object.keys(exampleLeftovers(ws)).length).toBeGreaterThan(5);

    const preview = await c.ok("GET", "/api/workspace/example-data");
    expect(preview.present).toBe(true);
    expect(preview.contacts).toBeGreaterThan(1000);
    // Without explicit confirmation: refused, nothing moves.
    expect((await c.post("/api/workspace/example-data/remove", {})).status).toBe(400);
    expect(count("SELECT COUNT(*) AS n FROM source_records WHERE workspace_id = ?", ws)).toBe(preview.contacts);

    const done = await c.ok("POST", "/api/workspace/example-data/remove", { confirm: true });
    expect(done.tables).toEqual(preview.tables);
    expect(exampleLeftovers(ws)).toEqual({});
    for (const t of [
      "connections",
      "source_records",
      "newsletters",
      "sends",
      "send_plan",
      "exclusions",
      "contact_timing",
      "graph_contact_traits",
      "brand_profiles",
      "workspace_onboarding",
    ])
      expect(count(`SELECT COUNT(*) AS n FROM "${t}" WHERE workspace_id = ?`, ws), t).toBe(0);
    // Kept: categories, API keys, organization counters; one line in the log.
    expect(count("SELECT COUNT(*) AS n FROM categories WHERE workspace_id = ?", ws)).toBe(kept.categories);
    expect(count("SELECT COUNT(*) AS n FROM api_keys WHERE workspace_id = ?", ws)).toBe(kept.keys);
    expect(count("SELECT COUNT(*) AS n FROM version_usage")).toBe(kept.usage);
    expect(count("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND action = 'example.remove'", ws)).toBe(1);
    // The other workspaces are identical, row by row.
    expect(snapshot(other.id)).toEqual(before.other);
    expect(snapshot(foreign)).toEqual(before.foreign);
    // The workspace is like new: no more notice, the home screen offers to connect a tool (or the example again).
    const acc = await c.ok("GET", "/api/account");
    expect(acc.exampleRemovable).toBe(false);
    expect(acc.exampleData).toBe(false);
    expect(acc.workspace.fromEmail ?? "").not.toContain(EXAMPLE.domain);
    expect((await c.ok("GET", "/api/connections")).length).toBe(0);
    // Nothing left to remove: the second request says so.
    expect((await c.post("/api/workspace/example-data/remove", { confirm: true })).status).toBe(409);
  });

  it("connecting a real source while keeping the example, then removing: the real contacts stay", async () => {
    world = await makeWorld({ ai: new DemoProvider(fixtures()) });
    const { c, ws } = await exampleAccount("mixte@vrai-client.fr", { name: "Mixte" });
    const csv = "email,prenom\nalice@vrai-client.fr,Alice\nbruno@vrai-client.fr,Bruno\n";
    await c.ok("POST", "/api/connections", { provider: "csv", label: "Clients", config: { content: csv }, exampleData: "keep" });
    expect(count("SELECT COUNT(*) AS n FROM source_records WHERE workspace_id = ?", ws)).toBeGreaterThan(1000);
    await c.ok("POST", "/api/workspace/example-data/remove", { confirm: true });
    expect(exampleLeftovers(ws)).toEqual({});
    const left = all("SELECT email FROM source_records WHERE workspace_id = ? ORDER BY email", ws).map((r) => r.email);
    expect(left).toEqual(["alice@vrai-client.fr", "bruno@vrai-client.fr"]);
    expect((await c.ok("GET", "/api/connections")).map((x: any) => x.provider)).toEqual(["csv"]);
  });

  it('connecting a real source with "retirer" (remove; the box checked by default) removes the example first', async () => {
    world = await makeWorld({ ai: new DemoProvider(fixtures()) });
    const { c, ws } = await exampleAccount("source@vrai-client.fr", { name: "Source" });
    await c.ok("POST", "/api/connections", { provider: "csv", label: "Clients", config: { content: "email\nalice@vrai-client.fr\n" }, exampleData: "remove" });
    expect(exampleLeftovers(ws)).toEqual({});
    expect(all("SELECT email FROM source_records WHERE workspace_id = ?", ws).map((r) => r.email)).toEqual(["alice@vrai-client.fr"]);
  });

  it("enrichment: profiles of example contacts and domains go; jobs, setting, counters and shared cache stay", async () => {
    world = await makeWorld({ ai: new DemoProvider(fixtures()) });
    const { acc, ws } = await exampleAccount("enrichi@vrai-client.fr", { name: "Enrichi" });
    const now = new Date().toISOString();
    const run = (sql: string, ...args: unknown[]) => world.db.$client.prepare(sql).run(...args);
    run(
      "INSERT INTO enrich_contacts (workspace_id, email, attrs, updated_at) VALUES (?, ?, '{}', ?), (?, ?, '{}', ?)",
      ws,
      `lea@${EXAMPLE.domain}`,
      now,
      ws,
      "alice@vrai-client.fr",
      now,
    );
    run(
      "INSERT INTO enrich_jobs (id, workspace_id, org_id, trigger, status, created_at) VALUES ('job1', ?, ?, 'manual', 'done', ?)",
      ws,
      acc.organization.id,
      now,
    );
    run(
      "INSERT INTO enrich_job_domains (workspace_id, job_id, domain) VALUES (?, 'job1', ?), (?, 'job1', ?), (?, 'job1', 'vrai-client.fr')",
      ws,
      EXAMPLE.domain,
      ws,
      `shop.${EXAMPLE.domain}`,
      ws,
    );
    run("INSERT INTO enrich_settings (workspace_id, auto) VALUES (?, 1)", ws);
    run("INSERT INTO enrich_usage (org_id, period, requests, rows_used) VALUES (?, 'm:2026-12', 3, 40)", acc.organization.id);
    run("INSERT INTO company_cache (domain, found, data, fetched_at, expires_at) VALUES ('vrai-client.fr', 0, NULL, ?, ?)", now, now);
    const ctx = systemContext(world.services, ws, acc.user?.id ?? "system")!;
    await resetWorkspace(ctx);
    expect(all("SELECT email FROM enrich_contacts WHERE workspace_id = ?", ws).map((r) => r.email)).toEqual(["alice@vrai-client.fr"]);
    expect(all("SELECT domain FROM enrich_job_domains WHERE workspace_id = ?", ws).map((r) => r.domain)).toEqual(["vrai-client.fr"]);
    expect(count("SELECT COUNT(*) AS n FROM enrich_jobs WHERE workspace_id = ?", ws)).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM enrich_settings WHERE workspace_id = ?", ws)).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM enrich_usage")).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM company_cache")).toBe(1);
  });

  it("trial (dry-run): counts without deleting anything; --all also empties the workspace's own content", async () => {
    world = await makeWorld({ ai: new DemoProvider(fixtures()) });
    const { c, acc, ws } = await exampleAccount("zero@vrai-client.fr", { name: "Zéro" });
    // Clean content: a draft, a memory written by hand.
    await c.ok("POST", "/api/newsletters", { name: "Brouillon à moi" });
    await c.ok("POST", "/api/memory", { kind: "fact", text: "Nous vendons des vélos." });
    const ctx = systemContext(world.services, ws, acc.user?.id ?? "system")!;
    const before = snapshot(ws);
    const dry = previewReset(ctx);
    expect(snapshot(ws)).toEqual(before);
    expect(dry.tables.source_records).toBeGreaterThan(1000);
    const dryAll = previewReset(ctx, { all: true });
    expect(dryAll.tables.newsletters).toBeGreaterThan(dry.tables.newsletters ?? 0);
    expect(snapshot(ws)).toEqual(before);

    await resetWorkspace(ctx);
    // Without --all: the draft and the memory written by the person stay.
    expect(all("SELECT name FROM newsletters WHERE workspace_id = ?", ws).map((r) => r.name)).toEqual(["Brouillon à moi"]);
    expect(count("SELECT COUNT(*) AS n FROM memory_items WHERE workspace_id = ?", ws)).toBe(1);

    await resetWorkspace(ctx, { all: true });
    for (const t of ["newsletters", "memory_items", "brand_profiles", "media"])
      expect(count(`SELECT COUNT(*) AS n FROM "${t}" WHERE workspace_id = ?`, ws), t).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND action = 'workspace.reset'", ws)).toBe(1);
  });

  it("workflows and transactional emails: untouched by the example removal, all gone with --all (waiting journeys too); credits, sources and pause stay", async () => {
    world = await makeWorld({ ai: new DemoProvider(fixtures()) });
    const { acc, ws } = await exampleAccount("flux@vrai-client.fr", { name: "Flux" });
    const org = acc.organization.id as string;
    const now = new Date().toISOString();
    const later = new Date(Date.now() + 86_400_000).toISOString();
    const run = (sql: string, ...args: unknown[]) => world.db.$client.prepare(sql).run(...args);
    const real = "alice@vrai-client.fr";
    // An active workflow written by the team, with a journey waiting in a delay, its log, address and calls.
    run(
      "INSERT INTO workflows (id, workspace_id, name, status, settings, graph, created_at, updated_at) VALUES ('wf1', ?, 'Bienvenue', 'active', '{}', '{}', ?, ?)",
      ws,
      now,
      now,
    );
    run("INSERT INTO workflow_revisions (workspace_id, workflow_id, revision, settings, graph, created_at) VALUES (?, 'wf1', 1, '{}', '{}', ?)", ws, now);
    run("INSERT INTO workflow_hooks (workflow_id, workspace_id, hook_id, created_at, updated_at) VALUES ('wf1', ?, 'hk1', ?, ?)", ws, now, now);
    run(
      "INSERT INTO workflow_runs (id, workspace_id, workflow_id, revision, email, status, step_id, wake_at, event_id, entered_at) VALUES ('run1', ?, 'wf1', 1, ?, 'running', 'w1', ?, 'ev1', ?)",
      ws,
      real,
      later,
      now,
    );
    run("INSERT INTO workflow_log (workspace_id, workflow_id, run_id, kind, at) VALUES (?, 'wf1', 'run1', 'enter', ?)", ws, now);
    run(
      "INSERT INTO workflow_hook_calls (workspace_id, workflow_id, received_at, status, outcome, email) VALUES (?, 'wf1', ?, 202, 'accepted', ?)",
      ws,
      now,
      real,
    );
    run(
      "INSERT INTO automation_events (id, workspace_id, name, email, source, occurred_at, received_at, dedup_key) VALUES ('ev1', ?, 'user.signed_up', ?, 'api', ?, ?, 'k1')",
      ws,
      real,
      now,
      now,
    );
    run("INSERT INTO automation_event_labels (workspace_id, name, label, updated_at) VALUES (?, 'user.signed_up', 'Inscription', ?)", ws, now);
    run("INSERT INTO attribute_labels (workspace_id, name, label, updated_at) VALUES (?, 'plan', 'Offre', ?)", ws, now);
    run("INSERT INTO automation_sources (workspace_id, source, enabled, cursor, updated_at) VALUES (?, 'internal', 1, ?, ?)", ws, now, now);
    run("INSERT INTO automation_state (workspace_id, paused_at, reason, updated_at) VALUES (?, ?, 'bounces', ?)", ws, now, now);
    // A transactional email whose source newsletter is gone (deleted draft), its version, revision, send, events, journal.
    run(
      "INSERT INTO api_models (id, workspace_id, newsletter_id, name, cohorts, from_email, from_name, reply_to, created_by, created_at) VALUES ('mdl1', ?, 'nl_gone', 'Bienvenue', '[]', 'bonjour@vrai-client.fr', 'Flux', '', 'u', ?)",
      ws,
      now,
    );
    run(
      "INSERT INTO api_model_versions (workspace_id, model_id, cohort_id, cohort_name, lang, subject, content, text_body) VALUES (?, 'mdl1', 'c1', 'Tous', 'fr', 'Bonjour', '{}', 'Bonjour')",
      ws,
    );
    run("INSERT INTO api_model_revisions (workspace_id, model_id, revision, snapshot, created_by, created_at) VALUES (?, 'mdl1', 1, '{}', 'u', ?)", ws, now);
    run(
      "INSERT INTO api_model_sends (id, workspace_id, model_id, cohort_id, email, status, created_at, source, run_id) VALUES ('snd1', ?, 'mdl1', 'c1', ?, 'sent', ?, 'workflow', 'run1')",
      ws,
      real,
      now,
    );
    run(
      "INSERT INTO send_events (workspace_id, newsletter_id, cohort_id, email, type, at, provider_event_id) VALUES (?, 'mdl1', 'c1', ?, 'opened', ?, 'pe1')",
      ws,
      real,
      now,
    );
    run(
      "INSERT INTO personalization_log (id, workspace_id, org_id, idem_key, send_id, model_id, cohort_id, email, source, run_id, status, credits, created_at, updated_at) VALUES ('pl1', ?, ?, 'i1', 'snd1', 'mdl1', 'c1', ?, 'workflow', 'run1', 'personalized', 2, ?, ?)",
      ws,
      org,
      real,
      now,
      now,
    );
    const tables = [
      "workflows",
      "workflow_revisions",
      "workflow_hooks",
      "workflow_runs",
      "workflow_log",
      "workflow_hook_calls",
      "automation_events",
      "automation_event_labels",
      "attribute_labels",
      "automation_sources",
      "automation_state",
      "api_models",
      "api_model_versions",
      "api_model_revisions",
      "api_model_sends",
      "personalization_log",
    ];
    const rows = () => Object.fromEntries(tables.map((t) => [t, JSON.stringify(all(`SELECT * FROM "${t}" WHERE workspace_id = ? ORDER BY rowid`, ws))]));
    const modelEvents = () => count("SELECT COUNT(*) AS n FROM send_events WHERE workspace_id = ? AND newsletter_id = 'mdl1'", ws);
    const before = rows();
    const ctx = systemContext(world.services, ws, acc.user?.id ?? "system")!;

    // Without --all (the application's button): not one of these rows moves.
    const dry = previewReset(ctx);
    for (const t of tables) expect(dry.tables[t], t).toBeUndefined();
    await resetWorkspace(ctx);
    expect(rows()).toEqual(before);
    expect(modelEvents()).toBe(1);

    // With --all: the workflows and everything they own, the single email and its history go; nothing left behind.
    const dryAll = previewReset(ctx, { all: true });
    expect(dryAll.tables).toMatchObject({ workflows: 1, workflow_runs: 1, api_models: 1, api_model_sends: 1, send_events: 1, attribute_labels: 1 });
    await resetWorkspace(ctx, { all: true });
    for (const t of tables.filter((t) => !["automation_sources", "automation_state", "personalization_log"].includes(t)))
      expect(count(`SELECT COUNT(*) AS n FROM "${t}" WHERE workspace_id = ?`, ws), t).toBe(0);
    expect(modelEvents()).toBe(0);
    // Kept: the event sources and their cursor, the automatic send pause, the credits used this month.
    expect(count("SELECT COUNT(*) AS n FROM automation_sources WHERE workspace_id = ?", ws)).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM automation_state WHERE workspace_id = ? AND paused_at IS NOT NULL", ws)).toBe(1);
    expect(count("SELECT COALESCE(SUM(credits), 0) AS n FROM personalization_log WHERE org_id = ?", org)).toBe(2);
  });

  it("reserved for the roles that manage integrations", async () => {
    world = await makeWorld({ ai: new DemoProvider(fixtures()) });
    const { c, ws } = await exampleAccount("chef@vrai-client.fr", { name: "Équipe" });
    const inv = await c.ok("POST", "/api/team/invitations", { email: "membre@vrai-client.fr", role: "member", workspaceId: ws });
    const m = world.client();
    await m.signUp("membre@vrai-client.fr");
    await m.ok("POST", `/api/invitations/${inv.id}/accept`);
    const acc = await m.ok("GET", "/api/account");
    expect(acc.exampleRemovable).toBe(true);
    expect(acc.permissions.manageIntegrations).toBe(false);
    expect((await m.post("/api/workspace/example-data/remove", { confirm: true })).status).toBe(403);
    expect(count("SELECT COUNT(*) AS n FROM source_records WHERE workspace_id = ?", ws)).toBeGreaterThan(1000);
  });
});
