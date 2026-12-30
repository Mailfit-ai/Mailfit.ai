import { trackOperation } from "../analytics/http.js";
import { API_ERR, AUTOMATION_ERR } from "../../shared/messages.js";
import type { Ctx } from "../context.js";
import { ApiError } from "./http.js";
import { CONTACT_OPERATIONS } from "./operations/contacts.js";
import { GRAPH_OPERATIONS } from "./operations/graph.js";
import { WRITING_OPERATIONS } from "./operations/writing.js";
import { NEWSLETTER_OPERATIONS } from "./operations/newsletters.js";
import { SEND_OPERATIONS } from "./operations/send.js";
import { TEMPLATE_OPERATIONS } from "./operations/templates.js";
import { EVENT_OPERATIONS } from "./operations/events.js";
import { UNSUBSCRIBE_OPERATIONS } from "./operations/unsubscribes.js";
import { WEBHOOK_OPERATIONS } from "./operations/webhooks.js";
import type { ApiVisibility, OpInput, OpMeta, Operation } from "./operations/types.js";
import { NO_COST, publicScope, quotaView, rateView } from "./operations/common.js";
import { API, API_SCOPES, type ApiScope, type FeatureId } from "../../shared/config.js";
import { enabledFeatures, featureRefusal } from "../accounts/features.js";

// SINGLE TABLE of the public API operations: the /v1 routes, the OpenAPI documentation (source of the
// public documentation) and the MCP tools are built from it. Each operation calls the interface's services
// (no business code here): same permissions (role of the person who created the key), same quota, same
// pre-send checks.
//
// Conventions (22/12): EVERYTHING in English for developers. Paths in English, plural resources
// (/v1/me, /v1/contacts, /v1/graph, /v1/newsletters, /v1/templates, /v1/unsubscribes, /v1/webhooks), actions as
// verbs (/send, /schedule, /cancel, /regenerate); fields in English camelCase; stable error codes in English
// camelCase; public permissions read, write, send (API.publicScopes). Texts (summary, description, returns) in
// English, complete: they form the documentation.

export type { OpInput, OpMeta, Operation } from "./operations/types.js";
export { publicScope } from "./operations/common.js";
export type { ApiVisibility } from "./operations/types.js";

// The account of the key (needs apiVisibility, defined below from OPERATIONS).
const ACCOUNT_OPERATIONS: Operation[] = [
  {
    id: "getMe",
    method: "GET",
    path: `${API.basePath}${API.mePath}`,
    scope: "lecture",
    tag: "Account",
    summary: "Workspace, key scopes, personalization quota and rate limit.",
    description:
      "Call it first. The rate limit applies to the workspace (all its keys, the API and the MCP server together): rateLimit gives the limit per minute and what remains in the current minute, like the RateLimit-Limit, RateLimit-Remaining and RateLimit-Reset headers of every response.",
    returns: (v) =>
      `{ workspace, role, key: { id, name, scopes }, quota: { plan, limit, used, remaining, periodStart, periodEnd }, rateLimit: { appliesTo, requestsPerMinute, remaining, resetSeconds${v.modelSends ? ", templateSendsPerHour" : ""} } }`,
    cost: NO_COST,
    run: async (ctx, _i, meta) => {
      // /mcp sets the organization's features; /v1 only sets them for reserved routes.
      const v = apiVisibility(meta.features ?? (await enabledFeatures(ctx, ctx.orgId)));
      return {
        workspace: { id: ctx.workspace.id, name: ctx.workspace.name },
        role: ctx.role,
        // Permission of a feature turned off since the key was created: no effect, so it is not shown.
        key: { id: meta.keyId, name: meta.keyName, scopes: meta.scopes.filter((sc) => v.scopes.includes(sc as ApiScope)).map(publicScope) },
        quota: quotaView(ctx),
        rateLimit: rateView(ctx, meta, v),
      };
    },
  },
];

// One group of operations per file under operations/, in this order (the order of the documentation and of the MCP tools).
export const OPERATIONS: Operation[] = [
  ...ACCOUNT_OPERATIONS,
  ...CONTACT_OPERATIONS,
  ...GRAPH_OPERATIONS,
  ...WRITING_OPERATIONS,
  ...NEWSLETTER_OPERATIONS,
  ...SEND_OPERATIONS,
  ...TEMPLATE_OPERATIONS,
  ...EVENT_OPERATIONS,
  ...UNSUBSCRIBE_OPERATIONS,
  ...WEBHOOK_OPERATIONS,
];

export function apiVisibility(features: readonly string[] = []): ApiVisibility {
  const operations = OPERATIONS.filter((op) => !op.feature || features.includes(op.feature));
  const scopes = API_SCOPES.filter((sc) => {
    const f = API.featureScopes[sc];
    return !f || features.includes(f);
  });
  return { features, operations, scopes, modelSends: operations.some((op) => op.modelSend) };
}

export function operation(id: string): Operation {
  const op = OPERATIONS.find((o) => o.id === id);
  if (!op) throw new Error(`Opération inconnue : ${id}`);
  return op;
}

// Call of an operation outside HTTP (MCP tools): same validations as the route.
// Key restricted to templates: an operation on another template is refused (/v1 and MCP).
// Restrictions of a key limited to some templates: it only touches its templates, and only emits events (which
// can start workflows sending other templates) if the "evenements" permission was given to it on purpose.
export function checkTemplateAllowed(op: Pick<Operation, "template" | "events">, input: Pick<OpInput, "params">, meta: Pick<OpMeta, "templateIds" | "scopes">) {
  if (!meta.templateIds) return;
  if (op.events && !meta.scopes.includes("evenements"))
    throw new ApiError(403, "scopeMissing", API_ERR.scopeMissing.replace("{scope}", publicScope("evenements")), { scope: publicScope("evenements") });
  if (op.template && !meta.templateIds.includes(String(input.params?.id ?? "")))
    throw new ApiError(403, "templateNotAllowed", AUTOMATION_ERR.templateNotAllowed);
}

export function assertFeature(feature: FeatureId | undefined, meta: Pick<OpMeta, "features">) {
  if (!feature || meta.features?.includes(feature)) return;
  const r = featureRefusal(feature);
  throw new ApiError(r.status, r.code, r.message);
}

export async function callOperation(ctx: Ctx, opId: string, input: Partial<OpInput>, meta: OpMeta) {
  const op = operation(opId);
  const parsed: OpInput = {
    params: op.params ? op.params.parse(input.params ?? {}) : {},
    query: op.query ? op.query.parse(input.query ?? {}) : {},
    body: op.body ? op.body.parse(input.body ?? {}) : {},
    // Idempotency key of an MCP tool (derived from the call or given by the AI): like the /v1 header.
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
  };
  // Tool of a feature the organization does not have: refused like its route.
  assertFeature(op.feature, meta);
  checkTemplateAllowed(op, parsed, meta);
  const result = await op.run(ctx, parsed, meta);
  // Audience analytics: an operation made through an MCP tool is a product action ("mcp" channel).
  trackOperation(opId, parsed, result);
  return result;
}
