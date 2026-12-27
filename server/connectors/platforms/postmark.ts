import { PROVIDERS, SEND } from "../../../shared/config.js";
import { ConnectorError, httpJson, type Config, type ConnectorDeps, type PlatformConnector, type SenderIdentity, type TestCheck } from "../types.js";
import { classifySend, manualRate, newsletterRef, unsubscribeHeaders } from "./direct-common.js";

// Postmark, NEVER TRIED ON A REAL ACCOUNT (unverified): written from the official documentation, without a test on a real account.
// Pages read on 22/12/2026:
// - postmarkapp.com/developer/api/email-api: POST /email (From, To, ReplyTo, Subject, HtmlBody, TextBody,
//   Headers [{Name, Value}], Tag, Metadata, MessageStream), response { MessageID, ErrorCode, Message };
//   POST /email/batch up to 500 messages (not used: the engine sends one message at a time and can tell,
//   message by message, what was sent). No idempotency key.
// - postmarkapp.com/developer/api/overview: X-Postmark-Server-Token header; 401 token refused, 422 refusal
//   with ErrorCode (10 token, 300 validation, 406 inactive recipient, 412 account pending approval,
//   413 account not approved, 422 invalid server or account, 1235 missing stream, 1236 stream that does not send),
//   429 rate (no published figure), 500 and 503 outage.
// - postmarkapp.com/developer/api/server-api: GET /server (Name, DeliveryType Live or Sandbox, TrackOpens, TrackLinks).
// - postmarkapp.com/developer/api/message-streams-api: GET /message-streams/{id} (MessageStreamType
//   Transactional, Broadcasts, Inbound; SubscriptionManagementConfiguration.UnsubscribeHandlingType Postmark,
//   Custom or None).
// - postmarkapp.com/developer/api/suppressions-api: GET /message-streams/{id}/suppressions/dump (server token).
// - postmarkapp.com/developer/api/signatures-api and domains-api: GET /senders and GET /domains, which require the
//   ACCOUNT token (X-Postmark-Account-Token, account owner or admin): optional here.
// - postmarkapp.com/developer/webhooks/*: webhooks NOT signed ("Postmark does not currently support HMAC
//   webhook signature verification"): username and password in the address (server/sending/provider-webhooks.ts).

const P = PROVIDERS.postmark;

const stream = (config: Config) => (config.messageStream || "broadcast").trim();

// ErrorCode from the body (also in the X-PM-ApiErrorCode header).
const errorCode = (j: any) => (typeof j?.ErrorCode === "number" ? String(j.ErrorCode) : undefined);

async function call(config: Config, deps: ConnectorDeps, path: string, init: RequestInit = {}, what = "Postmark", account = false) {
  const token = account ? config.accountToken : config.serverToken;
  if (!token)
    throw new ConnectorError(
      `Postmark : jeton ${account ? "du compte" : "du serveur"} manquant`,
      "account",
      undefined,
      undefined,
      401,
      account ? "permissions" : "credentials",
    );
  return httpJson(
    deps,
    `${P.apiBase}${path}`,
    {
      ...init,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        [account ? "X-Postmark-Account-Token" : "X-Postmark-Server-Token"]: token,
        ...(init.headers ?? {}),
      },
    },
    what,
    { errorCode },
  );
}

// Codes that affect the whole account: token (10), account pending or not approved (412, 413), invalid server or
// account (422), missing stream or stream that does not send (1235, 1236).
const ACCOUNT_CODES = new Set(["10", "412", "413", "422", "1235", "1236"]);

function classify(e: unknown): unknown {
  return classifySend(e, { accountCodes: (c) => ACCOUNT_CODES.has(c) });
}

async function identities(config: Config, deps: ConnectorDeps): Promise<SenderIdentity[]> {
  const out: SenderIdentity[] = [];
  const senders = await call(config, deps, `/senders?count=${P.sendersPage}&offset=0`, {}, "Postmark expéditeurs", true);
  for (const s of senders.SenderSignatures ?? []) {
    const email = String(s.EmailAddress ?? "").toLowerCase();
    if (email) out.push({ kind: "email", value: email, verified: s.Confirmed === true });
  }
  const domains = await call(config, deps, `/domains?count=${P.sendersPage}&offset=0`, {}, "Postmark domaines", true).catch(() => ({ Domains: [] }));
  for (const d of domains.Domains ?? []) {
    const name = String(d.Name ?? "").toLowerCase();
    // DKIMVerified: DKIM verified at least once for this domain.
    if (name) out.push({ kind: "domain", value: name, verified: d.DKIMVerified === true, dkim: d.DKIMVerified === true ? "ok" : "pending" });
  }
  return out;
}

