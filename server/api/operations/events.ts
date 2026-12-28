import { z } from "zod";
import { AUTOMATION } from "../../../shared/config.js";
import { ingestEvent } from "../../automation/events.js";
import { kickAutomation } from "../../automation/engine.js";
import { AUTOMATION_FEATURE, NO_COST, email, traits } from "./common.js";
import type { Operation } from "./types.js";

// Public API operations: events (workflow triggers).

export const EVENT_OPERATIONS: Operation[] = [
  {
    id: "trackEvent",
    feature: AUTOMATION_FEATURE,
    method: "POST",
    path: "/v1/events",
    scope: ["ecriture", "evenements"],
    events: true,
    tag: "Events",
    summary: "Records an event for a person (sign-up, purchase, any action in your product): it can start a workflow.",
    description:
      'An unknown person is added to the contacts WITHOUT being subscribed to marketing emails (a sign-up is not a consent), unless subscribe is true: give it only when your product collected the person\'s agreement. Workflow steps that send a marketing template only reach subscribed people. The same dedupKey in the workspace is recorded once (duplicate: true). Without dedupKey, the same name, person and properties within a minute are one event. An event dated in the future beyond a small clock skew takes the reception time. Workflows ignore an event older than their tolerance (default two hours). Names starting with "webhook." are reserved: a workflow triggered by webhook receives its calls on its own incoming address, shown in its panel.',
    returns: "{ id, duplicate, personCreated, subscribed, occurredAt }",
    cost: NO_COST,
    status: 202,
    body: z.object({
      name: z
        .string()
        .min(1)
        .max(AUTOMATION.events.nameChars)
        .regex(AUTOMATION.events.namePattern)
        .describe('Event name, for example user.signed_up (names starting with "webhook." are reserved)'),
      email: email.describe("The person"),
      properties: z
        .record(z.string().max(64), z.unknown())
        .optional()
        .describe(`Event properties (at most ${AUTOMATION.events.propertiesMax}; texts cut at ${AUTOMATION.events.propertyChars} characters)`),
      traits: traits.optional().describe("Traits of the person, merged into the contact"),
      dedupKey: z.string().min(1).max(AUTOMATION.events.dedupChars).optional().describe("Your id of the event: the same id is recorded once"),
      occurredAt: z.string().max(40).optional().describe("When it happened (ISO 8601); default: now"),
      subscribe: z
        .boolean()
        .optional()
        .describe(
          "true only if the person agreed to receive your marketing emails (consent collected by your product): they are subscribed, with the source and date kept. Never resubscribes an unsubscribed person.",
        ),
    }),
    run: (ctx, i, meta) => {
      const r = ingestEvent(ctx, i.body, meta.channel === "mcp" ? "mcp" : "api");
      void kickAutomation(ctx);
      return r;
    },
  },
];
