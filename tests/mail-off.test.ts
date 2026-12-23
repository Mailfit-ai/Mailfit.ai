import { afterEach, describe, expect, it } from "vitest";
import { AUTH, PRODUCT_EMAIL } from "../shared/config.js";
import { ERR } from "../shared/messages.js";
import { readRuntime } from "../server/env.js";
import { createMailer, JournalMailer, OffMailer } from "../server/mail/mailer.js";
import { openDb } from "../server/db/index.js";
import { schema } from "../server/db/index.js";
import { makeWorld, type World } from "./helpers/world.js";

// MAIL_DRIVER=off: no product email. Sign-up without confirmation, no forgotten password,
// invitations by link, nothing kept in the database. Then switch to a real driver on the same accounts.

let world: World;
let extra: World | null = null;
afterEach(async () => {
  await world?.close();
  await extra?.close();
  extra = null;
});

const OFF = PRODUCT_EMAIL.offDriver;
const PROD = { NODE_ENV: "production", PUBLIC_URL: "https://app.exemple.fr" };

async function offWorld(opts: Parameters<typeof makeWorld>[0] = {}) {
  const lines: string[] = [];
  const w = await makeWorld({ ...opts, mailer: new OffMailer((l) => lines.push(l)) });
  return { w, lines };
}

const storedMails = (w: World) => w.db.select().from(schema.productMailLog).all().length;