export const postmarkPlatform: PlatformConnector = {
  kind: "platform",
  id: "postmark",
  async test(config, deps) {
    const checks: TestCheck[] = [];
    const server = await call(config, deps, "/server", {}, "Postmark serveur");
    if (server.DeliveryType === "Sandbox") checks.push({ id: "postmarkSandbox", level: "error" });
    if (server.TrackOpens === false || server.TrackLinks === "None") checks.push({ id: "trackingOff", level: "warn" });
    const id = stream(config);
    let s: any = null;
    try {
      s = await call(config, deps, `/message-streams/${encodeURIComponent(id)}`, {}, "Postmark flux");
    } catch (e) {
      if (e instanceof ConnectorError && (e.status === 404 || e.status === 422))
        checks.push({ id: "postmarkStreamMissing", level: "error", vars: { stream: id } });
      else throw e;
    }
    if (s) {
      if (s.MessageStreamType !== "Broadcasts")
        checks.push({
          id: "postmarkStreamType",
          level: s.MessageStreamType === "Inbound" ? "error" : "warn",
          vars: { stream: id, type: String(s.MessageStreamType ?? "") },
        });
      // Unsubscribes handled by Postmark: it adds its own link; they come back to us through the
      // SubscriptionChange webhook. "Custom" leaves our link alone.
      if (s.SubscriptionManagementConfiguration?.UnsubscribeHandlingType === "Postmark")
        checks.push({ id: "postmarkProviderUnsubscribe", level: "warn", vars: { stream: id } });
    }
    if (!config.accountToken) {
      checks.push({ id: "postmarkNoAccountToken", level: "warn" });
    } else {
      try {
        const list = await identities(config, deps);
        const ok = list.filter((i) => i.verified).map((i) => i.value);
        checks.push(ok.length ? { id: "sendersVerified", level: "ok", vars: { n: ok.length } } : { id: "sendersNone", level: "error" });
      } catch {
        checks.push({ id: "checkFailed", level: "warn", vars: { what: "GET /senders" } });
      }
    }
    return { account: String(server.Name ?? "Postmark"), checks };
  },
  async senders(config, deps) {
    // Without the account token, Postmark does not say which senders are confirmed: nothing is asserted.
    if (!config.accountToken) throw new ConnectorError("Postmark : jeton du compte absent", "definite", undefined, undefined, undefined, "permissions");
    return identities(config, deps);
  },
  direct: {
    // No idempotency key at Postmark: a send without a clear response stays uncertain.
    idempotent: false,
    async ratePerSecond(config) {
      return manualRate(config, SEND.defaultRatePerSecond.postmark);
    },
    async send(config, msg, deps) {
      const ref = newsletterRef(msg);
      const headers = unsubscribeHeaders(msg);
      try {
        const res = await call(
          config,
          deps,
          "/email",
          {
            method: "POST",
            body: JSON.stringify({
              From: msg.from,
              To: msg.to,
              ReplyTo: msg.replyTo || undefined,
              Subject: msg.subject,
              HtmlBody: msg.html,
              TextBody: msg.text,
              Headers: headers ? Object.entries(headers).map(([Name, Value]) => ({ Name, Value })) : undefined,
              MessageStream: stream(config),
              // Tag and metadata: find the newsletter at Postmark (the version is found on our side
              // through the message identifier).
              ...(ref ? { Tag: ref, Metadata: { newsletter: ref } } : {}),
            }),
          },
          "Postmark",
        );
        if (typeof res.ErrorCode === "number" && res.ErrorCode !== 0) {
          throw new ConnectorError(`Postmark : refus (${res.ErrorCode})`, "recipient", undefined, String(res.ErrorCode), 422, "invalid");
        }
        // 200 without identifier or code: maybe sent, so uncertain (never resent).
        if (!res.MessageID) throw new ConnectorError("Postmark : réponse sans identifiant", "timeout", undefined, undefined, undefined, "unavailable");
        return { messageId: String(res.MessageID) };
      } catch (e) {
        throw classify(e);
      }
    },
    // Suppression list of the stream (bounces, complaints, unsubscribes at Postmark), removed upstream.
    async suppressedEmails(config, deps) {
      const res = await call(config, deps, `/message-streams/${encodeURIComponent(stream(config))}/suppressions/dump`, {}, "Postmark suppressions");
      return (res.Suppressions ?? []).map((s: any) => String(s.EmailAddress ?? "").toLowerCase()).filter(Boolean);
    },
  },
};
