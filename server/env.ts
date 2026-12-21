import dotenv from "dotenv";
import {
  ANALYTICS,
  FEATURES,
  FEATURE_EVAL,
  type FeatureId,
  DEFAULT_PUBLIC_URL,
  DEFAULT_EDITION,
  EDITION_ENV,
  EDITIONS,
  editionAllowsIn,
  editionOf,
  type Edition,
  type EditionCapability,
  PATHS,
  PORTS,
  PRODUCT_EMAIL,
  PUBLIC_HOSTS,
  PUBLIC_SITE,
  SHOWCASE,
} from "../shared/config.js";

dotenv.config({ path: PATHS.envFile, quiet: true });

// The ONLY place that reads the server's environment variables.

// ---------- Edition (self or cloud) ----------
// A property of the whole process, read once from MAILFIT_EDITION (default: self). An unknown value stops the
// server: a typo must never turn the hosted service into the local edition, or the reverse.
export function readEdition(env: Record<string, string | undefined> = process.env): Edition {
  const raw = env[EDITION_ENV];
  if (raw === undefined || raw.trim() === "") return DEFAULT_EDITION;
  const e = editionOf(raw);
  if (!e) throw new Error(`${EDITION_ENV} unknown: ${raw} (${EDITIONS.join(" or ")}).`);
  return e;
}

let edition: Edition = readEdition();

export function currentEdition(): Edition {
  return edition;
}

// Tests and scripts that run both editions in one process. The server itself never calls it.
export function setEdition(e: Edition) {
  edition = e;
}

// What the running edition allows (shared/config/editions.ts, EDITION_CAPABILITIES): the only way the server asks.
export function editionAllows(capability: EditionCapability): boolean {
  return editionAllowsIn(edition, capability);
}

// ---------- Shared demo (showcase) on or off ----------
// MAILFIT_DEMO (SHOWCASE.toggle): off by default, "on" turns it on. Read once for the whole process, like the edition;
// an unknown value stops the server.
export function readShowcase(env: Record<string, string | undefined> = process.env): boolean {
  const { env: name, on, off } = SHOWCASE.toggle;
  const raw = String(env[name] ?? "")
    .trim()
    .toLowerCase();
  if (raw === "" || raw === off) return false;
  if (raw === on) return true;
  throw new Error(`${name} unknown: ${raw} (${on} or ${off}).`);
}

let showcase = readShowcase();

export function showcaseOn(): boolean {
  return showcase;
}

// Turned off when there is no showcase to show (server/demo/showcase.ts); tests run it on and off in one process.
export function setShowcaseOn(on: boolean) {
  showcase = on;
}

export interface Env {
  masterKey: string;
  authSecret: string;
  anthropicApiKey: string;
  openrouterApiKey: string;
  aiMode: string;
  // Any OpenAI-compatible service (AI_BASE_URL, AI_API_KEY, AI_MODEL, AI_FAST_MODEL): docs/ai-providers.md.
  compatible: { baseUrl: string; apiKey: string; model: string; fastModel: string };
}

function required(name: string): string {
  const v = process.env[name] ?? "";
  if (!v) throw new Error(`${name} missing: run \`npm run setup\`.`);
  return v;
}

export function loadEnv(): Env {
  const masterKey = required("MASTER_KEY");
  // Checked at startup: a badly copied key must not wait for the first decryption to show up.
  if (Buffer.from(masterKey, "base64").length !== 32) throw new Error("MASTER_KEY invalid: 32 bytes in base64 expected.");
  return {
    masterKey,
    authSecret: required("BETTER_AUTH_SECRET"),
    anthropicApiKey: process.env.ANTHROPIC_API_KEY ?? "",
    openrouterApiKey: process.env.OPENROUTER_API_KEY ?? "",
    aiMode: process.env.AI_MODE ?? "",
    compatible: {
      baseUrl: String(process.env.AI_BASE_URL ?? "").trim(),
      apiKey: String(process.env.AI_API_KEY ?? "").trim(),
      model: String(process.env.AI_MODEL ?? "").trim(),
      fastModel: String(process.env.AI_FAST_MODEL ?? "").trim(),
    },
  };
}

