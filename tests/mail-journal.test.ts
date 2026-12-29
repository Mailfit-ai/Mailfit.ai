import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PRODUCT_EMAIL } from "../shared/config.js";
import { JournalMailer, readJournalFile } from "../server/mail/mailer.js";
import { openDb } from "../server/db/index.js";
import { readRuntime } from "../server/env.js";
import { makeWorld, type World } from "./helpers/world.js";

// Without an email service, a password reset link must never come out over HTTP to someone who is not signed in as
// its recipient: neither directly nor through a proxy, whatever NODE_ENV says (essai-inconnu, finding 1).

let world: World;
afterEach(async () => world?.close());

const JOURNAL = [`${PRODUCT_EMAIL.journalPath}.json`, PRODUCT_EMAIL.journalPath, `${PRODUCT_EMAIL.journalPath}/1`, `${PRODUCT_EMAIL.journalPath}/2`];

async function ownerWithResetRequest(w: World) {
  const owner = w.client();
  await owner.signUp("owner@example.com");
  // A stranger asks for a reset of the owner's password.
  expect((await w.client().post("/api/auth/request-password-reset", { email: "owner@example.com", redirectTo: "/reinitialiser" })).status).toBe(200);
  expect(w.emails("owner@example.com").some((m) => m.kind === "resetPassword")).toBe(true);
  return owner;
}

describe("product email journal over HTTP", () => {
  it("a call without a cookie gets nothing, directly or behind a proxy", async () => {
    world = await makeWorld({ runtime: { trustProxy: ["127.0.0.1"] } });
    await ownerWithResetRequest(world);
    for (const url of JOURNAL) {
      const direct = await world.client().get(url);
      expect(direct.status, url).toBe(401);
      expect(JSON.stringify(direct.json)).not.toMatch(/reset-password/);
      // Through a local proxy that forwards the stranger's address: same answer.
      const proxied = await world.client("127.0.0.1").call("GET", url, undefined, { "x-forwarded-for": "198.51.100.7", "x-forwarded-proto": "https" });
      expect(proxied.status, url).toBe(401);
      expect(JSON.stringify(proxied.json)).not.toMatch(/reset-password/);
    }
  });

  it("in production too", async () => {
    world = await makeWorld({
      runtime: { ...readRuntime({ NODE_ENV: "production", PUBLIC_URL: "https://mailfit.test", TRUST_PROXY: "127.0.0.1", MAIL_DRIVER: "off" }) },
    });
    await ownerWithResetRequest(world);
    for (const url of JOURNAL) expect((await world.client("127.0.0.1").call("GET", url, undefined, { "x-forwarded-for": "198.51.100.7" })).status).toBe(401);
  });

  it("another signed-in account never sees the owner's emails", async () => {
    world = await makeWorld();
    const owner = await ownerWithResetRequest(world);
    const other = world.client();
    await other.signUp("other@example.com");
    const theirs = await other.get(`${PRODUCT_EMAIL.journalPath}.json`);
    expect(theirs.status).toBe(200);
    expect(theirs.json.every((m: { to: string }) => m.to === "other@example.com")).toBe(true);
    const ownerIds = (await owner.get(`${PRODUCT_EMAIL.journalPath}.json`)).json.map((m: { id: number }) => m.id);
    for (const id of ownerIds) expect((await other.get(`${PRODUCT_EMAIL.journalPath}/${id}`)).status).toBe(404);
    expect((await other.get(PRODUCT_EMAIL.journalPath)).json).not.toMatch(/reset-password/);
  });
});

describe("journal mailer", () => {
  it("writes the kind, the recipient and the links to the terminal and to a file only its user reads", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "journal-"));
    const file = path.join(dir, PRODUCT_EMAIL.journalFile);
    const lines: string[] = [];
    const db = openDb(":memory:");
    const m = new JournalMailer(db, { file, log: (l) => lines.push(l) });
    await m.send({
      kind: "resetPassword",
      to: "a@example.com",
      lang: "en",
      subject: "Reset",
      html: "<p>x</p>",
      text: "Open https://app.example/api/auth/reset-password/tok?x=1 now",
    });
    expect(lines[0]).toContain("resetPassword to a@example.com: https://app.example/api/auth/reset-password/tok?x=1");
    expect(readJournalFile(file)[0]).toMatchObject({
      kind: "resetPassword",
      to: "a@example.com",
      links: ["https://app.example/api/auth/reset-password/tok?x=1"],
    });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    db.$client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
