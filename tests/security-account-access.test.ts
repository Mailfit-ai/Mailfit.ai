import { afterEach, describe, expect, it } from "vitest";
import { AUTH, EMAIL_ABUSE } from "../shared/config.js";
import { makeWorld, type World } from "./helpers/world.js";

// Access and send security: accounts, teams, agencies.

let world: World;
afterEach(async () => world?.close());

async function agency() {
  world = await makeWorld();
  const o = world.client();
  const acc = await o.register("dir-agence@exemple.fr", { name: "Agence" });
  await o.ok("PATCH", "/api/organization", { type: "agency" });
  await o.ok("PATCH", `/api/clients/${acc.workspace.id}`, { name: "Client X" });
  const y = await o.ok("POST", "/api/clients", { name: "Client Y" });
  return { o, acc, x: acc.workspace.id as string, y: y.id as string };
}

describe("agency: a member removed then back", () => {
  it("SAFE: a member removed then reinvited for X does not get access to Y back", async () => {
    const { o, x, y } = await agency();
    const inv = await o.ok("POST", "/api/team/invitations", { email: "membre@exemple.fr", role: "member", workspaceId: y });
    const m = world.client();
    await m.signUp("membre@exemple.fr");
    await m.ok("POST", `/api/invitations/${inv.id}/accept`);
    expect((await m.ok("GET", "/api/account")).workspaces.map((w: any) => w.id)).toEqual([y]);
    const team = await o.ok("GET", "/api/team");
    const member = team.members.find((x: any) => x.email === "membre@exemple.fr");
    await o.ok("DELETE", `/api/team/members/${member.id}`);
    const left = world.db.$client.prepare('SELECT COUNT(*) AS n FROM "teamMember" WHERE userId = ?').get(member.userId) as { n: number };
    expect(left.n).toBe(0);
    // Back, invited for client X only.
    const inv2 = await o.ok("POST", "/api/team/invitations", { email: "membre@exemple.fr", role: "member", workspaceId: x });
    await m.ok("POST", `/api/invitations/${inv2.id}/accept`);
    expect((await m.ok("GET", "/api/account")).workspaces.map((w: any) => w.id)).toEqual([x]);
  });

  it("SAFE: an administrator neither removes nor demotes the owner", async () => {
    world = await makeWorld();
    const o = world.client();
    await o.register("patron@exemple.fr", { name: "Société" });
    const inv = await o.ok("POST", "/api/team/invitations", { email: "admin@exemple.fr", role: "admin" });
    const a = world.client();
    await a.signUp("admin@exemple.fr");
    await a.ok("POST", `/api/invitations/${inv.id}/accept`);
    const team = await a.ok("GET", "/api/team");
    const owner = team.members.find((x: any) => x.role === "owner");
    const r = await a.del(`/api/team/members/${owner.id}`);
    expect(r.status).toBe(400);
    const r2 = await a.patch(`/api/team/members/${owner.id}`, { role: "member" });
    expect(r2.status).toBe(403);
  });
});

describe("login: attempt limit per email address", () => {
  async function victim() {
    world = await makeWorld({ rateLimit: true });
    const v = world.client("10.0.0.1");
    await v.signUp("victime@exemple.fr");
    await v.call("POST", "/api/auth/sign-out", {});
    return v;
  }

  it("attempts sent at the same time are counted before the call (per-address cap held)", async () => {
    await victim();
    // 80 simultaneous attempts from 40 IP addresses (2 each, under the Better Auth limit per IP).
    const tries = Array.from({ length: 80 }, (_, i) => world.client(`198.51.100.${(i % 40) + 1}`).signIn("victime@exemple.fr", `mauvais-${i}-xxxxxxxx`));
    const res = await Promise.all(tries);
    const evaluated = res.filter((r) => r.status === 401).length;
    // Each 401 is a password really tried: never more than the global cap per address.
    expect(evaluated).toBe(AUTH.signInMaxAttemptsPerEmail);
    expect(res.filter((r) => r.status === 429).length).toBe(80 - AUTH.signInMaxAttemptsPerEmail);
  });

  it("the same address + IP pair is strictly blocked, even with simultaneous attempts", async () => {
    await victim();
    const res = await Promise.all(Array.from({ length: 30 }, (_, i) => world.client("198.51.100.201").signIn("victime@exemple.fr", `mauvais-${i}-xxxxxxxx`)));
    expect(res.filter((r) => r.status === 401).length).toBeLessThanOrEqual(AUTH.signInMaxAttemptsPerEmailAndIp);
  });

  it("10 bad attempts by a stranger no longer block the real holder", async () => {
    const v = await victim();
    for (let i = 0; i < 10; i++) await world.client(`203.0.113.${i + 1}`).signIn("victime@exemple.fr", `mauvais-${i}-xxxxxxxx`);
    const r = await v.signIn("victime@exemple.fr");
    expect(r.status).toBe(200);
  });
});

