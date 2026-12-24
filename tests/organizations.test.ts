import { createEmailVerificationToken } from "better-auth/api";
import { afterEach, describe, expect, it } from "vitest";
import { AUTH, LOCALES, PLANS, PRODUCT, PRODUCT_EMAIL } from "../shared/config.js";
import { AUTH_ERRORS, PRODUCT_EMAIL_KINDS, PRODUCT_EMAILS } from "../shared/messages.js";
import { renderProductEmail, emailDictionary } from "../server/mail/templates.js";
import { ResendMailer } from "../server/mail/mailer.js";
import { readRuntime } from "../server/env.js";
import { setNewsletterStatus } from "../server/sending/engine.js";
import { Scope } from "../server/db/scope.js";
import { makeWorld, TEST_AUTH_SECRET, type World } from "./helpers/world.js";

// Verified sign-up, product emails, accounts and organizations, team, clients, exclusions,
// list of newsletters, plan, preferences.

let world: World;
afterEach(async () => world?.close());

const PASSWORD = "mot-de-passe-solide";
const tick = () => new Promise((r) => setImmediate(r));

describe("sign-up: verified address, no enumeration", () => {
  it("same answer whether an account exists or not; the holder is warned; no session before the link", async () => {
    world = await makeWorld();
    const first = world.client();
    const a = await first.call("POST", "/api/auth/sign-up/email", { email: "ana@exemple.fr", password: PASSWORD, name: "Ana" });
    const again = await world.client().call("POST", "/api/auth/sign-up/email", { email: "ana@exemple.fr", password: "autre-mot-de-passe", name: "Intrus" });
    expect(a.status).toBe(200);
    expect(again.status).toBe(a.status);
    expect(Object.keys(again.json).sort()).toEqual(Object.keys(a.json).sort());
    expect(again.json.token ?? null).toBeNull();
    expect(String(a.headers["set-cookie"] ?? "")).not.toContain("session_token");
    const kinds = world.emails("ana@exemple.fr").map((m) => m.kind);
    expect(kinds).toContain("verifyEmail");
    expect(kinds).toContain("accountExists");
    expect((await first.get("/api/account")).json.authenticated).toBe(false);
    // Login before verification: refusal in French, new link sent.
    const before = world.emails("ana@exemple.fr").length;
    const sign = await first.signIn("ana@exemple.fr");
    expect(sign.status).toBe(403);
    expect(sign.json.message).toBe(AUTH_ERRORS.EMAIL_NOT_VERIFIED);
    expect(world.emails("ana@exemple.fr").length).toBe(before + 1);
    // The link opens the session.
    const v = await first.verifyEmail("ana@exemple.fr");
    expect(v.status).toBe(302);
    expect((await first.get("/api/account")).json.authenticated).toBe(true);
  });

  it("the verification link works only once and expires", async () => {
    world = await makeWorld();
    const c = world.client();
    await c.call("POST", "/api/auth/sign-up/email", { email: "bo@exemple.fr", password: PASSWORD, name: "Bo", callbackURL: "/app" });
    const link = c.lastLink("bo@exemple.fr")!;
    expect(link).toContain("/api/auth/verify-email?token=");
    expect((await c.get(link)).status).toBe(302);
    const thief = world.client();
    const reuse = await thief.get(link);
    expect(reuse.status).toBe(302);
    expect(String(reuse.headers.location)).toContain("error=TOKEN_USED");
    expect((await thief.get("/api/account")).json.authenticated).toBe(false);
    // Signed but expired token: refused.
    await world.client().call("POST", "/api/auth/sign-up/email", { email: "cy@exemple.fr", password: PASSWORD, name: "Cy" });
    const expired = await createEmailVerificationToken(TEST_AUTH_SECRET, "cy@exemple.fr", undefined, -10);
    const r = await world.client().get(`/api/auth/verify-email?token=${expired}&callbackURL=/connexion`);
    expect(String(r.headers.location)).toContain("error=TOKEN_EXPIRED");
    // A return URL pointing to another site is never followed.
    const evil = await world.client().get(`${link.replace(/callbackURL=[^&]*/, "callbackURL=" + encodeURIComponent("https://pirate.example"))}`);
    expect(String(evil.headers.location ?? "")).not.toContain("pirate.example");
  });

  it("Better Auth messages in French", async () => {
    world = await makeWorld();
    const c = world.client();
    await c.signUp("di@exemple.fr");
    await c.post("/api/auth/sign-out");
    const wrong = await c.signIn("di@exemple.fr", "mauvais-mot-de-passe");
    expect(wrong.status).toBe(401);
    expect(wrong.json.message).toBe(AUTH_ERRORS.INVALID_EMAIL_OR_PASSWORD);
    const short = await world.client().call("POST", "/api/auth/sign-up/email", { email: "ed@exemple.fr", password: "court", name: "Ed" });
    expect(short.json.message).toBe(AUTH_ERRORS.PASSWORD_TOO_SHORT);
    for (const body of [wrong.json, short.json]) expect(`${body.message} ${body.error}`).not.toMatch(/Invalid|too short|already/i);
  });

  it("rate limit exceeded: message in French with a duration", async () => {
    world = await makeWorld({ rateLimit: true });
    const c = world.client("10.0.0.9");
    let last: any;
    for (let i = 0; i <= AUTH.signInMaxAttempts + 1; i++) last = await c.signIn(`x${i}@exemple.fr`, "mauvais-mot-de-passe");
    expect(last.status).toBe(429);
    expect(last.json.message).toMatch(/Réessayez dans \d+ min/);
  });
});

