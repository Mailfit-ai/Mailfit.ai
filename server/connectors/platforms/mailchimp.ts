import { PROVIDERS } from "../../../shared/config.js";
import type { Attributes } from "../../../shared/types.js";
import { normalizeEmail } from "../../cohorts/profiles.js";
import { chunk, ConnectorError, httpJson, type Config, type ConnectorDeps, type PlatformConnector, type HttpOptions, type TestCheck } from "../types.js";

// Mailchimp Marketing API 3.0 (mailchimp.com/developer, read on 21/12/2026).
// - Auth: "Authorization: Bearer <key>". Host: the key suffix ("…-us19" → us19.api.mailchimp.com),
//   otherwise api.mailchimp.com (the current docs no longer explain the data center).
// - Audience: GET /lists/{id}/members (count ≤ 1000, offset); status unsubscribed or cleaned = excluded.
// - Past campaigns: GET /campaigns?status=sent then GET /campaigns/{id}/content (html).
// - Send: one static segment (tag) per cohort, filled in batches of 500 (addresses missing
//   from the audience are ignored by Mailchimp), POST /campaigns, PUT /content, POST /actions/send.
// - Statistics: GET /reports/{id}.
// - Campaign state: GET /campaigns/{id}, status field (PROVIDERS.mailchimp.campaignStates; not tried).
// - Members: fields= parameter (dot notation) to receive only the fields we read.
// - Senders: GET /verified-domains (domain, verified, authenticated): Mailchimp only sends from
//   a verified domain; the campaign's "reply_to" address is used as sender and reply address.
// - Audience: with no chosen audience and several audiences, the test says so (no silent choice).
// - Errors: { type, title, status, detail }; 401 key refused, 403 missing permission, 429 beyond
//   10 simultaneous connections (our calls are made one by one).

const P = PROVIDERS.mailchimp;

export function mailchimpHost(apiKey: string): string {
  const m = apiKey.match(/-([a-z]{2,4}\d{1,3})$/i);
  return m ? `https://${m[1].toLowerCase()}.api.mailchimp.com` : P.defaultHost;
}

function call(config: Config, deps: ConnectorDeps, path: string, init: RequestInit = {}, what = "Mailchimp", opts: HttpOptions = {}) {
  if (!config.apiKey) throw new ConnectorError("Mailchimp : clé manquante");
  return httpJson(
    deps,
    `${mailchimpHost(config.apiKey)}${P.apiPath}${path}`,
    { ...init, headers: { Authorization: `Bearer ${config.apiKey}`, "content-type": "application/json", ...(init.headers ?? {}) } },
    what,
    opts,
  );
}

const MEMBER_FIELDS = [
  "members.email_address",
  "members.status",
  "members.merge_fields",
  "members.language",
  "members.location.country_code",
  "members.timestamp_opt",
  "members.member_rating",
  "members.stats.avg_open_rate",
].join(",");

async function audienceId(config: Config, deps: ConnectorDeps): Promise<string> {
  if (config.audienceId) return config.audienceId;
  const res = await call(config, deps, "/lists?count=1&offset=0&fields=lists.id,lists.name", {}, "Mailchimp audiences");
  const id = res.lists?.[0]?.id;
  if (!id) throw new ConnectorError("Mailchimp : aucune audience");
  return String(id);
}

function attrsOf(m: any): Attributes {
  const out: Attributes = {};
  for (const [k, v] of Object.entries(m.merge_fields ?? {})) {
    if (v === "" || v === null || typeof v === "object") continue;
    out[k.toLowerCase()] = v as string | number;
  }
  if (m.language) out.language = m.language;
  if (m.location?.country_code) out.country = m.location.country_code;
  if (m.timestamp_opt) out.subscribed_at = new Date(m.timestamp_opt).toISOString();
  if (typeof m.member_rating === "number") out.member_rating = m.member_rating;
  if (typeof m.stats?.avg_open_rate === "number") out.avg_open_rate = m.stats.avg_open_rate;
  return out;
}

