import type { FastifyInstance } from "fastify";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { z } from "zod";
import { API, AUTOMATION, PRODUCT, TEMPLATE_KINDS, scopeAllows, type ApiScope, type FeatureId } from "../../shared/config.js";
import { API_ERR } from "../../shared/messages.js";
import type { Services } from "../context.js";
import { OPERATIONS, assertFeature, callOperation, operation, publicScope, type OpInput } from "../api/operations.js";
import { enabledFeatures, publicFeatures } from "../accounts/features.js";
import { ClientVersionSchema } from "../api/client-writing.js";
import { modelCost } from "../api/models.js";
import { versionCost } from "../versions/choice.js";
import { countContacts } from "../api/contacts.js";
import { and, eq } from "drizzle-orm";
import { ApiError, bodyHash, errorBody, idempotencyBegin, idempotencyFinish, toApiError } from "../api/http.js";
import { T } from "../db/scope.js";
import type { ApiAuth, ApiRuntime } from "../api/plugin.js";
// Audience measurement: PostHog's MCP Analytics (nothing without POSTHOG_KEY).
import { instrumentMcpServer } from "../analytics/mcp.js";
import { captureError, currentRequest, track } from "../analytics/index.js";
import { noteMcpClient, trackMcpTool } from "../analytics/api.js";
import { editionAllows } from "../env.js";

// MCP server (Streamable HTTP, /mcp), so that the clients' AIs (Claude, ChatGPT, Cursor) can drive
// Mailfit. Authenticated by the same API key as /v1, same rights, same rate limit (per workspace). Each tool calls an
// API operation (server/api/operations.ts): no business code here.
// - Stateless: one server per request (revision 2026-07-28; "stateless" fallback for 2025 clients).
// - Every real send requires confirm: true; without it, the tool returns the cost and what would go out, and sends nothing.
// - Each description says what the tool costs in personalizations.

interface Tool {
  name: string;
  title: string;
  description: string;
  scope: ApiScope | readonly ApiScope[];
  // Feature (FEATURES) the organization must have, refused otherwise. Absent: the one of the called operation.
  feature?: FeatureId;
  readOnly: boolean;
  // Main API operation called (audience measurement).
  operation: string | null;
  input: z.ZodObject<any>;
  call(auth: ApiAuth, args: any): Promise<unknown>;
}

const op = (auth: ApiAuth, id: string, input: Partial<OpInput>) => callOperation(auth.ctx, id, input, auth.meta);
const nl = z.string().min(1).max(120).describe("Newsletter id (nl_…)");
const cohort = z.string().min(1).max(120).describe("Group id (cohortId)");
// Texts meant for the client AIs: in English (like the OpenAPI), whatever the interface language.
// They say what each tool does and what it costs, nothing more. A sentence tied to a reserved feature
// is only said to a key whose organization has it; without it, the "otherwise" sentence replaces it.
type Sentence = string | { feature: FeatureId; text: string; otherwise?: string };
const INSTRUCTIONS: Sentence[] = [
  "Mailfit keeps the audience, the groups of readers, the brand, the versions, what was sent and the results, and sends a newsletter with one version per group. Start with mailfit_account.",
  "Two ways to write a newsletter.",
  "(1) Mailfit writes: mailfit_create_newsletter with a brief, answer its questions with mailfit_reply, read it with mailfit_read_newsletter.",
  "(2) You write: mailfit_writing_context (brand, tone, sender, past newsletters, body format); to split the readers, mailfit_graph and mailfit_propose_branches with useAi: false; mailfit_create_draft (brief, chosen axes); mailfit_draft_groups; then mailfit_write_version once for each group listed in missing, in that group's language. Never write the greeting, sign-off, footer or unsubscribe link: Mailfit adds them.",
  "Then, either way: mailfit_read_version to review the rendered email; mailfit_fix_version to validate the figures and link domains the person confirmed; mailfit_send_plan; mailfit_send_test.",
  {
    feature: "automation",
    text: "Any real send (newsletter or template) needs confirm: true and expectedCount from mailfit_send_plan, only after the person explicitly agreed to it in this conversation. Each tool description states its cost in personalizations.",
    otherwise:
      "Any real send needs confirm: true and expectedCount from mailfit_send_plan, only after the person explicitly agreed to it in this conversation. Each tool description states its cost in personalizations.",
  },
];
function mcpInstructions(features: readonly string[] = []): string {
  return INSTRUCTIONS.map((x) => (typeof x === "string" ? x : features.includes(x.feature) ? x.text : (x.otherwise ?? "")))
    .filter(Boolean)
    .join(" ");
}
export const MCP_TEXT = {
  // What every key is told; a reserved feature adds its sentences for the organizations that have it.
  instructions: mcpInstructions(publicFeatures()),
  // No quota (self edition): always "none".
  cost: (n: number) =>
    !editionAllows("personalizationLimits") || n < 1
      ? "Cost: none."
      : n > 1
        ? `Cost: ${n} personalizations of the quota.`
        : "Cost: 1 personalization of the quota.",
};
const cost = MCP_TEXT.cost;