describe("product emails", () => {
  it("one template: product name, light and dark, text version, each type rendered with no forgotten variable", () => {
    for (const kind of PRODUCT_EMAIL_KINDS) {
      const r = renderProductEmail(kind, {
        name: "Ana",
        link: "https://app.exemple.fr/lien?a=1&b=2",
        vars: {
          hours: 24,
          minutes: 60,
          email: "n@exemple.fr",
          old: "a@exemple.fr",
          new: "n@exemple.fr",
          inviter: "Bo",
          org: "Atelier",
          role: "membre",
          date: "1 janvier",
          newsletter: "Lettre",
          workspace: "Atelier",
          sent: 3,
          total: 4,
          reason: "Raison",
          day: "2026-12-20",
          count: 2,
          summary: "Klaviyo : 2",
          share: 70,
          what: "lignes",
          period: "m:2026-12",
          used: 14000,
          limit: 20000,
          left: 6000,
          perDay: 650,
          projected: 20150,
          status: 402,
          cause: "forfait",
          until: "2027-01-01",
          detail: "Raison",
        },
      });
      expect(r.html).toContain("prefers-color-scheme: dark");
      expect(r.html).toContain(PRODUCT.name.toLowerCase());
      expect(r.text).toContain(PRODUCT.name);
      expect(r.subject + r.html + r.text).not.toMatch(/\{\w+\}/);
      expect(r.html + r.text).not.toContain("\u2014");
      if (PRODUCT_EMAILS.fr.emails[kind].button) expect(r.text).toContain("https://app.exemple.fr/lien?a=1&b=2");
    }
  });

  it("missing language: fallback to English; each language in the catalog has its emails", () => {
    expect(emailDictionary("nl").lang).toBe(LOCALES.default);
    expect(renderProductEmail("verifyEmail", { lang: "nl", link: "https://x.example" }).subject).toBe(PRODUCT_EMAILS.en!.emails.verifyEmail.subject);
    expect(renderProductEmail("verifyEmail", { lang: "pt", link: "https://x.example" }).subject).toBe(PRODUCT_EMAILS.pt!.emails.verifyEmail.subject);
    expect(renderProductEmail("verifyEmail", { lang: "pt-BR", link: "https://x.example" }).html).toContain('lang="pt-BR"');
  });

  it("the journal is read by the signed-in account only, and does not exist with an email service", async () => {
    world = await makeWorld();
    const me = world.client();
    await me.signUp("fa@exemple.fr");
    const list = await me.get(`${PRODUCT_EMAIL.journalPath}.json`);
    expect(list.status).toBe(200);
    expect(list.json[0]).toMatchObject({ kind: "verifyEmail", to: "fa@exemple.fr" });
    expect((await me.get(PRODUCT_EMAIL.journalPath)).status).toBe(200);
    expect((await world.client().get(`${PRODUCT_EMAIL.journalPath}.json`)).status).toBe(401);
    await world.close();
    world = await makeWorld({
      runtime: readRuntime({
        NODE_ENV: "production",
        PUBLIC_URL: "https://app.exemple.fr",
        MAIL_DRIVER: "resend",
        MAIL_FROM: "P <p@exemple.fr>",
        MAIL_RESEND_API_KEY: "re_x",
      }),
      mailer: new ResendMailer(readRuntime({ MAIL_DRIVER: "resend", MAIL_FROM: "P <p@exemple.fr>", MAIL_RESEND_API_KEY: "re_x" }).mail),
    });
    expect((await world.client().get(`${PRODUCT_EMAIL.journalPath}.json`)).status).toBe(404);
  });

  it("production drivers: settings required, log refused; Resend called with the right shape (simulated)", async () => {
    expect(() => readRuntime({ NODE_ENV: "production", PUBLIC_URL: "https://a.example", MAIL_DRIVER: "journal" })).toThrow(/refused in production/);
    expect(() => readRuntime({ NODE_ENV: "production", PUBLIC_URL: "https://a.example", MAIL_DRIVER: "ses", MAIL_FROM: "x@a.example" })).toThrow(/MAIL_SES/);
    const calls: { url: string; init: RequestInit }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const conf = readRuntime({ MAIL_DRIVER: "resend", MAIL_FROM: "P <p@exemple.fr>", MAIL_RESEND_API_KEY: "re_test" }).mail;
    await new ResendMailer(conf, fake).send({ kind: "verifyEmail", to: "a@exemple.fr", lang: "fr", subject: "S", html: "<p>h</p>", text: "t" });
    expect(calls[0].url).toBe(PRODUCT_EMAIL.resendApi);
    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({ from: "P <p@exemple.fr>", to: ["a@exemple.fr"], subject: "S", text: "t" });
  });

  it("forgotten password: email with the link; password change: other sessions closed and email", async () => {
    world = await makeWorld();
    const c = world.client();
    await c.register("go@exemple.fr", { name: "Go" });
    await world.client().post("/api/auth/request-password-reset", { email: "go@exemple.fr", redirectTo: "/reinitialiser" });
    expect(world.emails("go@exemple.fr").some((m) => m.kind === "resetPassword")).toBe(true);
    const other = world.client();
    await other.signIn("go@exemple.fr");
    expect((await other.get("/api/account")).json.authenticated).toBe(true);
    const wrong = await c.post("/api/account/password", { currentPassword: "faux-mot-de-passe", newPassword: "nouveau-mot-de-passe-1" });
    expect(wrong.status).toBeGreaterThanOrEqual(400);
    await c.ok("POST", "/api/account/password", { currentPassword: PASSWORD, newPassword: "nouveau-mot-de-passe-1" });
    expect((await c.get("/api/account")).json.authenticated).toBe(true);
    expect((await other.get("/api/account")).json.authenticated).toBe(false);
    expect(world.emails("go@exemple.fr")[0].kind).toBe("passwordChanged");
  });

  it("address change: link to the new one, notice to the old one, single use", async () => {
    world = await makeWorld();
    const c = world.client();
    await c.register("old@exemple.fr", { name: "Old" });
    await c.ok("POST", "/api/account/email", { newEmail: "new@exemple.fr" });
    expect(world.emails("new@exemple.fr")[0].kind).toBe("changeEmail");
    expect(world.emails("old@exemple.fr")[0].kind).toBe("emailChangeNotice");
    expect((await c.get("/api/account")).json.user.email).toBe("old@exemple.fr");
    const link = c.lastLink("new@exemple.fr", "changeEmail")!;
    expect((await c.get(link)).status).toBe(302);
    expect((await c.get("/api/account")).json.user.email).toBe("new@exemple.fr");
    expect(String((await c.get(link)).headers.location)).toContain("error=");
    // To an address already taken: same answer, nothing changes.
    await world.client().signUp("pris@exemple.fr");
    expect((await c.post("/api/account/email", { newEmail: "pris@exemple.fr" })).status).toBe(200);
    expect((await c.get("/api/account")).json.user.email).toBe("new@exemple.fr");
  });

  it("send alerts: pause and end, not for a manual pause, a transactional email for end then to check", async () => {
    world = await makeWorld();
    const c = world.client();
    const acc = await c.register("hu@exemple.fr", { name: "Hu" });
    const nl = await c.ok("POST", "/api/newsletters", { name: "Lettre de mars" });
    const scope = new Scope(world.db, acc.workspace.id);
    world.db.$client.prepare("UPDATE newsletters SET status = 'sending' WHERE id = ?").run(nl.id);
    setNewsletterStatus(scope, nl.id, "paused", "sending", "manual");
    await tick();
    expect(world.emails("hu@exemple.fr").some((m) => m.kind === "sendPaused")).toBe(false);
    setNewsletterStatus(scope, nl.id, "sending", "paused", null);
    setNewsletterStatus(scope, nl.id, "paused", "sending", "quota");
    await tick();
    const paused = world.emails("hu@exemple.fr").find((m) => m.kind === "sendPaused")!;
    expect(paused.subject).toContain("Lettre de mars");
    setNewsletterStatus(scope, nl.id, "done");
    setNewsletterStatus(scope, nl.id, "attention", undefined, "uncertain");
    await tick();
    const kinds = world.emails("hu@exemple.fr").map((m) => m.kind);
    expect(kinds).toContain("sendAttention");
    expect(kinds).not.toContain("sendDone");
  });
});

