// Product events sent to PostHog: the ONLY table (name, allowed properties). Emitted by the server when
// the action really happened (server/analytics). A property missing from this table is never sent:
// no secret and no contact address can go through a product event.
// Each event also carries: the person, the organization and workspace groups, the language (locale),
// the channel (interface, api, mcp, system) and the environment.
import { PLATFORMS, SOURCES } from "./integrations.js";

// Properties shared by every step of a connector (sending tool or source), the ONLY table:
// provider: tool identifier; family: "platform" (sending) or "source"; step: step (CONNECTOR_STEPS);
// unverified: tool never tried on a real account (shared/integrations.ts); ok; http_status: the provider's
// HTTP code; error_class: stable class (ERROR_CLASSES); error_message: masked and truncated message
// (connectorErrorMessage); duration_ms; count: number of items (contacts, recipients, addresses).
// Never a key, a token, a contact address or domain, nor the content of a newsletter.
export const CONNECTOR_PROPS = [
  "provider",
  "family",
  "step",
  "unverified",
  "ok",
  "http_status",
  "error_class",
  "error_message",
  "duration_ms",
  "count",
] as const;

// Steps of a connector, by method name (server/analytics/connectors.ts). Reading contacts (first or
// later read) is not here: it goes into sync_completed (trigger "connect" = first read).
export const CONNECTOR_STEPS: Record<string, string> = {
  test: "test",
  senders: "senders",
  pastCampaigns: "past_campaigns",
  stats: "stats",
  discover: "discover",
  createList: "create_list",
  addContacts: "add_contacts",
  createCampaign: "create_campaign",
  setContent: "set_content",
  updateCampaign: "update_campaign",
  sendCampaign: "send_campaign",
  campaignStatus: "campaign_status",
  sendTest: "send_test",
  ratePerSecond: "rate",
  suppressedEmails: "suppressions",
  account: "account",
};

// Stable error classes, in the order they are looked for: known cause from the connector (ErrorReason), then kind
// (ErrorKind), then HTTP code. Everything else: "unknown".
const ERROR_CLASSES = {
  byReason: {
    credentials: "auth",
    permissions: "permission",
    rate: "quota",
    quota: "quota",
    invalid: "format",
    notFound: "format",
    network: "network",
    unavailable: "network",
    timeout: "timeout",
  },
  byKind: { timeout: "timeout", transient: "quota", recipient: "format" },
  byStatus: [
    { min: 401, max: 401, cls: "auth" },
    { min: 403, max: 403, cls: "permission" },
    { min: 429, max: 429, cls: "quota" },
    { min: 400, max: 499, cls: "format" },
    { min: 500, max: 599, cls: "network" },
  ],
  unknown: "unknown",
} as const;
export type ErrorClass = "auth" | "permission" | "quota" | "format" | "network" | "timeout" | "unknown";

export function errorClassOf(e: { reason?: string | null; kind?: string | null; status?: number | null } | null | undefined): ErrorClass {
  if (!e) return ERROR_CLASSES.unknown;
  const r = e.reason ? (ERROR_CLASSES.byReason as Record<string, ErrorClass>)[e.reason] : undefined;
  if (r) return r;
  const k = e.kind ? (ERROR_CLASSES.byKind as Record<string, ErrorClass>)[e.kind] : undefined;
  if (k) return k;
  const s = Number(e.status);
  const hit = ERROR_CLASSES.byStatus.find((x) => s >= x.min && s <= x.max);
  return hit ? hit.cls : ERROR_CLASSES.unknown;
}

// ---------- Public API and MCP: class of an error (22/12) ----------
// Stable class of a response from the API or an MCP tool, derived from the HTTP status (never from the message).
const API_ERROR_CLASSES = [
  { min: 400, max: 400, cls: "validation" },
  { min: 401, max: 401, cls: "auth" },
  { min: 403, max: 403, cls: "permission" },
  { min: 404, max: 404, cls: "not_found" },
  { min: 409, max: 409, cls: "conflict" },
  { min: 413, max: 413, cls: "validation" },
  { min: 429, max: 429, cls: "rate_limit" },
  { min: 402, max: 499, cls: "client" },
  { min: 502, max: 504, cls: "upstream" },
  { min: 500, max: 599, cls: "server" },
] as const;
export type ApiErrorClass = (typeof API_ERROR_CLASSES)[number]["cls"];

