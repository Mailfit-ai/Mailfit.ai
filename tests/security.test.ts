import { afterEach, describe, expect, it, vi } from "vitest";
import { ACCOUNT, AI_LIMITS, AUTH, DEFAULT_PLAN, LIMITS, PLANS, SECURITY, aiCallsPerMonth, planOf, PUBLIC_SITE } from "../shared/config.js";
import { makeWorld, type Client, type World } from "./helpers/world.js";
import { mockFetch } from "./helpers/http.js";
import { ExclusionSet, isValidDomainPattern } from "../server/exclusions/filter.js";
import { mongodbSource } from "../server/connectors/sources/mongodb.js";
import { isBlockedAddress } from "../server/security/hosts.js";
import { encryptJson } from "../server/security/crypto.js";
import { brandPreview } from "../server/brand/service.js";
import { EMPTY_BRAND } from "../server/brand/defaults.js";
import { cliEnv, resolveProvider } from "../server/ai/provider.js";
import { readRuntime } from "../server/env.js";
import { audienceCacheSize, loadAudience } from "../server/audience/service.js";
import { AI } from "../shared/config.js";

// Production requires a product email driver (never called here: the tests write to the log).
const PROD_MAIL = { MAIL_DRIVER: "resend", MAIL_FROM: "Produit <bonjour@exemple.fr>", MAIL_RESEND_API_KEY: "re_test_jamais_utilisee" };

// One attack per flaw from the security review of 21/12/2026: each one succeeded before the fix.

let world: World;
afterEach(async () => world?.close());

async function orgWithMember(w: World, role: "admin" | "member", prefix: string) {
  const owner = w.client();
  await owner.register(`patron@${prefix}.example`, { name: `Org ${prefix}`, type: "company" });
  const inv = await owner.ok("POST", "/api/team/invitations", { email: `${role}@${prefix}.example`, role });
  const m = w.client();
  await m.signUp(`${role}@${prefix}.example`);
  await m.ok("POST", `/api/invitations/${inv.id}/accept`);
  return { owner, m };
}

