import crypto from "node:crypto";
import { IDS } from "../../shared/config.js";

// Identifiers of database rows: `${prefix}_${random}`.

// Random part taken from a UUID, dashes removed (hexadecimal).
export function uuidId(prefix: string, chars: number = IDS.uuidChars): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, chars)}`;
}

// Random part in base64url (letters, digits, "-" and "_"): API objects, workflows and their runs.
export function tokenId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(IDS.tokenBytes).toString("base64url")}`;
}

// Short reference (first characters of a UUID): internal error references, ambiguity ids.
export function shortRef(): string {
  return crypto.randomUUID().slice(0, IDS.refChars);
}