export function apiErrorClass(status: number): ApiErrorClass | null {
  if (!(status >= 400)) return null;
  return API_ERROR_CLASSES.find((x) => status >= x.min && status <= x.max)?.cls ?? "server";
}

// Error message of a connector for PostHog: addresses and secrets masked (long tokens included), domains
// removed, truncated.
export const CONNECTOR_MESSAGE_MAX = 160;
// Tool names shaped like a domain: kept (they are not contact domains).
const CONNECTOR_MESSAGE_KEEP = ["customer.io"];
const DOMAIN_PATTERN = /\b(?:[A-Za-z0-9-]{1,63}\.)+[A-Za-z]{2,24}\b/g;
export function connectorErrorMessage(message: unknown): string | null {
  const raw = String((message as Error)?.message ?? message ?? "").trim();
  if (!raw) return null;
  return redactText(raw, { longTokens: true })
    .replace(DOMAIN_PATTERN, (d) => (CONNECTOR_MESSAGE_KEEP.includes(d.toLowerCase()) ? d : "[domaine]"))
    .slice(0, CONNECTOR_MESSAGE_MAX);
}

export const PRODUCT_EVENTS = {
  // Accounts
  user_signed_up: ["method"],
  email_verified: [],
  user_logged_in: ["method"],
  user_logged_out: [],
  terms_accepted: ["version"],
  organization_created: ["org_type"],
  workspace_created: ["kind"],
  member_invited: ["role"],
  invitation_accepted: [],
  member_removed: [],
  // Home
  onboarding_step: ["step"],
  example_data_chosen: [],
  // Integrations
  connection_added: ["provider", "kind", "duration_ms"],
  connection_failed: ["provider", "kind", "stage", "reason", "duration_ms"],
  connection_removed: ["provider", "kind", "mode"],
  sync_completed: ["provider", "kind", "ok", "records", "trigger", "duration_ms", "reason", "truncated", ...CONNECTOR_PROPS],
  // Connector step (test, list or campaign creation, send order, statistics…): success and failure.
  connector_step: CONNECTOR_PROPS,
  // Direct send, per wave (one pass of the engine): aggregated, never one event per email. sent, failed,
  // uncertain, retried: counts; failed_classes: error classes of the failed rows; paused: pause reason.
  send_wave: [...CONNECTOR_PROPS, "sent", "failed", "uncertain", "skipped", "retried", "failed_classes", "paused"],
  // Provider notification rejected (invalid signature, unreadable body): never the body.
  webhook_refused: CONNECTOR_PROPS,
  // Brand and newsletters
  brand_analyzed: ["source"],
  // author: "mailfit" (our AI writes) or "client" (draft whose versions are written by the client's AI).
  newsletter_created: ["author", "groups"],
  brief_validated: [],
  groups_proposed: ["groups", "questions"],
  versions_generated: ["count", "failed", "duration_ms", "author"],
  rewrite_requested: ["kind", "count", "duration_ms"],
  chat_message_sent: ["actions", "ok"],
  // Sending
  send_check_blocking: ["check"],
  test_sent: [],
  send_scheduled: ["recipients"],
  send_launched: ["recipients"],
  send_paused: ["reason", "by"],
  send_resumed: [],
  send_completed: ["status", "recipients", "sent", "provider", "versions"],
  results_measured: ["outcome", "versions"],
  quota_reached: ["quota", "status"],
  badge_toggled: ["shown"],
  // Pricing and billing
  pricing_viewed: [],
  checkout_started: ["plan"],
  payment_succeeded: ["amount", "currency"],
  payment_failed: ["amount", "currency"],
  plan_changed: ["from", "to", "why"],
  subscription_canceled: ["from", "why"],
  // API, MCP, webhooks
  api_key_created: ["scopes"],
  api_key_revoked: [],
  api_called: ["route", "method", "status", "duration_ms", "key_id", "operation", "plan", "error_code", "error_class"],
  webhook_delivered: ["type", "status", "ok", "attempt"],
  mcp_refused: ["reason", "status"],
  mcp_confirmation_required: ["tool"],
  // ---------- API and MCP: versions by the client's AI, rate limits, rejections, tools (22/12) ----------
  // Version written by the client's AI (author "client"): numbers only, never the text.
  version_written: ["author", "replaced", "holdout", "blocks", "blocking_figures", "blocking_links"],
  // Launch or scheduling: versions that go out, counted in the quota, written by the client's AI.
  versions_counted: ["status", "versions", "billed", "client_versions", "plan"],
  // Authentication rejection (/v1 and /mcp): stable code (missingKey, invalidKey, keyOwnerGone), never the key.
  api_auth_refused: ["reason", "status"],
  // Rate limit rejection (429): limiter "workspace" (requests per minute), "ai" (AI routes), "template_send".
  api_rate_limited: ["limiter", "limit", "retry_after", "plan"],
  // An MCP tool call: tool, API operation, success or error class, equivalent HTTP status, duration,
  // plan, announced MCP client (name and version).
  mcp_tool_called: ["tool", "operation", "ok", "status", "error_code", "error_class", "duration_ms", "plan", "client_name", "client_version", "scope"],
} as const satisfies Record<string, readonly string[]>;