// Settings that differ between local development and going live.
export interface Runtime {
  production: boolean;
  // Address the server listens on (HOST): 127.0.0.1 by default, 0.0.0.0 in a container.
  host: string;
  // Rates of the public API of an installation without plans (self edition), when set: API_REQUESTS_PER_MINUTE,
  // API_TEMPLATE_SENDS_PER_HOUR. Absent: API.rateLimits.unlimited.
  apiRate?: { requestsPerMinute?: number; modelSendsPerHour?: number };
  // Address of the interface as seen by the browser (no trailing slash).
  publicUrl: string;
  // Announced addresses of the API (.../v1) and of the MCP server (.../mcp): dedicated hosts (API_PUBLIC_URL, MCP_PUBLIC_URL)
  // or, failing that, the application's host (shared/config/addresses.ts, PUBLIC_HOSTS).
  apiUrl: string;
  mcpUrl: string;
  // Local edition: public address used in emails (unsubscribe page, images, notifications), LINKS_PUBLIC_URL;
  // empty: publicUrl. Settings > Sending can replace it (server/sending/local-address.ts).
  linksUrl: string;
  landingUrl: string;
  // Origins accepted for a write (CSRF check) and by Better Auth.
  allowedOrigins: string[];
  https: boolean;
  // Trusted proxies for the client's IP address (false = the connection's address only).
  trustProxy: false | string[];
  authRateLimit: boolean;
  // Local network hosts an integration may reach (development; empty by default).
  allowPrivateHosts: string[];
  // Reporting of requests for upcoming integrations (empty locally: nothing goes out).
  interestPosthogKey: string;
  interestAlertWebhook: string;
  // Addresses of the product team (integration requests screen; empty = screen closed)
  // and recipients of the daily summary of requests (empty = no summary).
  adminEmails: string[];
  interestDigestTo: string[];
  // Closed beta (shared/integrations.ts, closedBeta): IDs of the organizations allowed to connect these
  // tools (BETA_ORGS, comma separated; empty = nobody). Read by betaOpenFor (server/connections/closed-beta.ts).
  betaOrgs: string[];
  // Features forced on without PostHog (FEATURES_FORCE, comma separated): development and tests only,
  // always empty in production (warning at startup).
  featuresForce: FeatureId[];
  // FEATURES_OPEN: features open to everyone, production included (without PostHog).
  featuresOpen?: FeatureId[];
  // Driver for product emails (verification, invitations, password, send alerts).
  mail: MailRuntime;
  // Audience analytics (PostHog). null without POSTHOG_KEY: nothing is loaded or sent.
  analytics: AnalyticsRuntime | null;
}

export interface AnalyticsRuntime {
  key: string;
  // Ingestion host reached by the server (the Europe region by default).
  host: string;
  // "production" on the server, "development" elsewhere (filters out test events).
  environment: string;
}

// POSTHOG_KEY empty or of an unknown format: analytics off (warning, never a stop). POSTHOG_HOST: https
// only.
export function readAnalytics(env: Record<string, string | undefined>, production: boolean): AnalyticsRuntime | null {
  const key = String(env.POSTHOG_KEY ?? "").trim();
  if (!key) return null;
  if (!ANALYTICS.keyPattern.test(key)) {
    console.warn("POSTHOG_KEY unreadable (phc_... expected): analytics off.");
    return null;
  }
  const host = String(env.POSTHOG_HOST || ANALYTICS.ingestHost)
    .trim()
    .replace(/\/+$/, "");
  if (!/^https:\/\/[a-z0-9.-]+$/i.test(host)) {
    console.warn("POSTHOG_HOST unreadable (https://host expected): analytics off.");
    return null;
  }
  return {
    key,
    host,
    environment: String(env.POSTHOG_ENVIRONMENT || (production ? "production" : "development"))
      .trim()
      .slice(0, 40),
  };
}

// Product emails. In development: the journal (database, terminal, data/product-emails.log). In production: Resend or
// SES of the product itself, or "off" spelled out (no email); the hosted edition never takes the journal (the server
// refuses to start), the self edition takes it by default (journalInProduction).
export interface MailRuntime {
  driver: (typeof PRODUCT_EMAIL.drivers)[number];
  // Sender, for example "Mailfit <bonjour@mailfit.ai>".
  from: string;
  replyTo: string;
  resendApiKey: string;
  ses: { region: string; accessKeyId: string; secretAccessKey: string };
}

