import type { Attributes } from "../../shared/types.js";
import type { StatKey } from "../../shared/integrations.js";
import { CONNECTOR_TEXT, providerHttpError } from "../../shared/messages.js";
import { INTEGRATIONS, SEND, type CampaignState } from "../../shared/config.js";
import { sleep as realSleep } from "../lib/time.js";
export type { CampaignState };

// Integration contract. The capabilities declared in shared/integrations.ts say what the
// interface offers; each connector implements exactly these capabilities (checked by a test).

export interface ConnectorDeps {
  fetch: typeof fetch;
  now: () => Date;
  outboxDir?: string;
  // Local network hosts an integration may reach (development, ALLOW_PRIVATE_HOSTS; empty by default).
  allowPrivateHosts?: string[];
  // Wait between two attempts (replaced in tests).
  sleep?: (ms: number) => Promise<void>;
  // Timeout of outgoing calls (SEND.requestTimeoutMs by default).
  timeoutMs?: number;
  // DNS resolver (SPF, DKIM, DMARC check): replaced in tests.
  dns?: import("../dns/detect.js").DnsResolver;
  // Link check before sending (requests to the linked sites). Turned off in journey tests.
  checkLinks?: boolean;
  // Demo organization (simulators; date the simulated data starts from).
  demo?: { referenceAt: string; contacts?: number; dataset?: string | null; payments?: () => { email: string; at: string; amount: number; ref: string }[] };
}

export type Config = Record<string, string>;

// Dated event of a contact, read from a source (Stripe payment...). Used to measure results after a send.
export interface SourceEvent {
  // payment: one-off payment or first invoice; renewal: renewal of a subscription (Stripe
  // billing_reason = subscription_cycle), excluded from the measurement of the single version.
  type: "payment" | "renewal";
  at: string;
  // Amount in currency units (euros, not cents).
  amount?: number;
  currency?: string;
  // Identifier at the source (never displayed), so nothing is counted twice.
  ref: string;
}

export interface SourceRecord {
  email: string;
  attrs: Attributes;
  events?: SourceEvent[];
}

// A point checked by the connection test: what works, what is missing (permission, setting), what to
// watch. id = code translated by the interface (t.integrations.checks); vars = values to insert.
export interface TestCheck {
  id: string;
  level: "ok" | "warn" | "error";
  vars?: Record<string, string | number>;
}

// What the connection test found, displayed as is after "Tester" (Test).
export interface TestFacts {
  account?: string;
  contacts?: number;
  lists?: number;
  campaigns?: number;
  records?: number;
  checks?: TestCheck[];
}

// Result of a bounded source read: truncated = the limit was reached (the client is warned).
export interface PullResult {
  records: SourceRecord[];
  truncated?: boolean;
}

// Help choosing fields (MongoDB): readable collections and fields seen on a small sample.
export interface Discovery {
  collections: string[];
  fields: { path: string; type: string; share: number }[];
}

export interface PastCampaign {
  id: string;
  name: string;
  subject: string;
  sentAt: string | null;
  // Full HTML (pastCampaigns = html) or text (pastCampaigns = text).
  html: string;
  text: string;
}

interface AudienceResult {
  records: SourceRecord[];
  unsubscribed: string[];
  // The read limit was reached (the client is warned).
  truncated?: boolean;
}

export interface CampaignContent {
  name: string;
  subject: string;
  preheader: string;
  html: string;
  text: string;
  fromName: string;
  fromEmail: string;
  replyTo: string;
}

export interface OutgoingEmail {
  to: string; // a single address, always
  from: string;
  replyTo?: string;
  subject: string;
  html: string;
  text: string;
  idempotencyKey: string;
  // https unsubscribe link of this recipient: List-Unsubscribe and List-Unsubscribe-Post headers (one click).
  listUnsubscribe?: string;
  // SES: contact list of the account (native unsubscribe handling by SES).
  contactListName?: string;
  // Local edition without a public address: the provider writes the unsubscribe link and headers and hosts the
  // page (delivery.withoutPublicAddress.unsubscribe); listUnsubscribe is then empty.
  hostedUnsubscribe?: boolean;
  // Images embedded in the email, referenced in the HTML by cid:<contentId>.
  attachments?: InlineImage[];
}