describe("product emails: invitations", () => {
  it("a free account can no longer make Mailfit emails with its own text go out to any addresses", { timeout: 120_000 }, async () => {
    world = await makeWorld();
    const spam = "GAGNEZ 1000 EUR sur promo-louche.example";
    const a = world.client();
    await a.signUp("spammeur@exemple.fr", "Offre limitée, cliquez promo-louche.example");
    await a.ok("POST", "/api/account/organization", { type: "company", name: spam });
    // Invitations then cancellations in a loop: the hourly cap (free plan) stops the series.
    const statuses: number[] = [];
    for (let i = 0; i < 150; i++) {
      const r = await a.call("POST", "/api/team/invitations", { email: `cible${i}@victimes.example`, role: "member" });
      statuses.push(r.status);
      if (r.status !== 200) break;
      await a.ok("DELETE", `/api/team/invitations/${r.json.id}`);
    }
    expect(statuses.at(-1)).toBe(429);
    const sent = world.emails().filter((m) => m.kind === "invitation" && m.toEmail.endsWith("@victimes.example"));
    // Sends and cancellations count: at most half the hourly cap in emails.
    expect(sent.length).toBeLessThanOrEqual(EMAIL_ABUSE.invitations.free.perHour);
    expect(sent.length).toBeGreaterThan(0);
    // The text chosen by the attacker is no longer in the email: it says "une équipe" (a team).
    for (const m of sent) expect(m.subject + m.text + m.html).not.toContain("promo-louche");
    expect(sent[0].text).toContain("Une équipe vous invite");
  });

  it("resends counted too, and a proper name stays quoted as is", async () => {
    world = await makeWorld();
    const a = world.client();
    await a.signUp("patronne@exemple.fr", "Claire Martin");
    await a.ok("POST", "/api/account/organization", { type: "company", name: "Boulangerie Martin" });
    const inv = await a.ok("POST", "/api/team/invitations", { email: "equipe@exemple.fr", role: "member" });
    const first = world.emails("equipe@exemple.fr")[0];
    expect(first.subject).toBe("Claire Martin vous invite sur Mailfit");
    expect(first.text).toContain("Boulangerie Martin");
    let last = 200;
    for (let i = 0; i < EMAIL_ABUSE.invitations.free.perHour && last === 200; i++)
      last = (await a.call("POST", `/api/team/invitations/${inv.id}/resend`)).status;
    expect(last).toBe(429);
    expect(world.emails("equipe@exemple.fr").length).toBe(EMAIL_ABUSE.invitations.free.perHour);
  });

  it("resending the verification link and changing the address are capped", async () => {
    world = await makeWorld();
    const statuses: number[] = [];
    for (let i = 0; i < EMAIL_ABUSE.verificationPerEmailPerHour + 1; i++)
      statuses.push((await world.client(`192.0.2.${i + 1}`).call("POST", "/api/auth/send-verification-email", { email: "cible@victimes.example" })).status);
    expect(statuses.at(-1)).toBe(429);
    const a = world.client();
    await a.signUp("change@exemple.fr");
    const changes: number[] = [];
    for (let i = 0; i < EMAIL_ABUSE.changeEmailPerHour + 1; i++)
      changes.push((await a.call("POST", "/api/account/email", { newEmail: `nouvelle${i}@victimes.example` })).status);
    expect(changes.slice(0, EMAIL_ABUSE.changeEmailPerHour).every((x) => x === 200)).toBe(true);
    expect(changes.at(-1)).toBe(429);
  });
});
