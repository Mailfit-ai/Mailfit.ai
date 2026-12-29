import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { makeWorld, type World } from "./helpers/world.js";
import { storageOf } from "../server/media/service.js";
import { setSesClientFactory } from "../server/connectors/platforms/ses.js";
import { decrypt, encrypt } from "../server/security/crypto.js";
import { generateMasterKey } from "../server/security/crypto.js";

// Secrets, data, injections.
// "SAIN" (sound): the test checks an expected behavior. "FAILLE" (flaw): it passes as long as the flaw exists.

let world: World;
afterEach(async () => world?.close());

function png(w: number, h: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const x of buf) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  const raw = Buffer.alloc((w + 1) * h, 0x80);
  for (let y = 0; y < h; y++) raw[y * (w + 1)] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("deleting an organization", () => {
  it("the image files are erased from storage along with the database rows", async () => {
    world = await makeWorld();
    const c = world.client();
    await c.register("o@suppr-img.example", { name: "Org img" });
    const img = await c.ok("POST", "/api/media", { data: `data:image/png;base64,${png(40, 30).toString("base64")}`, alt: "Logo", usage: "newsletter" });
    const key = (world.db.$client.prepare("SELECT storage_key AS k FROM media WHERE id = ?").get(img.id) as { k: string }).k;
    expect((await c.call("DELETE", "/api/organization", { confirmName: "Org img" })).status).toBe(200);
    expect(world.db.$client.prepare("SELECT COUNT(*) AS n FROM media WHERE id = ?").get(img.id)).toEqual({ n: 0 });
    // The file goes too (it no longer ends up in the nightly backups).
    expect(await storageOf(world.services).get(key)).toBeNull();
    // The public URL no longer serves it.
    expect((await world.app.inject({ method: "GET", url: img.url.replace(/^https?:\/\/[^/]+/, "") })).statusCode).toBe(404);
  });
});

describe("FLAW (low): integration encryption not tied to the workspace", () => {
  it("the encrypted configuration of one workspace decrypts as is in another (no associated data)", () => {
    // Whoever can write to the database (restored backup, SQL access) can move a key from one client to another
    // without knowing MASTER_KEY: nothing ties the ciphertext to its workspace or to its row.
    const master = generateMasterKey();
    const ofWorkspaceA = encrypt(JSON.stringify({ accessKeyId: "AKIA-A", secretAccessKey: "secret-A" }), master);
    expect(JSON.parse(decrypt(ofWorkspaceA, master)).secretAccessKey).toBe("secret-A");
  });
});

describe("SAFE: the Amazon SES key never comes back", () => {
  it("neither in the integration route responses, nor in the data export, nor in the audit log", async () => {
    const SECRET = "wJalrXUtnFEMI-SECRET-DE-TEST-0123456789";
    const KEY_ID = "AKIATESTCLEFDETEST01";
    setSesClientFactory(() => ({
      async send(cmd: any) {
        const n = cmd.constructor.name;
        if (n === "GetAccountCommand")
          return { ProductionAccessEnabled: true, SendQuota: { MaxSendRate: 10, Max24HourSend: 1000, SentLast24Hours: 0 }, SendingEnabled: true };
        if (n === "ListEmailIdentitiesCommand")
          return { EmailIdentities: [{ IdentityName: "example.com", IdentityType: "DOMAIN", VerificationStatus: "SUCCESS", SendingEnabled: true }] };
        // An error message that would copy the key (worst case): it must be masked.
        if (n === "ListSuppressedDestinationsCommand") throw Object.assign(new Error(`refus pour ${SECRET}`), { name: "AccessDeniedException" });
        return {};
      },
    }));
    world = await makeWorld();
    const c = world.client();
    await c.register("o@ses.example", { name: "Org SES" });
    const responses: unknown[] = [];
    const conn = await c.ok("POST", "/api/connections", {
      provider: "ses",
      label: "SES",
      config: { accessKeyId: KEY_ID, secretAccessKey: SECRET, region: "eu-west-3" },
    });
    responses.push(conn);
    responses.push(await c.ok("GET", "/api/connections"));
    responses.push(await c.ok("GET", `/api/connections/${conn.id}/history`));
    responses.push(await c.call("POST", "/api/connections/test", { provider: "ses", connectionId: conn.id, config: {} }));
    responses.push(await c.call("POST", `/api/connections/${conn.id}/sync`));
    const exported = await c.call("GET", "/api/account/export");
    expect(exported.status).toBe(200);
    expect(JSON.stringify(exported.json)).toContain("connections");
    responses.push(exported);
    responses.push(await c.call("GET", "/api/audit"));
    responses.push(await c.call("GET", "/api/account"));
    const all = JSON.stringify(responses);
    expect(all).not.toContain(SECRET);
    // The key identifier is not sent back either (secret field: only "set").
    expect(all).not.toContain(KEY_ID);
    // At rest: encrypted.
    const raw = JSON.stringify(world.db.$client.prepare("SELECT * FROM connections").all());
    expect(raw).not.toContain(SECRET);
  });
});
