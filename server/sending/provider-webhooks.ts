import crypto from "node:crypto";
import { publicAddress } from "./local-address.js";
import { and, eq } from "drizzle-orm";
import { can, WEBHOOKS, TRUNCATE } from "../../shared/config.js";
import { platformSpec } from "../../shared/integrations.js";
import { ERR, REASON } from "../../shared/messages.js";
import { T, Scope } from "../db/scope.js";
import type { Db } from "../db/index.js";
import { decrypt, encrypt } from "../security/crypto.js";
import { UserError, type Ctx, type Services } from "../context.js";
import { requirePermission } from "../accounts/service.js";
import { platformRow } from "../connections/service.js";
import { invalidateAudience } from "../audience/service.js";
import { setStatus } from "../subscribers/service.js";
import { quoteMessageIds } from "../connectors/platforms/mailjet.js";
import { track, whoForWorkspace } from "../analytics/index.js";
import { toolProps } from "../analytics/connectors.js";
import type { ErrorClass } from "../../shared/analytics.js";
import { uuidId } from "../lib/ids.js";
import { nowIso } from "../lib/time.js";

// Provider notifications in direct send: bounces, complaints, opens, clicks, deliveries.
// - Amazon SES: configuration set that publishes to an Amazon SNS topic, subscribed over HTTPS to our address.
//   SNS signature verified (certificate downloaded only from sns.<region>.amazonaws.com), expected topic.
// - Resend: webhooks signed the Svix way (svix-id, svix-timestamp, svix-signature), whsec_ secret.
// - Never tried on a real account (unverified) (read on 22/12/2026): SendGrid signs with ECDSA (public key pasted by the client), Mailgun with
//   HMAC-SHA256 (webhook signing key); Postmark and Mailjet do not sign: username and
//   password created by us, in the address given to the provider (basic authentication).
// Hard bounce and complaint: immediate exclusion. Unsubscribe received from the provider: exclusion too.
// Each event is attached to its version (statistics).
// Tested only with simulated notifications, written from the official documentation.

const newId = () => crypto.randomBytes(12).toString("base64url");

type EventType = "delivered" | "opened" | "clicked" | "bounced" | "complained" | "softBounce" | "unsubscribed";

export interface NormalizedEvent {
  id: string;
  type: EventType;
  messageId: string;
  email: string;
  at: string;
  detail?: string;
}

// ---------- Setting (Settings > Sending screen) ----------

function endpointRow(ctx: Ctx) {
  const row = platformRow(ctx);
  if (!row) return null;
  const spec = platformSpec(row.provider);
  if (!spec || spec.capabilities.delivery.webhook === "none") return null;
  const kind = spec.capabilities.delivery.webhook;
  let ep = ctx.scope.one(T.webhookEndpoints, eq(T.webhookEndpoints.connectionId, row.id));
  if (!ep) {
    ctx.scope.insert(
      T.webhookEndpoints,
      { id: newId(), connectionId: row.id, provider: row.provider, secretEnc: null, topicArn: null, confirmedAt: null, lastEventAt: null, createdAt: nowIso() },
      { ignoreConflict: true },
    );
    ep = ctx.scope.one(T.webhookEndpoints, eq(T.webhookEndpoints.connectionId, row.id))!;
  }
  // Basic authentication: password created by us, once, kept encrypted.
  if (kind === "basic" && !ep.secretEnc) {
    const password = crypto.randomBytes(WEBHOOKS.basicPasswordBytes).toString("base64url");
    ctx.scope.update(T.webhookEndpoints, { secretEnc: encrypt(password, ctx.masterKey) } as any, eq(T.webhookEndpoints.id, ep.id));
    ep = ctx.scope.one(T.webhookEndpoints, eq(T.webhookEndpoints.id, ep.id))!;
  }
  return { ep, kind };
}