function readMail(env: Record<string, string | undefined>, production: boolean): MailRuntime {
  const journalOk = !production || editionAllows("journalInProduction");
  const driver = (env.MAIL_DRIVER || (journalOk ? "journal" : "")) as MailRuntime["driver"];
  if (!(PRODUCT_EMAIL.drivers as readonly string[]).includes(driver))
    throw new Error(`MAIL_DRIVER missing or unknown (resend, ses or ${PRODUCT_EMAIL.offDriver} in production).`);
  if (!journalOk && driver === "journal") throw new Error(`MAIL_DRIVER=journal is refused in production: choose resend, ses or ${PRODUCT_EMAIL.offDriver}.`);
  const mail: MailRuntime = {
    driver,
    from: env.MAIL_FROM ?? "",
    replyTo: env.MAIL_REPLY_TO ?? "",
    resendApiKey: env.MAIL_RESEND_API_KEY ?? "",
    ses: { region: env.MAIL_SES_REGION ?? "", accessKeyId: env.MAIL_SES_ACCESS_KEY_ID ?? "", secretAccessKey: env.MAIL_SES_SECRET_ACCESS_KEY ?? "" },
  };
  if (driver !== "journal" && driver !== PRODUCT_EMAIL.offDriver && !mail.from) throw new Error("MAIL_FROM missing (sender of the product emails).");
  if (driver === "resend" && !mail.resendApiKey) throw new Error("MAIL_RESEND_API_KEY missing.");
  if (driver === "ses" && (!mail.ses.region || !mail.ses.accessKeyId || !mail.ses.secretAccessKey))
    throw new Error("MAIL_SES_REGION, MAIL_SES_ACCESS_KEY_ID and MAIL_SES_SECRET_ACCESS_KEY are required.");
  return mail;
}

// A whole number above zero, or nothing when the variable is empty; anything else stops the start.
function positiveInt(env: Record<string, string | undefined>, name: string): number | undefined {
  const raw = String(env[name] ?? "").trim();
  if (!raw) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a whole number above zero.`);
  return n;
}

const list = (v: string | undefined) =>
  String(v ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

function originOf(url: string): string {
  return new URL(url).origin;
}

// Dedicated host (API_PUBLIC_URL, MCP_PUBLIC_URL): an origin only (the path comes from PUBLIC_HOSTS), https in
// production. Empty: the application's host.
function dedicatedHost(name: string, value: string | undefined, publicUrl: string, production: boolean): string {
  const v = String(value ?? "")
    .trim()
    .replace(/\/+$/, "");
  if (!v) return publicUrl;
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    throw new Error(`${name} unreadable: an https://host address is expected.`);
  }
  if (url.pathname !== "/" || url.search || url.hash || url.username || url.password)
    throw new Error(`${name}: an address without a path is expected (https://host).`);
  if (production && url.protocol !== "https:") throw new Error(`${name} must start with https:// in production.`);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`${name} unreadable: an https://host address is expected.`);
  return url.origin;
}