const MCP_TOOLS: Tool[] = [
  {
    name: "mailfit_account",
    title: "Account and quota",
    description: "Workspace, key scopes, remaining personalization quota and rate limit (per workspace, per minute). Call first. Cost: none.",
    scope: "lecture",
    readOnly: true,
    operation: "getMe",
    input: z.object({}),
    call: (a) => op(a, "getMe", {}),
  },
  {
    name: "mailfit_count_contacts",
    title: "Count contacts",
    description: "Number of contacts in the audience, filtered by text in the email or by status. Cost: none.",
    scope: "lecture",
    readOnly: true,
    operation: "listContacts",
    input: z.object({ q: z.string().max(200).optional(), status: z.string().max(20).optional() }),
    call: async (a, x) => countContacts(a.ctx, x),
  },
  {
    name: "mailfit_search_contacts",
    title: "Search contacts",
    description: "Contacts (email, attributes, status), sorted by email, paginated (cursor). Cost: none.",
    scope: "lecture",
    readOnly: true,
    operation: "listContacts",
    input: z.object({ q: z.string().max(200).optional(), cursor: z.string().max(500).optional(), limit: z.number().int().min(1).max(50).optional() }),
    call: (a, x) => op(a, "listContacts", { query: x }),
  },
  {
    name: "mailfit_graph",
    title: "Contact graph",
    description: "Axes of the contact graph (traits and values), crossings and insights. Cost: none.",
    scope: "lecture",
    readOnly: true,
    operation: "getGraph",
    input: z.object({}),
    call: (a) => op(a, "getGraph", {}),
  },
  {
    name: "mailfit_propose_branches",
    title: "Propose branches",
    description:
      "For a brief, ranks the graph branches (axes) by which to split the newsletter into groups, with the reason and the groups each gives. useAi: false ranks with rules only. Cost: none.",
    scope: "ecriture",
    readOnly: true,
    operation: "rankBranches",
    input: z.object({
      brief: z.string().min(1).max(8000).describe("What you want to announce"),
      useAi: z.boolean().optional().describe("false: rules only, no Mailfit AI call"),
    }),
    call: (a, x) => op(a, "rankBranches", { body: { brief: x.brief, useAi: x.useAi } }),
  },
  // ---------- You write the versions ----------
  {
    name: "mailfit_writing_context",
    title: "Writing context",
    description:
      "Everything needed to write the versions yourself: brand (tone, writing rules, greeting, sign-off, style examples), sender, memory (rules and confirmed facts), past newsletters, body format (blocks, merge tags, limits), what Mailfit adds when rendering, and the checks before sending. Cost: none.",
    scope: "lecture",
    readOnly: true,
    operation: "getWritingContext",
    input: z.object({}),
    call: (a) => op(a, "getWritingContext", {}),
  },
  {
    name: "mailfit_create_draft",
    title: "Create a draft",
    description:
      "Creates a newsletter draft that you write yourself (no Mailfit AI). Without axes: one group (everyone). With axes (ids from mailfit_propose_branches or branches in the answer; one, or two crossed), the groups are built from the graph. Returns the groups and the possible branches. Cost: none.",
    scope: "ecriture",
    readOnly: false,
    operation: "createDraft",
    input: z.object({
      brief: z.string().min(1).max(8000).describe("What the newsletter announces"),
      name: z.string().max(120).optional(),
      mainLink: z.string().max(API.clientVersion.urlChars).optional().describe("Main link (http or https)"),
      language: z.string().min(2).max(10).optional().describe("Main language of the versions (en, fr, de…)"),
      axes: z.array(z.string().min(1).max(120)).max(2).optional().describe("One axis id, or two crossed"),
    }),
    call: (a, x) => op(a, "createDraft", { body: x }),
  },
  {
    name: "mailfit_draft_groups",
    title: "Groups of a newsletter",
    description:
      "Groups of a newsletter: rule, what sets each apart, number of readers, language, and its version (author, subject, blocking figures and links). missing lists the groups that still need a version, the single version (singleVersion: same text for a random sample, no personalization) included when it is sent. Cost: none.",
    scope: "lecture",
    readOnly: true,
    operation: "listGroups",
    input: z.object({ newsletterId: nl }),
    call: (a, x) => op(a, "listGroups", { params: { id: x.newsletterId } }),
  },
  {
    name: "mailfit_write_version",
    title: "Write a version",
    description:
      "Writes or replaces one group's version with your subject, preheader and body. The body is a list of blocks (paragraph, heading, list, button, callout, divider), never HTML; inline **bold** and [label](https://…); merge tags {{prenom}} or {{field|fallback}}. Do not write the greeting, sign-off, footer or unsubscribe link: Mailfit adds them. Figures and link domains the person has not written or confirmed block sending until validated with mailfit_fix_version. Cost: none.",
    scope: "ecriture",
    readOnly: false,
    operation: "writeVersion",
    input: z.object({ newsletterId: nl, cohortId: cohort, version: ClientVersionSchema }),
    call: (a, x) => op(a, "writeVersion", { params: { id: x.newsletterId, cohortId: x.cohortId }, body: x.version }),
  },
  // ---------- Mailfit writes the versions ----------
  {
    name: "mailfit_create_newsletter",
    title: "Create a newsletter",
    description:
      "Creates a newsletter from a brief: Mailfit's AI proposes the groups and writes one version per group, or asks its questions (answer with mailfit_reply). Cost: none when writing; one personalization per group when sending.",
    scope: "ecriture",
    readOnly: false,
    operation: "createNewsletter",
    input: z.object({ brief: z.string().min(1).max(8000), name: z.string().max(120).optional() }),
    call: (a, x) => op(a, "createNewsletter", { body: x }),
  },
  {
    name: "mailfit_reply",
    title: "Reply to Mailfit's AI",
    description: "Answers Mailfit's AI questions or corrects a newsletter's brief; groups and versions are updated. Cost: none.",
    scope: "ecriture",
    readOnly: false,
    operation: "replyNewsletter",
    input: z.object({ newsletterId: nl, text: z.string().min(1).max(4000) }),
    call: (a, x) => op(a, "replyNewsletter", { params: { id: x.newsletterId }, body: { text: x.text } }),
  },
  {
    name: "mailfit_read_newsletter",
    title: "Read a newsletter",
    description: "A newsletter's status, open questions, groups and versions (subject, text, author, figures to validate). Cost: none.",
    scope: "lecture",
    readOnly: true,
    operation: "getNewsletter",
    input: z.object({ newsletterId: nl }),
    call: (a, x) => op(a, "getNewsletter", { params: { id: x.newsletterId } }),
  },
  {
    name: "mailfit_read_version",
    title: "Read a version",
    description: "A full version (subject, preheader, text, preview HTML as it will be sent, figures and links to validate). Cost: none.",
    scope: "lecture",
    readOnly: true,
    operation: "listVersions",
    input: z.object({ newsletterId: nl, cohortId: cohort }),
    call: async (a, x) => {
      const all = (await op(a, "listVersions", { params: { id: x.newsletterId }, query: { html: "1" } })) as { data: { cohortId: string }[] };
      const v = all.data.find((d) => d.cohortId === x.cohortId);
      if (!v) throw new ApiError(404, "notFound", API_ERR.notFound);
      return v;
    },
  },
  {
    name: "mailfit_fix_version",
    title: "Fix a version",
    description:
      "Validates a version's blocking figures and link domains (only those the person confirmed), or has Mailfit's AI fix it with an instruction (shorter, more casual...). Cost: none.",
    scope: "ecriture",
    readOnly: false,
    operation: "validateVersion",
    input: z.object({
      newsletterId: nl,
      cohortId: cohort,
      instruction: z.string().min(1).max(2000).optional().describe("Mailfit's AI rewrites the version with this instruction"),
      validateFigures: z.array(z.string().max(40)).max(50).optional(),
      validateDomains: z.array(z.string().max(255)).max(50).optional(),
    }),
    call: async (a, x) => {
      const params = { id: x.newsletterId, cohortId: x.cohortId };
      let out: unknown = null;
      if (x.instruction) out = await op(a, "retouchVersion", { params, body: { instruction: x.instruction } });
      if (x.validateFigures?.length || x.validateDomains?.length)
        out = await op(a, "validateVersion", { params, body: { figures: x.validateFigures, domains: x.validateDomains } });
      return out ?? op(a, "validateVersion", { params, body: {} });
    },
  },
  {
    name: "mailfit_choose_branch",
    title: "Choose the branch",
    description:
      "Chooses the graph branch (one axis, or two crossed) by which to split the newsletter; the groups are rebuilt and their versions removed. rewrite: false keeps them empty for mailfit_write_version; otherwise Mailfit's AI writes them. Cost: none.",
    scope: "ecriture",
    readOnly: false,
    operation: "chooseBranch",
    input: z.object({
      newsletterId: nl,
      axes: z.array(z.string().min(1).max(120)).min(1).max(2),
      rewrite: z.boolean().optional().describe("Mailfit's AI rewrites the versions right away (default: yes)"),
    }),
    call: async (a, x) => {
      await op(a, "chooseBranch", { params: { id: x.newsletterId }, body: { axes: x.axes } });
      if (x.rewrite === false) return op(a, "listGroups", { params: { id: x.newsletterId } });
      return op(a, "regenerateVersions", { params: { id: x.newsletterId }, body: {} });
    },
  },
  // ---------- Sending ----------
  {
    name: "mailfit_send_plan",
    title: "Send plan",
    description:
      "What would be sent: blocking checks, recipients per version, personalizations taken from the quota, sender. Read before any send. Cost: none.",
    scope: "lecture",
    readOnly: true,
    operation: "getSendPlan",
    input: z.object({ newsletterId: nl }),
    call: (a, x) => op(a, "getSendPlan", { params: { id: x.newsletterId } }),
  },
  {
    name: "mailfit_send_test",
    title: "Send a test",
    description: "Sends one version to a single test address. Cost: none.",
    scope: "envoi",
    readOnly: false,
    operation: "sendTest",
    input: z.object({ newsletterId: nl, cohortId: cohort, to: z.string().min(3).max(254) }),
    call: (a, x) => op(a, "sendTest", { params: { id: x.newsletterId }, body: { cohortId: x.cohortId, to: x.to } }),
  },
  {
    name: "mailfit_send",
    title: "Send or schedule",
    description:
      "REAL send of the newsletter to all its recipients, now or at a given time (at, workspace local time YYYY-MM-DDTHH:MM). Requires confirm: true after the person's explicit agreement; without confirm, nothing is sent and the tool returns the cost. Cost: one personalization per group that receives it, except versions written with mailfit_write_version.",
    scope: "envoi",
    readOnly: false,
    operation: "launchSend",
    input: z.object({
      newsletterId: nl,
      expectedCount: z.number().int().min(0).describe("Number of recipients read in mailfit_send_plan"),
      at: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/)
        .optional(),
      idempotencyKey: z
        .string()
        .regex(new RegExp(`^[\\x21-\\x7e]{1,${API.idempotencyKeyChars}}$`))
        .optional()
        .describe(
          "Same key = same send: a repeated call returns the first answer and sends nothing. Without it, an identical call repeated within a few minutes returns the first answer.",
        ),
      confirm: z.boolean().optional(),
    }),
    call: async (a, x) => {
      if (x.confirm !== true) {
        const c = versionCost(a.ctx, x.newsletterId);
        return {
          sent: false,
          confirmRequired: true,
          message: API_ERR.confirmRequired,
          cost: cost((c as { consume?: number }).consume ?? 0),
          personalizationCost: c,
        };
      }
      const body = { confirm: true, expectedCount: x.expectedCount };
      // Repeated call (lost response, new attempt by the AI): the first response is returned, nothing goes out again. The
      // newsletter's status (no longer a draft after the launch) refuses a second send anyway.
      const content = { newsletterId: x.newsletterId, expectedCount: x.expectedCount, at: x.at ?? null };
      return idempotentSend(a, "mailfit_send", content, x.idempotencyKey, (key) =>
        x.at
          ? op(a, "scheduleSend", { params: { id: x.newsletterId }, body: { ...body, at: x.at }, idempotencyKey: key })
          : op(a, "launchSend", { params: { id: x.newsletterId }, body, idempotencyKey: key }),
      );
    },
  },
  {
    name: "mailfit_categories",
    title: "Unsubscribe categories",
    description:
      "Unsubscribe categories of the workspace (Promotions, Product news...). When there are some, each newsletter needs one before sending. Cost: none.",
    scope: "lecture",
    readOnly: true,
    operation: "listCategories",
    input: z.object({}),
    call: (a) => op(a, "listCategories", {}),
  },
  {
    name: "mailfit_set_category",
    title: "Set a newsletter's category",
    description: "Sets the unsubscribe category of a draft newsletter (id from mailfit_categories, or null). Cost: none.",
    scope: "ecriture",
    readOnly: false,
    operation: "setNewsletterCategory",
    input: z.object({ newsletterId: nl, categoryId: z.string().min(1).max(120).nullable() }),
    call: (a, x) => op(a, "setNewsletterCategory", { params: { id: x.newsletterId }, body: { categoryId: x.categoryId } }),
  },
  {
    name: "mailfit_results",
    title: "Results",
    description: "Results of a sent newsletter, overall and per version (opens, clicks, unsubscribes...). Cost: none.",
    scope: "lecture",
    readOnly: true,
    operation: "getResults",
    input: z.object({ newsletterId: nl, refresh: z.boolean().optional() }),
    call: (a, x) => op(a, "getResults", { params: { id: x.newsletterId }, query: { refresh: x.refresh ? "1" : "0" } }),
  },
  // ---------- Templates (transactional email in several versions) ----------
  {
    name: "mailfit_create_template",
    title: "Create a transactional template",
    description:
      "Freezes a newsletter (versions written and validated) into a transactional email template split by group, then sendable person by person (paid plans). Requires confirm: true; without confirm, returns the cost. Cost: one personalization per template group, once, except versions written with mailfit_write_version.",
    scope: "ecriture",
    readOnly: false,
    operation: "createTemplate",
    input: z.object({
      newsletterId: nl,
      name: z.string().max(API.modelNameChars).optional(),
      kind: z
        .enum(TEMPLATE_KINDS)
        .describe("transactional (no marketing unsubscribe; bounces, complaints and exclusions always apply) or marketing; ask the person"),
      confirm: z.boolean().optional(),
    }),
    call: async (a, x) => {
      if (x.confirm !== true) {
        const c = modelCost(a.ctx, x.newsletterId);
        return { created: false, confirmRequired: true, cost: cost(c.consume), ...c };
      }
      return op(a, "createTemplate", { body: { newsletterId: x.newsletterId, name: x.name, kind: x.kind } });
    },
  },
  {
    name: "mailfit_send_template",
    title: "Send a template",
    description:
      "REAL send of a template to one person (paid plans): the version is chosen by the group rules (no AI), variables are filled; when the template allows it, the AI adapts it to the person. Requires confirm: true; without confirm, returns the version that would be sent. Cost: one personalization when the AI adapted the email, none otherwise.",
    scope: ["envoi", "modeles"],
    readOnly: false,
    operation: "sendTemplate",
    input: z.object({
      templateId: z.string().min(1).max(120).describe("Template id (mdl_…)"),
      email: z.string().min(3).max(254),
      traits: z.record(z.string().max(64), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
      variables: z.record(z.string().max(64), z.union([z.string(), z.number(), z.boolean()])).optional(),
      idempotencyKey: z
        .string()
        .regex(new RegExp(`^[\\x21-\\x7e]{1,${API.idempotencyKeyChars}}$`))
        .optional()
        .describe(
          "Same key = same send: a repeated call returns the first answer and sends nothing. Without it, an identical call (template, person, traits, variables) repeated within a few minutes is not sent again.",
        ),
      confirm: z.boolean().optional(),
    }),
    call: async (a, x) => {
      if (x.confirm !== true)
        return {
          sent: false,
          confirmRequired: true,
          message: API_ERR.confirmRequired,
          version: await op(a, "chooseTemplateVersion", { params: { id: x.templateId }, body: { email: x.email, traits: x.traits } }),
        };
      const body = { email: x.email, traits: x.traits, variables: x.variables };
      // Content of the call, keys sorted: the same call written in another order gives the same key.
      const sorted = (r?: Record<string, unknown>) => (r ? Object.fromEntries(Object.entries(r).sort(([p], [q]) => (p < q ? -1 : 1))) : null);
      const content = { templateId: x.templateId, email: String(x.email).trim().toLowerCase(), traits: sorted(x.traits), variables: sorted(x.variables) };
      return idempotentSend(a, "mailfit_send_template", content, x.idempotencyKey, (key) =>
        op(a, "sendTemplate", { params: { id: x.templateId }, body, idempotencyKey: key }),
      );
    },
  },
  {
    name: "mailfit_track_event",
    title: "Record an event",
    description:
      'Records an event for a person (sign-up, purchase, action in a product): it can start a workflow, which may send emails (paid plans). An unknown person is added to the contacts without being subscribed (subscribe: true only with their agreement). Give dedupKey (your id of the event) so a repeated call records it once. Names starting with "webhook." are reserved for the incoming addresses of workflows. Cost: none.',
    scope: ["ecriture", "evenements"],
    readOnly: false,
    operation: "trackEvent",
    input: z.object({
      name: z.string().min(1).max(AUTOMATION.events.nameChars),
      email: z.string().min(3).max(254),
      properties: z.record(z.string().max(64), z.unknown()).optional(),
      traits: z.record(z.string().max(64), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
      dedupKey: z.string().min(1).max(AUTOMATION.events.dedupChars).optional(),
      occurredAt: z.string().max(40).optional(),
      subscribe: z.boolean().optional().describe("true only if the person agreed to receive marketing emails (ask); never resubscribes an unsubscribed person"),
    }),
    call: (a, x) => op(a, "trackEvent", { body: x }),
  },
];

// Send by an MCP tool, protected against a repeated call (the client's AI makes the call again after a slow response or
// an error): same table and same rules as the Idempotency-Key header of /v1. Key given by the AI, otherwise derived
// from the content of the call and valid for API.mcpSendDedupSeconds. An uncertain outcome (the email may have gone out) is kept
// idempotencyTtlHours: the same call made again returns "uncertain", never a second email.
async function idempotentSend(
  a: ApiAuth,
  tool: string,
  args: Record<string, unknown>,
  explicit: string | undefined,
  run: (providerKey: string) => Promise<unknown>,
) {
  const ctx = a.ctx;
  const hash = bodyHash("MCP", tool, args);
  const idemKey = explicit ? `mcp:${explicit}` : `mcp-auto:${hash}`;
  const now = ctx.deps.now();
  if (!explicit) {
    const where = and(eq(T.apiIdempotency.keyId, a.key.id), eq(T.apiIdempotency.idemKey, idemKey))!;
    const old = ctx.scope.one(T.apiIdempotency, where);
    const uncertain = !!old?.response && (JSON.parse(old.response) as { error?: { code?: string } } | null)?.error?.code === "sendUncertain";
    if (old && old.status !== null && !uncertain && Date.parse(old.createdAt) < now.getTime() - API.mcpSendDedupSeconds * 1000)
      ctx.scope.delete(T.apiIdempotency, where);
  }
  const start = idempotencyBegin(ctx, a.key.id, idemKey, "MCP", tool, hash);
  if (start.kind === "replay") {
    const err = (start.body as { error?: { code: string; message: string; details?: unknown } } | null)?.error;
    if (start.status >= 400 && err) throw new ApiError(start.status, err.code, err.message, err.details);
    return { ...(start.body as object), replayed: true };
  }
  // Key passed to the provider: stable for a key given by the AI; specific to this window otherwise (a send wanted
  // after the window is not discarded by the provider).
  const providerKey = explicit ? idemKey : `${idemKey}:${now.toISOString()}`;
  let body: unknown;
  try {
    body = await run(providerKey);
  } catch (err) {
    const e = toApiError(err);
    if (e) idempotencyFinish(ctx, a.key.id, idemKey, e.status, errorBody(e.code, e.message, e.details), e.code === "sendUncertain");
    else idempotencyFinish(ctx, a.key.id, idemKey, 500, null);
    throw err;
  }
  idempotencyFinish(ctx, a.key.id, idemKey, 200, body ?? { ok: true });
  return body;
}

function toolResult(value: unknown) {
  const structured = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : { result: value };
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], structuredContent: structured };
}