export function webhookInfo(ctx: Ctx) {
  const found = endpointRow(ctx);
  if (!found) return null;
  const { ep, kind } = found;
  const url = new URL(`${publicAddress(ctx)}${WEBHOOKS.path}/${ep.provider}/${ep.id}`);
  // Postmark, Mailjet: username and password in the address to paste at the provider. Shown
  // only to those who manage integrations (the password makes it possible to report bounces).
  if (kind === "basic" && ep.secretEnc && can(ctx.role, "manageIntegrations")) {
    url.username = WEBHOOKS.basicUser;
    url.password = decrypt(ep.secretEnc, ctx.masterKey);
  }
  return {
    kind,
    url: url.toString(),
    hasSecret: !!ep.secretEnc,
    topicArn: ep.topicArn ?? "",
    confirmedAt: ep.confirmedAt,
    lastEventAt: ep.lastEventAt,
  };
}

const ARN_RE = /^arn:aws(-[a-z]+)?:sns:[a-z0-9-]+:\d{12}:[A-Za-z0-9_-]{1,256}$/;

export function updateWebhook(ctx: Ctx, input: { secret?: unknown; topicArn?: unknown }) {
  requirePermission(ctx.role, "manageIntegrations");
  const found = endpointRow(ctx);
  if (!found) throw new UserError(ERR.notFound, 404);
  const patch: Record<string, unknown> = {};
  // Basic authentication: the password is ours, never entered.
  if (typeof input.secret === "string" && input.secret.trim() && found.kind !== "basic") {
    const s = input.secret.trim();
    if (!secretValid(found.kind, s)) throw new UserError(ERR.webhookSignature);
    patch.secretEnc = encrypt(s, ctx.masterKey);
  }
  if (typeof input.topicArn === "string") {
    const arn = input.topicArn.trim();
    if (arn && !ARN_RE.test(arn)) throw new UserError(ERR.topicArnInvalid);
    patch.topicArn = arn || null;
  }
  if (Object.keys(patch).length) ctx.scope.update(T.webhookEndpoints, patch as any, eq(T.webhookEndpoints.id, found.ep.id));
  return webhookInfo(ctx);
}

// ---------- Signature verification ----------

// Shape of the secret entered, depending on the provider: Resend (whsec_…), SendGrid (ECDSA public key in base64),
// Mailgun (webhook signing key).
export function secretValid(kind: string, s: string): boolean {
  if (kind === "svix") return /^whsec_[A-Za-z0-9+/=]{16,200}$/.test(s);
  if (kind === "ecdsa") return !!sendgridKey(s);
  if (kind === "hmac") return /^[A-Za-z0-9_-]{16,200}$/.test(s);
  return false;
}

// SendGrid: public key copied from its settings (base64, without a PEM header); refused if it is not an EC key.
function sendgridKey(raw: string): crypto.KeyObject | null {
  const b64 = raw.replace(/-----(BEGIN|END) PUBLIC KEY-----|\s+/g, "");
  if (!/^[A-Za-z0-9+/=]{40,400}$/.test(b64)) return null;
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(b64, "base64"), format: "der", type: "spki" });
    return key.asymmetricKeyType === "ec" ? key : null;
  } catch {
    return null;
  }
}

// SendGrid (Signed Event Webhook): ECDSA signature (base64, ASN.1) of "timestamp + raw body", headers
// X-Twilio-Email-Event-Webhook-Signature and X-Twilio-Email-Event-Webhook-Timestamp.
export function verifySendgrid(publicKey: string, headers: Record<string, string | undefined>, body: string, nowSeconds: number): boolean {
  const sig = headers["x-twilio-email-event-webhook-signature"];
  const ts = headers["x-twilio-email-event-webhook-timestamp"];
  if (!sig || !ts || !/^\d+$/.test(ts)) return false;
  if (Math.abs(nowSeconds - Number(ts)) > WEBHOOKS.signedReplayWindowSeconds) return false;
  const key = sendgridKey(publicKey);
  if (!key) return false;
  try {
    return crypto
      .createVerify("sha256")
      .update(ts + body)
      .verify(key, Buffer.from(sig, "base64"));
  } catch {
    return false;
  }
}