export interface InlineImage {
  contentId: string;
  filename: string;
  contentType: string;
  data: Buffer;
}

// A suppressed address read back at the provider (hard bounce or complaint).
export interface Suppression {
  email: string;
  reason: "bounced" | "complained";
}

// State of the sending account, read before launching.
interface AccountState {
  // Sandbox: verified recipients only, a few hundred per day.
  sandbox?: boolean;
  sendingEnabled?: boolean;
  max24h?: number;
  sent24h?: number;
}

// Sender or domain verified at the provider.
export interface SenderIdentity {
  kind: "email" | "domain";
  value: string;
  verified: boolean;
  // State of the DKIM signature when the provider gives it.
  dkim?: "ok" | "pending" | "failed";
}

export type StatValues = Partial<Record<StatKey, number>>;

export interface CampaignOps {
  // Creates the list (or segment) of a cohort at the provider. Its identifier is saved right away.
  createList(config: Config, deps: ConnectorDeps, input: { name: string; size: number }): Promise<{ listId: string }>;
  // Adds the addresses to the list: a separate, replayable step (adding the same address twice has no effect).
  addContacts(config: Config, deps: ConnectorDeps, listId: string, emails: string[]): Promise<{ missing: number }>;
  // Creates the campaign. If setContent exists, the content is set afterwards, after the identifier is saved.
  createCampaign(config: Config, deps: ConnectorDeps, content: CampaignContent, listId: string | null): Promise<{ campaignId: string }>;
  setContent?(config: Config, deps: ConnectorDeps, campaignId: string, content: CampaignContent): Promise<void>;
  updateCampaign?(config: Config, deps: ConnectorDeps, campaignId: string, content: CampaignContent): Promise<void>;
  // Absent in "manual" mode: the provider does not allow sending through the API.
  sendCampaign?(config: Config, deps: ConnectorDeps, campaignId: string): Promise<void>;
  // State of the campaign at the provider (read only), read again before giving a send order again whose outcome is
  // unknown. "unknown": unreadable or ambiguous state (the campaign stays uncertain).
  campaignStatus?(config: Config, deps: ConnectorDeps, campaignId: string): Promise<CampaignState>;
  sendTest?(config: Config, deps: ConnectorDeps, campaignId: string, to: string): Promise<void>;
  campaignUrl?(config: Config, campaignId: string): string;
}

export interface DirectOps {
  ratePerSecond(config: Config, deps: ConnectorDeps): Promise<number>;
  // A single attempt: retries are handled by the engine (a single level).
  send(config: Config, msg: OutgoingEmail, deps: ConnectorDeps): Promise<{ messageId: string }>;
  suppressedEmails?(config: Config, deps: ConnectorDeps): Promise<string[]>;
  // Local edition without a public address (delivery.withoutPublicAddress): the people who unsubscribed on the
  // page hosted by the provider, and the suppressed addresses added since a date (all of them without one).
  hostedUnsubscribes?(config: Config, deps: ConnectorDeps): Promise<string[]>;
  suppressions?(config: Config, deps: ConnectorDeps, since?: Date): Promise<Suppression[]>;
  // What the provider must have set for that (error: the send is blocked), read for the sender's domain.
  localReadiness?(config: Config, deps: ConnectorDeps, input: { fromEmail: string }): Promise<TestCheck[]>;
  account?(config: Config, deps: ConnectorDeps): Promise<AccountState>;
  // true: a send can be redone after a timeout with no risk of duplicate (idempotency key).
  idempotent: boolean;
}

export interface PlatformConnector {
  kind: "platform";
  id: string;
  test(config: Config, deps: ConnectorDeps): Promise<TestFacts>;
  readAudience?(config: Config, deps: ConnectorDeps): Promise<AudienceResult>;
  pastCampaigns?(config: Config, deps: ConnectorDeps): Promise<PastCampaign[]>;
  campaigns?: CampaignOps;
  direct?: DirectOps;
  // Verified senders and domains of the account (capability delivery.senders = read).
  senders?(config: Config, deps: ConnectorDeps): Promise<SenderIdentity[]>;
  // Campaigns: ref = campaign identifier. Direct send: ref = message identifiers.
  stats?(config: Config, deps: ConnectorDeps, ref: { campaignId?: string; messageIds?: string[] }): Promise<StatValues>;
}