describe("multiple organizations", () => {
  it("member of two organizations: switch, get back the last one, crossed invitations", async () => {
    world = await makeWorld();
    const a = world.client();
    const b = world.client();
    await a.register("ia@exemple.fr", { name: "Org A" });
    await b.register("ib@exemple.fr", { name: "Org B" });
    // Crossed invitations.
    const toA = await a.ok("POST", "/api/team/invitations", { email: "ib@exemple.fr", role: "member" });
    const toB = await b.ok("POST", "/api/team/invitations", { email: "ia@exemple.fr", role: "member" });
    expect(world.emails("ib@exemple.fr").some((m) => m.kind === "invitation")).toBe(true);
    await b.ok("POST", `/api/invitations/${toA.id}/accept`);
    await a.ok("POST", `/api/invitations/${toB.id}/accept`);
    let accB = await b.ok("GET", "/api/account");
    expect(accB.organization.name).toBe("Org A");
    expect(accB.organizations.map((o: any) => o.name).sort()).toEqual(["Org A", "Org B"]);
    const orgB = accB.organizations.find((o: any) => o.name === "Org B").id;
    await b.ok("POST", "/api/account/switch-organization", { organizationId: orgB });
    accB = await b.ok("GET", "/api/account");
    expect(accB.organization.name).toBe("Org B");
    // New login: the last opened organization comes back.
    const b2 = world.client();
    await b2.signIn("ib@exemple.fr");
    expect((await b2.ok("GET", "/api/account")).organization.name).toBe("Org B");
    // An organization that is not theirs: refusal.
    const stranger = world.client();
    await stranger.register("ic@exemple.fr", { name: "Org C" });
    const orgC = (await stranger.ok("GET", "/api/account")).organization.id;
    expect((await b.post("/api/account/switch-organization", { organizationId: orgC })).status).toBe(404);
  });

  it("removed from all their clients in the active agency: they get back their other organization", async () => {
    world = await makeWorld();
    const agency = world.client();
    await agency.register("dir@exemple.fr", { name: "Agence", type: "agency", firstWorkspaceName: "Client Un" });
    const m = world.client();
    await m.register("mo@exemple.fr", { name: "Perso" });
    const inv = await agency.ok("POST", "/api/team/invitations", { email: "mo@exemple.fr", role: "member" });
    await m.ok("POST", `/api/invitations/${inv.id}/accept`);
    expect((await m.ok("GET", "/api/account")).organization.name).toBe("Agence");
    const member = (await agency.ok("GET", "/api/team")).members.find((x: any) => x.email === "mo@exemple.fr");
    await agency.ok("PATCH", `/api/team/members/${member.id}`, { workspaceIds: [] });
    const acc = await m.ok("GET", "/api/account");
    expect(acc.organization.name).toBe("Perso");
    expect(acc.workspace).toBeTruthy();
  });
});

