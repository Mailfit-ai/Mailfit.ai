import { z } from "zod";
import { API, AUTOMATION, TEMPLATE_KINDS, VARIABLE_TYPES, type ApiScope } from "../../../shared/config.js";
import type { Ctx } from "../../context.js";
import { orgPlan, quotaState } from "../../billing/quota.js";
import { ruleText } from "../../cohorts/engine.js";
import { versionCost } from "../../versions/choice.js";
import * as newsletters from "../../newsletters/service.js";
import * as chat from "../../newsletters/chat.js";
import { ClientVersionSchema } from "../client-writing.js";
import { rateFor } from "../http.js";
import type { ApiVisibility, OpMeta } from "./types.js";

// What several groups of operations share: parameter schemas, descriptions and the views returned.

export const NO_COST = "No personalization used.";
export const id = z.string().min(1).max(120);
export const email = z.string().min(3).max(254);
export const nlParams = z.object({ id: id.describe("Newsletter id (nl_…)") });
export const groupParams = z.object({ id: id.describe("Newsletter id (nl_…)"), cohortId: id.describe("Group id (cohortId), from the newsletter's groups") });
export const templateParams = z.object({ id: id.describe("Template id (mdl_…)") });
export const page = {
  cursor: z.string().max(500).optional().describe("Cursor returned as nextCursor by the previous page"),
  limit: z.coerce.number().int().min(1).max(API.pageMax).optional().describe(`Page size (default ${API.pageDefault}, at most ${API.pageMax})`),
};
export const attrValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export const traits = z.record(z.string().max(64), attrValue);
export const PAGE_RETURNS = "{ data: [...], nextCursor } (nextCursor is null on the last page).";

// Public name of a permission (read, write, send, templates). A list: "read or templates".
export function publicScope(scope: string | readonly string[]): string {
  const one = (x: string) => API.publicScopes[x as ApiScope] ?? x;
  return typeof scope === "string" ? one(scope) : scope.map(one).join(" or ");
}

export const AUTOMATION_FEATURE = "automation" as const;
const variableDef = z.strictObject({
  name: z.string().regex(AUTOMATION.variables.namePattern).describe("Variable name, as in {{name}}"),
  label: z.string().max(AUTOMATION.variables.labelChars).optional().describe("Readable name shown in the app instead of the variable name"),
  type: z.enum(VARIABLE_TYPES).describe("text, number, date (YYYY-MM-DD), amount, link (http or https, on an allowed domain)"),
  required: z.boolean().optional().describe("A send without it is refused (422 variableMissing)"),
  example: z.string().max(AUTOMATION.variables.textChars).optional().describe("Example value (previews and code samples)"),
  fallback: z.string().max(AUTOMATION.variables.textChars).optional().describe("Value used when the variable is not given"),
  currency: z
    .string()
    .regex(AUTOMATION.variables.currencyPattern)
    .optional()
    .describe(`amount only: ISO 4217 currency code (EUR, USD, GBP...); default ${AUTOMATION.variables.defaultCurrency}`),
});
export const templateSettings = {
  kind: z
    .enum(TEMPLATE_KINDS)
    .describe("transactional (no marketing unsubscribe; bounces, complaints and exclusions always apply) or marketing (every unsubscribe rule applies)"),
  variables: z
    .array(variableDef)
    .max(AUTOMATION.variables.max)
    .optional()
    .describe("Declared variables; any other {{tag}} without fallback makes the template invalid"),
  allowedDomains: z
    .array(z.string().max(253))
    .max(AUTOMATION.variables.allowedDomainsMax)
    .optional()
    .describe("Domains allowed in link variables (subdomains included)"),
  categoryId: z.string().max(120).nullable().optional().describe("Marketing templates: their own unsubscribe category"),
};

// ---------- Views ----------

function lastAssistant(ctx: Ctx, nlId: string) {
  const msgs = chat.listMessages(ctx, nlId).filter((m) => m.role === "assistant" && !m.undone);
  return msgs.length ? msgs[msgs.length - 1].text : null;
}

export function versionView(x: newsletters.VersionItem, withHtml: boolean) {
  const v = x.version;
  return {
    cohortId: x.cohort.id,
    name: x.cohort.name,
    rule: x.cohort.ruleText ?? ruleText(x.cohort),
    count: x.cohort.count,
    skip: x.cohort.skip,
    version: v
      ? {
          id: v.id,
          author: v.author,
          subject: v.content.subject,
          preheader: v.content.preheader,
          text: v.text,
          ...(withHtml ? { html: v.previewHtml } : {}),
          blockingFigures: v.blockingFigures,
          blockingLinks: v.blockingLinks,
          ready: v.blockingFigures.length === 0 && v.blockingLinks.length === 0,
          updatedAt: v.updatedAt,
        }
      : null,
  };
}

export function newsletterView(ctx: Ctx, nlId: string) {
  const n = newsletters.getNewsletter(ctx, nlId);
  const versions = newsletters.listVersions(ctx, nlId);
  return {
    id: n.id,
    name: n.name,
    status: n.status,
    brief: n.brief,
    audience: n.audience,
    excluded: n.excluded,
    openQuestions: n.questions.filter((q) => !q.answer?.trim()).map((q) => ({ id: q.id, question: q.question, why: q.why, cohortIds: q.cohortIds })),
    sender: n.sender,
    category: n.category,
    scheduledAt: n.scheduledAt,
    sentAt: n.sentAt,
    pauseReason: n.pauseReason,
    progress: n.progress,
    lastAssistantMessage: lastAssistant(ctx, nlId),
    personalizationCost: versionCost(ctx, nlId),
    versions: versions.map((x) => versionView(x, false)),
  };
}

export function quotaView(ctx: Ctx) {
  const q = quotaState(ctx.db, ctx.orgId, ctx.deps.now());
  return { plan: q.plan, limit: q.limit, used: q.used, remaining: q.remaining, periodStart: q.periodStart, periodEnd: q.periodEnd };
}

// Rate of the workspace: limit and remainder of the current minute (those of the asking request). The rate of
// template sends only appears if an operation that sends them is visible.
export function rateView(ctx: Ctx, meta: OpMeta, v: ApiVisibility) {
  const r = rateFor(orgPlan(ctx.db, ctx.orgId, ctx.deps.now()).id, ctx.runtime.apiRate);
  return {
    appliesTo: "workspace",
    requestsPerMinute: meta.rate?.limit ?? r.requestsPerMinute,
    remaining: meta.rate?.remaining ?? null,
    resetSeconds: meta.rate?.resetSeconds ?? null,
    ...(v.modelSends ? { templateSendsPerHour: r.modelSendsPerHour } : {}),
  };
}

// Body of a version written by the client's AI (same schema as the MCP tool mailfit_write_version).
export const WriteVersionBody = ClientVersionSchema;
