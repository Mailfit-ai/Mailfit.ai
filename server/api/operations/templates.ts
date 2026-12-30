import { z } from "zod";
import { API, PERSONALIZATION, PERSONALIZATION_REASONS } from "../../../shared/config.js";
import { requirePermission } from "../../accounts/service.js";
import * as newsletters from "../../newsletters/service.js";
import * as chat from "../../newsletters/chat.js";
import { archiveModel, chooseModelVersion, createModel, getModel, listModels, modelResults, sendModel, updateModel } from "../models.js";
import { ApiError } from "../http.js";
import { AUTOMATION_FEATURE, NO_COST, PAGE_RETURNS, email, id, newsletterView, page, templateParams, templateSettings, traits } from "./common.js";
import type { Operation } from "./types.js";

// Public API operations: templates (varied transactional email).

export const TEMPLATE_OPERATIONS: Operation[] = [
  {
    id: "listTemplates",
    feature: AUTOMATION_FEATURE,
    method: "GET",
    path: "/v1/templates",
    scope: "lecture",
    tag: "Templates",
    summary: "Transactional email templates split by group.",
    returns: `${PAGE_RETURNS} Each template: { id, name, newsletterId, createdAt, archived, from, versions }.`,
    cost: NO_COST,
    query: z.object(page),
    // Key restricted to templates: the list only shows those.
    run: (ctx, i, meta) => listModels(ctx, i.query, meta.templateIds ?? null),
  },
  {
    id: "createTemplate",
    feature: AUTOMATION_FEATURE,
    method: "POST",
    path: "/v1/templates",
    scope: "ecriture",
    tag: "Templates",
    summary: "Creates a transactional template: groups and versions of a newsletter, frozen, then sent person by person.",
    description:
      "Give exactly one of newsletterId or brief. From a newsletter whose versions are written and validated (newsletterId), or from a brief (Mailfit's AI writes the versions; if it asks questions, the answer is 409 templateNotReady with newsletterId). Direct sending tools only (Amazon SES, Resend).",
    returns: "The template (as getTemplate).",
    cost: "One personalization per template group, once (except versions you wrote yourself).",
    ai: true,
    idempotency: "optional",
    status: 201,
    // Exactly one of the two: newsletterId or brief (oneOf in the documentation).
    body: z.union([
      z.strictObject({
        newsletterId: id.describe("Newsletter whose versions are written and validated: they are frozen"),
        name: z.string().max(API.modelNameChars).optional().describe("Template name"),
        ...templateSettings,
      }),
      z.strictObject({
        brief: z.string().min(1).max(8000).describe("A brief: Mailfit's AI writes the versions"),
        name: z.string().max(API.modelNameChars).optional().describe("Template name"),
        ...templateSettings,
      }),
    ]),
    run: async (ctx, i) => {
      let nlId = "newsletterId" in i.body ? (i.body.newsletterId as string) : undefined;
      if (!nlId) {
        requirePermission(ctx.role, "editNewsletters");
        nlId = newsletters.createNewsletter(ctx, { name: i.body.name }).id;
        await chat.sendMessage(ctx, nlId, i.body.brief);
      }
      try {
        return createModel(ctx, {
          newsletterId: nlId,
          name: i.body.name,
          kind: i.body.kind,
          variables: i.body.variables,
          allowedDomains: i.body.allowedDomains,
          categoryId: i.body.categoryId,
        });
      } catch (e) {
        if (e instanceof ApiError && e.code === "templateNotReady") {
          const v = newsletterView(ctx, nlId);
          throw new ApiError(409, "templateNotReady", e.message, {
            ...(e.details as object),
            openQuestions: v.openQuestions,
            lastAssistantMessage: v.lastAssistantMessage,
          });
        }
        throw e;
      }
    },
  },
  {
    id: "getTemplate",
    feature: AUTOMATION_FEATURE,
    template: true,
    method: "GET",
    path: "/v1/templates/:id",
    tag: "Templates",
    scope: ["lecture", "modeles"],
    summary: "One template: its versions and each group's rule, its kind and declared variables.",
    returns:
      "{ id, name, newsletterId, createdAt, updatedAt, archived, from, kind, categoryId, revision, variables, allowedDomains, personalization: { enabled, subject, blocks, fields }, unknownTags, versions: [{ cohortId, name, rule, lang, subject }] }",
    cost: NO_COST,
    params: templateParams,
    run: (ctx, i) => getModel(ctx, i.params.id),
  },
  {
    id: "archiveTemplate",
    feature: AUTOMATION_FEATURE,
    template: true,
    method: "DELETE",
    path: "/v1/templates/:id",
    scope: "ecriture",
    tag: "Templates",
    summary: "Archives a template: it can no longer be sent (its results stay).",
    returns: "The template (as getTemplate), archived: true.",
    cost: NO_COST,
    params: templateParams,
    run: (ctx, i) => archiveModel(ctx, i.params.id),
  },
  {
    id: "updateTemplate",
    feature: AUTOMATION_FEATURE,
    template: true,
    method: "PATCH",
    path: "/v1/templates/:id",
    scope: "ecriture",
    tag: "Templates",
    summary: "Changes a template's name, kind, declared variables, allowed link domains, category or personalization per person: a new revision, history kept.",
    returns: "The template (as getTemplate).",
    cost: NO_COST,
    params: templateParams,
    body: z.strictObject({
      name: z.string().max(API.modelNameChars).optional().describe("Template name"),
      ...templateSettings,
      kind: templateSettings.kind.optional(),
      personalization: z
        .strictObject({
          enabled: z.boolean().describe("Adapt the email to each person at send time when enough is known about them (off by default)"),
          subject: z.boolean().describe("The AI may adapt the subject"),
          blocks: z
            .record(z.string().max(80), z.array(z.number().int().min(0)).max(200))
            .describe("Per group version (cohortId): indexes of the text blocks the AI may adapt (paragraph, heading, callout). Everything else never moves."),
          fields: z.array(z.string().max(64)).max(PERSONALIZATION.fieldsMax).describe("Contact fields that may be sent to the AI (never the email address)"),
        })
        .optional()
        .describe("Personalization per person at send time (docs/personalization.md)"),
    }),
    run: (ctx, i) => updateModel(ctx, i.params.id, i.body),
  },
  {
    id: "chooseTemplateVersion",
    feature: AUTOMATION_FEATURE,
    template: true,
    method: "POST",
    path: "/v1/templates/:id/choose",
    scope: ["lecture", "modeles"],
    tag: "Templates",
    summary: "Which version would be sent to this person (email and/or traits), without sending anything.",
    returns: "{ cohortId, name, subject, reason }",
    cost: NO_COST,
    params: templateParams,
    body: z.object({
      email: email.optional().describe("The person's email (their known attributes are used)"),
      traits: traits.optional().describe("Traits given by the call (they win over known attributes)"),
    }),
    run: (ctx, i) => chooseModelVersion(ctx, i.params.id, i.body).choice,
  },
  {
    id: "sendTemplate",
    feature: AUTOMATION_FEATURE,
    template: true,
    method: "POST",
    path: "/v1/templates/:id/send",
    scope: ["envoi", "modeles"],
    tag: "Templates",
    summary:
      "Sends the template to one person: the version is chosen by the group rules, variables are filled; when the template opens zones to the AI and enough is known about the person, those zones are adapted to them.",
    description:
      "Sent through your direct sending tool. Never free HTML or subject: only the template's versions and its declared variables. An excluded address is refused (409 excluded): bounces, complaints and manual exclusions always; unsubscribes for marketing templates. Idempotency-Key required: the same key never sends twice. Without it changing, the same template, recipient and variables within a short delay is refused (409 duplicateSend) unless allowDuplicate is true. Caps per recipient and per workspace apply (429), and automatic sends pause when bounces or complaints run high (409 automationPaused).",
    returns: `{ id, status, to, messageId, version: { cohortId, name, subject, reason }, personalization: { personalized, reason, credits } }. reason when not personalized: ${PERSONALIZATION_REASONS.join(", ")}.`,
    cost: "One personalization when the AI adapted the email to the person; none when the group's version goes out.",
    idempotency: "required",
    modelSend: true,
    params: templateParams,
    body: z.object({
      email: email.describe("Recipient"),
      traits: traits.optional().describe("Traits used to choose the version"),
      variables: z
        .record(z.string().max(64), z.union([z.string(), z.number(), z.boolean()]))
        .optional()
        .describe("Values of the template's declared variables (an undeclared one is refused: 422 variableUnknown)"),
      allowDuplicate: z.boolean().optional().describe("Send even if the same template, recipient and variables were sent a moment ago"),
      personalize: z.boolean().optional().describe("false: send the group's version for this call, without personalization per person (default true)"),
    }),
    run: (ctx, i, meta) =>
      sendModel(ctx, i.params.id, i.body, {
        idempotencyKey: i.idempotencyKey ? `${meta.keyId}:${i.idempotencyKey}` : undefined,
        source: meta.channel ?? "api",
        keyId: meta.keyId,
        ip: meta.ip ?? null,
      }),
  },
  {
    id: "getTemplateResults",
    feature: AUTOMATION_FEATURE,
    template: true,
    method: "GET",
    path: "/v1/templates/:id/results",
    scope: "lecture",
    tag: "Templates",
    summary: "Template results: sends, opens, clicks and bounces, per version.",
    returns: "{ id, name, totals: { sent, failed, opened, clicked, bounced }, versions }",
    cost: NO_COST,
    params: templateParams,
    run: (ctx, i) => modelResults(ctx, i.params.id),
  },
];