function toolError(err: unknown) {
  const e = toApiError(err);
  const body = e
    ? { error: { code: e.code, message: e.message, ...(e.details !== undefined ? { details: e.details } : {}) } }
    : { error: { code: "internal", message: API_ERR.internal } };
  if (!e) {
    console.error("Outil MCP :", (err as Error)?.message);
    captureError(err, { source: "mcp_tool" });
  }
  return { content: [{ type: "text" as const, text: JSON.stringify(body) }], isError: true };
}

function toolFeature(t: Pick<Tool, "feature" | "operation">): FeatureId | undefined {
  return t.feature ?? (t.operation ? OPERATIONS.find((o) => o.id === t.operation)?.feature : undefined);
}

function buildMcpServer(auth: ApiAuth, rt: ApiRuntime, headers?: Headers) {
  const seen = [...publicFeatures(), ...(auth.meta.features ?? [])];
  const server = new McpServer({ name: PRODUCT.slug, title: PRODUCT.name, version: API.version }, { instructions: mcpInstructions(seen) });
  // Before the tools are registered: each call, list and initialization is measured.
  instrumentMcpServer(
    server,
    {
      keyId: auth.key.id,
      scopes: auth.meta.scopes.map(publicScope),
      userId: auth.ctx.userId,
      orgId: auth.ctx.orgId,
      workspaceId: auth.ctx.workspace.id,
      plan: currentRequest()?.plan ?? null,
    },
    headers,
  );
  for (const t of MCP_TOOLS) {
    // A key only sees the tools of its rights; those of a reserved feature, only if its organization has it.
    if (!scopeAllows(auth.meta.scopes, t.scope)) continue;
    const feature = toolFeature(t);
    if (feature && !seen.includes(feature)) continue;
    server.registerTool(
      t.name,
      {
        title: t.title,
        description: t.description,
        inputSchema: t.input,
        annotations: { readOnlyHint: t.readOnly, destructiveHint: !t.readOnly, openWorldHint: scopeAllows([].concat(t.scope as never), "envoi") },
      },
      async (args: any) => {
        const started = Date.now();
        const done = (status: number, code: string | null) =>
          trackMcpTool(auth, { tool: t.name, operation: t.operation, scope: publicScope(t.scope), status, code, ms: Date.now() - started });
        try {
          assertFeature(feature, auth.meta);
          rt.requireScope(auth, t.scope);
          const value = await t.call(auth, args);
          // Send requested without confirm: true: nothing went out, the refusal is counted.
          if ((value as { confirmRequired?: unknown } | null)?.confirmRequired === true)
            track(
              "mcp_confirmation_required",
              { tool: t.name },
              { userId: auth.ctx.userId, orgId: auth.ctx.orgId, workspaceId: auth.ctx.workspace.id, channel: "mcp" },
            );
          done(200, null);
          return toolResult(value);
        } catch (err) {
          const e = toApiError(err);
          done(e?.status ?? 500, e?.code ?? "internal");
          return toolError(err);
        }
      },
    );
  }
  return server;
}

