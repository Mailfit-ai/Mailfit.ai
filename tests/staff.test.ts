import { afterEach, describe, expect, it } from "vitest";
import { STAFF } from "../shared/config.js";
import { makeWorld, type World } from "./helpers/world.js";
import { csvCell, interestBoard, isStaff, sendInterestDigest } from "../server/interest/staff.js";
import { readRuntime } from "../server/env.js";

// Screen for the product team (ADMIN_EMAILS), free request "Mon outil n'y est pas" (My tool is not listed),
// CSV export protected against formulas, optional daily summary.

let world: World;
afterEach(async () => world?.close());

const ADMIN = "equipe@produit.example";

describe("product team screen", () => {
  it("empty ADMIN_EMAILS: screen closed for everyone", async () => {
    expect(readRuntime({}).adminEmails).toEqual([]);
    world = await makeWorld();
    const c = world.client();
    const acc = await c.register(ADMIN, { name: "Équipe" });
    expect(acc.staff).toBe(false);
    expect((await c.call("GET", STAFF.api)).status).toBe(404);
    expect((await c.call("GET", `${STAFF.api}.csv`)).status).toBe(404);
  });

  it("a client sees neither the link nor the data, even logged in, even without a session", async () => {
    world = await makeWorld({ runtime: { adminEmails: [ADMIN] } });
    const client = world.client();
    const acc = await client.register("cliente@boutique.example", { name: "Cliente" });
    expect(acc.staff).toBe(false);
    await client.ok("POST", "/api/interests", { provider: "loops" });
    for (const url of [STAFF.api, `${STAFF.api}.csv`]) {
      const res = await client.call("GET", url);
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.json)).not.toContain("loops");
      expect((await world.client().call("GET", url)).status).toBe(404);
    }
    // Upper case and spaces in the variable: the same address.
    expect(isStaff(readRuntime({ ADMIN_EMAILS: ` ${ADMIN.toUpperCase()} , autre@produit.example` }), ADMIN)).toBe(true);
  });

  it("the team sees the requests per tool, sorted by count, with date, workspace and plan; CSV without formulas", async () => {
    world = await makeWorld({ runtime: { adminEmails: [ADMIN] } });
    const a = world.client();
    await a.register("a@agence.example", { name: "A" });
    const b = world.client();
    await b.register("b@studio.example", { name: "B" });
    await a.ok("POST", "/api/interests", { provider: "loops", volume: "gt1m" });
    await b.ok("POST", "/api/interests", { provider: "loops" });
    // Free request: bounded name, on one line, spreadsheet trap neutralized on export.
    const long = `=HYPERLINK("https://piege.example")\n${"x".repeat(200)}`;
    const mine = await a.ok("POST", "/api/interests", { provider: STAFF.otherProvider, note: long });
    const other = mine.find((i: any) => i.provider === STAFF.otherProvider);
    expect(other.note.length).toBe(STAFF.otherMaxChars);
    expect(other.note).not.toContain("\n");
    expect((await a.post("/api/interests", { provider: STAFF.otherProvider, note: " " })).status).toBe(400);
    // A single free request per person: the name can be corrected.
    await a.ok("POST", "/api/interests", { provider: STAFF.otherProvider, note: "=Zoho Campaigns" });
    const staff = world.client();
    const acc = await staff.register(ADMIN, { name: "Équipe" });
    expect(acc.staff).toBe(true);
    const board = await staff.ok("GET", STAFF.api);
    expect(board.total).toBe(3);
    expect(board.providers[0]).toMatchObject({ provider: "loops", count: 2 });
    expect(
      board.providers
        .slice(1)
        .map((p: any) => [p.provider, p.count])
        .sort(),
    ).toEqual([[STAFF.otherProvider, 1]]);
    const row = board.providers[0].rows.find((r: any) => r.email === "a@agence.example");
    expect(row).toMatchObject({ name: "Loops", volume: "gt1m", plan: "free" });
    expect(row.workspace).toBeTruthy();
    expect(row.createdAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    const csv = await staff.call("GET", `${STAFF.api}.csv`);
    expect(csv.status).toBe(200);
    expect(String(csv.headers["content-type"])).toContain("text/csv");
    const text = String(csv.json ?? "");
    expect(text).toContain("'=Zoho Campaigns");
    expect(text).not.toMatch(/(^|,)=Zoho/m);
    expect(interestBoard(world.db).total).toBe(3);
  });

  it("CSV cells: formulas neutralized, quotes doubled", () => {
    expect(csvCell("=1+1")).toBe("'=1+1");
    expect(csvCell("+33 6")).toBe("'+33 6");
    expect(csvCell("-2")).toBe("'-2");
    expect(csvCell("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(csvCell('Dit "bonjour", puis part')).toBe('"Dit ""bonjour"", puis part"');
    expect(csvCell(null)).toBe("");
    expect(csvCell("Klaviyo")).toBe("Klaviyo");
  });
});

describe("daily summary of requests", () => {
  it("inactive without a recipient; otherwise a transactional email per day, nothing on a day without requests", async () => {
    world = await makeWorld();
    const a = world.client();
    await a.register("a@resume.example", { name: "A" });
    await a.ok("POST", "/api/interests", { provider: "loops" });
    const tomorrow = new Date(Date.now() + 86_400_000);
    tomorrow.setUTCHours(STAFF.digestHourUtc + 1);
    expect(await sendInterestDigest(world.services, tomorrow)).toBeNull();
    expect(world.emails(ADMIN)).toHaveLength(0);

    const s = { ...world.services, runtime: { ...world.services.runtime, interestDigestTo: [ADMIN] } };
    // Before the time: nothing.
    const early = new Date(tomorrow);
    early.setUTCHours(STAFF.digestHourUtc - 1);
    expect(await sendInterestDigest(s, early)).toBeNull();
    const r = await sendInterestDigest(s, tomorrow);
    expect(r).toMatchObject({ requests: 1, sent: true });
    expect(await sendInterestDigest(s, new Date(tomorrow.getTime() + 3_600_000))).toBeNull();
    const mails = world.emails(ADMIN);
    expect(mails).toHaveLength(1);
    expect(mails[0].kind).toBe("interestDigest");
    expect(mails[0].subject).toContain(": 1");
    // The next day, no request: no email.
    expect(await sendInterestDigest(s, new Date(tomorrow.getTime() + 86_400_000))).toMatchObject({ requests: 0, sent: false });
    expect(world.emails(ADMIN)).toHaveLength(1);
  });
});
