import { PRODUCT, PROVIDERS, SEND } from "../../../shared/config.js";
import { ConnectorError, httpJson, type Config, type ConnectorDeps, type PlatformConnector, type SenderIdentity, type TestCheck } from "../types.js";
import { classifySend, manualRate, newsletterRef, parseAddress, unsubscribeHeaders } from "./direct-common.js";

// SendGrid (Twilio), NEVER TRIED ON A REAL ACCOUNT (unverified): written from the official documentation, without a test on a real account.
// Pages read on 22/12/2026:
// - twilio.com/docs/sendgrid/api-reference/mail-send/mail-send: POST /v3/mail/send, Authorization: Bearer,
//   personalizations (at most 1,000, a single one here), from, reply_to, subject, content [{type, value}], headers,
//   custom_args, categories (at most 10); 202 Accepted; errors 400, 401, 403, 404, 405, 413, 500 with
//   { errors: [{ message, field }] }. No idempotency key, no published rate for this call.
//   Region: api.sendgrid.com, or api.eu.sendgrid.com for a European subuser (Pro plan or higher).
// - twilio.com/docs/sendgrid/glossary/x-message-id: the 202 response carries the X-Message-ID header, which links
//   the send to the webhook events (sg_message_id starts with this value followed by a dot: noted at
//   SendGrid support, not written in black and white in the webhook reference).
// - .../api-key-permissions/retrieve-a-list-of-scopes...: GET /v3/scopes → { scopes: [...] } (mail.send).
// - .../domain-authentication/list-all-authenticated-domains: GET /v3/whitelabel/domains (domain, valid).
// - .../sender-verification/get-all-verified-senders: GET /v3/verified_senders (results[].from_email, verified).
// - .../how-to-use-the-sendgrid-v3-api/rate-limits: 429 and X-RateLimit-* headers.
// - .../tracking-events/getting-started-event-webhook-security-features: webhook signed with ECDSA
//   (server/sending/provider-webhooks.ts).

const P = PROVIDERS.sendgrid;

const base = (config: Config) => P.apiBases[config.region || "global"] ?? null;

async function call(config: Config, deps: ConnectorDeps, path: string, init: RequestInit = {}, what = "SendGrid", onHeaders?: (h: Headers) => void) {
  if (!config.apiKey) throw new ConnectorError("SendGrid : clé manquante", "account", undefined, undefined, 401, "credentials");
  const root = base(config);
  // The key only goes to one of the two documented addresses.
  if (!root) throw new ConnectorError("SendGrid : région inconnue", "account", undefined, undefined, undefined, "invalid");
  return httpJson(
    deps,
    `${root}${path}`,
    { ...init, headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json", ...(init.headers ?? {}) } },
    what,
    onHeaders ? { onHeaders } : {},
  );
}

function classify(e: unknown): unknown {
  // 403: key without the Mail Send permission, or unverified sender address: the whole account (pause).
  return classifySend(e);
}

async function identities(config: Config, deps: ConnectorDeps, checks?: TestCheck[]): Promise<SenderIdentity[]> {
  const out: SenderIdentity[] = [];
  const read = async (path: string, what: string) => {
    try {
      return await call(config, deps, path, {}, what);
    } catch (e) {
      if (checks && e instanceof ConnectorError && (e.status === 401 || e.status === 403)) {
        checks.push({ id: "permissionMissing", level: "warn", vars: { permission: "Sender Authentication (read)" } });
        return null;
      }
      throw e;
    }
  };
  const domains = await read("/v3/whitelabel/domains", "SendGrid domaines");
  for (const d of Array.isArray(domains) ? domains : []) {
    const name = String(d.domain ?? "").toLowerCase();
    if (name) out.push({ kind: "domain", value: name, verified: d.valid === true, dkim: d.valid === true ? "ok" : "pending" });
  }
  const senders = await read("/v3/verified_senders", "SendGrid expéditeurs");
  for (const s of senders?.results ?? []) {
    const email = String(s.from_email ?? "").toLowerCase();
    if (email) out.push({ kind: "email", value: email, verified: s.verified === true });
  }
  return out;
}

export const sendgridPlatform: PlatformConnector = {
  kind: "platform",
  id: "sendgrid",
  async test(config, deps) {
    const checks: TestCheck[] = [];
    const scopes: string[] = (await call(config, deps, "/v3/scopes", {}, "SendGrid droits")).scopes ?? [];
    // Without mail.send, nothing goes out: the connection is refused plainly.
    if (!scopes.includes(P.sendScope))
      throw new ConnectorError(`SendGrid : droit ${P.sendScope} manquant`, "account", undefined, "missing_scope", 403, "permissions");
    checks.push({ id: "permissionOk", level: "ok", vars: { permission: P.sendScope } });
    const list = await identities(config, deps, checks);
    const domains = list.filter((i) => i.kind === "domain" && i.verified).map((i) => i.value);
    const senders = list.filter((i) => i.kind === "email" && i.verified).length;
    if (domains.length) checks.push({ id: "domainsVerified", level: "ok", vars: { domains: domains.slice(0, 3).join(", ") } });
    else if (senders) checks.push({ id: "sendersVerified", level: "ok", vars: { n: senders } });
    else if (!checks.some((c) => c.id === "permissionMissing")) checks.push({ id: "domainsNone", level: "error" });
    return { account: domains[0] ?? "SendGrid", checks };
  },
  async senders(config, deps) {
    return identities(config, deps);
  },
  direct: {
    // No idempotency key at SendGrid: a send without a clear response stays uncertain.
    idempotent: false,
    async ratePerSecond(config) {
      return manualRate(config, SEND.defaultRatePerSecond.sendgrid);
    },
    async send(config, msg, deps) {
      const ref = newsletterRef(msg);
      let messageId = "";
      try {
        await call(
          config,
          deps,
          "/v3/mail/send",
          {
            method: "POST",
            body: JSON.stringify({
              // One personalization, one recipient: never another address in the same request.
              personalizations: [{ to: [{ email: msg.to }], ...(ref ? { custom_args: { newsletter: ref } } : {}) }],
              from: parseAddress(msg.from),
              ...(msg.replyTo ? { reply_to: parseAddress(msg.replyTo) } : {}),
              subject: msg.subject,
              content: [
                { type: "text/plain", value: msg.text || " " },
                { type: "text/html", value: msg.html },
              ],
              headers: unsubscribeHeaders(msg),
              categories: [PRODUCT.slug],
            }),
          },
          "SendGrid",
          (h) => {
            messageId = h.get("x-message-id") ?? "";
          },
        );
        return { messageId };
      } catch (e) {
        throw classify(e);
      }
    },
  },
};