describe("MAIL_DRIVER=off", () => {
  it("allowed in production without MAIL_FROM or a key; an empty value and the log stay refused", () => {
    const rt = readRuntime({ ...PROD, MAIL_DRIVER: OFF });
    expect(rt.mail.driver).toBe(OFF);
    expect(() => readRuntime(PROD)).toThrow(/MAIL_DRIVER missing/);
    expect(() => readRuntime({ ...PROD, MAIL_DRIVER: "journal" })).toThrow(/refused in production/);
    expect(() => readRuntime({ ...PROD, MAIL_DRIVER: "resend" })).toThrow(/MAIL_FROM/);
    expect(createMailer(rt.mail, openDb(":memory:"))).toBeInstanceOf(OffMailer);
    // Never chosen by default in development.
    expect(readRuntime({}).mail.driver).toBe("journal");
  });

  it("sign-up: session opened right away, no email kept, one log line without an address", async () => {
    const o = await offWorld();
    world = o.w;
    const c = world.client();
    const r = await c.call("POST", "/api/auth/sign-up/email", { email: "Alice@Exemple.fr", password: "mot-de-passe-solide", name: "Alice" });
    expect(r.status).toBe(200);
    const acc = await c.ok("GET", "/api/account");
    expect(acc.authenticated).toBe(true);
    await c.ok("POST", "/api/account/organization", { name: "Exemple", type: "company" });
    expect((await c.ok("GET", "/api/account")).organization.name).toBe("Exemple");
    // Nothing in the database: no email log, no link.
    expect(storedMails(world)).toBe(0);
    // Login later, without confirmation.
    const again = world.client();
    expect((await again.signIn("alice@exemple.fr")).status).toBe(200);
    // No confirmation email attempted.
    expect(o.lines.filter((l) => l.includes("verifyEmail"))).toEqual([]);
  });

  it("each unsent email: one log line, without an address, without an error", async () => {
    const o = await offWorld();
    world = o.w;
    await world.services.mail!.send("sendDone", { to: "bob@exemple.fr", lang: "fr", link: "https://x.example/a" });
    await world.services.mail!.send("interestDigest", { to: "equipe@exemple.fr", lang: "fr", link: "https://x.example/b" });
    expect(o.lines).toEqual([`[product email] sendDone not sent (MAIL_DRIVER=${OFF})`, `[product email] interestDigest not sent (MAIL_DRIVER=${OFF})`]);
    expect(o.lines.join("\n")).not.toMatch(/@/);
    expect(storedMails(world)).toBe(0);
  });

  it("the interface learns it through /api/meta", async () => {
    world = await makeWorld();
    expect((await world.client().ok("GET", "/api/meta")).productEmail).toBe(true);
    await world.close();
    world = (await offWorld()).w;
    expect((await world.client().ok("GET", "/api/meta")).productEmail).toBe(false);
  });

  it("forgotten password, new confirmation link, address change: cleanly refused", async () => {
    world = (await offWorld()).w;
    const c = world.client();
    await c.ok("POST", "/api/auth/sign-up/email", { email: "cle@exemple.fr", password: "mot-de-passe-solide", name: "Cle" });
    for (const [url, body] of [
      ["/api/auth/request-password-reset", { email: "cle@exemple.fr", redirectTo: "/reinitialiser" }],
      ["/api/auth/send-verification-email", { email: "cle@exemple.fr" }],
      ["/api/account/email", { newEmail: "neuve@exemple.fr" }],
    ] as const) {
      const r = await c.post(url, body);
      expect(r.status, url).toBe(503);
      expect(r.json, url).toMatchObject({ error: ERR.productEmailOff, code: "productEmailOff" });
    }
    expect(world.resetLinks).toEqual([]);
    expect((await c.ok("GET", "/api/account")).user.email).toBe("cle@exemple.fr");
  });

  it("sign-up protections kept: disposable addresses, attempt limit, a single free plan", async () => {
    world = (await offWorld({ rateLimit: true })).w;
    const disposable = await world.client().call("POST", "/api/auth/sign-up/email", { email: "x@yopmail.com", password: "mot-de-passe-solide", name: "X" });
    expect(disposable.status).toBe(400);
    expect(disposable.json.code).toBe("disposableEmail");
    const statuses: number[] = [];
    const bot = world.client("10.0.0.7");
    for (let i = 0; i <= AUTH.signUpMaxAttempts; i++) {
      statuses.push((await bot.call("POST", "/api/auth/sign-up/email", { email: `bot${i}@exemple.fr`, password: "mot-de-passe-solide", name: "B" })).status);
    }
    expect(statuses.at(-1)).toBe(429);
    const c = world.client("10.0.0.8");
    await c.ok("POST", "/api/auth/sign-up/email", { email: "solo@exemple.fr", password: "mot-de-passe-solide", name: "Solo" });
    await c.ok("POST", "/api/account/organization", { name: "Une", type: "company" });
    expect((await c.post("/api/account/organization", { name: "Deux", type: "company" })).json.code).toBe("oneFreeOrganization");
  });

  it("address already registered: clear refusal (without confirmation, the answer can no longer be the same)", async () => {
    world = (await offWorld()).w;
    await world.client().ok("POST", "/api/auth/sign-up/email", { email: "deja@exemple.fr", password: "mot-de-passe-solide", name: "D" });
    const r = await world.client().call("POST", "/api/auth/sign-up/email", { email: "deja@exemple.fr", password: "autre-mot-de-passe", name: "Autre" });
    expect(r.status).toBe(422);
    expect(r.json.code).toBe("USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL");
  });

  it("ADMIN_EMAILS has no effect as long as the address is not confirmed", async () => {
    world = (await offWorld({ runtime: { adminEmails: ["admin@exemple.fr"] } })).w;
    const c = world.client();
    await c.ok("POST", "/api/auth/sign-up/email", { email: "admin@exemple.fr", password: "mot-de-passe-solide", name: "Admin" });
    expect((await c.ok("GET", "/api/account")).staff).toBe(false);
  });

  it("invitation: the link is returned, no email, the invitee joins through the link", async () => {
    const o = await offWorld();
    world = o.w;
    const owner = world.client();
    await owner.ok("POST", "/api/auth/sign-up/email", { email: "patron@boite.example", password: "mot-de-passe-solide", name: "Patron" });
    await owner.ok("POST", "/api/account/organization", { name: "Boite", type: "company" });
    const inv = await owner.ok("POST", "/api/team/invitations", { email: "membre@boite.example", role: "member" });
    expect(inv.link).toMatch(/\/invitation\//);
    expect(storedMails(world)).toBe(0);
    expect(o.lines).toEqual([`[product email] invitation not sent (MAIL_DRIVER=${OFF})`]);
    const invId = inv.link.split("/").pop();
    const m = world.client();
    await m.ok("POST", "/api/auth/sign-up/email", { email: "membre@boite.example", password: "mot-de-passe-solide", name: "Membre" });
    await m.ok("POST", `/api/invitations/${invId}/accept`);
    const acc = await m.ok("GET", "/api/account");
    expect(acc.organization.name).toBe("Boite");
    expect(acc.role).toBe("member");
  });
});

describe("switch from off to a real driver (Resend), same accounts", () => {
  it("session kept; at the next login, the confirmation link is sent; after the click, everything resumes", async () => {
    const before = await offWorld();
    const db = before.w.db;
    const c = before.w.client();
    await c.ok("POST", "/api/auth/sign-up/email", { email: "tot@exemple.fr", password: "mot-de-passe-solide", name: "Tot" });
    await c.ok("POST", "/api/account/organization", { name: "Tot", type: "company" });
    // Restart with a driver that sends (the log stands in for Resend) on the same database.
    await before.w.app.close();
    world = await makeWorld({ db, mailer: new JournalMailer(db) });
    const same = world.client();
    same.cookies = c.cookies;
    expect((await same.ok("GET", "/api/account")).organization.name).toBe("Tot");
    // New login: refused as long as the address is not confirmed, and the link is sent.
    const next = world.client();
    const r = await next.signIn("tot@exemple.fr");
    expect(r.status).toBe(403);
    expect(r.json.code).toBe("EMAIL_NOT_VERIFIED");
    expect(world.emails("tot@exemple.fr").map((m) => m.kind)).toEqual(["verifyEmail"]);
    await next.verifyEmail("tot@exemple.fr");
    expect((await next.ok("GET", "/api/account")).organization.name).toBe("Tot");
    expect((await world.client().signIn("tot@exemple.fr")).status).toBe(200);
  });
});
