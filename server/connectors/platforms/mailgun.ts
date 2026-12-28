import { PRODUCT, PROVIDERS, SEND } from "../../../shared/config.js";
import { ConnectorError, httpJson, type Config, type ConnectorDeps, type PlatformConnector, type SenderIdentity, type TestCheck } from "../types.js";
import { classifySend, manualRate, newsletterRef, unsubscribeHeaders } from "./direct-common.js";

// Mailgun, NEVER TRIED ON A REAL ACCOUNT (unverified): written from the official documentation, without a test on a real account.
// Pages read on 22/12/2026:
// - documentation.mailgun.com/docs/mailgun/api-reference/send/mailgun/messages/post-v3--domain-name--messages:
//   POST /v3/{domain}/messages as multipart/form-data (from, to, subject, text, html, h:<header>, o:tag,
//   v:<variable>), basic authentication; at most 1,000 recipients per batch (a single one here); 200 { id,
//   message }; 400, 401, 429, 500. No idempotency key.
// - .../api-reference/api-overview: regions https://api.mailgun.net (United States) and https://api.eu.mailgun.net
//   (Europe); 400, 401, 403, 404, 429, 500; 420 for the recipient limit of /messages; rate of
//   /messages: 80,000 calls per 10 s per account; X-RateLimit-Reset in milliseconds.
// - .../domains/get-v4-domains: GET /v4/domains (items[].name, state active, unverified or disabled).
// - Keys: a "Domain Sending Key" only opens POST /messages; it does not read domains. So the test asks for
//   an API key (Developer role, or Admin on the Free and Basic plans that only have this role).
// - .../webhooks/securing-webhooks and webhook-payloads: webhooks signed with HMAC-SHA256 (server/sending/provider-webhooks.ts).
// The identifier returned by the send ("<...@domain>") is kept without angle brackets: it is the form of the
// message.headers.message-id field of the events.

const P = PROVIDERS.mailgun;

const base = (config: Config) => P.apiBases[config.region || "us"] ?? null;
const domainOf = (config: Config) =>
  String(config.domain ?? "")
    .trim()
    .toLowerCase();

async function call(config: Config, deps: ConnectorDeps, path: string, init: RequestInit = {}, what = "Mailgun") {
  if (!config.apiKey) throw new ConnectorError("Mailgun : clé manquante", "account", undefined, undefined, 401, "credentials");
  const root = base(config);
  if (!root) throw new ConnectorError("Mailgun : région inconnue", "account", undefined, undefined, undefined, "invalid");
  const auth = Buffer.from(`api:${config.apiKey}`).toString("base64");
  return httpJson(deps, `${root}${path}`, { ...init, headers: { Authorization: `Basic ${auth}`, Accept: "application/json", ...(init.headers ?? {}) } }, what);
}

function classify(e: unknown): unknown {
  const out = classifySend(e, { rateStatuses: [420] });
  // 404 on /v3/{domain}/messages: domain missing from this account or this region: the whole account.
  if (out instanceof ConnectorError && out.status === 404) {
    out.kind = "account";
    out.reason = "notFound";
  }
  return out;
}

async function domains(config: Config, deps: ConnectorDeps): Promise<{ name: string; state: string }[]> {
  const res = await call(config, deps, `/v4/domains?limit=${P.domainsPage}`, {}, "Mailgun domaines");
  return (res.items ?? []).map((d: any) => ({ name: String(d.name ?? "").toLowerCase(), state: String(d.state ?? "") }));
}

export const mailgunPlatform: PlatformConnector = {
  kind: "platform",
  id: "mailgun",
  async test(config, deps) {
    const checks: TestCheck[] = [];
    const domain = domainOf(config);
    const list = await domains(config, deps);
    const found = list.find((d) => d.name === domain);
    if (!found) checks.push({ id: "mailgunDomainMissing", level: "error", vars: { domain, region: (config.region || "us").toUpperCase() } });
    else if (found.state !== "active") checks.push({ id: "mailgunDomainState", level: "error", vars: { domain, state: found.state } });
    else checks.push({ id: "domainsVerified", level: "ok", vars: { domains: domain } });
    return { account: domain, checks };
  },
  async senders(config, deps): Promise<SenderIdentity[]> {
    // Only the chosen domain sends: the other domains of the account are not offered.
    const domain = domainOf(config);
    return (await domains(config, deps))
      .filter((d) => d.name === domain)
      .map((d) => ({
        kind: "domain" as const,
        value: d.name,
        verified: d.state === "active",
        dkim: d.state === "active" ? ("ok" as const) : ("pending" as const),
      }));
  },
  direct: {
    // No idempotency key at Mailgun: a send without a clear response stays uncertain.
    idempotent: false,
    async ratePerSecond(config) {
      return manualRate(config, SEND.defaultRatePerSecond.mailgun);
    },
    async send(config, msg, deps) {
      const ref = newsletterRef(msg);
      const form = new FormData();
      form.append("from", msg.from);
      form.append("to", msg.to);
      form.append("subject", msg.subject);
      form.append("html", msg.html);
      if (msg.text) form.append("text", msg.text);
      if (msg.replyTo) form.append("h:Reply-To", msg.replyTo);
      for (const [k, v] of Object.entries(unsubscribeHeaders(msg) ?? {})) form.append(`h:${k}`, v);
      // Tag and variable: find the newsletter at Mailgun (the version is found on our side).
      form.append("o:tag", PRODUCT.slug);
      if (ref) form.append("v:newsletter", ref);
      try {
        const res = await call(config, deps, `/v3/${encodeURIComponent(domainOf(config))}/messages`, { method: "POST", body: form }, "Mailgun");
        return { messageId: String(res.id ?? "").replace(/^<|>$/g, "") };
      } catch (e) {
        throw classify(e);
      }
    },
  },
};