export type ProductEvent = keyof typeof PRODUCT_EVENTS;
export type PropValue = string | number | boolean | null | readonly string[];
export type EventProps<E extends ProductEvent> = Partial<Record<(typeof PRODUCT_EVENTS)[E][number], PropValue>>;

// Keep only the declared properties of the event (simple types, bounded texts).
export function allowedProps<E extends ProductEvent>(event: E, props: EventProps<E> | undefined): Record<string, PropValue> {
  const out: Record<string, PropValue> = {};
  const allowed = PRODUCT_EVENTS[event] as readonly string[];
  for (const [k, v] of Object.entries(props ?? {})) {
    if (!allowed.includes(k) || v === undefined) continue;
    if (typeof v === "string") out[k] = v.slice(0, 200);
    else if (Array.isArray(v)) out[k] = v.slice(0, 20).map((x) => String(x).slice(0, 80));
    else if (v === null || typeof v === "number" || typeof v === "boolean") out[k] = v as PropValue;
  }
  return out;
}

// ---------- Masking (server and browser) ----------

// Email address, anywhere in a text.
const EMAIL_PATTERN = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
// Known shapes of secrets: Stripe, Resend, Brevo, SendGrid, Mailgun, Mailchimp, AWS, personal PostHog keys,
// Mailfit API keys, Bearer and Basic tokens, session headers and cookies.
const SECRET_PATTERNS: RegExp[] = [
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}/g,
  /\bwhsec_[A-Za-z0-9+/=]{8,}/g,
  /\bre_[A-Za-z0-9_]{16,}/g,
  /\bxkeysib-[A-Za-z0-9-]{16,}/g,
  /\bxsmtpsib-[A-Za-z0-9-]{16,}/g,
  /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g,
  /\bkey-[0-9a-f]{32}\b/g,
  /\b[0-9a-f]{32}-us\d{1,2}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bph[xs]_[A-Za-z0-9]{16,}/g,
  /\bmf_(?:live|test)_[A-Za-z0-9_-]{8,}/g,
  /\bpat-[a-z0-9]{2,4}-[0-9a-f-]{20,}/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:better-auth|__Secure-better-auth)\.[a-z_]+=[^;\s]+/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\bmongodb(?:\+srv)?:\/\/[^\s"']+/gi,
  // Shopify (tokens shpat_, shpss_, shpca_, shppa_), WooCommerce (ck_, cs_), Klaviyo (private key pk_).
  /\bshp(?:at|ss|ca|pa)_[A-Za-z0-9]{16,}/g,
  /\bc[ks]_[0-9a-f]{32,}\b/g,
  /\bpk_[A-Za-z0-9]{24,}\b/g,
];
// Any long token (logs and errors only: a newsletter text keeps its words).
const LONG_TOKEN = /\b[A-Za-z0-9_-]{40,}\b/g;
// Property names that carry a secret, whatever the value.
const SECRET_KEY =
  /(^|[_.-])(password|passwd|secret|token|apikey|api_key|authorization|cookie|cookies|credentials?|masterkey|master_key|config|configenc|config_enc|set-cookie)$/i;