// Rate limits of a tool: those of the operation it calls (AI, template sends), depending on its arguments: a tool that
// can do without Mailfit's AI (rules only, validation, branch without rewriting) does not count toward the AI
// rate limit when it does without it.
type ToolLimit = { ai?: boolean; modelSend?: boolean };
const TOOL_LIMITS: Record<string, (args: any) => ToolLimit> = {
  mailfit_propose_branches: (x) => ({ ai: !!operation("rankBranches").ai && x?.useAi !== false }),
  mailfit_create_newsletter: () => ({ ai: true }),
  mailfit_reply: () => ({ ai: true }),
  mailfit_fix_version: (x) => ({ ai: !!x?.instruction }),
  mailfit_choose_branch: (x) => ({ ai: x?.rewrite !== false }),
  mailfit_create_template: () => ({ ai: false }),
  mailfit_send_template: () => ({ modelSend: true }),
};

// JSON-RPC messages of a body: a single message or a batch (array). Unreadable JSON: none (the MCP server
// itself answers with a parse error, without running anything).
type RpcMessage = { method?: unknown; params?: { name?: unknown; arguments?: unknown; clientInfo?: unknown } };
function rpcMessages(body: string): RpcMessage[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list.filter((m): m is RpcMessage => !!m && typeof m === "object");
}

