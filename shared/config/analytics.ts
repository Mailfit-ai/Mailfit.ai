import { IMAGES } from "./images.js";
import { UNSUBSCRIBE, WEBHOOKS } from "./sending.js";
import { API } from "./api.js";
import { AUTOMATION } from "./automation.js";

// Product analytics (PostHog).

// Mailfit's PostHog project, Europe region. Without POSTHOG_KEY (development, tests, e2e): nothing is loaded or
// sent. The server talks directly to the ingestion host; the browser goes through relayPath, which Caddy relays
// to the two hosts below and only to them (the content security policy stays "'self'").
// Product events: shared/analytics.ts. Three limits, checked by tests/analytics.test.ts:
// 1. never a secret (password, key, token, cookie, verification link);
// 2. never a client's contact (no per-contact event, no contact address);
// 3. a PostHog outage slows down or breaks nothing (everything is asynchronous, bounded, without exceptions).
export const ANALYTICS = {
  ingestHost: "https://eu.i.posthog.com",
  assetsHost: "https://eu-assets.i.posthog.com",
  // PostHog interface (toolbar links, event addresses).
  uiHost: "https://eu.posthog.com",
  // Neutral path on our domain relayed to PostHog (blockers target the known names).
  relayPath: "/r",
  // Prefixes relayed to the assets host (scripts loaded on demand, project configuration).
  relayAssetPrefixes: ["/static", "/array"],
  // Largest body accepted by the relay (session recordings in batches).
  relayMaxBodyBytes: 20 * 1024 * 1024,
  // Project key: public by nature, but with a known format (any other value is refused).
  keyPattern: /^phc_[A-Za-z0-9]{20,80}$/,
  serviceName: "mailfit-api",
  // Batched sending, bounded: a PostHog outage holds back neither requests nor sends.
  flushAt: 20,
  flushIntervalMs: 5000,
  requestTimeoutMs: 3000,
  maxQueueSize: 5000,
  retries: 1,
  // Queue flush when the service stops, at most this delay.
  shutdownMs: 3000,
  // PostHog groups (5 types at most per project).
  groups: { organization: "organization", workspace: "workspace" },
  // Profiles (person, organization, workspace) read again at most once per this duration and per id.
  profileRefreshMs: 60 * 60_000,
  // AI calls ("LLM analytics"): prompts and responses sent in full, or only the numbers.
  ai: {
    content: "complet" as "complet" | "sans contenu",
    // Characters kept per text (one prompt, one response); beyond this, cut and flagged.
    maxChars: 60_000,
    // Provider and address of each mode ($ai_provider and $ai_base_url properties).
    providers: {
      anthropic: { provider: "anthropic", baseUrl: "https://api.anthropic.com" },
      openrouter: { provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1" },
      "claude-cli": { provider: "anthropic", baseUrl: "claude-cli" },
      demo: { provider: "mailfit-demo", baseUrl: "demo" },
    } as Record<string, { provider: string; baseUrl: string }>,
  },
  // Server logs sent to PostHog Logs: minimum level, cap per 10-second window.
  logs: { minLevel: 30, maxPer10s: 2000, maxBodyChars: 4000 },
  // "Expected" errors counted as a cap reached (quota_reached event, quota property).
  quotaCodes: [
    "quotaExceeded",
    "freeQuotaShared",
    "sharedQuotaExceeded",
    "aiMonthlyCap",
    "aiTooFast",
    "testLimit",
    "inviteLimit",
    "imageQuota",
    "tooManyEmails",
    "rateLimited",
    "TOO_MANY_REQUESTS",
  ],
  // Origin parameters set by the landing on sign-up links: kept once on the person.
  originParams: ["ref", "from", "lang", "placement"],
  originPrefixes: ["utm_"],
  originMaxChars: 120,
  // MCP server: arguments that carry a contact or an address (never sent), tools whose response
  // contains contacts (response never sent).
  mcp: {
    // Tool arguments sent to PostHog: this list ONLY (ids, choices, numbers). Any other
    // argument (address, search, brief, version text, variables, idempotency key) goes masked. Tool
    // responses never go out (contacts, version texts).
    capturedArgs: [
      "newsletterId",
      "cohortId",
      "templateId",
      "categoryId",
      "axes",
      "rewrite",
      "confirm",
      "expectedCount",
      "at",
      "useAi",
      "refresh",
      "status",
      "limit",
    ],
    // Announced MCP client (name, version): kept per API key, bounded.
    clientsKept: 5_000,
    clientChars: 80,
  },
  // Pages read by the clients' readers (unsubscribe, images, provider notifications): PostHog
  // is never loaded there; in the logs, the token in their address is masked.
  // The incoming addresses of workflows carry their secret in the path.
  readerPaths: [UNSUBSCRIBE.path, IMAGES.path, WEBHOOKS.path, "/api/invitations", `${API.basePath}${AUTOMATION.webhookTrigger.path}`],
  // Class set on the screens and fields that show a secret or contacts: no click captured and no content
  // recorded (posthog-js: autocapture and session recording).
  noCaptureClass: "ph-no-capture",
} as const;