export function readRuntime(env: Record<string, string | undefined> = process.env): Runtime {
  const production = env.NODE_ENV === "production";
  const publicUrl = (env.PUBLIC_URL || DEFAULT_PUBLIC_URL).replace(/\/+$/, "");
  // The self edition links the public site (notice in emails, legal pages): a local address would be a dead link.
  const landingUrl = (env.LANDING_URL || (production || !editionAllows("hostedLegalPages") ? PUBLIC_SITE.production : PUBLIC_SITE.local)).replace(/\/+$/, "");
  const https = publicUrl.startsWith("https://");
  const origins = new Set([originOf(publicUrl)]);
  // Locally, 127.0.0.1 and localhost mean the same machine; the API is also reached directly.
  if (!production) {
    for (const h of PORTS.browserHosts) origins.add(`http://${h}:${PORTS.web}`);
    origins.add(`http://${PORTS.host}:${PORTS.api}`);
  }
  if (env.AUTH_RATE_LIMIT === "off" && production) throw new Error("AUTH_RATE_LIMIT=off is refused in production.");
  // In production, the public address is required and in HTTPS: without it, the email links and the accepted
  // origin would be the local address.
  if (production && !env.PUBLIC_URL) throw new Error("PUBLIC_URL missing: public address of the interface (https://...), required in production.");
  if (production && !https) throw new Error("PUBLIC_URL must start with https:// in production.");
  const proxies = list(env.TRUST_PROXY);
  // HTTPS means a proxy in front of Node (Node itself speaks HTTP). Without TRUST_PROXY every request would seem to come
  // from the proxy: five failed sign-ins by a stranger would lock the owner out.
  if (production && https && !proxies.length && editionAllows("proxyRequiredBehindHttps"))
    throw new Error("TRUST_PROXY missing: address of the HTTPS proxy in front of Mailfit (127.0.0.1 on the same machine, its network in Docker).");
  const host = String(env.HOST ?? "").trim() || PORTS.host;
  const apiRate = { requestsPerMinute: positiveInt(env, "API_REQUESTS_PER_MINUTE"), modelSendsPerHour: positiveInt(env, "API_TEMPLATE_SENDS_PER_HOUR") };
  const apiHost = dedicatedHost("API_PUBLIC_URL", env.API_PUBLIC_URL, publicUrl, production);
  const mcpHost = dedicatedHost("MCP_PUBLIC_URL", env.MCP_PUBLIC_URL, publicUrl, production);
  return {
    production,
    host,
    apiRate,
    publicUrl,
    apiUrl: `${apiHost}${PUBLIC_HOSTS.api.path}`,
    mcpUrl: `${mcpHost}${PUBLIC_HOSTS.mcp.path}`,
    linksUrl: dedicatedHost("LINKS_PUBLIC_URL", env.LINKS_PUBLIC_URL, publicUrl, production),
    landingUrl,
    allowedOrigins: [...origins],
    https,
    trustProxy: proxies.length ? proxies : false,
    authRateLimit: env.AUTH_RATE_LIMIT !== "off",
    allowPrivateHosts: list(env.ALLOW_PRIVATE_HOSTS).map((h) => h.toLowerCase()),
    // Self edition: no report leaves the machine, whatever the variables say.
    interestPosthogKey: editionAllows("analytics") ? String(env.INTEREST_POSTHOG_KEY ?? "").trim() : "",
    interestAlertWebhook: editionAllows("analytics") ? String(env.INTEREST_ALERT_WEBHOOK ?? "").trim() : "",
    adminEmails: editionAllows("staffBackOffice") ? list(env.ADMIN_EMAILS).map((e) => e.toLowerCase()) : [],
    interestDigestTo: editionAllows("staffBackOffice") ? list(env.INTEREST_DIGEST_TO).map((e) => e.toLowerCase()) : [],
    betaOrgs: list(env.BETA_ORGS),
    featuresForce: readFeaturesForce(env, production),
    featuresOpen: editionAllows("betaOpen") ? (Object.keys(FEATURES) as FeatureId[]) : readFeaturesOpen(env),
    mail: readMail(env, production),
    analytics: editionAllows("analytics") ? readAnalytics(env, production) : null,
  };
}

// FEATURES_FORCE: features open without PostHog, outside production only. An unknown name is ignored.
export function readFeaturesForce(env: Record<string, string | undefined>, production: boolean): FeatureId[] {
  const asked = list(env[FEATURE_EVAL.forceEnv]);
  if (!asked.length) return [];
  if (production) {
    console.warn(`${FEATURE_EVAL.forceEnv} is ignored in production: reserved features follow PostHog.`);
    return [];
  }
  return asked.filter((f): f is FeatureId => f in FEATURES);
}

// FEATURES_OPEN: features open to everyone, including in production (edition installed at the user's, where
// PostHog makes no sense). An unknown name is ignored.
export function readFeaturesOpen(env: Record<string, string | undefined>): FeatureId[] {
  return list(env[FEATURE_EVAL.openEnv]).filter((f): f is FeatureId => f in FEATURES);
}

// ---------- Stripe keys (subscriptions) ----------
// STRIPE_SECRET_KEY empty: payment closed, no call to Stripe. A "live" key outside production is refused
// (payment closed, warning), so that no local instance bills for real.
// The values are never logged: only the mode (test or live) is.
export interface StripeEnv {
  secretKey: string;
  publishableKey: string;
  webhookSecret: string;
  refused: string | null;
}

export function readStripeEnv(env: Record<string, string | undefined> = process.env, production = env.NODE_ENV === "production"): StripeEnv {
  const secretKey = (env.STRIPE_SECRET_KEY ?? "").trim();
  const publishableKey = (env.STRIPE_PUBLISHABLE_KEY ?? "").trim();
  const webhookSecret = (env.STRIPE_WEBHOOK_SECRET ?? "").trim();
  let refused: string | null = null;
  if (secretKey && !/^(sk|rk)_(test|live)_/.test(secretKey)) refused = "STRIPE_SECRET_KEY unreadable";
  else if (/^(sk|rk)_live_/.test(secretKey) && !production) refused = "live Stripe key refused outside production";
  return { secretKey: refused ? "" : secretKey, publishableKey, webhookSecret, refused };
}
