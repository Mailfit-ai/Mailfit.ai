import type { Role } from "./accounts.js";
import type { FeatureId } from "./features.js";

// Public API and MCP.

// Public API (/v1) and MCP server (/mcp): same services as the interface, same rights, same quota.
// CONCEPTION.md, section "API et MCP". All the values below are decisions to be confirmed by the
// founder (rates, retention, number of keys): changing them here is enough, nothing is copied elsewhere.
// "modeles": sending templates ONLY (a key placed in a SaaS's code does not read contacts and does not send
// newsletters). "evenements": emitting events (which start workflows), a separate right; a key
// restricted to certain templates emits events only with it. Reserved for the "automation" feature (FEATURES).
export const API_SCOPES = ["lecture", "ecriture", "envoi", "modeles", "evenements"] as const;

export type ApiScope = (typeof API_SCOPES)[number];

export const API = {
  basePath: "/v1",
  mcpPath: "/mcp",
  // First call shown in Settings > API and MCP (after basePath): GET /v1/me.
  mePath: "/me",
  openapiPath: "/v1/openapi.json",
  version: "1.0.0",
  // Key: readable prefix, then random bytes in base64url. Only the SHA-256 fingerprint is kept.
  keyPrefix: "mf_live_",
  keyRandomBytes: 24,
  // Key characters shown after creation (prefix included), to recognize it in the list.
  keyVisibleChars: 14,
  keyNameChars: 60,
  maxKeysPerWorkspace: 20,
  // Last use: written at most once per interval (not one write per request).
  lastUsedEveryMs: 60_000,
  // Roles that create and revoke keys (Settings > API and MCP).
  manageRoles: ["owner", "admin"] as readonly Role[],
  // Open to all plans, free included (decision to be confirmed). Rate per WORKSPACE (all its
  // keys, /v1 and /mcp combined) and per minute: 50 for all plans (December 22, the server is a small
  // machine). Template sends (personalized transactional email) per workspace per hour. Key = plan id.
  rateLimits: {
    free: { requestsPerMinute: 50, modelSendsPerHour: 100 },
    v20: { requestsPerMinute: 50, modelSendsPerHour: 1_000 },
    v50: { requestsPerMinute: 50, modelSendsPerHour: 2_500 },
    v100: { requestsPerMinute: 50, modelSendsPerHour: 5_000 },
    v400: { requestsPerMinute: 50, modelSendsPerHour: 20_000 },
    v800: { requestsPerMinute: 50, modelSendsPerHour: 40_000 },
    v2000: { requestsPerMinute: 50, modelSendsPerHour: 100_000 },
    // Self edition (no plans, your own machine): wider, and API_REQUESTS_PER_MINUTE and API_TEMPLATE_SENDS_PER_HOUR
    // change them (.env.example).
    unlimited: { requestsPerMinute: 600, modelSendsPerHour: 10_000 },
  } as Record<string, { requestsPerMinute: number; modelSendsPerHour: number }>,
  // Public names of the rights (API, OpenAPI, MCP). The internal names (database, interface) stay those of API_SCOPES.
  publicScopes: { lecture: "read", ecriture: "write", envoi: "send", modeles: "templates", evenements: "events" } as Record<ApiScope, string>,
  // Rights reserved for a feature (FEATURES): absent from the interface and refused without it.
  featureScopes: { modeles: "automation", evenements: "automation" } as Partial<Record<ApiScope, FeatureId>>,
  // Key restrictions reserved for a feature (the screen offers them only with it): ignored without it.
  // A key already restricted stays so if the feature closes (the restriction protects, it is not lifted).
  featureKeyRestrictions: { allowedIps: "automation", templateIds: "automation" } as Record<"allowedIps" | "templateIds", FeatureId>,
  // Optional restrictions of a key: IP addresses (or CIDR ranges) and allowed templates.
  keyAllowedIpsMax: 20,
  keyTemplatesMax: 50,
  // Internal codes renamed in the public API's responses (errors and send plan checks).
  publicCodes: { freeQuotaShared: "sharedQuotaExceeded" } as Record<string, string>,
  // Versions written by the client's AI (assistant connected through MCP or an API call): bounds of each version.
  // They do not use the personalization quota; the request size, however, stays bounded.
  clientVersion: {
    subjectChars: 200,
    preheaderChars: 300,
    formulaChars: 300,
    blocksMax: 60,
    blockChars: 4_000,
    itemsPerList: 30,
    urlChars: 2_000,
    // Total text of a version (all blocks): refused beyond this.
    bodyChars: 40_000,
  },
  // Writing context given to the client's AI: past sent newsletters shown as examples, bounded.
  writingContext: {
    exampleNewsletters: 3,
    examplesPerNewsletter: 2,
    exampleChars: 1_500,
    // Contact fields offered as personal tags (excluding personal data).
    mergeFields: 30,
  },
  // Routes that call the AI: same rate as the interface (AI_LIMITS), per key.
  // Idempotency-Key: response kept and replayed during this delay.
  idempotencyTtlHours: 24,
  idempotencyKeyChars: 200,
  // MCP: a template send without an idempotency key gets one, drawn from the call's content (template,
  // recipient, traits, variables). The same call made again within this delay returns the first response and
  // does not send the email again. An uncertain outcome stays kept for idempotencyTtlHours.
  mcpSendDedupSeconds: 600,
  // Cursor pagination.
  pageDefault: 50,
  pageMax: 200,
  // Contacts created or updated in one request, and attributes per contact.
  contactsPerRequest: 1_000,
  attributesPerContact: 100,
  attributeValueChars: 1_000,
  // Request body: bounded (contact import included).
  bodyBytes: 2 * 1024 * 1024,
  // Personalized transactional email: writing the template uses one personalization per group (like a newsletter
  // send); sending it afterwards uses nothing (decision to be confirmed).
  modelWriteConsumesVersions: true,
  modelSendConsumesVersions: false,
  modelNameChars: 120,
  variablesPerSend: 50,
  // Label of the source of contacts received through the API (graph, groups, origin of an attribute).
  contactsSourceLabel: "API",
  // Outgoing webhooks.
  webhooks: {
    events: ["version.ready", "send.finished", "contact.unsubscribed", "contact.bounced"] as const,
    // Event sent only by the test button (testWebhook): never subscribable.
    testEvent: "webhook.test",
    maxPerWorkspace: 10,
    urlChars: 500,
    timeoutMs: 5_000,
    // New attempt after these delays (seconds), then give up.
    retryDelaysSeconds: [60, 300, 1_800, 7_200, 43_200],
    // Headers: HMAC-SHA256 signature of "timestamp.body" (t=...,v1=...).
    signatureHeader: "Mailfit-Signature",
    eventHeader: "Mailfit-Event",
    deliveryHeader: "Mailfit-Delivery",
    secretPrefix: "whsec_",
    // Deliveries shown per webhook (the most recent).
    logSize: 100,
    // Pickup of events and deliveries: every N milliseconds.
    tickMs: 15_000,
    batchSize: 50,
  },
} as const;

// Who wrote the current content of a version: our AI, or the client's AI (MCP, API). Only versions written by
// our AI use the personalization quota; a version then edited by our AI becomes "mailfit" again.
export const VERSION_AUTHORS = ["mailfit", "client"] as const;

export type VersionAuthor = (typeof VERSION_AUTHORS)[number];

// Scope required by each action family (the key must carry it). A list: any one of them is enough.
export function scopeAllows(scopes: readonly string[], needed: ApiScope | readonly ApiScope[]): boolean {
  return (Array.isArray(needed) ? needed : [needed]).some((n) => scopes.includes(n));
}
