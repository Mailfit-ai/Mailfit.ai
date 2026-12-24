import { afterEach, describe, expect, it, vi } from "vitest";
import { AUTH, BILLING, DEPLOY, PRODUCT_EMAIL, UNSUBSCRIBE, WEBHOOKS } from "../shared/config.js";
import { tablesWithColumn } from "../server/accounts/service.js";
import { makeWorld, type Client, type World } from "./helpers/world.js";

// An account tries to read or change the data of another workspace on ALL the
// API routes, one by one, with the real identifiers of the other workspace (in the URL and in the
// body). Two cases:
//  1. another organization (company);
//  2. in an agency, a member limited to client X against client Y.
// Nothing from the other workspace must come out (names, addresses, identifiers), and nothing must change there (full
// snapshot of the rows before and after).

let world: World;
afterEach(async () => {
  vi.useRealTimers();
  await world?.close();
});

// Routes outside a workspace context, excluded with their reason.
const SKIP: { test: (url: string) => boolean; why: string }[] = [
  { test: (u) => u.startsWith(`${AUTH.basePath}/`), why: "Better Auth : liste blanche testée à part (security.test.ts)" },
  // The Stripe webhook has no session; it only acts on a verified signature (billing.test.ts).
  { test: (u) => u === BILLING.webhookPath, why: "webhook Stripe : signature vérifiée, aucune session (billing.test.ts)" },
  { test: (u) => u.startsWith(UNSUBSCRIBE.path) || u.startsWith(WEBHOOKS.path), why: "désinscription et notifications : jeton aléatoire ou signature" },
  { test: (u) => u.startsWith(PRODUCT_EMAIL.journalPath), why: "journal des emails : développement seulement" },
  { test: (u) => u === "/api/meta", why: "public, sans donnée de compte" },
  { test: (u) => u === DEPLOY.healthPath, why: "contrôle de santé public, sans donnée de compte" },
  { test: (u) => u === "/api/account/organization", why: "crée une organisation à soi : l'attaquant en sortirait et les essais suivants viseraient la sienne" },
  { test: (u) => u === "/api/invitations/:id", why: "page publique d'une invitation : le lien est le secret (organisation et adresse invitée, rien d'autre)" },
];

const PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const AI_ROUTES = /\/(messages|learn|analyze|site|refresh|version-count)$|^\/api\/levers$|^\/api\/onboarding\/example$/;

function snapshot(w: World, workspaceIds: string[], orgId: string | null, userIds: string[]) {
  const db = w.db.$client;
  const out: Record<string, unknown[]> = {};
  const marks = workspaceIds.map(() => "?").join(",");
  for (const t of tablesWithColumn(w.services, "workspace_id")) {
    if (t === "session_workspaces") continue;
    out[t] = db.prepare(`SELECT * FROM "${t}" WHERE workspace_id IN (${marks}) ORDER BY rowid`).all(...workspaceIds);
  }
  out.workspaces = db.prepare(`SELECT * FROM workspaces WHERE id IN (${marks})`).all(...workspaceIds);
  if (orgId) {
    for (const t of tablesWithColumn(w.services, "org_id")) out[`org:${t}`] = db.prepare(`SELECT * FROM "${t}" WHERE org_id = ? ORDER BY rowid`).all(orgId);
    out.organization = db.prepare('SELECT * FROM "organization" WHERE id = ?').all(orgId);
    out.member = db.prepare('SELECT * FROM "member" WHERE organizationId = ? ORDER BY id').all(orgId);
    out.invitation = db.prepare('SELECT * FROM "invitation" WHERE organizationId = ? ORDER BY id').all(orgId);
  }
  const teams = (db.prepare(`SELECT team_id AS t FROM workspaces WHERE id IN (${marks})`).all(...workspaceIds) as { t: string }[]).map((r) => r.t);
  out.team = db.prepare(`SELECT * FROM "team" WHERE id IN (${teams.map(() => "?").join(",")}) ORDER BY id`).all(...teams);
  out.teamMember = db.prepare(`SELECT * FROM "teamMember" WHERE teamId IN (${teams.map(() => "?").join(",")}) ORDER BY id`).all(...teams);
  out.user = db.prepare(`SELECT id, name, email, emailVerified FROM "user" WHERE id IN (${userIds.map(() => "?").join(",")})`).all(...userIds);
  return JSON.stringify(out);
}

