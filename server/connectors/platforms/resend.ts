import { PROVIDERS, SEND, TIME } from "../../../shared/config.js";
import { normalizeEmail } from "../../cohorts/profiles.js";
import { chunk, ConnectorError, httpJson, toIso, type Config, type ConnectorDeps, type PlatformConnector, type TestCheck } from "../types.js";
import { isoDate } from "../../lib/time.js";

// Resend (resend.com/docs/api-reference, read on 21/12/2026), the client's "full access" key.
// - User-Agent header required (403 otherwise).
// - Test: GET /domains; audience: GET /contacts (limit ≤ 100, after cursor), unsubscribed field.
// - Past campaigns: GET /broadcasts then GET /broadcasts/{id} (html).
// - Direct send: POST /emails, one recipient, Idempotency-Key (valid 24 h), List-Unsubscribe header.
// - Statistics: GET /emails/metrics filtered by email_id (at most 100 per call), if open and click
//   tracking is turned on for the domain (open_tracking, click_tracking of GET /domains/{id}).
// - Rate: 10 requests per second per team (resend.com/docs/api-reference/rate-limit): reads are
//   spaced out; the send follows the rate set by the engine.
// - Keys: "Full access" or "Sending access" (resend.com/docs/dashboard/api-keys/permissions). A
//   sending-only key gets 401 restricted_api_key on /domains: the test says so plainly.

const P = PROVIDERS.resend;

async function call(config: Config, deps: ConnectorDeps, path: string, init: RequestInit = {}, what = "Resend") {
  if (!config.apiKey) throw new ConnectorError("Resend : clé manquante", "account", undefined, undefined, 401, "credentials");
  const read = !init.method || init.method === "GET";
  try {
    return await httpJson(
      deps,
      `${P.apiBase}${path}`,
      {
        ...init,
        headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json", "User-Agent": P.userAgent, ...(init.headers ?? {}) },
      },
      what,
      read ? { pace: { key: `resend:${String(config.apiKey).slice(-6)}`, ms: Math.ceil(1000 / P.readsPerSecond) } } : {},
    );
  } catch (e) {
    throw classify(e);
  }
}

async function listAll(config: Config, deps: ConnectorDeps, path: string, what: string): Promise<any[]> {
  const out: any[] = [];
  let after: string | undefined;
  for (;;) {
    const sep = path.includes("?") ? "&" : "?";
    const page = await call(config, deps, `${path}${sep}limit=${P.pageSize}${after ? `&after=${encodeURIComponent(after)}` : ""}`, {}, what);
    const data: any[] = page.data ?? [];
    out.push(...data);
    if (!page.has_more || data.length === 0) break;
    after = data[data.length - 1].id;
  }
  return out;
}

