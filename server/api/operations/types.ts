import { z } from "zod";
import type { ApiScope, FeatureId } from "../../../shared/config.js";
import type { Ctx } from "../../context.js";
import type { RateResult } from "../http.js";

// Shape of one operation of the public API, and what each call receives.

export interface OpInput {
  params: any;
  query: any;
  body: any;
  // Idempotency-Key header of the /v1 request, or key of the MCP tool: the key passed to the provider derives from it.
  idempotencyKey?: string;
}

export interface OpMeta {
  keyId: string;
  keyName: string;
  scopes: readonly string[];
  // Templates allowed for the key (null: all); IP address of the request.
  templateIds?: readonly string[] | null;
  ip?: string | null;
  // Origin of the call (api or mcp), for the send log.
  channel?: "api" | "mcp";
  // Features of the key's organization (set by /mcp).
  features?: readonly string[];
  // Rate of the workspace after this request (set by the rate control, /v1 and /mcp).
  rate?: RateResult;
}

export interface Operation {
  id: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  // Required permission; a list: any one of them is enough.
  scope: ApiScope | readonly ApiScope[];
  // Feature (FEATURES) the organization must have; refused otherwise (featureRefusal).
  feature?: FeatureId;
  // params.id is a template: a key restricted to templates only touches those.
  template?: boolean;
  // Emits an event: a key restricted to templates only does so with the "evenements" permission given on purpose.
  events?: boolean;
  tag: string;
  summary: string;
  // Long documentation text (in addition to the summary), optional.
  description?: string;
  // What a successful response returns (documentation); function: according to what the caller sees (apiVisibility).
  returns: string | ((v: ApiVisibility) => string);
  // What the operation consumes in the personalization quota (documentation and MCP tools).
  cost: string;
  params?: z.ZodObject<any>;
  query?: z.ZodObject<any>;
  body?: z.ZodType;
  // Idempotency-Key: accepted (optional) or required (required). Absent: header ignored.
  idempotency?: "optional" | "required";
  // Calls the AI: rate of the AI routes (AI_LIMITS), per workspace.
  ai?: boolean;
  // Template send: dedicated hourly rate (API.rateLimits[plan].modelSendsPerHour), per workspace.
  modelSend?: boolean;
  status?: number;
  bodyLimit?: number;
  run(ctx: Ctx, input: OpInput, meta: OpMeta): unknown;
}

// Documentation (OpenAPI) in English: it is meant for developers, whatever their language.

// What a caller sees of reserved features, built from the tables: operations of its features (op.feature, FEATURES),
// permissions of its features (API.featureScopes), rate of template sends if a visible operation sends them.
// Without a feature (public document): no trace of a reserved feature (tests/api-features-hidden.test.ts).
export interface ApiVisibility {
  features: readonly string[];
  operations: Operation[];
  scopes: ApiScope[];
  modelSends: boolean;
}