// All the identifiers stored in the targeted workspaces (one row per table is enough for the attempts). A value
// that also exists outside these workspaces is not specific to the other workspace (group identifiers of the example
// data, such as "essentiel" or the single version): it is not a secret and is not searched for.
function idsOf(w: World, workspaceIds: string[], extra: string[]) {
  const db = w.db.$client;
  const ids = new Set<string>(extra);
  const marks = workspaceIds.map(() => "?").join(",");
  const elsewhere = (t: string, col: string, v: string) =>
    !!db.prepare(`SELECT 1 FROM "${t}" WHERE "${col}" = ? AND workspace_id NOT IN (${marks}) LIMIT 1`).get(v, ...workspaceIds);
  for (const t of tablesWithColumn(w.services, "workspace_id")) {
    const cols = (db.prepare(`PRAGMA table_info("${t}")`).all() as { name: string }[]).map((c) => c.name);
    // Identifiers specific to the workspace (not the organization nor the people, shared by the clients of an agency).
    for (const col of cols.filter((c) => (c === "id" || c.endsWith("_id")) && c !== "org_id" && !/user|_by$/.test(c))) {
      for (const r of db
        .prepare(`SELECT DISTINCT "${col}" AS v FROM "${t}" WHERE workspace_id IN (${workspaceIds.map(() => "?").join(",")}) LIMIT 3`)
        .all(...workspaceIds) as { v: unknown }[]) {
        if (typeof r.v === "string" && r.v.length > 6 && !elsewhere(t, col, r.v)) ids.add(r.v);
      }
    }
  }
  return [...ids];
}

async function attackAll(w: World, attacker: Client, ids: string[], secrets: string[]) {
  const routes = ((w.app as any).routeList as { method: string; url: string }[]).filter((r) => r.url.startsWith("/api/") && !SKIP.some((s) => s.test(r.url)));
  const leaks: string[] = [];
  const tried: string[] = [];
  const statuses = new Map<string, number[]>();
  let now = Date.now();
  for (const r of routes) {
    const params = r.url.match(/:\w+/g) ?? [];
    const candidates = params.length ? ids : [ids[0]];
    for (const id of candidates) {
      const url = r.url.replace(/:\w+/g, encodeURIComponent(id)) + (r.method === "GET" ? `?workspaceId=${id}&newsletterId=${id}&id=${id}` : "");
      const body =
        r.method === "GET" || r.method === "DELETE"
          ? r.method === "DELETE"
            ? { confirmName: secrets[0], id, workspaceId: id }
            : undefined
          : {
              id,
              workspaceId: id,
              workspaceIds: [id],
              organizationId: id,
              newsletterId: id,
              connectionId: id,
              cohortId: id,
              cohortIds: [id],
              memberId: id,
              invitationId: id,
              versionId: id,
              name: "piraté",
              label: "piraté",
              text: "piraté",
              confirm: true,
              confirmName: secrets[0],
              values: ["pirate@exemple.fr"],
              kind: "email",
              // A real image (1 × 1 px): the import goes all the way to the check on the targeted newsletter.
              data: PIXEL_PNG,
              alt: "piraté",
            };
      if (AI_ROUTES.test(r.url)) {
        // Rate limit of the AI routes per user: we move the clock forward so that each attempt goes all the way.
        now += 61_000;
        vi.setSystemTime(now);
      }
      const res = await attacker.call(r.method, url, body);
      tried.push(`${r.method} ${r.url}`);
      statuses.set(`${r.method} ${r.url}`, [...new Set([...(statuses.get(`${r.method} ${r.url}`) ?? []), res.status])]);
      const text = typeof res.json === "string" ? res.json : JSON.stringify(res.json ?? "");
      for (const s of [...secrets, ...ids.filter((x) => x !== id)]) {
        if (text.includes(s)) leaks.push(`${r.method} ${url} -> ${res.status} contient « ${s} »`);
      }
      // A route that answers 200 with the targeted identifier in its response would have read the object.
      if (res.status < 300 && text.includes(id) && id !== ids[0]) leaks.push(`${r.method} ${url} -> ${res.status} renvoie l'identifiant visé`);
    }
  }
  // ISOLATION_REPORT=1: statuses returned, route by route (for the QA report).
  if (process.env.ISOLATION_REPORT) console.log([...statuses].map(([k, v]) => `${k} : ${v.sort().join(", ")}`).join("\n"));
  return { leaks, tried: [...new Set(tried)] };
}