// Mailgun: hexadecimal HMAC-SHA256 of "timestamp + token" with the webhook signing key, in
// the "signature" object of the body.
export function verifyMailgun(signingKey: string, payload: any, nowSeconds: number): boolean {
  const s = payload?.signature ?? {};
  const ts = String(s.timestamp ?? "");
  const token = String(s.token ?? "");
  const sig = String(s.signature ?? "");
  if (!/^\d+$/.test(ts) || !token || !/^[0-9a-f]{64}$/i.test(sig)) return false;
  if (Math.abs(nowSeconds - Number(ts)) > WEBHOOKS.signedReplayWindowSeconds) return false;
  const expected = crypto
    .createHmac("sha256", signingKey)
    .update(ts + token)
    .digest();
  const got = Buffer.from(sig, "hex");
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

// Postmark, Mailjet: Authorization: Basic header, compared in constant time with the password created by us.
export function verifyBasic(password: string, headers: Record<string, string | undefined>): boolean {
  const got = Buffer.from(String(headers.authorization ?? ""));
  const expected = Buffer.from(`Basic ${Buffer.from(`${WEBHOOKS.basicUser}:${password}`).toString("base64")}`);
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

// Resend (Svix): HMAC-SHA256 of "id.timestamp.body" with the decoded secret (base64, without "whsec_").
export function verifySvix(secret: string, headers: Record<string, string | undefined>, body: string, nowSeconds: number): boolean {
  const id = headers["svix-id"];
  const ts = headers["svix-timestamp"];
  const sig = headers["svix-signature"];
  if (!id || !ts || !sig || !/^\d+$/.test(ts)) return false;
  if (Math.abs(nowSeconds - Number(ts)) > WEBHOOKS.toleranceSeconds) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const expected = crypto.createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest();
  return sig.split(" ").some((part) => {
    const [version, value] = part.split(",");
    if (version !== "v1" || !value) return false;
    const got = Buffer.from(value, "base64");
    return got.length === expected.length && crypto.timingSafeEqual(got, expected);
  });
}

// SNS: signed string (docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html).
export function snsStringToSign(m: Record<string, string>): string {
  const keys =
    m.Type === "Notification"
      ? ["Message", "MessageId", ...(m.Subject !== undefined ? ["Subject"] : []), "Timestamp", "TopicArn", "Type"]
      : ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"];
  return keys.map((k) => `${k}\n${m[k]}\n`).join("");
}

export function snsCertAllowed(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && WEBHOOKS.snsCertHost.test(u.hostname) && u.pathname.endsWith(".pem");
  } catch {
    return false;
  }
}

const certCache = new Map<string, string>();

export async function verifySns(m: Record<string, string>, fetchCert: (url: string) => Promise<string>): Promise<boolean> {
  if (!snsCertAllowed(m.SigningCertURL ?? "")) return false;
  const algo = m.SignatureVersion === "2" ? "RSA-SHA256" : m.SignatureVersion === "1" ? "RSA-SHA1" : null;
  if (!algo || !m.Signature) return false;
  let pem = certCache.get(m.SigningCertURL);
  if (!pem) {
    pem = await fetchCert(m.SigningCertURL);
    certCache.set(m.SigningCertURL, pem);
  }
  try {
    return crypto.createVerify(algo).update(snsStringToSign(m), "utf8").verify(pem, m.Signature, "base64");
  } catch {
    return false;
  }
}

// ---------- Reading events ----------

export function parseSesEvent(messageId: string, payload: any): NormalizedEvent[] {
  const type = String(payload?.eventType ?? payload?.notificationType ?? "");
  const mid = String(payload?.mail?.messageId ?? "");
  const at = String(payload?.mail?.timestamp ?? nowIso());
  const dest: string[] = payload?.mail?.destination ?? [];
  const ev = (t: EventType, email: string, detail?: string): NormalizedEvent => ({
    id: `${messageId}:${t}:${email}`,
    type: t,
    messageId: mid,
    email: email.toLowerCase(),
    at,
    detail,
  });
  if (type === "Bounce") {
    const permanent = payload?.bounce?.bounceType === "Permanent";
    return (payload?.bounce?.bouncedRecipients ?? []).map((r: any) =>
      ev(permanent ? "bounced" : "softBounce", String(r.emailAddress ?? ""), String(payload?.bounce?.bounceSubType ?? "")),
    );
  }
  if (type === "Complaint") return (payload?.complaint?.complainedRecipients ?? []).map((r: any) => ev("complained", String(r.emailAddress ?? "")));
  if (type === "Delivery") return dest.map((e) => ev("delivered", e));
  if (type === "Open") return dest.map((e) => ev("opened", e));
  if (type === "Click") return dest.map((e) => ev("clicked", e, String(payload?.click?.link ?? "").slice(0, TRUNCATE.clickUrlChars)));
  return [];
}

function parseResendEvent(svixId: string, payload: any): NormalizedEvent[] {
  const map: Record<string, EventType> = {
    "email.delivered": "delivered",
    "email.opened": "opened",
    "email.clicked": "clicked",
    "email.complained": "complained",
    "email.bounced": "bounced",
  };
  let type = map[String(payload?.type ?? "")];
  if (!type) return [];
  const d = payload?.data ?? {};
  if (type === "bounced" && d?.bounce?.type && d.bounce.type !== "Permanent") type = "softBounce";
  const to: string[] = Array.isArray(d.to) ? d.to : [];
  return to.map((email) => ({
    id: `${svixId}:${email}`,
    type,
    messageId: String(d.email_id ?? ""),
    email: String(email).toLowerCase(),
    at: String(payload?.created_at ?? nowIso()),
    detail: type === "clicked" ? String(d?.click?.link ?? "").slice(0, TRUNCATE.clickUrlChars) : undefined,
  }));
}

// Postmark (postmarkapp.com/developer/webhooks, read on 22/12/2026): one event per request, RecordType
// Delivery, Bounce (Type HardBounce = hard), SpamComplaint, Open, Click, SubscriptionChange.
export function parsePostmarkEvent(traceId: string, p: any): NormalizedEvent[] {
  const mid = String(p?.MessageID ?? "");
  const ev = (type: EventType, email: unknown, at: unknown, detail?: string): NormalizedEvent[] => [
    {
      id: `${String(p?.ID ?? traceId)}:${p?.RecordType}:${type}`,
      type,
      messageId: mid,
      email: String(email ?? "").toLowerCase(),
      at: String(at ?? nowIso()),
      detail,
    },
  ];
  switch (p?.RecordType) {
    case "Delivery":
      return ev("delivered", p.Recipient, p.DeliveredAt);
    case "Bounce":
      return ev(p.Type === "HardBounce" ? "bounced" : "softBounce", p.Email, p.BouncedAt, String(p.Type ?? ""));
    case "SpamComplaint":
      return ev("complained", p.Email, p.BouncedAt);
    case "Open":
      return ev("opened", p.Recipient, p.ReceivedAt);
    case "Click":
      return ev("clicked", p.Recipient, p.ReceivedAt, String(p.OriginalLink ?? "").slice(0, TRUNCATE.clickUrlChars));
    case "SubscriptionChange": {
      // Only a suppression (SuppressSending): bounce, complaint, or unsubscribe by the person.
      if (p.SuppressSending !== true) return [];
      if (p.SuppressionReason === "HardBounce") return ev("bounced", p.Recipient, p.ChangedAt);
      if (p.SuppressionReason === "SpamComplaint") return ev("complained", p.Recipient, p.ChangedAt);
      if (p.SuppressionReason === "ManualSuppression" && p.Origin === "Recipient") return ev("unsubscribed", p.Recipient, p.ChangedAt);
      return [];
    }
    default:
      return [];
  }
}

// SendGrid (twilio.com/docs/sendgrid/for-developers/tracking-events/event): array of events; bounce of
// type "bounce" = hard, "blocked" = temporary. sg_message_id starts with the X-Message-ID of the send.
export function parseSendgridEvents(list: any): NormalizedEvent[] {
  if (!Array.isArray(list)) return [];
  const map: Record<string, EventType> = {
    delivered: "delivered",
    open: "opened",
    click: "clicked",
    spamreport: "complained",
    unsubscribe: "unsubscribed",
    group_unsubscribe: "unsubscribed",
  };
  const out: NormalizedEvent[] = [];
  for (const e of list) {
    let type: EventType | undefined = map[String(e?.event ?? "")];
    if (e?.event === "bounce") type = e.type === "blocked" ? "softBounce" : "bounced";
    if (!type) continue;
    const at = Number(e.timestamp);
    out.push({
      id: String(e.sg_event_id ?? `${e.sg_message_id}:${e.event}:${e.timestamp}`),
      type,
      messageId: String(e.sg_message_id ?? "").split(".")[0],
      email: String(e.email ?? "").toLowerCase(),
      at: Number.isFinite(at) && at > 0 ? new Date(at * 1000).toISOString() : nowIso(),
      detail: type === "clicked" ? String(e.url ?? "").slice(0, TRUNCATE.clickUrlChars) : undefined,
    });
  }
  return out;
}

// Mailgun (documentation.mailgun.com/docs/mailgun/user-manual/webhooks/webhook-payloads): one event per
// request in "event-data"; failed + severity permanent = hard, temporary = temporary.
export function parseMailgunEvent(p: any): NormalizedEvent[] {
  const d = p?.["event-data"] ?? {};
  const map: Record<string, EventType> = {
    delivered: "delivered",
    opened: "opened",
    clicked: "clicked",
    complained: "complained",
    unsubscribed: "unsubscribed",
  };
  let type: EventType | undefined = map[String(d.event ?? "")];
  if (d.event === "failed") type = d.severity === "permanent" ? "bounced" : "softBounce";
  if (!type) return [];
  const at = Number(d.timestamp);
  return [
    {
      id: String(d.id ?? ""),
      type,
      messageId: String(d.message?.headers?.["message-id"] ?? "").replace(/^<|>$/g, ""),
      email: String(d.recipient ?? "").toLowerCase(),
      at: Number.isFinite(at) && at > 0 ? new Date(at * 1000).toISOString() : nowIso(),
      detail: type === "clicked" ? String(d.url ?? "").slice(0, TRUNCATE.clickUrlChars) : undefined,
    },
  ];
}

// Mailjet (dev.mailjet.com/docs/email-api/webhooks): one object, or an array when events are grouped
// (Version 2). sent = delivered; bounce + hard_bounce = hard; spam = complaint; unsub = unsubscribe.
// "blocked" (refused by Mailjet before sending) is not feedback from the mailbox provider: ignored.
export function parseMailjetEvents(body: any): NormalizedEvent[] {
  const list = Array.isArray(body) ? body : [body];
  const map: Record<string, EventType> = { sent: "delivered", open: "opened", click: "clicked", spam: "complained", unsub: "unsubscribed" };
  const out: NormalizedEvent[] = [];
  for (const e of list) {
    let type: EventType | undefined = map[String(e?.event ?? "")];
    if (e?.event === "bounce") type = e.hard_bounce === true ? "bounced" : "softBounce";
    if (!type) continue;
    const at = Number(e.time);
    // Mailjet gives no event identifier: message, type, time and link make the key.
    out.push({
      id: `${e.MessageID}:${e.event}:${e.time}:${type === "clicked" ? String(e.url ?? "").slice(0, 100) : ""}`,
      type,
      messageId: String(e.MessageID ?? ""),
      email: String(e.email ?? "").toLowerCase(),
      at: Number.isFinite(at) && at > 0 ? new Date(at * 1000).toISOString() : nowIso(),
      detail: type === "clicked" ? String(e.url ?? "").slice(0, TRUNCATE.clickUrlChars) : undefined,
    });
  }
  return out;
}

// Saves the events: attached to the send (provider message), exclusions for bounces and complaints.
function recordEvents(scope: Scope, events: NormalizedEvent[]): number {
  let stored = 0;
  // Opens, clicks and deliveries leave the contacts as they are: the audience is read again only after an exclusion.
  let excluded = false;
  scope.transaction(() => {
    for (const e of events) {
      if (!e.email || !e.messageId) continue;
      const send =
        scope
          .prepare("SELECT newsletter_id, cohort_id FROM sends WHERE workspace_id = @ws AND provider_message_id = @mid LIMIT 1")
          .get<{ newsletter_id: string; cohort_id: string }>({ mid: e.messageId }) ??
        // API and MCP: message of a transactional email template with variants (attached to the template).
        scope
          .prepare("SELECT model_id AS newsletter_id, cohort_id FROM api_model_sends WHERE workspace_id = @ws AND provider_message_id = @mid LIMIT 1")
          .get<{ newsletter_id: string; cohort_id: string }>({ mid: e.messageId });
      if (!send) continue;
      stored += scope.insert(
        T.sendEvents,
        {
          newsletterId: send.newsletter_id,
          cohortId: send.cohort_id,
          email: e.email,
          type: e.type,
          at: e.at,
          providerEventId: e.id.slice(0, 300),
          detail: e.detail ?? null,
        },
        { ignoreConflict: true },
      );
      // Unsubscribe received from the provider: excluded right away, as on our page.
      if (e.type === "unsubscribed") {
        excluded = true;
        if (!scope.one(T.exclusions, and(eq(T.exclusions.kind, "unsubscribed"), eq(T.exclusions.value, e.email))!))
          scope.insert(T.exclusions, {
            id: uuidId("ex"),
            kind: "unsubscribed",
            value: e.email,
            reason: REASON.providerUnsubscribe,
            createdAt: nowIso(),
          });
        setStatus(scope, e.email, "unsubscribed", REASON.providerUnsubscribe);
      }
      if (e.type === "bounced" || e.type === "complained") {
        excluded = true;
        if (!scope.one(T.exclusions, and(eq(T.exclusions.kind, e.type), eq(T.exclusions.value, e.email))!))
          scope.insert(T.exclusions, {
            id: uuidId("ex"),
            kind: e.type,
            value: e.email,
            reason: e.type === "bounced" ? REASON.bounce : REASON.complaint,
            createdAt: nowIso(),
          });
        setStatus(scope, e.email, e.type, e.type === "bounced" ? REASON.bounce : REASON.complaint);
      }
    }
  });
  if (excluded) invalidateAudience(scope.workspaceId);
  return stored;
}

// ---------- Receiving ----------

function endpointById(db: Db, provider: string, id: string) {
  if (!/^[A-Za-z0-9_-]{10,40}$/.test(id)) return null;
  const row = db.$client
    .prepare("SELECT id, workspace_id AS ws, provider, secret_enc AS secretEnc, topic_arn AS topicArn FROM webhook_endpoints WHERE id = ? AND provider = ?")
    .get(id, provider) as { id: string; ws: string; provider: string; secretEnc: string | null; topicArn: string | null } | undefined;
  return row ? { ...row, scope: new Scope(db, row.ws) } : null;
}

// Notification refused by an existing workspace (invalid signature, missing secret, unreadable body): a
// webhook_refused event in PostHog, never the body. An unknown address (404) is not counted (scanning).
export async function receiveWebhook(
  s: Services,
  provider: string,
  id: string,
  body: string,
  headers: Record<string, string | undefined>,
): Promise<{ status: number }> {
  const started = Date.now();
  const r = await handleWebhook(s, provider, id, body, headers);
  if (r.status === 400 || r.status === 401 || r.status === 403) {
    const ep = endpointById(s.db, provider, id);
    if (ep) {
      const status = r.status;
      track(
        "webhook_refused",
        {
          ...toolProps(provider, "platform"),
          step: "webhook",
          ok: false,
          http_status: status,
          error_class: WEBHOOK_REFUSAL_CLASS[status] ?? "unknown",
          duration_ms: Date.now() - started,
        },
        { ...whoForWorkspace(s.db, ep.ws), channel: "system" },
      );
    }
  }
  return r;
}

// Error class of a refused notification, by returned code.
const WEBHOOK_REFUSAL_CLASS: Record<number, ErrorClass> = { 400: "format", 401: "auth", 403: "permission" };

async function handleWebhook(
  s: Services,
  provider: string,
  id: string,
  body: string,
  headers: Record<string, string | undefined>,
): Promise<{ status: number }> {
  const ep = endpointById(s.db, provider, id);
  if (!ep) return { status: 404 };
  const touch = (patch: Record<string, unknown>) => ep.scope.update(T.webhookEndpoints, patch as any, eq(T.webhookEndpoints.id, ep.id));
  if (provider === "resend") {
    if (!ep.secretEnc) return { status: 401 };
    const ok = verifySvix(decrypt(ep.secretEnc, s.masterKey), headers, body, Math.floor(s.deps.now().getTime() / 1000));
    if (!ok) return { status: 401 };
    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch {
      return { status: 400 };
    }
    recordEvents(ep.scope, parseResendEvent(headers["svix-id"]!, payload));
    touch({ lastEventAt: nowIso() });
    return { status: 200 };
  }
  // Postmark, SendGrid, Mailgun, Mailjet. Without a saved secret, or badly signed: refused.
  if (provider === "postmark" || provider === "mailjet" || provider === "sendgrid" || provider === "mailgun") {
    if (!ep.secretEnc) return { status: 401 };
    const secret = decrypt(ep.secretEnc, s.masterKey);
    const now = Math.floor(s.deps.now().getTime() / 1000);
    if ((provider === "postmark" || provider === "mailjet") && !verifyBasic(secret, headers)) return { status: 401 };
    if (provider === "sendgrid" && !verifySendgrid(secret, headers, body, now)) return { status: 401 };
    let payload: any;
    try {
      // Mailjet: MessageID larger than JavaScript's safe integers, read as text.
      payload = JSON.parse(provider === "mailjet" ? quoteMessageIds(body) : body);
    } catch {
      return { status: 400 };
    }
    if (provider === "mailgun" && !verifyMailgun(secret, payload, now)) return { status: 401 };
    const events =
      provider === "postmark"
        ? parsePostmarkEvent(String(headers["x-pm-webhook-trace-id"] ?? newId()), payload)
        : provider === "sendgrid"
          ? parseSendgridEvents(payload)
          : provider === "mailgun"
            ? parseMailgunEvent(payload)
            : parseMailjetEvents(payload);
    recordEvents(ep.scope, events);
    touch({ lastEventAt: nowIso() });
    return { status: 200 };
  }
  if (provider === "ses") {
    let m: Record<string, string>;
    try {
      m = JSON.parse(body);
    } catch {
      return { status: 400 };
    }
    // SNS topic entered by the client: any other topic is refused, even if correctly signed.
    if (!ep.topicArn || m.TopicArn !== ep.topicArn) return { status: 403 };
    const fetchCert = async (url: string) => {
      const res = await s.deps.fetch(url, { signal: AbortSignal.timeout(WEBHOOKS.certTimeoutMs) });
      if (!res.ok) throw new Error("certificat");
      return res.text();
    };
    if (!(await verifySns(m, fetchCert).catch(() => false))) return { status: 401 };
    if (m.Type === "SubscriptionConfirmation") {
      // Subscription confirmation: address provided by SNS, on an SNS host only.
      const url = new URL(m.SubscribeURL);
      if (url.protocol !== "https:" || !WEBHOOKS.snsCertHost.test(url.hostname)) return { status: 400 };
      const res = await s.deps.fetch(url.toString(), { signal: AbortSignal.timeout(WEBHOOKS.certTimeoutMs) });
      if (!res.ok) return { status: 502 };
      touch({ confirmedAt: nowIso() });
      return { status: 200 };
    }
    if (m.Type !== "Notification") return { status: 200 };
    let payload: unknown;
    try {
      payload = JSON.parse(m.Message);
    } catch {
      return { status: 400 };
    }
    recordEvents(ep.scope, parseSesEvent(m.MessageId, payload));
    touch({ lastEventAt: nowIso() });
    return { status: 200 };
  }
  return { status: 404 };
}