export const mailchimpPlatform: PlatformConnector = {
  kind: "platform",
  id: "mailchimp",
  async test(config, deps) {
    const root = await call(config, deps, "/?fields=account_name,total_subscribers", {}, "Mailchimp compte");
    const lists = await call(
      config,
      deps,
      "/lists?count=1000&offset=0&fields=lists.id,lists.name,lists.stats.member_count,total_items",
      {},
      "Mailchimp audiences",
    );
    const campaigns = await call(config, deps, "/campaigns?status=sent&count=1&fields=total_items", {}, "Mailchimp campagnes");
    const all: any[] = lists.lists ?? [];
    const id = config.audienceId || all[0]?.id;
    const chosen = all.find((l: any) => l.id === id);
    const checks: TestCheck[] = [];
    if (config.audienceId && !chosen) checks.push({ id: "listNotFound", level: "error", vars: { id: config.audienceId } });
    else if (!config.audienceId && all.length > 1)
      checks.push({ id: "audienceChoose", level: "warn", vars: { n: all.length, name: String(chosen?.name ?? chosen?.id ?? "") } });
    else if (chosen)
      checks.push({ id: "listFound", level: "ok", vars: { name: String(chosen.name ?? chosen.id), n: Number(chosen.stats?.member_count ?? 0) } });
    const domains = await call(config, deps, "/verified-domains", {}, "Mailchimp domaines").catch(() => null);
    const verified = (domains?.domains ?? []).filter((d: any) => d.verified);
    if (domains)
      checks.push(
        verified.length
          ? {
              id: "domainsVerified",
              level: "ok",
              vars: {
                domains: verified
                  .map((d: any) => d.domain)
                  .slice(0, 3)
                  .join(", "),
              },
            }
          : { id: "domainsNone", level: "warn" },
      );
    return {
      account: root.account_name,
      contacts: Number(chosen?.stats?.member_count ?? root.total_subscribers ?? 0),
      lists: Number(lists.total_items ?? all.length),
      campaigns: Number(campaigns.total_items ?? 0),
      checks,
    };
  },
  async readAudience(config, deps) {
    const list = await audienceId(config, deps);
    const records = [];
    const unsubscribed: string[] = [];
    for (let offset = 0; ; offset += P.membersPage) {
      const page = await call(config, deps, `/lists/${list}/members?count=${P.membersPage}&offset=${offset}&fields=${MEMBER_FIELDS}`, {}, "Mailchimp membres");
      const members: any[] = page.members ?? [];
      for (const m of members) {
        const email = normalizeEmail(m.email_address);
        if (!email) continue;
        if (m.status !== "subscribed") unsubscribed.push(email);
        records.push({ email, attrs: attrsOf(m) });
      }
      if (members.length < P.membersPage) break;
    }
    return { records, unsubscribed };
  },
  // Verified domains of the account: a sender must be one of them.
  async senders(config, deps) {
    const res = await call(config, deps, "/verified-domains", {}, "Mailchimp domaines");
    return (res.domains ?? []).map((d: any) => ({
      kind: "domain" as const,
      value: String(d.domain ?? "").toLowerCase(),
      verified: d.verified === true,
      dkim: d.authenticated === true ? ("ok" as const) : ("pending" as const),
    }));
  },
  async pastCampaigns(config, deps) {
    const list = await call(config, deps, `/campaigns?status=sent&sort_field=send_time&sort_dir=DESC&count=${P.pastCampaigns}`, {}, "Mailchimp campagnes");
    const out = [];
    for (const c of list.campaigns ?? []) {
      const content = await call(config, deps, `/campaigns/${c.id}/content`, {}, "Mailchimp contenu");
      if (!content.html) continue;
      out.push({
        id: String(c.id),
        name: String(c.settings?.title ?? ""),
        subject: String(c.settings?.subject_line ?? ""),
        sentAt: c.send_time ?? null,
        html: String(content.html),
        text: String(content.plain_text ?? ""),
      });
    }
    return out;
  },
  campaigns: {
    async createList(config, deps, { name }) {
      const list = await audienceId(config, deps);
      const seg = await call(
        config,
        deps,
        `/lists/${list}/segments`,
        { method: "POST", body: JSON.stringify({ name, static_segment: [] }) },
        "Mailchimp segment",
      );
      return { listId: `${list}:${seg.id}` };
    },
    async addContacts(config, deps, listId, emails) {
      const [list, segment] = listId.split(":");
      let added = 0;
      for (const part of chunk(emails, P.segmentBatch)) {
        // members_to_add: an address already in the segment is not added twice.
        const res = await call(
          config,
          deps,
          `/lists/${list}/segments/${segment}`,
          { method: "POST", body: JSON.stringify({ members_to_add: part }) },
          "Mailchimp segment",
          { retry: true },
        );
        added += Number(res.total_added ?? 0);
      }
      return { missing: Math.max(0, emails.length - added) };
    },
    async createCampaign(config, deps, c, listId) {
      const [list, segment] = (listId ?? (await audienceId(config, deps))).split(":");
      const res = await call(
        config,
        deps,
        "/campaigns",
        {
          method: "POST",
          body: JSON.stringify({
            type: "regular",
            recipients: { list_id: list, ...(segment ? { segment_opts: { saved_segment_id: Number(segment) } } : {}) },
            // Mailchimp has no separate sending address: reply_to is used as sender (verified domain).
            settings: { subject_line: c.subject, preview_text: c.preheader, title: c.name, from_name: c.fromName, reply_to: c.fromEmail },
          }),
        },
        "Mailchimp campagne",
      );
      return { campaignId: String(res.id) };
    },
    // Content set after the identifier is saved: a resume does not create a second draft.
    async setContent(config, deps, campaignId, c) {
      await call(
        config,
        deps,
        `/campaigns/${campaignId}/content`,
        { method: "PUT", body: JSON.stringify({ html: c.html, plain_text: c.text }) },
        "Mailchimp contenu",
        { retry: true },
      );
    },
    async updateCampaign(config, deps, campaignId, c) {
      await call(
        config,
        deps,
        `/campaigns/${campaignId}`,
        {
          method: "PATCH",
          body: JSON.stringify({
            settings: { subject_line: c.subject, preview_text: c.preheader, title: c.name, from_name: c.fromName, reply_to: c.fromEmail },
          }),
        },
        "Mailchimp campagne",
      );
      await call(
        config,
        deps,
        `/campaigns/${campaignId}/content`,
        { method: "PUT", body: JSON.stringify({ html: c.html, plain_text: c.text }) },
        "Mailchimp contenu",
      );
    },
    async sendCampaign(config, deps, campaignId) {
      await call(config, deps, `/campaigns/${campaignId}/actions/send`, { method: "POST" }, "Mailchimp envoi");
    },
    // GET /campaigns/{id}: status field (save, paused, schedule, sending, sent, canceled, canceling, archived).
    async campaignStatus(config, deps, campaignId) {
      const res = await call(config, deps, `/campaigns/${encodeURIComponent(campaignId)}?fields=status`, {}, "Mailchimp campagne");
      return P.campaignStates[String(res?.status ?? "")] ?? "unknown";
    },
    async sendTest(config, deps, campaignId, to) {
      await call(
        config,
        deps,
        `/campaigns/${campaignId}/actions/test`,
        { method: "POST", body: JSON.stringify({ test_emails: [to], send_type: "html" }) },
        "Mailchimp test",
      );
    },
  },
  async stats(config, deps, ref) {
    if (!ref.campaignId) return {};
    const r = await call(config, deps, `/reports/${ref.campaignId}`, {}, "Mailchimp statistiques");
    const n = (v: unknown) => (typeof v === "number" ? v : undefined);
    const hard = n(r.bounces?.hard_bounces);
    const soft = n(r.bounces?.soft_bounces);
    return {
      sent: n(r.emails_sent),
      opens: n(r.opens?.unique_opens),
      clicks: n(r.clicks?.unique_subscriber_clicks),
      unsubscribes: n(r.unsubscribed),
      bounces: hard === undefined && soft === undefined ? undefined : (hard ?? 0) + (soft ?? 0),
    };
  },
};