describe("isolation, route by route", () => {
  it("another organization reads and changes nothing, on any route", { timeout: 240_000 }, async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    world = await makeWorld();
    const b = world.client();
    const accB = await b.register("secret-b@exemple.fr", { name: "SECRET-ORG-B" });
    await b.ok("POST", "/api/onboarding/example");
    const nlB = await b.ok("POST", "/api/newsletters", { name: "SECRET-NL-B" });
    await b.ok("POST", "/api/exclusions", { kind: "email", values: ["secret-excl-b@exemple.fr"], reason: "SECRET-MOTIF-B" });
    const invB = await b.ok("POST", "/api/team/invitations", { email: "secret-invite-b@exemple.fr", role: "member" });
    await b.ok("POST", `/api/newsletters/${nlB.id}/archive`);

    const a = world.client();
    const accA = await a.register("attaquant@exemple.fr", { name: "Attaquant" });
    await a.ok("POST", "/api/onboarding/example");
    await a.ok("POST", "/api/newsletters", { name: "Lettre A" });

    const memberB = world.db.$client.prepare('SELECT id FROM "member" WHERE organizationId = ?').get(accB.organization.id) as { id: string };
    const wsB = [accB.workspace.id];
    const ids = idsOf(world, wsB, [accB.organization.id, invB.id, memberB.id, accB.workspace.teamId, accB.user.id]);
    const before = snapshot(world, wsB, accB.organization.id, [accB.user.id]);
    const { leaks, tried } = await attackAll(world, a, ids, [
      "SECRET-ORG-B",
      "SECRET-NL-B",
      "secret-excl-b@exemple.fr",
      "SECRET-MOTIF-B",
      "secret-invite-b@exemple.fr",
      "secret-b@exemple.fr",
    ]);
    expect(leaks).toEqual([]);
    expect(snapshot(world, wsB, accB.organization.id, [accB.user.id])).toBe(before);
    expect(tried.length).toBeGreaterThan(80);
    // The attacker stayed in their organization (and never joined B's).
    expect((await a.ok("GET", "/api/account")).organization.id).toBe(accA.organization.id);
  });

  it("agency: a member limited to client X never reaches client Y", { timeout: 240_000 }, async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    world = await makeWorld();
    const o = world.client();
    const acc = await o.register("dir-agence@exemple.fr", { name: "Agence" });
    await o.ok("PATCH", "/api/organization", { type: "agency" });
    await o.ok("PATCH", `/api/clients/${acc.workspace.id}`, { name: "Client X" });
    const y = await o.ok("POST", "/api/clients", { name: "SECRET-CLIENT-Y" });
    await o.ok("POST", "/api/account/switch-workspace", { workspaceId: y.id });
    await o.ok("POST", "/api/onboarding/example");
    await o.ok("POST", "/api/newsletters", { name: "SECRET-NL-Y" });
    await o.ok("POST", "/api/exclusions", { kind: "domain", values: ["secret-y.fr"], reason: "SECRET-MOTIF-Y" });
    await o.ok("POST", "/api/account/switch-workspace", { workspaceId: acc.workspace.id });

    const inv = await o.ok("POST", "/api/team/invitations", { email: "membre-x@exemple.fr", role: "member", workspaceId: acc.workspace.id });
    const m = world.client();
    await m.signUp("membre-x@exemple.fr");
    await m.ok("POST", `/api/invitations/${inv.id}/accept`);
    await m.ok("POST", "/api/newsletters", { name: "Lettre X" });
    expect((await m.ok("GET", "/api/account")).workspaces.map((w: any) => w.name)).toEqual(["Client X"]);

    const teamY = (world.db.$client.prepare("SELECT team_id AS t FROM workspaces WHERE id = ?").get(y.id) as { t: string }).t;
    const ids = idsOf(world, [y.id], [teamY]);
    const before = snapshot(world, [y.id], null, []);
    const { leaks } = await attackAll(world, m, ids, ["SECRET-CLIENT-Y", "SECRET-NL-Y", "secret-y.fr", "SECRET-MOTIF-Y"]);
    expect(leaks).toEqual([]);
    expect(snapshot(world, [y.id], null, [])).toBe(before);
    // The member stayed on X and did not add themselves to Y.
    const macc = await m.ok("GET", "/api/account");
    expect(macc.organization.id).toBe(acc.organization.id);
    expect(macc.workspaces.map((w: any) => w.id)).toEqual([acc.workspace.id]);
  });
});

