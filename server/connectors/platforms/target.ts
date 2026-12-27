import { TARGET_CHECK } from "../../../shared/config.js";
import { ConnectorError, type ConnectorDeps } from "../types.js";
import { sleep as realSleep } from "../../lib/time.js";

// Campaign mode, never tried on a real account (unverified) (Klaviyo, ActiveCampaign, Customer.io): check of the target before the send order.
//
// The engine (server/sending/campaigns.ts, not modified) saves the identifiers returned by the connector and only gives it
// back the campaign identifier at send time. So that the connector knows, at send time, the target
// AND the expected number of recipients, these two values travel INSIDE the saved identifiers:
//   list    : "<list id at the provider>~<cohort size>"
//   campaign: "<campaign id>~<list id>~<cohort size>"
// An unreadable identifier (old format, missing value) refuses the send: never a fallback to "the whole list".

const SEP = "~";

export interface TargetRef {
  id: string;
  expected: number;
}

export interface CampaignRef {
  id: string;
  listId: string;
  expected: number;
}

const cleanId = (v: string) => /^[A-Za-z0-9_-]{1,64}$/.test(v);

export function listRef(id: string | number, expected: number): string {
  const s = String(id);
  if (!cleanId(s) || !Number.isInteger(expected) || expected < 0)
    throw new ConnectorError("Cible illisible", "definite", undefined, undefined, undefined, "invalid");
  return `${s}${SEP}${expected}`;
}

export function parseListRef(ref: string | null | undefined): TargetRef {
  const [id, n, ...rest] = String(ref ?? "").split(SEP);
  const expected = Number(n);
  if (!id || !cleanId(id) || rest.length || n === undefined || !Number.isInteger(expected) || expected < 0) {
    throw new ConnectorError("Cible de la campagne illisible : envoi refusé", "definite", undefined, undefined, undefined, "invalid");
  }
  return { id, expected };
}

export function campaignRef(id: string | number, list: string): string {
  const s = String(id);
  const t = parseListRef(list);
  if (!cleanId(s)) throw new ConnectorError("Campagne illisible", "definite", undefined, undefined, undefined, "invalid");
  return `${s}${SEP}${t.id}${SEP}${t.expected}`;
}

export function parseCampaignRef(ref: string): CampaignRef {
  const [id, ...rest] = String(ref ?? "").split(SEP);
  if (!id || !cleanId(id)) throw new ConnectorError("Campagne illisible : envoi refusé", "definite", undefined, undefined, undefined, "invalid");
  const t = parseListRef(rest.join(SEP));
  return { id, listId: t.id, expected: t.expected };
}

// Identifier at the provider alone (state read, statistics, address): also accepts a bare identifier.
export function bareId(ref: string): string {
  return String(ref ?? "").split(SEP)[0];
}

// Maximum number of recipients accepted for a cohort of `expected` people.
export function allowedRecipients(expected: number): number {
  return expected + Math.max(TARGET_CHECK.extraAllowed, Math.floor(expected * TARGET_CHECK.extraShare));
}

// Clear refusal: the target read again at the provider is larger than the cohort. Nothing was sent (failure, never
// "uncertain") and the resume will redo this same check.
export function assertTargetSize(provider: string, actual: number | null | undefined, expected: number): void {
  if (typeof actual !== "number" || !Number.isFinite(actual)) throw targetNotReady(provider, "nombre de destinataires illisible");
  if (actual > allowedRecipients(expected)) {
    throw new ConnectorError(
      `${provider} : la cible compte ${actual} destinataires pour ${expected} attendus, envoi refusé`,
      "definite",
      undefined,
      "targetTooLarge",
      undefined,
      "invalid",
    );
  }
}

// The target is not ready yet at the provider (segment being computed, import in progress, estimate not finished):
// nothing was sent. "Rate" error: the engine keeps the campaign ready and pauses the send; the resume
// will redo the check.
export function targetNotReady(provider: string, why: string): ConnectorError {
  return new ConnectorError(`${provider} : cible pas encore prête (${why}), envoi en attente`, "transient", undefined, "targetNotReady", undefined, "rate");
}

// Reads an asynchronous job again until `done` says it is finished; null if still running after TARGET_CHECK.jobPolls.
export async function pollUntil<R>(deps: ConnectorDeps, read: () => Promise<R>, done: (r: R) => boolean): Promise<R | null> {
  const sleep = deps.sleep ?? realSleep;
  for (let i = 0; i < TARGET_CHECK.jobPolls; i++) {
    const r = await read();
    if (done(r)) return r;
    await sleep(TARGET_CHECK.jobPollMs);
  }
  return null;
}
