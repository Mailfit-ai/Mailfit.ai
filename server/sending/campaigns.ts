import { and, eq } from "drizzle-orm";
import { T, type Scope } from "../db/scope.js";
import { SEND, TRUNCATE } from "../../shared/config.js";
import { ConnectorError, withRetry, type CampaignContent, type CampaignOps, type CampaignState, type Config, type ConnectorDeps } from "../connectors/types.js";
import { setNewsletterStatus, newsletterStatus } from "./engine.js";
import { uuidId } from "../lib/ids.js";
import { nowIso, sleep as realSleep } from "../lib/time.js";

// Campaign sending (Brevo, Mailchimp, HubSpot, Exemple): for each cohort, a list then a
// campaign at the provider, which sends it itself. Each identifier is saved AS SOON AS it is created:
//   pending → list_created (list_id) → list_ready (addresses added) → campaign_created (campaign_id)
//   → campaign_ready (content set) → sending → sent
// - a resume never recreates a list or a campaign whose identifier is saved;
// - adding the addresses and setting the content are separate, replayable steps;
// - a cohort found "sending" on resume becomes "uncertain" and is never sent again;
// - at send time, a 429 or a refusal from the account proves that nothing went out: back to campaign_ready and pause;
//   a 5xx, a timeout, a disconnection or an unknown error give "uncertain" (never "ready");
// - on resume, the state of an "uncertain" campaign is first read again at the provider (campaignStatus):
//   sent, in progress or scheduled = "sent"; draft (read at least SEND.campaignRecheckAfterSeconds after
//   the order) = the order can be given again; unreadable state = stays "uncertain", shown as a state to check
//   at the provider, never as "finished";
// - manual mode (HubSpot without Marketing Hub Enterprise): we stop at draft_ready, the user
//   clicks "Send" at the provider.

export interface CohortPayload {
  cohortId: string;
  listName: string;
  emails: string[];
  content: CampaignContent;
  // Wave of the recipient's own send time (ISO); the campaign waits for that time.
  dueAt?: string;
}

// Pause reason: an uncertain send order will be read again at the provider on resume.
const PROVIDER_CHECK = "providerCheck";

export function initCampaignSends(scope: Scope, newsletterId: string, cohorts: { cohortId: string; recipients: number }[]) {
  scope.transaction(() => {
    for (const c of cohorts) {
      scope.insert(
        T.campaignSends,
        {
          id: uuidId("cs"),
          newsletterId,
          cohortId: c.cohortId,
          status: "pending",
          recipients: c.recipients,
          updatedAt: nowIso(),
        },
        { ignoreConflict: true },
      );
    }
  });
}

export function campaignRows(scope: Scope, newsletterId: string) {
  return scope.all(T.campaignSends, eq(T.campaignSends.newsletterId, newsletterId));
}

export interface CampaignRunOptions {
  scope: Scope;
  newsletterId: string;
  ops: CampaignOps;
  config: Config;
  deps: ConnectorDeps;
  cohorts: CohortPayload[];
  sleep?: (ms: number) => Promise<void>;
  // For tests: interrupts right after a campaign is created (before the send).
  crashAfterCampaigns?: number;
}

