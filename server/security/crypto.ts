import crypto from "node:crypto";

// AES-256-GCM encryption of the connector configurations.
// Format: v1.<iv base64>.<tag base64>.<data base64>

const VERSION = "v1";

export function generateMasterKey(): string {
  return crypto.randomBytes(32).toString("base64");
}

function keyFrom(master: string): Buffer {
  const key = Buffer.from(master, "base64");
  if (key.length !== 32) throw new Error("MASTER_KEY invalide : 32 octets en base64 attendus");
  return key;
}

export function encrypt(plain: string, master: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", keyFrom(master), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64"), tag.toString("base64"), data.toString("base64")].join(".");
}

export function decrypt(payload: string, master: string): string {
  const [version, iv, tag, data] = payload.split(".");
  if (version !== VERSION || !iv || !tag || data === undefined) throw new Error("Donnée chiffrée illisible");
  const decipher = crypto.createDecipheriv("aes-256-gcm", keyFrom(master), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
}

export function encryptJson(value: unknown, master: string): string {
  return encrypt(JSON.stringify(value), master);
}

export function decryptJson<T>(payload: string, master: string): T {
  return JSON.parse(decrypt(payload, master)) as T;
}
