import { PROVIDERS, SEND } from "../../../shared/config.js";
import { ConnectorError, httpJson, type Config, type ConnectorDeps, type PlatformConnector, type SenderIdentity, type TestCheck } from "../types.js";
import { classifySend, manualRate, newsletterRef, parseAddress, unsubscribeHeaders } from "./direct-common.js";

// Mailjet, NEVER TRIED ON A REAL ACCOUNT (unverified): written from the official documentation, without a test on a real account.
// Pages read on 22/12/2026:
// - dev.mailjet.com/email/guides/send-api-v31 and dev.mailjet.com/openapi/openapi-mailjet/send-emails/postsendv31:
//   POST /v3.1/send, basic authentication (API key, secret key), at most 50 messages per call (a single one
//   here). Messages[].From {Email, Name}, To, ReplyTo, Subject, TextPart, HTMLPart, Headers, CustomCampaign,
//   DeduplicateCampaign. Response Messages[].Status (success, error), To[].MessageID; errors
//   Errors[] {ErrorCode, StatusCode, ErrorMessage, ErrorRelatedTo}; HTTP 400 (refusal, a batch can be partly
//   accepted), 401, 403, 404, 429, 500. No idempotency key.
// - DeduplicateCampaign (same description): "a contact that has already received a message carrying a
//   particular CustomCampaign value will not receive another message from that same campaign". Set for each
//   newsletter: a safeguard at Mailjet on top of the engine's one (never for a test or a template).
// - dev.mailjet.com/docs/email-api/email-api-overview/rate-limits.md: 429, no published figure.
// - OpenAPI (dev.mailjet.com/_bundle/openapi/openapi-mailjet.yaml): GET /v3/REST/sender (Email, Status Active,
//   Inactive, Deleted; "*@domain" for a whole domain), GET /v3/REST/dns (Domain, DKIMStatus, SPFStatus).
// - dev.mailjet.com/docs/email-api/webhooks/event-types.md: MessageID is a NUMBER larger than JavaScript
//   safe integers: it is read as text (quoteMessageIds), at send time as in webhooks.

const P = PROVIDERS.mailjet;

// "MessageID" integers read as strings, so no digit is lost.
export const quoteMessageIds = (body: string) => body.replace(/"(MessageID|MessageId)"\s*:\s*(\d+)/g, '"$1":"$2"');

// Mailjet error code, with the fields involved (ErrorRelatedTo): "send-0003@From".
const errorCode = (j: any) => {
  const err = j?.Messages?.[0]?.Errors?.[0] ?? j;
  if (!err || (err.ErrorCode === undefined && !err.ErrorRelatedTo)) return undefined;
  const related = Array.isArray(err.ErrorRelatedTo) ? err.ErrorRelatedTo.join(",") : "";
  return `${String(err.ErrorCode ?? "")}@${related}`.slice(0, 80);
};

async function call(config: Config, deps: ConnectorDeps, path: string, init: RequestInit = {}, what = "Mailjet") {
  if (!config.apiKey || !config.secretKey) throw new ConnectorError("Mailjet : clés manquantes", "account", undefined, undefined, 401, "credentials");
  const auth = Buffer.from(`${config.apiKey}:${config.secretKey}`).toString("base64");
  return httpJson(
    deps,
    `${P.apiBase}${path}`,
    { ...init, headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json", ...(init.headers ?? {}) } },
    what,
    { preParse: quoteMessageIds, errorCode },
  );
}

// Error that affects the sender (From, Sender): the whole newsletter is concerned, the send pauses.
function classify(e: unknown): unknown {
  return classifySend(e, { accountCodes: (c) => /@.*\b(From|Sender)\b/.test(c) });
}

async function identities(config: Config, deps: ConnectorDeps): Promise<SenderIdentity[]> {
  const out: SenderIdentity[] = [];
  const senders = await call(config, deps, "/v3/REST/sender", {}, "Mailjet expéditeurs");
  for (const s of senders.Data ?? []) {
    const email = String(s.Email ?? "").toLowerCase();
    if (!email || s.Status === "Deleted") continue;
    // "*@domain": the whole domain is validated.
    if (email.startsWith("*@")) out.push({ kind: "domain", value: email.slice(2), verified: s.Status === "Active" });
    else out.push({ kind: "email", value: email, verified: s.Status === "Active" });
  }
  const dns = await call(config, deps, "/v3/REST/dns", {}, "Mailjet domaines").catch(() => ({ Data: [] }));
  for (const d of dns.Data ?? []) {
    const name = String(d.Domain ?? "").toLowerCase();
    const i = out.findIndex((x) => x.kind === "domain" && x.value === name);
    if (i >= 0) out[i].dkim = d.DKIMStatus === "OK" ? "ok" : d.DKIMStatus === "Error" ? "failed" : "pending";
  }
  return out;
}

export const mailjetPlatform: PlatformConnector = {
  kind: "platform",
  id: "mailjet",
  async test(config, deps) {
    const checks: TestCheck[] = [];
    const list = await identities(config, deps);
    const ok = list.filter((i) => i.verified);
    const domains = ok.filter((i) => i.kind === "domain").map((i) => i.value);
    if (domains.length) checks.push({ id: "domainsVerified", level: "ok", vars: { domains: domains.slice(0, 3).join(", ") } });
    else if (ok.length) checks.push({ id: "sendersVerified", level: "ok", vars: { n: ok.length } });
    else checks.push({ id: "sendersNone", level: "error" });
    return { account: domains[0] ?? ok[0]?.value ?? "Mailjet", checks };
  },
  async senders(config, deps) {
    return identities(config, deps);
  },
  direct: {
    // No idempotency key: a send without a clear response stays uncertain (Mailjet's per-campaign deduplication
    // adds to the engine, it does not replace it).
    idempotent: false,
    async ratePerSecond(config) {
      return manualRate(config, SEND.defaultRatePerSecond.mailjet);
    },
    async send(config, msg, deps) {
      const ref = newsletterRef(msg);
      const from = parseAddress(msg.from);
      try {
        const res = await call(
          config,
          deps,
          "/v3.1/send",
          {
            method: "POST",
            body: JSON.stringify({
              Messages: [
                {
                  From: { Email: from.email, ...(from.name ? { Name: from.name } : {}) },
                  To: [{ Email: msg.to }],
                  ...(msg.replyTo ? { ReplyTo: { Email: parseAddress(msg.replyTo).email } } : {}),
                  Subject: msg.subject,
                  TextPart: msg.text || undefined,
                  HTMLPart: msg.html,
                  Headers: unsubscribeHeaders(msg),
                  ...(ref ? { CustomCampaign: `${P.campaignPrefix}${ref}`, DeduplicateCampaign: true } : {}),
                },
              ],
            }),
          },
          "Mailjet",
        );
        const m = res?.Messages?.[0];
        // 200 response without a readable status: maybe sent, so uncertain (never resent).
        if (m?.Status !== "success" && m?.Status !== "error")
          throw new ConnectorError("Mailjet : réponse illisible", "timeout", undefined, undefined, undefined, "unavailable");
        if (m.Status === "error") {
          const err = m?.Errors?.[0];
          const status = Number(err?.StatusCode) || 400;
          throw new ConnectorError(`Mailjet : refus (${status})`, "definite", undefined, errorCode(res), status);
        }
        return { messageId: String(m.To?.[0]?.MessageID ?? "") };
      } catch (e) {
        throw classify(e);
      }
    },
  },
};