describe("agency", () => {
  it("switching to company with several clients is refused; isolation holds", async () => {
    world = await makeWorld();
    const o = world.client();
    await o.register("ow@exemple.fr", { name: "Agence", type: "agency", firstWorkspaceName: "Client Un" });
    const c2 = await o.ok("POST", "/api/clients", { name: "Client Deux" });
    const inv = await o.ok("POST", "/api/team/invitations", { email: "me@exemple.fr", role: "member", workspaceId: c2.id });
    const m = world.client();
    await m.signUp("me@exemple.fr");
    await m.ok("POST", `/api/invitations/${inv.id}/accept`);
    const r = await o.patch("/api/organization", { type: "company" });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe("companyNeedsOneWorkspace");
    expect((await m.ok("GET", "/api/account")).workspaces.map((w: any) => w.name)).toEqual(["Client Deux"]);
  });

  it("company switched to agency: each member keeps the workspace", async () => {
    world = await makeWorld();
    const o = world.client();
    await o.register("en@exemple.fr", { name: "Entreprise" });
    const inv = await o.ok("POST", "/api/team/invitations", { email: "em@exemple.fr", role: "member" });
    const m = world.client();
    await m.signUp("em@exemple.fr");
    await m.ok("POST", `/api/invitations/${inv.id}/accept`);
    await o.ok("PATCH", "/api/organization", { type: "agency" });
    await o.ok("POST", "/api/clients", { name: "Nouveau client" });
    expect((await m.ok("GET", "/api/account")).workspaces.map((w: any) => w.name)).toEqual(["Entreprise"]);
  });

  it("clients: unique name, rename, confirmed deletion, last client kept", async () => {
    world = await makeWorld();
    const o = world.client();
    await o.register("cl@exemple.fr", { name: "Agence", type: "agency", firstWorkspaceName: "Atelier Nord" });
    const dup = await o.post("/api/clients", { name: "  atelier nórd " });
    expect(dup.status).toBe(409);
    expect((await o.post("/api/clients", { name: "   " })).json.code).toBe("nameRequired");
    const sud = await o.ok("POST", "/api/clients", { name: "Atelier Sud" });
    expect((await o.patch(`/api/clients/${sud.id}`, { name: "Atelier Nord" })).status).toBe(409);
    await o.ok("PATCH", `/api/clients/${sud.id}`, { name: "Atelier Sud-Ouest" });
    await o.ok("POST", "/api/account/switch-workspace", { workspaceId: sud.id });
    await o.ok("POST", "/api/newsletters", { name: "À effacer" });
    expect((await o.call("DELETE", `/api/clients/${sud.id}`, { confirmName: "faux" })).status).toBe(400);
    await o.ok("DELETE", `/api/clients/${sud.id}`, { confirmName: "Atelier Sud-Ouest" });
    expect(world.db.$client.prepare("SELECT COUNT(*) AS n FROM newsletters WHERE workspace_id = ?").get(sud.id)).toEqual({ n: 0 });
    const acc = await o.ok("GET", "/api/account");
    expect(acc.workspaces.map((w: any) => w.name)).toEqual(["Atelier Nord"]);
    expect((await o.call("DELETE", `/api/clients/${acc.workspaces[0].id}`, { confirmName: "Atelier Nord" })).status).toBe(409);
  });
});