export const resendPlatform: PlatformConnector = {
  kind: "platform",
  id: "resend",
  async test(config, deps) {
    const checks: TestCheck[] = [];
    let domains: any;
    try {
      domains = await call(config, deps, "/domains", {}, "Resend domaines");
    } catch (e) {
      // "Sending access" key: it sends, but reads neither domains nor contacts.
      if (e instanceof ConnectorError && e.code === "restricted_api_key") {
        throw new ConnectorError("Resend : clé d'envoi seul", "account", undefined, "restricted_api_key", 401, "permissions");
      }
      throw e;
    }
    const list: any[] = domains.data ?? [];
    const verified = list.filter((d) => d.status === "verified");
    if (!verified.length)
      checks.push({ id: list.length ? "resendDomainPending" : "resendNoDomain", level: "error", vars: { domains: list.map((d) => d.name).join(", ") } });
    else
      checks.push({
        id: "resendDomains",
        level: "ok",
        vars: {
          domains: verified
            .map((d) => d.name)
            .slice(0, 3)
            .join(", "),
        },
      });
    // Open and click tracking: set per domain; without it, these figures stay empty.
    for (const d of verified.slice(0, P.trackingDomainsChecked)) {
      const full = await call(config, deps, `/domains/${encodeURIComponent(d.id)}`, {}, "Resend domaine").catch(() => null);
      if (full && (full.open_tracking === false || full.click_tracking === false)) {
        checks.push({ id: "resendTrackingOff", level: "warn", vars: { domain: String(d.name) } });
      }
    }
    const contacts = await call(config, deps, `/contacts?limit=${P.pageSize}`, {}, "Resend contacts");
    const broadcasts = await call(config, deps, `/broadcasts?limit=${P.pageSize}`, {}, "Resend broadcasts").catch(() => ({ data: [] }));
    const n = (contacts.data ?? []).length;
    checks.push({ id: contacts.has_more ? "contactsMany" : "contactsCount", level: "ok", vars: { n } });
    return {
      account: verified.map((d) => d.name).join(", ") || list.map((d) => d.name).join(", "),
      contacts: contacts.has_more ? undefined : n,
      campaigns: (broadcasts.data ?? []).filter((b: any) => b.status === "sent").length,
      checks,
    };
  },
  async readAudience(config, deps) {
    const rows = await listAll(config, deps, "/contacts", "Resend contacts");
    const records = [];
    const unsubscribed: string[] = [];
    for (const c of rows) {
      const email = normalizeEmail(c.email);
      if (!email) continue;
      if (c.unsubscribed) unsubscribed.push(email);
      records.push({ email, attrs: { first_name: c.first_name || null, subscribed_at: toIso(c.created_at) } });
    }
    return { records, unsubscribed };
  },
  async pastCampaigns(config, deps) {
    const list = await call(config, deps, `/broadcasts?limit=${P.pageSize}`, {}, "Resend broadcasts");
    const sent = (list.data ?? []).filter((b: any) => b.status === "sent").slice(0, P.pastCampaigns);
    const out = [];
    for (const b of sent) {
      const full = await call(config, deps, `/broadcasts/${b.id}`, {}, "Resend broadcast");
      if (!full.html) continue;
      out.push({
        id: String(b.id),
        name: String(b.name ?? ""),
        subject: String(full.subject ?? ""),
        sentAt: b.sent_at ?? null,
        html: full.html,
        text: String(full.text ?? ""),
      });
    }
    return out;
  },
  async senders(config, deps) {
    const res = await call(config, deps, "/domains", {}, "Resend domaines");
    // status "verified": verified domain (SPF and DKIM set up on the client's side).
    return (res.data ?? []).map((d: any) => ({
      kind: "domain" as const,
      value: String(d.name ?? "").toLowerCase(),
      verified: d.status === "verified",
      dkim: d.status === "verified" ? ("ok" as const) : d.status === "failed" ? ("failed" as const) : ("pending" as const),
    }));
  },
  direct: {
    // Idempotency-Key (24 h): a send redone with the same key is not doubled by Resend.
    idempotent: true,
    async ratePerSecond(config) {
      const manual = Number(config.maxPerSecond);
      return manual > 0 ? manual : SEND.defaultRatePerSecond.resend;
    },
    async send(config, msg, deps) {
      try {
        const res = await call(
          config,
          deps,
          "/emails",
          {
            method: "POST",
            headers: { "Idempotency-Key": msg.idempotencyKey },
            body: JSON.stringify({
              from: msg.from,
              to: [msg.to],
              reply_to: msg.replyTo || undefined,
              subject: msg.subject,
              html: msg.html,
              text: msg.text,
              headers: msg.listUnsubscribe
                ? { "List-Unsubscribe": `<${msg.listUnsubscribe}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }
                : undefined,
            }),
          },
          "Resend",
        );
        return { messageId: String(res.id ?? "") };
      } catch (e) {
        throw classify(e);
      }
    },
  },
  async stats(config, deps, ref) {
    const ids = (ref.messageIds ?? []).filter(Boolean);
    if (ids.length === 0) return {};
    const totals: Record<string, number> = {};
    const now = deps.now();
    const start = isoDate(new Date(now.getTime() - 90 * TIME.dayMs));
    const end = isoDate(now);
    for (const part of chunk(ids, P.metricsIds)) {
      // Repeated parameters without brackets (resend.com/docs/api-reference/emails/get-metrics).
      const qs = new URLSearchParams({ start_date: start, end_date: end, metrics: "sent,delivered,unique_opened,unique_clicked,unsubscribed,bounced" });
      for (const id of part) qs.append("email_id", id);
      const res = await call(config, deps, `/emails/metrics?${qs}`, {}, "Resend statistiques");
      for (const [k, v] of Object.entries(res.totals ?? {})) if (typeof v === "number") totals[k] = (totals[k] ?? 0) + v;
    }
    return {
      sent: totals.sent,
      delivered: totals.delivered,
      opens: totals.unique_opened,
      clicks: totals.unique_clicked,
      unsubscribes: totals.unsubscribed,
      bounces: totals.bounced,
    };
  },
};

// Resend errors (resend.com/docs/api-reference/errors, read on 21/12/2026):
// - daily_quota_exceeded, monthly_quota_exceeded (429), email_above_quota (403): account quota;
// - rate_limit_exceeded (429): rate, transient (ratelimit-reset, retry-after);
// - validation_error (403) for an unverified sending domain, suspended_api_key, invalid_permission:
//   the whole account;
// - invalid_parameter, missing_required_field (422): this recipient.
export function classify(e: unknown): unknown {
  if (!(e instanceof ConnectorError)) return e;
  const code = e.code ?? "";
  if (code === "daily_quota_exceeded" || code === "monthly_quota_exceeded" || code === "email_above_quota") e.reason = "quota";
  else if (code === "rate_limit_exceeded") e.reason = "rate";
  else if (code === "restricted_api_key" || code === "invalid_permission") e.reason = "permissions";
  else if (code === "missing_api_key" || code === "suspended_api_key" || (e.status === 401 && code !== "validation_error")) e.reason = "credentials";
  if (
    [
      "daily_quota_exceeded",
      "monthly_quota_exceeded",
      "email_above_quota",
      "suspended_api_key",
      "invalid_permission",
      "restricted_api_key",
      "missing_api_key",
    ].includes(code)
  )
    e.kind = "account";
  else if (code === "validation_error" && (e.status === 403 || e.status === 401)) e.kind = "account";
  else if (e.status === 401 || e.status === 403) e.kind = "account";
  else if (e.status === 422 || e.status === 400) e.kind = "recipient";
  return e;
}
