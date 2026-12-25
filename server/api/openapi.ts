import { z } from "zod";
import { API, PRODUCT } from "../../shared/config.js";
import { apiVisibility, publicScope, type ApiVisibility, type Operation } from "./operations.js";
import { responseFor } from "./responses.js";

// OpenAPI 3.1 documentation (in English, for developers) built from the operations table (single source: the route schemas).
// Served at /v1/openapi.json, without authentication (no account data).

const toJson = (schema: z.ZodType, io: "input" | "output" = "input") => z.toJSONSchema(schema, { io, unrepresentable: "any" }) as Record<string, unknown>;

const errorSchema = {
  type: "object",
  required: ["error"],
  properties: {
    error: {
      type: "object",
      required: ["code", "message"],
      properties: { code: { type: "string" }, message: { type: "string" }, details: {} },
    },
  },
};

// General documentation texts (source of docs.mailfit.ai), in English. No rate figure: it is read from
// GET /v1/me and from the RateLimit-* headers of each response.
const DOC = {
  description: (v: ApiVisibility) => {
    const automatic = v.operations.some((op) => op.modelSend)
      ? "; a transactional or workflow email, one per group version when it is created, then one each time the AI adapts it to a person"
      : "";
    return [
      `REST API of ${PRODUCT.name}. Every request carries an API key: \`Authorization: Bearer ${API.keyPrefix}…\`, created in Settings > API and MCP, with its scopes (${v.scopes.map(publicScope).join(", ")}).`,
      "",
      `The same key also works with the MCP server at \`${API.mcpPath}\` (Streamable HTTP), for AI assistants.`,
      "",
      "**Rate limit.** Requests are counted per workspace and per minute, all keys of the workspace and the MCP server together. Every response carries RateLimit-Limit, RateLimit-Remaining and RateLimit-Reset (seconds); GET /v1/me gives the same values. Over the limit: 429 with Retry-After.",
      "",
      "**Errors.** Always `{ error: { code, message, details? } }`; code is stable, message is for people.",
      "",
      "**Idempotency.** Operations that accept an Idempotency-Key header replay the first answer for the same key and body.",
      "",
      "**Pagination.** Lists return `{ data, nextCursor }`: pass nextCursor as cursor to read the next page.",
      "",
      `**Personalization quota.** A newsletter version for a group counts as one personalization when it is sent${automatic}. Versions your own AI writes do not count. Responses carry Mailfit-Personalizations-Limit and Mailfit-Personalizations-Remaining.`,
    ].join("\n");
  },
  tags: [
    { name: "Account", description: "Key, workspace, quota and rate limit." },
    { name: "Contacts", description: "The audience: contacts, attributes, exclusions." },
    { name: "Graph", description: "Traits of the audience and the branches by which to split a newsletter into groups." },
    { name: "Writing", description: "Write the versions yourself: writing context, draft without AI, groups, one version per group." },
    { name: "Newsletters", description: "Newsletters written by Mailfit's AI from a brief." },
    { name: "Versions", description: "Versions of a newsletter: read, fix, validate, choose the branch." },
    { name: "Sending", description: "Send plan, test, send, schedule, cancel." },
    { name: "Results", description: "Results of a sent newsletter." },
    { name: "Templates", description: "Transactional email templates split by group, sent person by person (paid plans)." },
    { name: "Events", description: "Events of your product or of your customers: they start workflows (paid plans)." },
    { name: "Unsubscribes", description: "Unsubscribes and complaints." },
    { name: "Webhooks", description: "Signed events sent to your server." },
  ],
};

const rateHeaders = {
  "RateLimit-Limit": { description: "Requests allowed per minute for the workspace", schema: { type: "integer" } },
  "RateLimit-Remaining": { description: "Requests left in the current minute", schema: { type: "integer" } },
  "RateLimit-Reset": { description: "Seconds until the current minute ends", schema: { type: "integer" } },
};

const errorResponse = (description: string, headers?: Record<string, unknown>) => ({
  description,
  ...(headers ? { headers } : {}),
  content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
});

