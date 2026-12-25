import { z } from "zod";
import { API_ERR } from "../../../shared/messages.js";
import { requirePermission } from "../../accounts/service.js";
import { axesView, chooseAxis } from "../../versions/choice.js";
import * as newsletters from "../../newsletters/service.js";
import * as chat from "../../newsletters/chat.js";
import * as categories from "../../categories/service.js";
import { ApiError, paginate } from "../http.js";
import { NO_COST, PAGE_RETURNS, groupParams, id, newsletterView, nlParams, page, versionView } from "./common.js";
import type { Operation } from "./types.js";

// Public API operations: newsletters, their versions and branches.

export const NEWSLETTER_OPERATIONS: Operation[] = [
  {
    id: "listNewsletters",
    method: "GET",
    path: "/v1/newsletters",
    scope: "lecture",
    tag: "Newsletters",
    summary: "Newsletters of the workspace, most recently updated first.",
    returns: `${PAGE_RETURNS} Each newsletter: { id, name, status, updatedAt, sentAt, cohortCount, versionCount }.`,
    cost: NO_COST,
    query: z.object(page),
    run: (ctx, i) => paginate(newsletters.listNewsletters(ctx), (n) => n.id, i.query.cursor, i.query.limit),
  },
  {
    id: "createNewsletter",
    method: "POST",
    path: "/v1/newsletters",
    scope: "ecriture",
    tag: "Newsletters",
    summary: "Creates a newsletter from a brief: Mailfit's AI proposes the groups and writes the versions, or asks its questions.",
    description: "Questions are in openQuestions; answer them with replyNewsletter. To write the versions yourself, use createDraft instead.",
    returns: "The newsletter (as getNewsletter).",
    cost: "No personalization used when writing: they count when sending (one per group that receives it).",
    ai: true,
    idempotency: "optional",
    status: 201,
    body: z.object({
      name: z.string().max(120).optional().describe("Newsletter name"),
      brief: z.string().min(1).max(8000).describe("What the newsletter announces"),
    }),
    run: async (ctx, i) => {
      const { id } = newsletters.createNewsletter(ctx, { name: i.body.name });
      await chat.sendMessage(ctx, id, i.body.brief);
      return newsletterView(ctx, id);
    },
  },
  {
    id: "getNewsletter",
    method: "GET",
    path: "/v1/newsletters/:id",
    scope: "lecture",
    tag: "Newsletters",
    summary: "One newsletter: status, open questions, groups and versions (without HTML).",
    returns:
      "{ id, name, status, brief, audience, excluded, openQuestions, sender, category, scheduledAt, sentAt, pauseReason, progress, lastAssistantMessage, personalizationCost, versions }",
    cost: NO_COST,
    params: nlParams,
    run: (ctx, i) => newsletterView(ctx, i.params.id),
  },
  {
    id: "listCategories",
    method: "GET",
    path: "/v1/categories",
    scope: "lecture",
    tag: "Newsletters",
    summary: "Unsubscribe categories of the workspace (direct sending).",
    description:
      "Readers can unsubscribe from one category only. Empty: unsubscribing is all or nothing. When the workspace has categories, each newsletter needs one before sending.",
    returns: "{ data: [{ id, name, description }] }",
    cost: NO_COST,
    run: (ctx) => ({ data: categories.listCategories(ctx).map((c) => ({ id: c.id, name: c.name, description: c.description })), nextCursor: null }),
  },
  {
    id: "setNewsletterCategory",
    method: "PUT",
    path: "/v1/newsletters/:id/category",
    scope: "ecriture",
    tag: "Newsletters",
    summary: "Sets the newsletter's unsubscribe category.",
    description: "categoryId from listCategories, or null. Required to send once the workspace has categories.",
    returns: "The newsletter (as getNewsletter).",
    cost: NO_COST,
    params: nlParams,
    body: z.object({ categoryId: z.string().min(1).max(120).nullable().describe("Category id, or null") }),
    run: (ctx, i) => {
      categories.setNewsletterCategory(ctx, i.params.id, i.body.categoryId);
      return newsletterView(ctx, i.params.id);
    },
  },
  {
    id: "replyNewsletter",
    method: "POST",
    path: "/v1/newsletters/:id/messages",
    scope: "ecriture",
    tag: "Newsletters",
    summary: "Replies to Mailfit's AI (answers to its questions, brief corrections): it updates groups and versions.",
    returns: "The newsletter (as getNewsletter), with lastAssistantMessage.",
    cost: NO_COST,
    ai: true,
    params: nlParams,
    body: z.object({ text: z.string().min(1).max(4000).describe("Your message") }),
    run: async (ctx, i) => {
      await chat.sendMessage(ctx, i.params.id, i.body.text);
      return newsletterView(ctx, i.params.id);
    },
  },
  {
    id: "listVersions",
    method: "GET",
    path: "/v1/newsletters/:id/versions",
    scope: "lecture",
    tag: "Versions",
    summary: "Versions and their groups (rule, number of readers).",
    description: "html=1 adds the preview HTML of each version, as it will be sent (brand, unsubscribe link, product mention).",
    returns:
      "{ data: [{ cohortId, name, rule, count, skip, version: { id, author, subject, preheader, text, html?, blockingFigures, blockingLinks, ready, updatedAt } | null }] }",
    cost: NO_COST,
    params: nlParams,
    query: z.object({ html: z.enum(["0", "1"]).optional().describe("1: include the preview HTML") }),
    run: (ctx, i) => ({ data: newsletters.listVersions(ctx, i.params.id).map((x) => versionView(x, i.query.html === "1")), nextCursor: null }),
  },
  {
    id: "regenerateVersions",
    method: "POST",
    path: "/v1/newsletters/:id/regenerate",
    scope: "ecriture",
    tag: "Versions",
    summary: "Mailfit's AI rewrites the versions (all, or the cohortIds groups).",
    returns: "{ written, errors, newsletter }",
    cost: "No personalization used when writing (they count when sending).",
    ai: true,
    params: nlParams,
    body: z.object({ cohortIds: z.array(id).max(50).optional().describe("Groups to rewrite (default: all)") }),
    run: async (ctx, i) => {
      const r = await newsletters.writeVersions(ctx, i.params.id, i.body.cohortIds ?? []);
      return { ...r, newsletter: newsletterView(ctx, i.params.id) };
    },
  },
  {
    id: "retouchVersion",
    method: "POST",
    path: "/v1/newsletters/:id/versions/:cohortId/retouch",
    scope: "ecriture",
    tag: "Versions",
    summary: "Mailfit's AI fixes a version with an instruction (shorter, more casual...).",
    returns: "{ retouched, errors, version }",
    cost: NO_COST,
    ai: true,
    params: groupParams,
    body: z.object({ instruction: z.string().min(1).max(2000).describe("What to change") }),
    run: async (ctx, i) => {
      requirePermission(ctx.role, "editNewsletters");
      const r = await newsletters.retouchVersions(ctx, i.params.id, [i.params.cohortId], i.body.instruction);
      const x = newsletters.listVersions(ctx, i.params.id).find((v) => v.cohort.id === i.params.cohortId);
      return { ...r, version: x ? versionView(x, false) : null };
    },
  },
  {
    id: "validateVersion",
    method: "POST",
    path: "/v1/newsletters/:id/versions/:cohortId/validate",
    scope: "ecriture",
    tag: "Versions",
    summary: "Validates the figures and link domains that block sending a version.",
    description: "Only after the person confirmed them: they are then sent as written.",
    returns: "The version (as in listVersions).",
    cost: NO_COST,
    params: groupParams,
    body: z.object({
      figures: z.array(z.string().max(40)).max(50).optional().describe("Figures from blockingFigures"),
      domains: z.array(z.string().max(255)).max(50).optional().describe("Domains from blockingLinks"),
    }),
    run: (ctx, i) => {
      requirePermission(ctx.role, "editNewsletters");
      if (i.body.figures?.length) newsletters.validateFigures(ctx, i.params.id, i.params.cohortId, i.body.figures);
      if (i.body.domains?.length) newsletters.validateLinks(ctx, i.params.id, i.params.cohortId, i.body.domains);
      const x = newsletters.listVersions(ctx, i.params.id).find((v) => v.cohort.id === i.params.cohortId);
      if (!x) throw new ApiError(404, "notFound", API_ERR.notFound);
      return versionView(x, false);
    },
  },
  {
    id: "getBranches",
    method: "GET",
    path: "/v1/newsletters/:id/branches",
    scope: "lecture",
    tag: "Versions",
    summary: "Possible branches to split this newsletter by, and the chosen one (no AI call).",
    returns: "{ chosen, candidates: [{ id, name, reason, groups, versions, discarded, discardReason, chosen }] }",
    cost: NO_COST,
    params: nlParams,
    run: (ctx, i) => axesView(ctx, i.params.id),
  },
  {
    id: "chooseBranch",
    method: "PUT",
    path: "/v1/newsletters/:id/branch",
    scope: "ecriture",
    tag: "Versions",
    summary: "Chooses the branch (one axis, or two crossed): the groups are rebuilt by the code.",
    description: "The previous versions are removed: write them again (writeVersion) or let Mailfit's AI write them (regenerateVersions).",
    returns: "{ chosen, candidates } (as getBranches).",
    cost: NO_COST,
    params: nlParams,
    body: z.object({ axes: z.array(z.string().min(1).max(120)).min(1).max(2).describe("One axis id, or two crossed, from getBranches") }),
    run: (ctx, i) => {
      requirePermission(ctx.role, "editNewsletters");
      return chooseAxis(ctx, i.params.id, i.body.axes);
    },
  },
];
