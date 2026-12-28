import { z } from "zod";
import { API } from "../../../shared/config.js";
import { createDraft, draftGroups, writeClientVersion, writingContext } from "../client-writing.js";
import { NO_COST, WriteVersionBody, groupParams, nlParams } from "./common.js";
import type { Operation } from "./types.js";

// Public API operations: writing by the client's AI (context, draft, groups, versions).

export const WRITING_OPERATIONS: Operation[] = [
  {
    id: "getWritingContext",
    method: "GET",
    path: "/v1/writing-context",
    scope: "lecture",
    tag: "Writing",
    summary: "Everything needed to write versions yourself: brand, tone, sender, memory, past newsletters, body format.",
    description:
      "For an assistant or code that writes the versions itself (createDraft, then writeVersion for each group). What Mailfit adds when rendering (greeting, sign-off, logo, footer, unsubscribe link, product mention) is listed in addedByMailfit and must not be written in the blocks.",
    returns: "{ workspace, brand, sender, memory, pastNewsletters, format, addedByMailfit, checks }",
    cost: NO_COST,
    run: (ctx) => writingContext(ctx),
  },
  {
    id: "createDraft",
    method: "POST",
    path: "/v1/newsletters/drafts",
    scope: "ecriture",
    tag: "Writing",
    summary: "Creates a newsletter draft without AI writing: you write the versions yourself.",
    description:
      "Without axes, the draft has one group (everyone). With axes (ids from branches, one axis or two crossed), the groups are built by the code from the graph. Then write one version per group with writeVersion. Versions you write do not use any personalization.",
    returns: "{ id, name, groups, branches } (groups as in listGroups; branches: possible axes with their groups and reason).",
    cost: NO_COST,
    idempotency: "optional",
    status: 201,
    body: z.object({
      name: z.string().max(120).optional().describe("Newsletter name (default: dated name)"),
      brief: z.string().min(1).max(8000).describe("What the newsletter announces (kept with the draft)"),
      mainLink: z
        .string()
        .max(API.clientVersion.urlChars)
        .regex(/^(https?:\/\/\S+)?$/)
        .optional()
        .describe("Main link of the newsletter (http or https)"),
      language: z.string().min(2).max(10).optional().describe("Main language of the versions (en, fr, de, es, it, pt…). Default: the workspace's"),
      axes: z.array(z.string().min(1).max(120)).max(2).optional().describe("One axis id, or two crossed, from branches"),
    }),
    run: (ctx, i) => createDraft(ctx, i.body),
  },
  {
    id: "listGroups",
    method: "GET",
    path: "/v1/newsletters/:id/groups",
    scope: "lecture",
    tag: "Writing",
    summary: "Groups of a newsletter: what sets each one apart, its size, its language and its version.",
    description:
      "missing lists the groups that receive the newsletter and still have no version. singleVersion marks the single version (same text for a random sample of readers, without personalization), when it is sent.",
    returns:
      "{ newsletterId, status, brief, groups: [{ cohortId, name, rule, angle, differences, count, receives, everyoneElse, singleVersion, language, version }], missing }",
    cost: NO_COST,
    params: nlParams,
    run: (ctx, i) => draftGroups(ctx, i.params.id),
  },
  {
    id: "writeVersion",
    method: "PUT",
    path: "/v1/newsletters/:id/versions/:cohortId",
    scope: "ecriture",
    tag: "Writing",
    summary: "Writes or replaces the version of one group, with your own subject, preheader and body.",
    description:
      "The body is a list of blocks, never HTML: the brand's layout renders it and adds greeting, sign-off, footer and unsubscribe link. Figures and link domains that the person has not written or validated block sending until they are validated (validateVersion). Replacing a version resets its validations.",
    returns:
      "{ cohortId, replaced, version: { id, author, subject, preheader, text, blockingFigures, blockingLinks, ready, updatedAt }, holdout, blocks, missing }",
    cost: NO_COST,
    params: groupParams,
    body: WriteVersionBody,
    run: (ctx, i) => writeClientVersion(ctx, i.params.id, i.params.cohortId, i.body),
  },
];
