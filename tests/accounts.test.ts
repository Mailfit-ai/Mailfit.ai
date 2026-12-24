import { AUTH, DEFAULT_PLAN, planOf } from "../shared/config.js";
import { PORTS } from "../shared/config.js";
import { afterEach, describe, expect, it } from "vitest";
import { makeWorld, type World } from "./helpers/world.js";

let world: World;
afterEach(async () => world?.close());

describe("accounts (Better Auth)", () => {
  it("sign-up, httpOnly SameSite cookie, session, sign-out, sign-in again", async () => {
    world = await makeWorld();
    const c = world.client();
    const up = await c.call("POST", "/api/auth/sign-up/email", { email: "ana@example.com", password: "mot-de-passe-solide", name: "Ana" });
    expect(up.status).toBe(200);
    // No session before the address is verified; the link opens the session.
    expect(String(up.headers["set-cookie"] ?? "")).not.toContain(`${AUTH.cookiePrefix}.session_token=`);
    const r = await c.verifyEmail("ana@example.com");
    expect(r.status).toBe(302);
    const cookie = String(r.headers["set-cookie"]);
    expect(cookie).toContain(`${AUTH.cookiePrefix}.session_token=`);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    // The password is never stored in plain text.
    expect(JSON.stringify(world.db.$client.prepare('SELECT * FROM "account"').all())).not.toContain("mot-de-passe-solide");

    expect((await c.get("/api/account")).json).toMatchObject({ authenticated: true, organization: null });
    await c.ok("POST", "/api/account/organization", { name: "Acme", type: "company" });
    const acc = (await c.get("/api/account")).json;
    expect(acc).toMatchObject({ organization: { name: "Acme", type: "company" }, role: "owner", workspace: { name: "Acme" } });
    expect(acc.quota).toMatchObject({ plan: DEFAULT_PLAN, limit: planOf(DEFAULT_PLAN).personalizationsPerMonth, used: 0 });

    await c.post("/api/auth/sign-out");
    expect((await c.get("/api/account")).json).toEqual({ authenticated: false });
    expect((await c.get("/api/newsletters")).status).toBe(401);
    expect((await c.signIn("ana@example.com", "mauvais-mot-de-passe")).status).toBe(401);
    expect((await c.signIn("ana@example.com")).status).toBe(200);
    expect((await c.get("/api/newsletters")).status).toBe(200);
  });

  it("refuses a password that is too short", async () => {
    world = await makeWorld();
    const r = await world.client().call("POST", "/api/auth/sign-up/email", { email: "a@example.com", password: "court", name: "A" });
    expect(r.status).toBe(400);
  });

  it("limits sign-in attempts", async () => {
    world = await makeWorld({ rateLimit: true });
    const c = world.client();
    await c.signUp("bob@example.com");
    const attacker = world.client();
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++)
      statuses.push(
        (await attacker.call("POST", "/api/auth/sign-in/email", { email: "bob@example.com", password: "faux-mot-de-passe" }, { "x-forwarded-for": "10.0.0.9" }))
          .status,
      );
    expect(statuses.slice(0, 5).every((s) => s === 401)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });

  it("password reset: the link goes to the local log, no email", async () => {
    world = await makeWorld();
    const c = world.client();
    await c.signUp("cle@example.com");
    await c.post("/api/auth/sign-out");
    const r = await c.post("/api/auth/request-password-reset", { email: "cle@example.com", redirectTo: "/reinitialiser" });
    expect(r.status).toBe(200);
    expect(world.resetLinks).toHaveLength(1);
    expect(world.resetLinks[0].url).toMatch(/reset-password/);
  });

  it("refuses a write from an unknown origin (CSRF)", async () => {
    world = await makeWorld();
    const c = world.client();
    await c.register("o@example.com", { name: "Org" });
    const r = await c.call("POST", "/api/newsletters", { name: "x" }, { origin: "https://attaquant.example" });
    expect(r.status).toBe(403);
    const r2 = await c.call("POST", "/api/auth/sign-out", {}, { origin: "https://attaquant.example" });
    expect(r2.status).toBe(403);
  });

  it("accepts a write from localhost as from 127.0.0.1 (same machine)", async () => {
    world = await makeWorld();
    const c = world.client();
    await c.register("l@example.com", { name: "Org" });
    for (const host of PORTS.browserHosts) {
      const r = await c.call("POST", "/api/newsletters", { name: "x" }, { origin: `http://${host}:${PORTS.web}` });
      expect(r.status).toBe(200);
    }
  });
});