// Common errors: the code of a dedicated rate limit (template sends) is only listed by the operations subject to it.
const errorsOf = (op: Operation): Record<string, unknown> => ({
  "400": errorResponse("Invalid input (invalidInput, with details per field)"),
  "401": errorResponse("Missing or invalid API key (missingKey, invalidKey, keyOwnerGone)"),
  "403": errorResponse(
    `The key lacks the required scope (scopeMissing), ${op.feature ? "the plan does not include this operation (planRequired), " : ""}or the key's owner lacks the right`,
  ),
  "429": errorResponse(`Rate limit reached (${["rateLimited", ...(op.modelSend ? ["templateSendRate"] : [])].join(", ")})`, {
    "Retry-After": { description: "Seconds to wait", schema: { type: "integer" } },
    ...rateHeaders,
  }),
});

function parametersOf(op: Operation) {
  const out: Record<string, unknown>[] = [];
  for (const [where, schema] of [
    ["path", op.params],
    ["query", op.query],
  ] as const) {
    if (!schema) continue;
    const json = toJson(schema) as { properties?: Record<string, { description?: string }>; required?: string[] };
    for (const [name, s] of Object.entries(json.properties ?? {})) {
      const { description, ...rest } = s ?? {};
      out.push({ name, in: where, required: where === "path" || (json.required ?? []).includes(name), description: description ?? name, schema: rest });
    }
  }
  if (op.idempotency)
    out.push({
      name: "Idempotency-Key",
      in: "header",
      required: op.idempotency === "required",
      description: "Same key and same body: the first answer is replayed and nothing is done twice.",
      schema: { type: "string", maxLength: API.idempotencyKeyChars },
    });
  return out;
}

// features: those the document describes (publicFeatures, plus the reserved ones of the reading organization in
// Settings > API and MCP). A reserved feature left out appears nowhere: neither its operations, nor its permissions, nor
// its fields (apiVisibility).
export function openApiDocument(serverUrl: string, features: readonly string[] = []) {
  const paths: Record<string, Record<string, unknown>> = {};
  const v = apiVisibility(features);
  const ops = v.operations;
  for (const op of ops) {
    const path = op.path.replace(/:(\w+)/g, "{$1}");
    paths[path] ??= {};
    const ok = String(op.status ?? 200);
    // Permissions of an absent reserved feature: never named, not even in a list.
    const scope = publicScope(typeof op.scope === "string" ? op.scope : op.scope.filter((sc) => v.scopes.includes(sc)));
    const notFound = op.params ? { "404": errorResponse("Not found (notFound)") } : {};
    const conflict = op.method === "GET" ? {} : { "409": errorResponse("Not possible in the current state (stable code in error.code)") };
    const returns = typeof op.returns === "function" ? op.returns(v) : op.returns;
    const schema = responseFor(op.id, v);
    paths[path][op.method.toLowerCase()] = {
      operationId: op.id,
      tags: [op.tag],
      summary: op.summary,
      description: [op.description ?? op.summary, `**Returns:** ${returns}`, `**Required scope:** ${scope}.`, `**Cost:** ${op.cost}`].join("\n\n"),
      "x-mailfit-scope": scope,
      "x-mailfit-cost": op.cost,
      parameters: parametersOf(op),
      ...(op.body ? { requestBody: { required: true, content: { "application/json": { schema: toJson(op.body) } } } } : {}),
      responses: {
        [ok]: {
          description: returns,
          headers: rateHeaders,
          content: { "application/json": { schema: schema ? toJson(schema, "output") : { type: "object" } } },
        },
        ...errorsOf(op),
        ...notFound,
        ...conflict,
        default: errorResponse("Error"),
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: { title: `${PRODUCT.name} API`, version: API.version, description: DOC.description(v) },
    servers: [{ url: serverUrl }],
    security: [{ bearer: [] }],
    tags: DOC.tags.filter((t) => ops.some((op) => op.tag === t.name)),
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer", description: `API key (${API.keyPrefix}…), created in Settings > API and MCP.` } },
      schemas: { Error: errorSchema },
    },
    paths,
  };
}