// ---------- API and MCP ----------
// Same recipe for the public API (/v1) and the MCP server (/mcp): the attacker has their own API key (all
// permissions) and targets, route by route and tool by tool, the identifiers and addresses of the other workspace.
describe("isolation of the public API and MCP (key of another workspace)", () => {
  it("no /v1 route and no MCP tool reaches another organization's workspace", { timeout: 300_000 }, async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { apiClient, injectFetch } = await import("./helpers/api.js");
    const { Client: McpClient, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
    const { API } = await import("../shared/config.js");
    world = await makeWorld({ runtime: { allowPrivateHosts: ["hooks.example.test"] } });
    const b = world.client();
    const accB = await b.register("secret-b@exemple.fr", { name: "SECRET-ORG-B" });
    await b.ok("POST", "/api/onboarding/example");
    const nlB = await b.ok("POST", "/api/newsletters", { name: "SECRET-NL-B" });
    const keyB = await b.ok("POST", "/api/api-keys", { name: "SECRET-CLE-B", scopes: ["lecture", "ecriture", "envoi"] });
    const apiB = apiClient(world, keyB.key);
    await apiB.ok("POST", "/v1/contacts", { contacts: [{ email: "secret-contact-b@exemple.fr", attributes: { note: "SECRET-ATTR-B" } }] });
    await apiB.ok("POST", "/v1/webhooks", { url: "https://hooks.example.test/SECRET-HOOK-B", events: ["send.finished"] });
    await apiB.ok("POST", "/v1/unsubscribes", { email: "secret-desinscrit-b@exemple.fr" });
    // A template of B (rows inserted directly: the isolation is about the identifiers).
    world.db.$client
      .prepare(
        "INSERT INTO api_models (id, workspace_id, newsletter_id, name, cohorts, from_email, from_name, reply_to, created_by, created_at) VALUES (?, ?, ?, ?, '[]', 'b@exemple.fr', 'B', '', ?, ?)",
      )
      .run("mdl_secretB0001", accB.workspace.id, nlB.id, "SECRET-MODELE-B", accB.user.id, new Date().toISOString());

    const a = world.client();
    await a.register("attaquant@exemple.fr", { name: "Attaquant" });
    await a.ok("POST", "/api/onboarding/example");
    const keyA = (await a.ok("POST", "/api/api-keys", { name: "A", scopes: ["lecture", "ecriture", "envoi"] })).key;
    const apiA = apiClient(world, keyA);

    const wsB = [accB.workspace.id];
    const ids = idsOf(world, wsB, [accB.organization.id, accB.user.id, keyB.id, "secret-contact-b@exemple.fr", "secret-b@exemple.fr"]);
    const secrets = [
      "SECRET-ORG-B",
      "SECRET-NL-B",
      "SECRET-CLE-B",
      "SECRET-ATTR-B",
      "SECRET-HOOK-B",
      "SECRET-MODELE-B",
      "secret-contact-b@exemple.fr",
      "secret-desinscrit-b@exemple.fr",
      keyB.key,
      keyB.prefix,
    ];
    const before = snapshot(world, wsB, accB.organization.id, [accB.user.id]);
    const leaks: string[] = [];
    let now = Date.now();
    const routes = ((world.app as any).routeList as { method: string; url: string }[]).filter(
      (r) => r.url.startsWith(`${API.basePath}/`) && r.url !== API.openapiPath,
    );
    expect(routes.length).toBeGreaterThan(30);
    for (const r of routes) {
      const params = r.url.match(/:\w+/g) ?? [];
      for (const id of params.length ? ids : [ids[0]]) {
        now += 61_000;
        vi.setSystemTime(now);
        const url = r.url.replace(/:\w+/g, encodeURIComponent(id)) + (r.method === "GET" ? `?q=${encodeURIComponent(id)}` : "");
        const body =
          r.method === "GET" || r.method === "DELETE"
            ? undefined
            : {
                newsletterId: id,
                cohortId: id,
                cohortIds: [id],
                email: id,
                to: "a@exemple.fr",
                text: "piraté",
                brief: "piraté",
                name: "piraté",
                confirm: true,
                expectedCount: 0,
                axes: [id],
                contacts: [{ email: "pirate@exemple.fr" }],
                instruction: "piraté",
                figures: ["1"],
                url: "https://hooks.example.test/x",
                events: ["send.finished"],
              };
        const res = await apiA.call(r.method, url, body, { "idempotency-key": `k-${now}` });
        const text = JSON.stringify(res.json ?? "");
        // The targeted value itself may come back (echo of the input): only what the attacker did not know counts.
        for (const s of [...secrets, ...ids].filter((x) => x !== id)) if (text.includes(s)) leaks.push(`${r.method} ${url} -> ${res.status} contient « ${s} »`);
        if (res.status < 300 && text.includes(id) && id !== ids[0] && !/@/.test(id))
          leaks.push(`${r.method} ${url} -> ${res.status} renvoie l'identifiant visé`);
      }
    }
    // MCP: each tool, with B's identifiers.
    const client = new McpClient({ name: "attaquant", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${world.services.runtime.publicUrl}${API.mcpPath}`), {
        fetch: injectFetch(world),
        requestInit: { headers: { authorization: `Bearer ${keyA}` } },
      }),
    );
    const tools = (await client.listTools()).tools;
    expect(tools.length).toBeGreaterThan(10);
    for (const t of tools) {
      for (const id of ids) {
        now += 61_000;
        vi.setSystemTime(now);
        const args = {
          newsletterId: id,
          cohortId: id,
          templateId: id,
          email: id,
          to: "a@exemple.fr",
          text: "piraté",
          brief: "piraté",
          q: id,
          expectedCount: 0,
          axes: [id],
          instruction: "piraté",
          confirm: true,
        };
        const res = await client.callTool({ name: t.name, arguments: args }).catch((e: Error) => ({ error: e.message }));
        const text = JSON.stringify(res);
        for (const s of [...secrets, ...ids].filter((x) => x !== id)) if (text.includes(s)) leaks.push(`MCP ${t.name}(${id}) contient « ${s} »`);
      }
    }
    await client.close();
    expect(leaks).toEqual([]);
    expect(snapshot(world, wsB, accB.organization.id, [accB.user.id])).toBe(before);
  });
});
// ---------- end of API and MCP ----------