describe("invitations", () => {
  it("resend without cancelling, already a member, wrong address, expired, cancelled", async () => {
    world = await makeWorld();
    const o = world.client();
    await o.register("bo@exemple.fr", { name: "Atelier" });
    const inv = await o.ok("POST", "/api/team/invitations", { email: "In@Exemple.fr", role: "member" });
    const again = await o.ok("POST", "/api/team/invitations", { email: "in@exemple.fr", role: "member" });
    expect(again.id).toBe(inv.id);
    expect(again.resent).toBe(true);
    const resent = await o.ok("POST", `/api/team/invitations/${inv.id}/resend`);
    expect(resent.id).toBe(inv.id);
    expect(world.emails("in@exemple.fr").filter((m) => m.kind === "invitation").length).toBe(3);
    // Wrong account: refusal in French.
    const wrong = world.client();
    await wrong.signUp("autre@exemple.fr");
    const r = await wrong.post(`/api/invitations/${inv.id}/accept`);
    expect(r.status).toBe(403);
    expect(r.json.error).toBe(AUTH_ERRORS.YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION);
    // The right person accepts; a second click simply opens the organization.
    const m = world.client();
    await m.signUp("in@exemple.fr");
    await m.ok("POST", `/api/invitations/${inv.id}/accept`);
    await m.ok("POST", `/api/invitations/${inv.id}/accept`);
    expect((await world.client().get(`/api/invitations/${inv.id}`)).status).toBe(410);
    // Already a member.
    const dup = await o.post("/api/team/invitations", { email: "in@exemple.fr", role: "member" });
    expect(dup.status).toBe(409);
    expect(dup.json.code).toBe("alreadyMember");
    // Invalid address.
    expect((await o.post("/api/team/invitations", { email: "pas-un-email", role: "member" })).json.code).toBe("invalidEmail");
    // Expired: the page says so, with the organization.
    const late = await o.ok("POST", "/api/team/invitations", { email: "late@exemple.fr", role: "member" });
    world.db.$client.prepare('UPDATE "invitation" SET expiresAt = ? WHERE id = ?').run(Date.now() - 1000, late.id);
    expect(await world.client().ok("GET", `/api/invitations/${late.id}`)).toMatchObject({ expired: true, organization: "Atelier", email: "" });
    // Cancelling the invitation of another organization: not found.
    const other = world.client();
    await other.register("x@exemple.fr", { name: "Autre" });
    const theirs = await other.ok("POST", "/api/team/invitations", { email: "y@exemple.fr", role: "member" });
    expect((await o.del(`/api/team/invitations/${theirs.id}`)).status).toBe(404);
    expect((await o.post(`/api/team/invitations/${theirs.id}/resend`)).status).toBe(404);
  });
});