export interface SourceConnector {
  kind: "source";
  id: string;
  test(config: Config, deps: ConnectorDeps): Promise<TestFacts>;
  // An array, or { records, truncated } when the read is bounded.
  pull(config: Config, deps: ConnectorDeps): Promise<SourceRecord[] | PullResult>;
  discover?(config: Config, deps: ConnectorDeps): Promise<Discovery>;
}

export function pullResult(r: SourceRecord[] | PullResult): PullResult {
  return Array.isArray(r) ? { records: r } : r;
}

// Nature of a provider error, to decide what to do:
// - transient: temporary (rate, 5xx), we retry after a wait;
// - account: affects the whole account (daily quota, unverified sender, sandbox, suspended account):
//   the send is paused without touching the remaining recipients;
// - recipient: this recipient only (address refused);
// - timeout: timeout or connection cut: we do not know whether the call went through;
// - definite: clear refusal of this request.
export type ErrorKind = "transient" | "account" | "recipient" | "timeout" | "definite";

// Readable cause, for the message shown to the client (CONNECTION_REASONS in shared/messages.ts):
// credentials = key refused or revoked; permissions = missing permission; rate = rate; quota = account quota;
// notFound = missing resource (list identifier, project); unavailable = provider outage;
// timeout, network; invalid = request refused.
export type ErrorReason = "credentials" | "permissions" | "rate" | "quota" | "notFound" | "unavailable" | "timeout" | "network" | "invalid";

function reasonOfStatus(status: number): ErrorReason {
  if (status === 401) return "credentials";
  if (status === 403) return "permissions";
  if (status === 404) return "notFound";
  if (status === 429) return "rate";
  if (status >= 500) return "unavailable";
  return "invalid";
}

// Code of a successful response (2xx) whose body is unreadable.
export const UNREADABLE_CODE = "unreadable_response";

export class ConnectorError extends Error {
  kind: ErrorKind;
  constructor(
    message: string,
    transientOrKind: boolean | ErrorKind = false,
    // Wait asked by the provider (Retry-After header or equivalent), in milliseconds.
    public retryAfterMs?: number,
    // Provider error code (never its raw message), to classify the error.
    public code?: string,
    public status?: number,
    public reason?: ErrorReason,
  ) {
    super(message);
    this.kind = typeof transientOrKind === "string" ? transientOrKind : transientOrKind ? "transient" : "definite";
    if (!this.reason && status) this.reason = reasonOfStatus(status);
  }
  get transient(): boolean {
    return this.kind === "transient";
  }
}

// Wait asked by the provider: Retry-After (seconds or HTTP date), otherwise ratelimit-reset (seconds).
// Reset headers read in seconds: Resend "ratelimit-reset", Brevo "x-sib-ratelimit-reset",
// Pipedrive "x-ratelimit-reset" (INTEGRATIONS.resetHeaders).
export function retryAfterOf(headers: Headers, now = Date.now()): number | undefined {
  const ra = headers.get("retry-after");
  if (ra) {
    const secs = Number(ra);
    if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
    const at = Date.parse(ra);
    if (Number.isFinite(at)) return Math.max(0, at - now);
  }
  for (const h of INTEGRATIONS.resetHeaders) {
    const reset = Number(headers.get(h));
    if (Number.isFinite(reset) && reset > 0 && reset < 86_400) return reset * 1000;
  }
  return undefined;
}

// Rate: at most one call every `ms` milliseconds per key (provider and account), in this process.
const lastCall = new Map<string, number>();
export async function pace(key: string, ms: number, deps: Pick<ConnectorDeps, "sleep">): Promise<void> {
  if (ms <= 0) return;
  const now = Date.now();
  const wait = (lastCall.get(key) ?? 0) + ms - now;
  lastCall.set(key, Math.max(now, (lastCall.get(key) ?? 0) + ms));
  if (wait > 0) await (deps.sleep ?? realSleep)(wait);
}

// Wait before the n-th retry (1, 2, ...): bounded exponential, or the one asked by the provider.
export function backoffMs(attempt: number, e?: unknown): number {
  const asked = e instanceof ConnectorError ? e.retryAfterMs : undefined;
  if (asked !== undefined) return Math.min(asked, SEND.retryAfterMaxMs);
  return Math.min(SEND.retryBaseMs * 2 ** (attempt - 1), SEND.retryMaxMs);
}