describe("1. login attempt limit", () => {
  it("failed attempts from one IP address do not block another one's login", async () => {
    world = await makeWorld({ rateLimit: true });
    await world.client("203.0.113.10").signUp("victime1@example.com");
    const attacker = world.client("198.51.100.7");
    for (let i = 0; i < AUTH.signInMaxAttempts + 1; i++)
      await attacker.call("POST", "/api/auth/sign-in/email", { email: "autre1@example.com", password: "xxxxxxxxxxxx" });
    expect((await world.client("203.0.113.11").signIn("victime1@example.com")).status).toBe(200);
  });

  it("an X-Forwarded-For sent by the browser does not bypass the limit", async () => {
    world = await makeWorld({ rateLimit: true });
    await world.client("203.0.113.20").signUp("cible2@example.com");
    const statuses: number[] = [];
    for (let i = 0; i < AUTH.signInMaxAttempts + 2; i++)
      statuses.push(
        (
          await world
            .client("198.51.100.8")
            .call("POST", "/api/auth/sign-in/email", { email: "cible2@example.com", password: `essai-${i}-xxxx` }, { "x-forwarded-for": `10.1.${i}.1` })
        ).status,
      );
    expect(statuses.at(-1)).toBe(429);
  });

  it("limit per targeted email address, even with many IP addresses", async () => {
    world = await makeWorld({ rateLimit: true });
    await world.client("203.0.113.30").signUp("cible3@example.com");
    const statuses: number[] = [];
    for (let i = 0; i < AUTH.signInMaxAttemptsPerEmail + 1; i++)
      statuses.push(
        (await world.client(`192.0.2.${i + 1}`).call("POST", "/api/auth/sign-in/email", { email: "cible3@example.com", password: `essai-${i}-xxxx` })).status,
      );
    expect(statuses.slice(0, AUTH.signInMaxAttemptsPerEmail).every((s) => s === 401)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });
});

describe("2. domain exclusion without regular expressions", () => {
  it("a trapped pattern no longer freezes the process", () => {
    const set = new ExclusionSet([{ kind: "domain", value: `${"*".repeat(18)}!` }]);
    const t = Date.now();
    expect(set.reason("jean@entreprise-exemple.fr")).toBeNull();
    expect(Date.now() - t).toBeLessThan(50);
  }, 2000);

  it("common patterns work and the input is validated", async () => {
    const set = new ExclusionSet([
      { kind: "domain", value: "*.exemple.fr" },
      { kind: "domain", value: "test*" },
      { kind: "domain", value: "concurrent.com" },
    ]);
    expect(set.reason("a@news.exemple.fr")).toBe("domaine exclu");
    expect(set.reason("a@testeur.io")).toBe("domaine exclu");
    expect(set.reason("a@app.concurrent.com")).toBe("domaine exclu");
    expect(set.reason("a@exemple.com")).toBeNull();
    expect(isValidDomainPattern("**a")).toBe(false);
    expect(isValidDomainPattern("*")).toBe(false);
    world = await makeWorld();
    const c = world.client();
    await c.register("o@excl.example", { name: "Excl" });
    const bad = await c.post("/api/exclusions", { kind: "domain", values: [`${"*".repeat(14)}!`] });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatch(/Domaine invalide/);
    expect((await c.post("/api/exclusions", { kind: "domain", values: ["*.exemple.fr"] })).status).toBe(200);
  });
});

describe("3. capped AI cost", () => {
  it("monthly call cap per organization, proportional to the plan", async () => {
    world = await makeWorld();
    const c = world.client();
    const acc = await c.register("o@ia.example", { name: "IA" });
    const limit = aiCallsPerMonth(planOf(DEFAULT_PLAN));
    expect((await c.ok("GET", "/api/account")).quota.ai).toMatchObject({ used: 0, limit });
    const ins = world.db.$client.prepare("INSERT INTO ai_usage (org_id, month, workspace_id, task, created_at) VALUES (?, ?, ?, 'chat', ?)");
    const now = new Date();
    world.db.$client.transaction(() => {
      for (let i = 0; i < limit; i++) ins.run(acc.organization.id, now.toISOString().slice(0, 7), acc.workspace.id, now.toISOString());
    })();
    const r = await c.post("/api/brand/analyze", { samples: ["<html><body>Bonjour</body></html>"] });
    expect(r.status).toBe(429);
    expect(r.json.code).toBe("aiMonthlyCap");
  });

  it("rate limit on the routes that call the AI", async () => {
    world = await makeWorld();
    const c = world.client();
    await c.register("o@debit.example", { name: "Débit" });
    const statuses: number[] = [];
    for (let i = 0; i < AI_LIMITS.routeMaxRequests + 1; i++) statuses.push((await c.post("/api/brand/analyze", { samples: [] })).status);
    expect(statuses.slice(0, AI_LIMITS.routeMaxRequests).every((s) => s === 400)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });

  it("number of organizations created per account capped", async () => {
    world = await makeWorld();
    const c = world.client();
    await c.register("o@orgs.example", { name: "O1" });
    // The organizations already created move to a paid plan (only one free one per account).
    const paid = () => world.db.$client.prepare("UPDATE org_profiles SET plan = ?").run(PLANS.find((p) => !p.free)!.id);
    for (let i = 2; i <= ACCOUNT.maxOwnedOrganizations; i++) {
      paid();
      await c.ok("POST", "/api/account/organization", { name: `O${i}`, type: "company" });
    }
    paid();
    const r = await c.post("/api/account/organization", { name: "Une de trop", type: "company" });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe("tooManyOrganizations");
  });

  it("a single free-plan organization per account", async () => {
    world = await makeWorld();
    const c = world.client();
    await c.register("o@gratuit.example", { name: "G1" });
    const r = await c.post("/api/account/organization", { name: "G2", type: "company" });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe("oneFreeOrganization");
    expect(ACCOUNT.maxFreeOrganizations).toBe(1);
  });
});

describe("5. no request to the internal network", () => {
  it("internal addresses recognized (IPv4 and IPv6)", () => {
    for (const ip of [
      "127.0.0.1",
      "10.2.3.4",
      "172.20.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "::",
      "fe80::1",
      "fd00:ec2::254",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "64:ff9b::a9fe:a9fe",
    ])
      expect(isBlockedAddress(ip), ip).toBe(true);
    for (const ip of ["8.8.8.8", "2a00:1450:4007:80e::200e"]) expect(isBlockedAddress(ip), ip).toBe(false);
  });

  it("MongoDB: loopback, metadata and private network refused, identical error whether the port is open or closed", async () => {
    const deps = mockFetch(() => ({ body: {} })).deps;
    const msg = async (uri: string) => {
      const t = Date.now();
      const e = await mongodbSource.test({ uri, database: "d", collection: "c", mapping: "email=email" }, deps).catch((x: Error) => x);
      return { message: (e as Error).message, ms: Date.now() - t };
    };
    const results = await Promise.all(
      [
        "mongodb://127.0.0.1:27016/",
        "mongodb://127.0.0.1:1/",
        "mongodb://169.254.169.254/",
        "mongodb://[::1]:27017/",
        "mongodb://u:p@10.0.0.5,localhost/x",
        "mongodb://exemple.com/?proxyHost=127.0.0.1",
      ].map(msg),
    );
    expect(new Set(results.map((r) => r.message)).size).toBe(1);
    expect(results[0].message).toMatch(/connexion impossible/);
    expect(Math.max(...results.map((r) => r.ms))).toBeLessThan(1000);
  });

  it("PostHog: the host is a closed choice, checked by the server", async () => {
    const { deps, calls } = mockFetch(() => ({ body: { results: [[1]] } }));
    world = await makeWorld({ deps });
    const c = world.client();
    await c.register("o@ph.example", { name: "PH" });
    const r = await c.post("/api/connections/test", { provider: "posthog", config: { apiKey: "phx_x", projectId: "1", host: "http://127.0.0.1:5310" } });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe("invalidOption");
    expect(calls).toHaveLength(0);
  });
});

describe("6. a saved key does not go elsewhere", () => {
  async function withPosthog() {
    const fx = mockFetch(() => ({ body: { results: [[1]] } }));
    world = await makeWorld({ deps: fx.deps });
    const c = world.client();
    const acc = await c.register("o@cle.example", { name: "Clé" });
    world.db.$client
      .prepare(
        "INSERT INTO connections (id, workspace_id, kind, provider, label, config_enc, status, record_count, summary, position, created_at) VALUES ('cn_x', ?, 'source', 'posthog', 'PH', ?, 'ok', 0, '{}', 0, '2026-12-21')",
      )
      .run(acc.workspace.id, encryptJson({ apiKey: "phx_SECRET_DU_CLIENT", projectId: "1", host: "https://eu.posthog.com" }, world.services.masterKey));
    return { c, calls: fx.calls };
  }

  it("changing the host requires entering the key again", async () => {
    const { c, calls } = await withPosthog();
    const r = await c.post("/api/connections/test", { provider: "posthog", connectionId: "cn_x", config: { host: "https://us.posthog.com", projectId: "1" } });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe("secretRequired");
    const p = await c.patch("/api/connections/cn_x", { config: { host: "https://us.posthog.com" } });
    expect(p.status).toBe(400);
    expect(calls).toHaveLength(0);
    // With the key entered again, the new key goes to the new host.
    const ok = await c.post("/api/connections/test", {
      provider: "posthog",
      connectionId: "cn_x",
      config: { host: "https://us.posthog.com", projectId: "1", apiKey: "phx_nouvelle" },
    });
    expect(ok.json.ok).toBe(true);
    expect(String(calls[0].url)).toMatch(/^https:\/\/us\.posthog\.com/);
    expect(JSON.stringify(calls[0].init.headers)).not.toContain("SECRET_DU_CLIENT");
  });

  it("another provider does not reuse the saved configuration", async () => {
    const { c, calls } = await withPosthog();
    const r = await c.post("/api/connections/test", { provider: "stripe", connectionId: "cn_x", config: {} });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe("providerChanged");
    expect(calls).toHaveLength(0);
  });
});

describe("7. Better Auth routes on an allowlist", () => {
  it("an administrator can no longer use Better Auth to bypass PERMISSIONS", async () => {
    world = await makeWorld();
    const { owner, m: adm } = await orgWithMember(world, "admin", "ba");
    const inv = await owner.ok("POST", "/api/team/invitations", { email: "mem@ba.example", role: "member" });
    const mem = world.client();
    await mem.signUp("mem@ba.example");
    await mem.ok("POST", `/api/invitations/${inv.id}/accept`);
    const orgId = (await owner.ok("GET", "/api/account")).organization.id;
    const memId = (await owner.ok("GET", "/api/team")).members.find((x: any) => x.email === "mem@ba.example").id;
    expect((await adm.post("/api/auth/organization/update-member-role", { memberId: memId, role: "admin", organizationId: orgId })).status).toBe(404);
    expect((await adm.post("/api/auth/organization/invite-member", { email: "x@ba.example", role: "admin", organizationId: orgId })).status).toBe(404);
    expect((await mem.get(`/api/auth/organization/get-full-organization?organizationId=${orgId}`)).status).toBe(404);
    expect((await mem.ok("GET", "/api/account")).role).toBe("member");
    // What the interface needs always goes through.
    expect((await mem.get("/api/auth/get-session")).status).toBe(200);
    expect((await mem.post("/api/auth/sign-out")).status).toBe(200);
  });
});

describe("8. unsubscribes cannot be deleted", () => {
  it("neither a member nor the owner can delete an unsubscribe", async () => {
    world = await makeWorld();
    const { owner, m } = await orgWithMember(world, "member", "desinscr");
    const ws = (await owner.ok("GET", "/api/account")).workspace.id;
    world.db.$client
      .prepare(
        "INSERT INTO exclusions (id, workspace_id, kind, value, reason, created_at) VALUES ('ex_1', ?, 'unsubscribed', 'parti@client.example', 'brevo', '2026-12-21')",
      )
      .run(ws);
    world.db.$client
      .prepare(
        "INSERT INTO exclusions (id, workspace_id, kind, value, reason, created_at) VALUES ('ex_2', ?, 'email', 'test@client.example', '', '2026-12-21')",
      )
      .run(ws);
    for (const who of [m, owner]) {
      const r = await who.del("/api/exclusions/ex_1");
      expect(r.status).toBe(403);
      expect(r.json.code).toBe("unsubscribedLocked");
    }
    expect((await m.del("/api/exclusions/ex_2")).status).toBe(200);
    expect((await owner.ok("GET", "/api/exclusions")).map((e: any) => e.id)).toEqual(["ex_1"]);
  });
});

describe("10. brand values never injected into the HTML", () => {
  const evil = 'red"><a href="https://phishing.example/login">Cliquez ici</a><span style="display:none';

  it("the input refuses a color that is not hexadecimal", async () => {
    world = await makeWorld();
    const c = world.client();
    await c.register("o@marque.example", { name: "Marque" });
    const profile = (await c.ok("GET", "/api/brand")).profile;
    const r = await c.put("/api/brand", { profile: { ...profile, colors: { ...profile.colors, accent: evil } } });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/colors\.accent/);
    const f = await c.put("/api/brand", { profile: { ...profile, fontFamily: "Arial; background:url(https://pisteur.example/x)" } });
    expect(f.status).toBe(400);
  });

  it("at render time, every value (even old or coming from the AI) is validated then escaped", () => {
    const html = brandPreview({
      ...EMPTY_BRAND,
      colors: { ...EMPTY_BRAND.colors, accent: evil, text: "expression(alert(1))" },
      fontFamily: "Arial; background:url(https://pisteur.example/x)",
      logoUrl: 'https://cdn.example/l.png" onerror="alert(1)',
      footerText: "<script>alert(1)</script>",
      signOff: '<img src=x onerror="alert(1)">',
      unsubscribeUrl: "javascript:alert(1)",
    });
    expect(html).not.toContain("phishing.example");
    expect(html).not.toContain("pisteur.example");
    expect(html).not.toContain("expression(");
    // The text may quote "onerror=", never as an attribute of a real tag.
    expect(html).not.toMatch(/<img[^>]*onerror/);
    expect(html).not.toContain('onerror="');
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("javascript:");
  });
});

describe("12. claude -p mode", () => {
  it("never chosen on its own, refused in production, minimal environment", () => {
    expect(resolveProvider({ anthropicApiKey: "", aiMode: "" }).mode).toBe("demo");
    expect(resolveProvider({ anthropicApiKey: "", aiMode: "claude-cli" }).mode).toBe("claude-cli");
    expect(() => resolveProvider({ anthropicApiKey: "", aiMode: "", production: true })).toThrow(/ANTHROPIC_API_KEY or OPENROUTER_API_KEY/);
    expect(() => resolveProvider({ anthropicApiKey: "sk-test", aiMode: "claude-cli", production: true })).toThrow(/refused/);
    expect(resolveProvider({ anthropicApiKey: "sk-test", aiMode: "", production: true }).mode).toBe("anthropic");
    const env = cliEnv({
      PATH: "/usr/bin",
      HOME: "/Users/x",
      MASTER_KEY: "k",
      BETTER_AUTH_SECRET: "s",
      ANTHROPIC_API_KEY: "a",
      OPENROUTER_API_KEY: "o",
      AWS_SECRET_ACCESS_KEY: "b",
    });
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/Users/x" });
    expect(AI.cli.isolationArgs).toEqual(expect.arrayContaining(["--safe-mode", "--strict-mcp-config", "--tools", "--no-session-persistence"]));
  });
});

describe("13. sessions and password", () => {
  it("a reset closes the open sessions", async () => {
    world = await makeWorld();
    await world.client().signUp("reset@example.com");
    const victim = world.client();
    await victim.signIn("reset@example.com");
    expect((await victim.get("/api/account")).json.authenticated).toBe(true);
    await world.client().post("/api/auth/request-password-reset", { email: "reset@example.com", redirectTo: "/reinitialiser" });
    const token = new URL(world.resetLinks[0].url).pathname.split("/").pop();
    expect((await world.client().post("/api/auth/reset-password", { newPassword: "nouveau-mot-de-passe-1", token })).status).toBe(200);
    expect((await victim.get("/api/account")).json.authenticated).toBe(false);
  });
});

describe("16. size and memory", () => {
  it("low default limit, bounded names", async () => {
    world = await makeWorld();
    const c = world.client();
    await c.register("o@taille.example", { name: "Taille" });
    expect((await c.post("/api/newsletters", { name: "x".repeat(LIMITS.bodyBytes + 10) })).status).toBe(413);
    expect((await c.post("/api/newsletters", { name: "x".repeat(LIMITS.nameChars + 1) })).status).toBe(400);
    const big = await world
      .client()
      .call("POST", "/api/auth/sign-up/email", { email: "gros@example.com", password: "mot-de-passe-solide", name: "x".repeat(AUTH.nameMaxChars + 1) });
    expect(big.status).toBe(400);
    // The CSV import keeps an upper limit.
    const csv = `email,plan\n${Array.from({ length: 12_000 }, (_, i) => `p${i}@exemple-import.fr,Grow`).join("\n")}`;
    expect(csv.length).toBeGreaterThan(LIMITS.bodyBytes);
    expect((await c.post("/api/connections", { provider: "csv", label: "Import", config: { content: csv } })).status).toBe(200);
  });

  it("bounded in-memory audiences", async () => {
    world = await makeWorld();
    for (let i = 0; i < LIMITS.audienceCacheEntries + 5; i++) {
      const ctx = { workspace: { id: `ws_borne_${i}` }, scope: { all: () => [], prepare: () => ({ all: () => [] }) }, deps: { now: () => new Date() } } as any;
      loadAudience(ctx);
    }
    expect(audienceCacheSize()).toBeLessThanOrEqual(LIMITS.audienceCacheEntries);
  });
});

describe("17. information leaks", () => {
  it("a 500 error returns a reference, not the internal message", async () => {
    world = await makeWorld();
    const c = world.client();
    const acc = await c.register("o@err.example", { name: "Err" });
    world.db.$client
      .prepare(
        "INSERT INTO newsletters (id, workspace_id, name, brief, cohorts, questions, status, created_at, updated_at) VALUES ('nl_casse', ?, 'x', '{casse', '[]', '[]', 'draft', '2026-12-21', '2026-12-21')",
      )
      .run(acc.workspace.id);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await c.get("/api/newsletters/nl_casse");
    spy.mockRestore();
    expect(r.status).toBe(500);
    expect(r.json.ref).toMatch(/^[0-9a-f]{8}$/);
    expect(r.json.error).not.toMatch(/JSON|position|Unexpected/i);
  });

  it("a provider's error does not copy its response", async () => {
    const { deps } = mockFetch(() => ({ status: 401, body: { error: { message: "détail interne du fournisseur req_8f2" } } }));
    world = await makeWorld({ deps });
    const c = world.client();
    await c.register("o@fournisseur.example", { name: "F" });
    const r = await c.post("/api/connections/test", { provider: "stripe", config: { apiKey: "rk_test_x" } });
    expect(r.json.ok).toBe(false);
    expect(r.json.error).toMatch(/clé est refusée/);
    expect(r.json.error).not.toContain("req_8f2");
  });

  it("/api/team: other people's emails only for whoever manages the team", async () => {
    world = await makeWorld();
    const { owner, m } = await orgWithMember(world, "member", "equipe");
    const seenByMember = (await m.ok("GET", "/api/team")).members;
    expect(seenByMember.find((x: any) => x.you).email).toBe("member@equipe.example");
    expect(seenByMember.find((x: any) => !x.you).email).toBe("");
    expect((await owner.ok("GET", "/api/team")).members.map((x: any) => x.email).sort()).toEqual(["member@equipe.example", "patron@equipe.example"]);
  });
});

describe("going live: URLs, cookie, headers", () => {
  it("URLs read from the environment, local values by default", () => {
    const local = readRuntime({});
    expect(local.publicUrl).toBe("http://127.0.0.1:5311");
    expect(local.allowedOrigins).toEqual(expect.arrayContaining(["http://127.0.0.1:5311", "http://localhost:5311"]));
    const prod = readRuntime({ ...PROD_MAIL, NODE_ENV: "production", PUBLIC_URL: "https://app.exemple.fr/", LANDING_URL: "https://exemple.fr" });
    expect(prod).toMatchObject({
      publicUrl: "https://app.exemple.fr",
      landingUrl: "https://exemple.fr",
      https: true,
      allowedOrigins: ["https://app.exemple.fr"],
      trustProxy: false,
    });
    expect(local.landingUrl).toBe(PUBLIC_SITE.local);
    // Without LANDING_URL, production links to the public site from the central configuration.
    expect(readRuntime({ ...PROD_MAIL, NODE_ENV: "production", PUBLIC_URL: "https://app.exemple.fr" }).landingUrl).toBe(PUBLIC_SITE.production);
    expect(readRuntime({ TRUST_PROXY: "10.0.0.1" }).trustProxy).toEqual(["10.0.0.1"]);
    expect(() => readRuntime({ ...PROD_MAIL, NODE_ENV: "production", AUTH_RATE_LIMIT: "off" })).toThrow(/refused in production/);
  });

  it("HTTPS: Secure cookie, HSTS, invitation link on the public URL", async () => {
    world = await makeWorld({ runtime: readRuntime({ ...PROD_MAIL, NODE_ENV: "production", PUBLIC_URL: "https://app.exemple.fr" }) });
    const c = world.client();
    await c.call("POST", "/api/auth/sign-up/email", { email: "https@example.com", password: "mot-de-passe-solide", name: "H" });
    // The session opens on the click on the verification link.
    const r = await c.verifyEmail("https@example.com");
    expect(String(r.headers["set-cookie"])).toMatch(/; Secure/i);
    await c.ok("POST", "/api/account/organization", { name: "H", type: "company" });
    const inv = await c.ok("POST", "/api/team/invitations", { email: "x@example.com", role: "member" });
    expect(inv.link).toMatch(/^https:\/\/app\.exemple\.fr\/invitation\//);
    const meta = await c.get("/api/meta");
    expect(meta.headers["strict-transport-security"]).toMatch(/max-age=/);
    // A local origin is no longer accepted in production.
    expect((await world.client().call("POST", "/api/newsletters", {}, { origin: "http://127.0.0.1:5311" })).status).toBe(403);
  });

  it("security headers on every response", async () => {
    world = await makeWorld();
    const r = await world.client().get("/api/meta");
    expect(r.headers["x-frame-options"]).toBe("DENY");
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(r.headers["referrer-policy"]).toBe(SECURITY.referrerPolicy);
    expect(r.headers["content-security-policy"]).toBe(SECURITY.apiCsp);
    expect(r.headers["strict-transport-security"]).toBeUndefined();
  });
});

describe("deletions and audit log", () => {
  it("deleting an organization: owner only, name typed in, all the data", async () => {
    world = await makeWorld();
    const { owner, m: adm } = await orgWithMember(world, "admin", "suppr");
    const acc = await owner.ok("GET", "/api/account");
    await owner.ok("POST", "/api/newsletters", { name: "À effacer" });
    await owner.ok("POST", "/api/exclusions", { kind: "email", values: ["x@y.fr"] });
    expect((await adm.call("DELETE", "/api/organization", { confirmName: "Org suppr" })).status).toBe(403);
    expect((await owner.call("DELETE", "/api/organization", { confirmName: "Mauvais nom" })).status).toBe(400);
    expect((await owner.call("DELETE", "/api/organization", { confirmName: "Org suppr" })).status).toBe(200);
    const left = (t: string, col: string, v: string) => (world.db.$client.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE ${col} = ?`).get(v) as { n: number }).n;
    expect(left("newsletters", "workspace_id", acc.workspace.id)).toBe(0);
    expect(left("exclusions", "workspace_id", acc.workspace.id)).toBe(0);
    expect(left("workspaces", "org_id", acc.organization.id)).toBe(0);
    expect(left('"member"', "organizationId", acc.organization.id)).toBe(0);
    expect(left('"organization"', "id", acc.organization.id)).toBe(0);
    expect((await owner.ok("GET", "/api/account")).organization).toBeNull();
  });

  it("deleting one's account: password asked, refused for an owner", async () => {
    world = await makeWorld();
    const c: Client = world.client();
    await c.register("partant@example.com", { name: "Partant" });
    expect((await c.call("DELETE", "/api/account", { password: "mot-de-passe-solide" })).status).toBe(409);
    await c.ok("DELETE", "/api/organization", { confirmName: "Partant" });
    expect((await c.call("DELETE", "/api/account", { password: "faux-mot-de-passe" })).status).toBe(403);
    expect((await c.call("DELETE", "/api/account", { password: "mot-de-passe-solide" })).status).toBe(200);
    expect((await world.client().signIn("partant@example.com")).status).toBe(401);
  });

  it("log: invitations, integrations; read by owner and administrator only", async () => {
    world = await makeWorld();
    const { owner, m } = await orgWithMember(world, "member", "audit");
    const conn = await owner.ok("POST", "/api/connections", { provider: "csv", label: "Fichier", config: { content: "email\na@b.fr" } });
    await owner.ok("POST", `/api/connections/${conn.id}/disconnect`);
    const log = await owner.ok("GET", "/api/audit");
    expect(log.map((e: any) => e.action)).toEqual(["integration.disconnect", "integration.connect", "member.invite"]);
    expect(log[2]).toMatchObject({ target: "member@audit.example (member)", user: "patron" });
    expect((await m.get("/api/audit")).status).toBe(403);
  });
});