describe("exclusions", () => {
  it("validated addresses and domains, no duplicate between types, reason kept", async () => {
    world = await makeWorld();
    const c = world.client();
    await c.register("ex@exemple.fr", { name: "Ex" });
    expect((await c.post("/api/exclusions", { kind: "email", values: ["pas-un-email"] })).status).toBe(400);
    expect((await c.post("/api/exclusions", { kind: "unsubscribed", values: ["pas-un-email"] })).status).toBe(400);
    expect((await c.post("/api/exclusions", { kind: "domain", values: ["example"] })).status).toBe(400);
    await c.ok("POST", "/api/exclusions", { kind: "unsubscribed", values: ["a@exemple.fr"] });
    const again = await c.ok("POST", "/api/exclusions", { kind: "email", values: ["A@exemple.fr", "b@exemple.fr"] });
    expect(again).toEqual({ added: 1, skipped: 1 });
    await c.ok("POST", "/api/exclusions", { kind: "domain", values: ["concurrent.fr", "*.rival.fr"], reason: "Concurrents" });
    const rows = await c.ok("GET", "/api/exclusions");
    expect(rows.filter((r: any) => r.kind === "domain").map((r: any) => r.reason)).toEqual(["Concurrents", "Concurrents"]);
  });
});

describe("newsletter list", () => {
  it("distinct default names, empty rename refused, copy, archive", async () => {
    world = await makeWorld();
    const c = world.client();
    await c.register("nl@exemple.fr", { name: "Nl" });
    const a = await c.ok("POST", "/api/newsletters", {});
    const b = await c.ok("POST", "/api/newsletters", {});
    const names = (await c.ok("GET", "/api/newsletters")).map((n: any) => n.name);
    expect(new Set(names).size).toBe(2);
    expect((await c.patch(`/api/newsletters/${a.id}`, { name: "   " })).status).toBe(400);
    const copy = await c.ok("POST", `/api/newsletters/${b.id}/duplicate`);
    expect(copy.name).toMatch(/^Copie de /);
    await c.ok("POST", `/api/newsletters/${a.id}/archive`);
    expect(await c.ok("GET", "/api/newsletters-archived")).toEqual([a.id]);
    await c.ok("POST", `/api/newsletters/${a.id}/archive`, { archived: false });
    expect(await c.ok("GET", "/api/newsletters-archived")).toEqual([]);
  });
});