export function registerMcp(app: FastifyInstance, s: Services, rt: ApiRuntime) {
  const allowedOrigins = new Set(s.runtime.allowedOrigins);
  // A single handler; the context of the key, already authenticated, arrives through authInfo.extra.
  // JSON responses (no stream): no tool emits a notification during a call.
  const handler = createMcpHandler(
    ({ authInfo }) => {
      const auth = authInfo?.extra?.auth as ApiAuth | undefined;
      if (!auth) throw new Error("MCP sans clé");
      return buildMcpServer(auth, rt, authInfo?.extra?.headers as Headers | undefined);
    },
    { legacy: "stateless", responseMode: "json", maxRequestBodySize: API.bodyBytes, logger: { warn: () => undefined } as never },
  );
  app.addHook("onClose", async () => handler.close());
  app.register(async (m) => {
    m.removeAllContentTypeParsers();
    m.addContentTypeParser("*", { parseAs: "string", bodyLimit: API.bodyBytes }, (_req, body, done) => done(null, body));
    m.route({
      method: ["GET", "POST", "DELETE"],
      url: API.mcpPath,
      handler: async (req, reply) => {
        const rpcError = (status: number, code: number, message: string) =>
          reply
            .status(status)
            .header("content-type", "application/json")
            .send(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code, message } }));
        // MCP specification: an Origin that is present and unknown is refused (403), against DNS rebinding.
        const origin = req.headers.origin;
        if (origin && !allowedOrigins.has(origin)) return rpcError(403, -32000, API_ERR.mcpOrigin);
        let auth: ApiAuth;
        try {
          auth = rt.authenticate(req.headers.authorization, req.ip);
          auth.meta.channel = "mcp";
          auth.meta.features = await enabledFeatures(s, auth.ctx.orgId);
          const r = rt.limit(auth);
          reply.header("ratelimit-limit", String(r.limit)).header("ratelimit-remaining", String(r.remaining)).header("ratelimit-reset", String(r.resetSeconds));
          if (!r.ok) throw new ApiError(429, "rateLimited", API_ERR.rateLimited.replace("{seconds}", String(r.resetSeconds)), { retryAfter: r.resetSeconds });
          const body = typeof req.body === "string" ? req.body : "";
          // The call's own rate limits for a tool call (AI, template sends): the JSON is parsed first (a method written
          // "tools\/call" is the same once parsed), then each message counts, including those of a batch.
          if (req.method === "POST")
            for (const msg of rpcMessages(body)) {
              // Announced client (name, version): kept for the next calls (audience measurement).
              if (msg.method === "initialize") noteMcpClient(auth.key.id, msg.params?.clientInfo);
              const lim = msg.method === "tools/call" ? TOOL_LIMITS[String(msg.params?.name)]?.(msg.params?.arguments) : undefined;
              if (lim) rt.limitOperation(auth, lim);
            }
        } catch (err) {
          const e = toApiError(err) ?? new ApiError(500, "internal", API_ERR.internal);
          // Refusal before the MCP server (key, rate limit, cap of a tool): counted, without the key.
          track("mcp_refused", { reason: e.code, status: e.status }, { channel: "mcp" });
          if (e.status === 401) reply.header("www-authenticate", 'Bearer realm="mailfit"');
          // Rate-limit refusal: Retry-After, like /v1.
          const retry = (e.details as { retryAfter?: number } | undefined)?.retryAfter;
          if (e.status === 429 && retry) reply.header("retry-after", String(retry));
          return rpcError(e.status, -32001, e.message);
        }
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (v === undefined || k === "cookie") continue;
          headers.set(k, Array.isArray(v) ? v.join(", ") : String(v));
        }
        const url = new URL(req.url, s.runtime.publicUrl);
        const request = new Request(url, {
          method: req.method,
          headers,
          ...(req.method === "POST" ? { body: typeof req.body === "string" ? req.body : "" } : {}),
        });
        const res = await handler.fetch(request, { authInfo: { token: "", clientId: auth.key.id, scopes: [...auth.meta.scopes], extra: { auth, headers } } });
        reply.status(res.status);
        res.headers.forEach((value, key) => {
          if (key.toLowerCase() !== "content-length") reply.header(key, value);
        });
        const text = await res.text();
        return reply.send(text);
      },
    });
  });
}