describe("isolation between organizations", () => {
  it("A neither reads nor changes the newsletter, integration, contact or send of B", async () => {
    world = await makeWorld();
    const a = world.client();
    const b = world.client();
    await a.register("a@example.com", { name: "A" });
    await b.register("b@example.com", { name: "B" });
    await b.ok("POST", "/api/onboarding/example");
    const nl = await b.ok("POST", "/api/newsletters", { name: "Secrète" });
    const conn = (await b.ok("GET", "/api/connections"))[0];
    const contacts = await b.ok("GET", "/api/contacts?limit=5");
    expect(contacts.total).toBeGreaterThan(0);
    const excl = await b.ok("POST", "/api/exclusions", { kind: "email", values: ["x@example.com"] });
    expect(excl).toBeTruthy();
    const exclusionsB = await b.ok("GET", "/api/exclusions");
    const exclId = exclusionsB[0].id;

    // A sees nothing.
    expect(await a.ok("GET", "/api/newsletters")).toEqual([]);
    expect(await a.ok("GET", "/api/connections")).toEqual([]);
    expect((await a.ok("GET", "/api/contacts?limit=5")).total).toBe(0);
    expect(await a.ok("GET", "/api/exclusions")).toEqual([]);
    expect(await a.ok("GET", "/api/stats")).toEqual([]);
    // A cannot touch anything, even with the identifiers.
    for (const [m, u, body] of [
      ["GET", `/api/newsletters/${nl.id}`],
      ["PATCH", `/api/newsletters/${nl.id}`, { name: "piratée" }],
      ["DELETE", `/api/newsletters/${nl.id}`],
      ["POST", `/api/newsletters/${nl.id}/messages`, { text: "bonjour" }],
      ["GET", `/api/newsletters/${nl.id}/preflight`],
      ["POST", `/api/newsletters/${nl.id}/send`, { confirm: true, expectedCount: 0 }],
      ["POST", `/api/newsletters/${nl.id}/test`, { cohortId: "x", to: "a@example.com" }],
      ["GET", `/api/stats/${nl.id}`],
      ["PATCH", `/api/connections/${conn.id}`, { label: "piratée" }],
      ["POST", `/api/connections/${conn.id}/sync`],
      ["DELETE", `/api/connections/${conn.id}`],
      ["DELETE", `/api/exclusions/${exclId}`],
    ] as [string, string, unknown?][]) {
      const r = await a.call(m, u, body);
      expect([404, 200].includes(r.status) && (r.status === 404 || r.json === null), `${m} ${u} -> ${r.status} ${JSON.stringify(r.json)}`).toBe(true);
    }
    // On B's side, everything is intact.
    expect((await b.ok("GET", `/api/newsletters/${nl.id}`)).name).toBe("Secrète");
    expect((await b.ok("GET", "/api/connections"))[0].label).toBe(conn.label);
    expect(await b.ok("GET", "/api/exclusions")).toHaveLength(exclusionsB.length);
    // Switching to B's workspace is refused.
    const wsB = (await b.ok("GET", "/api/account")).workspace.id;
    expect((await a.post("/api/account/switch-workspace", { workspaceId: wsB })).status).toBe(404);
  });
});

describe("team and agency", () => {
  it("invitation by copyable link, roles, member limited to some client workspaces", async () => {
    world = await makeWorld();
    const owner = world.client();
    await owner.register("dir@agence.example", { name: "Agence", type: "agency", firstWorkspaceName: "Client Un" });
    const client2 = await owner.ok("POST", "/api/clients", { name: "Client Deux" });
    const acc = await owner.ok("GET", "/api/account");
    expect(acc.workspaces.map((w: any) => w.name)).toEqual(["Client Un", "Client Deux"]);
    const ws1 = acc.workspaces[0].id;
    // One newsletter in each client workspace.
    await owner.ok("POST", "/api/newsletters", { name: "N1" });
    await owner.ok("POST", "/api/account/switch-workspace", { workspaceId: client2.id });
    await owner.ok("POST", "/api/newsletters", { name: "N2" });

    // Invite a member limited to client 2: the link is returned, no email is sent.
    const inv = await owner.ok("POST", "/api/team/invitations", { email: "membre@agence.example", role: "member", workspaceId: client2.id });
    expect(inv.link).toMatch(/\/invitation\//);
    const invId = inv.link.split("/").pop();
    const anon = world.client();
    expect((await anon.get(`/api/invitations/${invId}`)).json).toMatchObject({ email: "membre@agence.example", organization: "Agence" });

    const m = world.client();
    await m.signUp("membre@agence.example");
    await m.ok("POST", `/api/invitations/${invId}/accept`);
    const macc = await m.ok("GET", "/api/account");
    expect(macc.role).toBe("member");
    expect(macc.workspaces.map((w: any) => w.name)).toEqual(["Client Deux"]);
    expect((await m.ok("GET", "/api/newsletters")).map((n: any) => n.name)).toEqual(["N2"]);
    expect((await m.post("/api/account/switch-workspace", { workspaceId: ws1 })).status).toBe(404);
    // A member manages neither integrations, nor the team, nor client workspaces.
    expect((await m.post("/api/connections", { provider: "example" })).status).toBe(403);
    expect((await m.post("/api/team/invitations", { email: "x@agence.example", role: "member" })).status).toBe(403);
    expect((await m.post("/api/clients", { name: "Client Trois" })).status).toBe(403);
    expect((await m.ok("GET", "/api/clients")).map((w: any) => w.name)).toEqual(["Client Deux"]);

    // The owner opens client 1 to the member.
    const team = await owner.ok("GET", "/api/team");
    const member = team.members.find((x: any) => x.email === "membre@agence.example");
    await owner.ok("PATCH", `/api/team/members/${member.id}`, { workspaceIds: [ws1, client2.id] });
    expect((await m.ok("GET", "/api/account")).workspaces).toHaveLength(2);
    // Then promotes them to admin: they see everything and manage the team.
    await owner.ok("PATCH", `/api/team/members/${member.id}`, { role: "admin" });
    expect((await m.post("/api/team/invitations", { email: "y@agence.example", role: "member", workspaceId: ws1 })).status).toBe(200);
    // An admin does not change the organization type.
    expect((await m.patch("/api/organization", { type: "company" })).status).toBe(403);
  });

  it("business: a single workspace, no client workspaces screen", async () => {
    world = await makeWorld();
    const o = world.client();
    await o.register("p@ent.example", { name: "Entreprise" });
    expect((await o.post("/api/clients", { name: "Autre" })).status).toBe(409);
    // Switch to agency: the existing workspace becomes the first client workspace.
    await o.ok("PATCH", "/api/organization", { type: "agency" });
    await o.ok("POST", "/api/clients", { name: "Client B" });
    expect((await o.ok("GET", "/api/account")).workspaces).toHaveLength(2);
  });
});