describe("account and plan", () => {
  it("plan, history, change request without payment, cancellation, roles", async () => {
    world = await makeWorld();
    const o = world.client();
    await o.register("pl@exemple.fr", { name: "Pl" });
    const plan = await o.ok("GET", "/api/account/plan");
    expect(plan.plans).toEqual(PLANS);
    expect(plan.history[0]).toMatchObject({ used: 0 });
    expect(plan.pending).toBeNull();
    const target = PLANS.find((p) => p.id !== plan.plan)!;
    await o.ok("POST", "/api/account/plan-request", { plan: target.id });
    expect((await o.post("/api/account/plan-request", { plan: target.id })).json.code).toBe("planPending");
    expect((await o.ok("GET", "/api/account/plan")).pending.toPlan).toBe(target.id);
    // The plan does not change on its own.
    expect((await o.ok("GET", "/api/account/plan")).plan).toBe(plan.plan);
    await o.ok("DELETE", "/api/account/plan-request");
    expect((await o.ok("GET", "/api/account/plan")).pending).toBeNull();
    expect((await o.post("/api/account/plan-request", { plan: "inconnue" })).status).toBe(400);
    const inv = await o.ok("POST", "/api/team/invitations", { email: "mb@exemple.fr", role: "member" });
    const m = world.client();
    await m.signUp("mb@exemple.fr");
    await m.ok("POST", `/api/invitations/${inv.id}/accept`);
    expect((await m.post("/api/account/plan-request", { plan: target.id })).status).toBe(403);
    expect((await m.get("/api/account/export")).status).toBe(403);
    const actions = (await o.ok("GET", "/api/audit")).map((a: any) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["plan.request", "plan.cancel"]));
  });

  it("data export: the whole workspace, no secret", async () => {
    world = await makeWorld();
    const o = world.client();
    await o.register("xp@exemple.fr", { name: "Xp" });
    await o.ok("POST", "/api/onboarding/example");
    await o.ok("POST", "/api/newsletters", { name: "Exportée" });
    const r = await o.get("/api/account/export");
    expect(r.status).toBe(200);
    expect(String(r.headers["content-disposition"])).toContain("attachment");
    const json = r.json;
    expect(json.tables.newsletters.map((n: any) => n.name)).toContain("Exportée");
    expect(json.tables.connections.length).toBeGreaterThan(0);
    expect(JSON.stringify(json)).not.toMatch(/config_enc|"token"|secret/);
  });

  it("language: preference saved, unknown language refused", async () => {
    world = await makeWorld();
    const o = world.client();
    await o.register("la@exemple.fr", { name: "La" });
    expect(await o.ok("GET", "/api/account/prefs")).toEqual({ locale: "fr-FR", saved: true });
    await o.ok("PATCH", "/api/account/prefs", { locale: "pt-BR" });
    expect(await o.ok("GET", "/api/account/prefs")).toEqual({ locale: "pt-BR", saved: true });
    expect((await o.patch("/api/account/prefs", { locale: "xx" })).status).toBe(400);
    // Language passed by the landing at sign-up: saved for the new account, never for an existing one.
    const n = world.client();
    await n.ok("POST", "/api/auth/sign-up/email", { email: "es@exemple.fr", password: PASSWORD, name: "Es", lang: "es" });
    await n.verifyEmail("es@exemple.fr");
    expect(await n.ok("GET", "/api/account/prefs")).toEqual({ locale: "es-ES", saved: true });
    await world.client().call("POST", "/api/auth/sign-up/email", { email: "la@exemple.fr", password: PASSWORD, name: "X", lang: "de" });
    expect((await o.ok("GET", "/api/account/prefs")).locale).toBe("pt-BR");
  });
});

describe("CSV import", () => {
  it("one record per address, case-insensitive, empty values erase nothing", async () => {
    const { parseCsv } = await import("../server/connectors/sources/csv.js");
    const rows = parseCsv("email;plan;ville\nJean@Exemple.fr;pro;\njean@exemple.fr;;Lyon\nautre@exemple.fr;gratuit;Nantes\n");
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.email === "jean@exemple.fr")?.attrs).toEqual({ plan: "pro", ville: "Lyon" });
  });
});