export async function runCampaigns(o: CampaignRunOptions) {
  const sleep = o.sleep ?? o.deps.sleep ?? realSleep;
  const clock = () => o.deps.now?.() ?? new Date();
  const set = (id: string, patch: Record<string, unknown>) =>
    o.scope.update(
      T.campaignSends,
      { ...patch, updatedAt: clock().toISOString() } as any,
      and(eq(T.campaignSends.id, id), eq(T.campaignSends.newsletterId, o.newsletterId))!,
    );
  const before = campaignRows(o.scope, o.newsletterId);
  // Resume: a "sending" cohort may have gone out. Never sent again without reading its state again at the provider.
  for (const r of before) {
    if (r.status === "sending") set(r.id, { status: "uncertain", error: "interrompu pendant l'envoi" });
    // A clear failure resumes at the step its identifiers allow (without setting the content at a provider that
    // does not have this step: Brevo).
    if (r.status === "failed")
      set(r.id, { status: r.campaignId ? (o.ops.setContent ? "campaign_created" : "campaign_ready") : r.listId ? "list_created" : "pending", error: null });
  }
  let created = 0;
  let pauseReason: string | null = null;
  // Uncertain send orders: state read again at the provider before any new order.
  let checkLater = false;
  for (const r of before.filter((x) => (x.status === "uncertain" || x.status === "sending") && x.campaignId)) {
    if (!o.ops.campaignStatus) break;
    let state: CampaignState = "unknown";
    try {
      state = await o.ops.campaignStatus(o.config, o.deps, r.campaignId!);
    } catch {
      state = "unknown";
    }
    if (state === "sent" || state === "sending" || state === "scheduled") set(r.id, { status: "sent", error: null });
    else if (state === "draft") {
      // A draft read right after the order proves nothing (the order may still be being processed): read again later.
      if (Date.parse(r.updatedAt) > clock().getTime() - SEND.campaignRecheckAfterSeconds * 1000) checkLater = true;
      else set(r.id, { status: "campaign_ready", error: null });
    }
  }
  const now = clock().toISOString();
  const waiting = new Set(o.cohorts.filter((x) => x.dueAt && x.dueAt > now).map((x) => x.cohortId));
  for (const payload of o.cohorts) {
    if (newsletterStatus(o.scope, o.newsletterId) !== "sending") break;
    if (waiting.has(payload.cohortId)) continue;
    let row = campaignRows(o.scope, o.newsletterId).find((r) => r.cohortId === payload.cohortId);
    if (!row) continue;
    try {
      if (row.status === "pending") {
        const res = await withRetry(() => o.ops.createList(o.config, o.deps, { name: payload.listName, size: payload.emails.length }), sleep);
        set(row.id, { status: "list_created", listId: res.listId });
        row = { ...row, status: "list_created", listId: res.listId };
      }
      if (row.status === "list_created") {
        const res = await withRetry(() => o.ops.addContacts(o.config, o.deps, row!.listId!, payload.emails), sleep);
        set(row.id, { status: "list_ready", missing: res.missing });
        row = { ...row, status: "list_ready" };
      }
      if (row.status === "list_ready") {
        const res = await withRetry(() => o.ops.createCampaign(o.config, o.deps, payload.content, row!.listId), sleep);
        set(row.id, { status: o.ops.setContent ? "campaign_created" : "campaign_ready", campaignId: res.campaignId });
        row = { ...row, status: o.ops.setContent ? "campaign_created" : "campaign_ready", campaignId: res.campaignId };
        created++;
        if (o.crashAfterCampaigns !== undefined && created >= o.crashAfterCampaigns) throw new Error("arrêt simulé");
      }
      if (row.status === "campaign_created") {
        await withRetry(() => o.ops.setContent!(o.config, o.deps, row!.campaignId!, payload.content), sleep);
        set(row.id, { status: "campaign_ready" });
        row = { ...row, status: "campaign_ready" };
      }
      if (row.status === "campaign_ready") {
        if (!o.ops.sendCampaign) {
          set(row.id, { status: "draft_ready" });
          continue;
        }
        set(row.id, { status: "sending" });
        // No retry on the send itself: a 5xx or a timeout do not say whether the campaign went out.
        try {
          await o.ops.sendCampaign(o.config, o.deps, row.campaignId!);
        } catch (e) {
          const ce = e instanceof ConnectorError ? e : null;
          const refused = ce && (ce.kind === "account" || (ce.kind === "transient" && (ce.status === 429 || ce.reason === "rate")));
          if (refused) {
            // Rate limit or quota: the request was refused, nothing went out. We will resume later.
            set(row.id, { status: "campaign_ready", error: String(ce.message).slice(0, TRUNCATE.errorChars) });
            pauseReason = ce.kind === "account" ? "account" : "rate";
            break;
          }
          // Clear refusal of a request (4xx): nothing went out. Everything else (5xx, timeout, disconnection): uncertain.
          const definite = ce && (ce.kind === "definite" || ce.kind === "recipient");
          set(row.id, { status: definite ? "failed" : "uncertain", error: String((e as Error).message).slice(0, TRUNCATE.errorChars) });
          if (!definite && o.ops.campaignStatus) checkLater = true;
          continue;
        }
        set(row.id, { status: "sent", error: null });
      }
    } catch (e) {
      if ((e as Error).message === "arrêt simulé") throw e;
      const ce = e instanceof ConnectorError ? e : null;
      set(row.id, {
        error: String((e as Error).message).slice(0, TRUNCATE.errorChars),
        ...(ce && (ce.kind === "transient" || ce.kind === "account" || ce.kind === "timeout") ? {} : { status: "failed" }),
      });
      if (ce && (ce.kind === "transient" || ce.kind === "account" || ce.kind === "timeout")) {
        // The provider refuses for now (rate limit, quota): we keep the step reached and pause.
        pauseReason = ce.kind === "account" ? "account" : "rate";
        break;
      }
    }
  }
  // An uncertain order whose state can be read again at the provider: paused, the resume will read it first.
  if (!pauseReason && checkLater && campaignRows(o.scope, o.newsletterId).some((r) => r.status === "uncertain")) pauseReason = PROVIDER_CHECK;
  return finishCampaigns(o.scope, o.newsletterId, pauseReason, waiting);
}

const OPEN = ["pending", "list_created", "list_ready", "campaign_created", "campaign_ready", "failed"];

// Status of the newsletter based on its cohorts. An "uncertain" cohort needs a check: never "finished".
export function finishCampaigns(scope: Scope, newsletterId: string, pauseReason: string | null = null, waiting: Set<string> = new Set()) {
  const rows = campaignRows(scope, newsletterId);
  if (newsletterStatus(scope, newsletterId) !== "sending") return rows;
  const open = rows.some((r) => OPEN.includes(r.status) && !(r.status === "pending" && waiting.has(r.cohortId)));
  // Only upcoming waves remain: the send stays "in progress".
  if (!open && !pauseReason && rows.some((r) => r.status === "pending" && waiting.has(r.cohortId))) return rows;
  if (open) setNewsletterStatus(scope, newsletterId, "paused", undefined, pauseReason ?? (rows.some((r) => r.status === "failed") ? "failed" : "error"));
  else if (pauseReason === PROVIDER_CHECK) setNewsletterStatus(scope, newsletterId, "paused", undefined, PROVIDER_CHECK);
  else if (rows.some((r) => r.status === "draft_ready")) setNewsletterStatus(scope, newsletterId, "awaiting_provider");
  else if (rows.some((r) => r.status === "uncertain")) setNewsletterStatus(scope, newsletterId, "attention", undefined, "uncertain");
  else setNewsletterStatus(scope, newsletterId, "done");
  return rows;
}
