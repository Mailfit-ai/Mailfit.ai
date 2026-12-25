import { z } from "zod";
import { API_ERR } from "../../../shared/messages.js";
import { UserError } from "../../context.js";
import * as newsletters from "../../newsletters/service.js";
import * as send from "../../sending/service.js";
import * as stats from "../../stats/service.js";
import { ApiError, publicCode } from "../http.js";
import { NO_COST, email, id, nlParams } from "./common.js";
import type { Operation } from "./types.js";

// Public API operations: send plan, test, launch, schedule, cancel, results.

export const SEND_OPERATIONS: Operation[] = [
  {
    id: "getSendPlan",
    method: "GET",
    path: "/v1/newsletters/:id/send-plan",
    scope: "lecture",
    tag: "Sending",
    summary: "Send plan: checks (blocking or not), recipients per version, personalizations taken from the quota, sender.",
    description: "Read it before any send: recipientCount is the expectedCount that send and schedule require.",
    returns:
      "{ ok, problems, checks, recap, figures, links, recipientCount, notSubscribed, skippedCohorts, excluded, platform, from, replyTo, badge, badgeLocked, timezone, quota: { …, consume, after }, holdout, timing }",
    cost: NO_COST,
    params: nlParams,
    run: async (ctx, i) => {
      const p = await send.preflight(ctx, i.params.id);
      // Public codes of the checks (API.publicCodes).
      return { ...p, problems: p.problems.map(publicCode), checks: p.checks.map((c) => ({ ...c, id: publicCode(c.id) })) };
    },
  },
  {
    id: "sendTest",
    method: "POST",
    path: "/v1/newsletters/:id/test",
    scope: "envoi",
    tag: "Sending",
    summary: "Sends one version to a single test address (hourly limit, as in the interface).",
    returns: "{ ok, to, messageId? , campaignId? }",
    cost: NO_COST,
    params: nlParams,
    body: z.object({ cohortId: id.describe("Group whose version is sent"), to: email.describe("Test address") }),
    run: (ctx, i) => send.sendTest(ctx, i.params.id, i.body.cohortId, i.body.to),
  },
  {
    id: "launchSend",
    method: "POST",
    path: "/v1/newsletters/:id/send",
    scope: "envoi",
    tag: "Sending",
    summary: "Real send, now.",
    description: "confirm: true and expectedCount (recipientCount from the send plan) are required: a different count is refused (countChanged).",
    returns: "{ pending, skipped } (recipients queued, recipients skipped).",
    cost: "One personalization per group that receives it, except versions you wrote yourself (writeVersion) and the single version.",
    idempotency: "optional",
    params: nlParams,
    body: z.object({ confirm: z.literal(true).describe("Must be true"), expectedCount: z.number().int().min(0).describe("recipientCount from the send plan") }),
    run: (ctx, i) => send.launchSend(ctx, i.params.id, { confirm: i.body.confirm, expectedCount: i.body.expectedCount }),
  },
  {
    id: "scheduleSend",
    method: "POST",
    path: "/v1/newsletters/:id/schedule",
    scope: "envoi",
    tag: "Sending",
    summary: "Schedules the send at a local time of the workspace.",
    description: "confirm: true and expectedCount are required. Recipients and unsubscribes are read again at the scheduled time.",
    returns: "{ scheduledAt } (UTC).",
    cost: "One personalization per group that receives it (except versions you wrote yourself), reserved when scheduled and given back if cancelled.",
    idempotency: "optional",
    params: nlParams,
    body: z.object({
      confirm: z.literal(true).describe("Must be true"),
      expectedCount: z.number().int().min(0).describe("recipientCount from the send plan"),
      at: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/)
        .describe("Workspace local time, YYYY-MM-DDTHH:MM"),
    }),
    run: (ctx, i) => send.scheduleSend(ctx, i.params.id, i.body),
  },
  {
    id: "cancelSend",
    method: "POST",
    path: "/v1/newsletters/:id/cancel",
    scope: "envoi",
    tag: "Sending",
    summary: "Cancels a scheduled send (versions given back) or pauses a send in progress.",
    returns: "{ id, status }",
    cost: "Gives back the personalizations of a scheduled send.",
    params: nlParams,
    run: (ctx, i) => {
      const row = newsletters.getNlRow(ctx, i.params.id);
      // "launching": the send is going out, unscheduleSend refuses it clearly (launchInProgress).
      if (row.status === "scheduled" || row.status === "launching") send.unscheduleSend(ctx, row.id);
      else if (row.status === "sending") send.pauseSend(ctx, row.id);
      else throw new UserError(API_ERR.nothingToCancel, 409, "nothingToCancel");
      return { id: row.id, status: newsletters.getNlRow(ctx, row.id).status };
    },
  },
  {
    id: "getResults",
    method: "GET",
    path: "/v1/newsletters/:id/results",
    scope: "lecture",
    tag: "Results",
    summary: "Results of a sent newsletter, overall and per version.",
    description: "refresh=1 reads them again from the sending tool first.",
    returns: "Totals and per-version results (sent, delivered, opens, clicks, bounces, unsubscribes; what the sending tool does not provide is null).",
    cost: NO_COST,
    params: nlParams,
    query: z.object({ refresh: z.enum(["0", "1"]).optional().describe("1: read again from the sending tool") }),
    run: async (ctx, i) => {
      const r = await stats.newsletterStats(ctx, i.params.id, i.query.refresh === "1");
      if (!r) throw new ApiError(404, "notSent", API_ERR.notSent);
      return r;
    },
  },
];