// Retry of transient errors only (never a timeout: the call may have gone through).
export async function withRetry<R>(fn: () => Promise<R>, sleep: (ms: number) => Promise<void> = realSleep, maxRetries: number = SEND.maxRetries): Promise<R> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ConnectorError && e.transient && attempt < maxRetries) {
        await sleep(backoffMs(attempt, e));
        continue;
      }
      throw e;
    }
  }
}

export interface HttpOptions {
  // Automatic retries on a transient error. By default: only for a read (GET).
  retry?: boolean;
  // Rate: key and minimum interval between two calls (pace).
  pace?: { key: string; ms: number };
  // Headers of a successful response (SendGrid: X-Message-ID, the body is empty).
  onHeaders?: (headers: Headers) => void;
  // Transformation of the body before JSON parsing (Mailjet: identifiers larger than JS safe integers).
  preParse?: (body: string) => string;
  // Provider-specific error code, read from the body of an error response (Postmark: ErrorCode).
  errorCode?: (json: any) => string | undefined;
}

async function httpOnce(deps: ConnectorDeps, url: string, init: RequestInit, what: string, opts: HttpOptions = {}): Promise<any> {
  let res: Response;
  if (opts.pace) await pace(opts.pace.key, opts.pace.ms, deps);
  try {
    res = await deps.fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(deps.timeoutMs ?? SEND.requestTimeoutMs) });
  } catch (e) {
    const timeout = (e as Error)?.name === "TimeoutError" || (e as Error)?.name === "AbortError";
    throw new ConnectorError(
      `${what} : ${timeout ? CONNECTOR_TEXT.timeout : CONNECTOR_TEXT.network}`,
      "timeout",
      undefined,
      undefined,
      undefined,
      timeout ? "timeout" : "network",
    );
  }
  const body = await res.text();
  if (!res.ok) {
    let code: string | undefined;
    try {
      const j = JSON.parse(body);
      const c = opts.errorCode?.(j) ?? j?.name ?? j?.code ?? j?.error?.code ?? j?.type;
      if (typeof c === "string" && c.length <= 80) code = c;
    } catch {
      // non-JSON response: we keep only the status
    }
    // Stripe-Should-Retry: false: the provider says retrying will not help.
    const noRetry = res.headers.get("stripe-should-retry") === "false";
    const kind: ErrorKind = !noRetry && (res.status === 429 || res.status >= 500) ? "transient" : "definite";
    // Never the raw provider response to the browser: a short message per status.
    throw new ConnectorError(`${what} : ${providerHttpError(res.status)}`, kind, retryAfterOf(res.headers), code, res.status);
  }
  opts.onHeaders?.(res.headers);
  try {
    return body ? JSON.parse(opts.preParse ? opts.preParse(body) : body) : {};
  } catch {
    // Unreadable 2xx response to a WRITE (send, send order, creation): the provider may have taken it into
    // account. Never a clear refusal (it would be replayed): "timeout", so uncertain. A read stays a clear refusal.
    const write = String(init.method ?? "GET").toUpperCase() !== "GET";
    throw new ConnectorError(`${what} : ${CONNECTOR_TEXT.unreadable}`, write ? "timeout" : "definite", undefined, UNREADABLE_CODE, res.status, "unavailable");
  }
}

export async function httpJson(deps: ConnectorDeps, url: string, init: RequestInit, what: string, opts: HttpOptions = {}): Promise<any> {
  const method = String(init.method ?? "GET").toUpperCase();
  const retry = opts.retry ?? method === "GET";
  if (!retry) return httpOnce(deps, url, init, what, opts);
  // A cut read can be redone safely: there the timeout becomes a transient error.
  return withRetry(async () => {
    try {
      return await httpOnce(deps, url, init, what, opts);
    } catch (e) {
      if (e instanceof ConnectorError && e.kind === "timeout") e.kind = "transient";
      throw e;
    }
  }, deps.sleep ?? realSleep);
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function toIso(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  const t = typeof v === "number" ? v : Date.parse(String(v));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}
