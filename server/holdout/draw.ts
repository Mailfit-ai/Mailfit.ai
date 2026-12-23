import crypto from "node:crypto";
import { HOLDOUT } from "../../shared/config.js";

// Draw for the single version: stable (the same person, for the same seed, always lands on the same side),
// independent of the group (so it spreads across all groups) and with no state to store.

export function drawValue(seed: string, email: string): number {
  const h = crypto.createHash("sha256").update(`${seed}:${email.trim().toLowerCase()}`).digest();
  return h.readUInt32BE(0) / 0x100000000;
}

export function inHoldout(seed: string, email: string, share: number): boolean {
  return share > 0 && drawValue(seed, email) < share;
}

// The single version is only offered above a minimum audience size.
export function holdoutAvailable(audience: number): boolean {
  return audience >= HOLDOUT.minAudience;
}