export const MASK = { email: "[email]", secret: "[masqué]" } as const;

export function redactText(text: string, opts: { longTokens?: boolean } = {}): string {
  let out = text.replace(EMAIL_PATTERN, MASK.email);
  for (const p of SECRET_PATTERNS) out = out.replace(p, MASK.secret);
  if (opts.longTokens) out = out.replace(LONG_TOKEN, MASK.secret);
  return out;
}

// "secret" fields of the integration registry (serverToken, clientSecret, trackApiKey…): masked by their name,
// whatever connector is added later.
const SECRET_FIELDS = new Set([...PLATFORMS, ...SOURCES].flatMap((s) => s.fields.filter((f) => f.type === "secret").map((f) => f.key)));

function isSecretKey(key: string): boolean {
  return SECRET_KEY.test(key) || SECRET_FIELDS.has(key);
}

// Masked copy of any value: texts passed to redactText, secret properties replaced.
// keep: paths kept as is (the email address of the identified person, "$set.email").
export function redactDeep(value: unknown, opts: { longTokens?: boolean; keep?: readonly string[] } = {}, path = "", depth = 0): unknown {
  if (depth > 12) return MASK.secret;
  if (typeof value === "string") return opts.keep?.includes(path) ? value : redactText(value, opts);
  if (Array.isArray(value)) return value.map((v, i) => redactDeep(v, opts, `${path}[${i}]`, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const p = path ? `${path}.${k}` : k;
      out[k] =
        isSecretKey(k) && v !== null && v !== undefined && typeof v !== "number" && typeof v !== "boolean" ? MASK.secret : redactDeep(v, opts, p, depth + 1);
    }
    return out;
  }
  return value;
}

// Address (path and query) with nothing personal: query parameters removed, tokens of public pages
// (unsubscribe, images, invitations) and long identifiers replaced.
export function redactUrl(raw: string, readerPaths: readonly string[] = []): string {
  try {
    const u = new URL(raw, "http://x");
    let path = u.pathname;
    // "/api/u/:token": everything after the fixed prefix is replaced (reader token, identifier).
    for (const p of readerPaths) {
      const base = p.replace(/\/:.*$/, "");
      if (path.startsWith(`${base}/`)) path = `${base}/:jeton`;
    }
    path = redactText(decodeURIComponent(path), { longTokens: true });
    const kept = [...u.searchParams.keys()].filter((k) => !isSecretKey(k));
    const query = kept.length ? `?${kept.map((k) => `${encodeURIComponent(k)}=…`).join("&")}` : "";
    return /^https?:\/\//.test(raw) ? `${u.origin}${path}${query}` : `${path}${query}`;
  } catch {
    return redactText(raw, { longTokens: true });
  }
}

// Origin parameters (landing) read leniently from an address.
export function originParams(search: string, names: readonly string[], prefixes: readonly string[], maxChars: number): Record<string, string> {
  const out: Record<string, string> = {};
  const q = new URLSearchParams(search);
  for (const [k, v] of q) {
    const key = k.trim().toLowerCase();
    if (!v || !(names.includes(key) || prefixes.some((p) => key.startsWith(p)))) continue;
    if (!/^[a-z0-9_]{1,40}$/.test(key)) continue;
    out[key] = redactText(v.trim()).slice(0, maxChars);
  }
  return out;
}
