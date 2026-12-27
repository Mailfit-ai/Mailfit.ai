import { PROVIDERS } from "../../../shared/config.js";
import type { Attributes } from "../../../shared/types.js";
import { normalizeEmail } from "../../cohorts/profiles.js";
import { chunk, ConnectorError, httpJson, type Config, type ConnectorDeps, type HttpOptions, type PlatformConnector, type TestCheck } from "../types.js";
import { assertTargetSize, bareId, campaignRef, listRef, parseCampaignRef, parseListRef, pollUntil, targetNotReady } from "./target.js";

// Klaviyo, NEVER TRIED ON A REAL ACCOUNT (unverified): written from the official OpenAPI specification of revision 2026-07-15
// (raw.githubusercontent.com/klaviyo/openapi/2026-10-15/openapi/stable.json and /2026-07-15/, linked from
// developers.klaviyo.com/en/reference, read on 22/12/2026), without a test on a real account.
// - Auth: "Authorization: Klaviyo-API-Key <private key>", "revision" header required, JSON:API
//   (application/vnd.api+json). Revision pinned to 2026-07-15: 2026-10-15 changes the shape of campaigns.
// - Permissions: accounts:read, profiles:read/write, lists:read/write, campaigns:read/write, templates:read/write,
//   metrics:read.
// - Audience: GET /api/profiles (or /api/lists/{id}/profiles), page[size] ≤ 100, continued with links.next,
//   additional-fields[profile]=subscriptions; subscriptions.email.marketing.can_receive_email_marketing = false:
//   unsubscribed or suppressed.
// - Target of a cohort: a list created for it (POST /api/lists), filled by bulk import
//   (POST /api/profile-bulk-import-jobs, ≤ 10,000 profiles, asynchronous: read again until "complete").
// - Campaign: POST /api/campaigns, audiences.included = [this list] and nothing else; content through a CODE
//   template (POST /api/templates) assigned to the message (POST /api/campaign-message-assign-template).
// - Before the send: the campaign must be "Draft" and target this single list; number of profiles in the list
//   (profile_count) AND recipient estimate (POST /api/campaign-recipient-estimation-jobs then
//   GET /api/campaign-recipient-estimations/{id}, estimated_recipient_count) at most equal to the cohort.
//   Estimate not finished: we wait, we do not send. Then POST /api/campaign-send-jobs.
// - Test: POST /api/template-preview-send-jobs (the campaign's template; the subject is not in it).
// - Statistics: POST /api/campaign-values-reports (conversion_metric_id required, 2 calls per minute).
// - Klaviyo itself removes unsubscribed and suppressed profiles at send time; it adds an unsubscribe link if it does
//   not find one.
// - Errors: { errors: [{ status, code, title, detail }] }; 429 with Retry-After.

const P = PROVIDERS.klaviyo;
const NAME = "Klaviyo";

function call(config: Config, deps: ConnectorDeps, path: string, init: RequestInit = {}, what = NAME, opts: HttpOptions = {}) {
  if (!config.apiKey) throw new ConnectorError(`${NAME} : clé manquante`, "account", undefined, undefined, 401, "credentials");
  const url = path.startsWith("https://") ? path : `${P.apiBase}${path}`;
  // Next pages (links.next): only at Klaviyo, never an address pointing to another host.
  if (new URL(url).origin !== P.apiBase) throw new ConnectorError(`${NAME} : adresse inattendue`, "definite", undefined, undefined, undefined, "invalid");
  const read = !init.method || init.method === "GET";
  return httpJson(
    deps,
    url,
    {
      ...init,
      headers: {
        Authorization: `Klaviyo-API-Key ${config.apiKey}`,
        revision: P.revision,
        accept: P.mediaType,
        "content-type": P.mediaType,
        ...(init.headers ?? {}),
      },
    },
    what,
    read ? { ...opts, pace: { key: `klaviyo:${String(config.apiKey).slice(-6)}`, ms: P.readPaceMs } } : opts,
  );
}

function attrsOf(a: any): Attributes {
  const out: Attributes = {};
  for (const [k, v] of Object.entries(a?.properties ?? {})) {
    if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[k.toLowerCase()] = v as any;
  }
  if (a?.first_name) out.first_name = a.first_name;
  if (a?.last_name) out.last_name = a.last_name;
  if (a?.locale) out.language = a.locale;
  if (a?.location?.country) out.country = a.location.country;
  if (a?.created) out.subscribed_at = new Date(a.created).toISOString();
  return out;
}

// First message (email channel) of a campaign: GET /api/campaigns/{id}/campaign-messages.
async function messageOf(config: Config, deps: ConnectorDeps, campaignId: string): Promise<any> {
  const res = await call(config, deps, `/api/campaigns/${encodeURIComponent(campaignId)}/campaign-messages`, {}, `${NAME} message`);
  const msg = (res.data ?? [])[0];
  if (!msg?.id) throw new ConnectorError(`${NAME} : message de la campagne introuvable`, "definite", undefined, undefined, 404, "notFound");
  return msg;
}

async function profileCount(config: Config, deps: ConnectorDeps, listId: string): Promise<number | null> {
  const res = await call(config, deps, `/api/lists/${encodeURIComponent(listId)}?additional-fields[list]=profile_count`, {}, `${NAME} liste`);
  const n = res?.data?.attributes?.profile_count;
  return typeof n === "number" ? n : null;
}

export const klaviyoPlatform: PlatformConnector = {
  kind: "platform",
  id: "klaviyo",
  async test(config, deps) {
    const acc = await call(config, deps, "/api/accounts", {}, `${NAME} compte`);
    const a = (acc.data ?? [])[0]?.attributes ?? {};
    const checks: TestCheck[] = [];
    if (config.listId) {
      const list = await call(config, deps, `/api/lists/${encodeURIComponent(config.listId)}?additional-fields[list]=profile_count`, {}, `${NAME} liste`).catch(
        (e) => {
          if (e instanceof ConnectorError && e.status === 404) return null;
          throw e;
        },
      );
      checks.push(
        list?.data
          ? {
              id: "listFound",
              level: "ok",
              vars: { name: String(list.data.attributes?.name ?? config.listId), n: Number(list.data.attributes?.profile_count ?? 0) },
            }
          : { id: "listNotFound", level: "error", vars: { id: config.listId } },
      );
    }
    return { account: String(a.contact_information?.organization_name ?? a.contact_information?.default_sender_email ?? NAME), checks };
  },
  async readAudience(config, deps) {
    const records = [];
    const unsubscribed: string[] = [];
    const base = config.listId ? `/api/lists/${encodeURIComponent(config.listId)}/profiles` : "/api/profiles";
    let next: string | null = `${base}?page[size]=${P.profilesPage}&additional-fields[profile]=subscriptions`;
    while (next) {
      const page: any = await call(config, deps, next, {}, `${NAME} profils`);
      for (const p of page.data ?? []) {
        const email = normalizeEmail(p.attributes?.email);
        if (!email) continue;
        const marketing = p.attributes?.subscriptions?.email?.marketing;
        if (marketing && marketing.can_receive_email_marketing === false) unsubscribed.push(email);
        records.push({ email, attrs: attrsOf(p.attributes) });
      }
      next = typeof page.links?.next === "string" && page.links.next ? page.links.next : null;
    }
    return { records, unsubscribed };
  },
  async pastCampaigns(config, deps) {
    // Revision 2026-07-15: the channel filter is required.
    const res = await call(config, deps, `/api/campaigns?filter=${encodeURIComponent("equals(messages.channel,'email')")}`, {}, `${NAME} campagnes`);
    const sent = (res.data ?? [])
      .filter((c: any) => c.attributes?.status === "Sent")
      .sort((x: any, y: any) => String(y.attributes?.send_time ?? "").localeCompare(String(x.attributes?.send_time ?? "")))
      .slice(0, P.pastCampaigns);
    const out = [];
    for (const c of sent) {
      const msg = await messageOf(config, deps, c.id);
      const tpl = await call(config, deps, `/api/campaign-messages/${encodeURIComponent(msg.id)}/template`, {}, `${NAME} gabarit`);
      const html = tpl?.data?.attributes?.html;
      if (!html) continue;
      const content = msg.attributes?.definition?.content ?? msg.attributes?.content ?? {};
      out.push({
        id: String(c.id),
        name: String(c.attributes?.name ?? ""),
        subject: String(content.subject ?? ""),
        sentAt: c.attributes?.send_time ?? null,
        html,
        text: String(tpl.data.attributes.text ?? ""),
      });
    }
    return out;
  },
  campaigns: {
    async createList(config, deps, { name, size }) {
      // A list with the same name (replayed step) is reused.
      const found = await call(config, deps, `/api/lists?filter=${encodeURIComponent(`equals(name,${JSON.stringify(name)})`)}`, {}, `${NAME} listes`);
      const existing = (found.data ?? []).find((l: any) => l.attributes?.name === name);
      if (existing) return { listId: listRef(existing.id, size) };
      const res = await call(
        config,
        deps,
        "/api/lists",
        { method: "POST", body: JSON.stringify({ data: { type: "list", attributes: { name } } }) },
        `${NAME} liste`,
      );
      return { listId: listRef(res.data.id, size) };
    },
    async addContacts(config, deps, ref, emails) {
      const { id: listId } = parseListRef(ref);
      let missing = 0;
      for (const part of chunk(emails, P.importBatch)) {
        // Bulk import into the list: replayable (a profile already in the list stays there once).
        const job = await call(
          config,
          deps,
          "/api/profile-bulk-import-jobs",
          {
            method: "POST",
            body: JSON.stringify({
              data: {
                type: "profile-bulk-import-job",
                attributes: { profiles: { data: part.map((email) => ({ type: "profile", attributes: { email } })) } },
                relationships: { lists: { data: [{ type: "list", id: listId }] } },
              },
            }),
          },
          `${NAME} import`,
          { retry: true },
        );
        const done = await pollUntil(
          deps,
          () => call(config, deps, `/api/profile-bulk-import-jobs/${encodeURIComponent(job.data.id)}`, {}, `${NAME} import`),
          (r: any) => ["complete", "cancelled"].includes(String(r?.data?.attributes?.status)),
        );
        if (!done) throw targetNotReady(NAME, "import en cours");
        if (done.data.attributes.status === "cancelled")
          throw new ConnectorError(`${NAME} : import annulé`, "definite", undefined, undefined, undefined, "invalid");
        missing += Number(done.data.attributes.failed_count ?? 0);
      }
      return { missing };
    },
    async createCampaign(config, deps, c, ref) {
      // Never a campaign without a target: no fallback to another audience.
      const list = parseListRef(ref);
      const res = await call(
        config,
        deps,
        "/api/campaigns",
        {
          method: "POST",
          body: JSON.stringify({
            data: {
              type: "campaign",
              attributes: {
                name: c.name,
                audiences: { included: [list.id], excluded: [] },
                send_strategy: { method: "immediate" },
                "campaign-messages": {
                  data: [
                    {
                      type: "campaign-message",
                      attributes: {
                        definition: {
                          channel: "email",
                          label: c.name,
                          content: {
                            subject: c.subject,
                            preview_text: c.preheader,
                            from_email: c.fromEmail,
                            from_label: c.fromName,
                            ...(c.replyTo ? { reply_to_email: c.replyTo } : {}),
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          }),
        },
        `${NAME} campagne`,
      );
      return { campaignId: campaignRef(res.data.id, ref!) };
    },
    // Content: CODE template created then assigned to the message (replayable: a new template replaces the old one).
    async setContent(config, deps, ref, c) {
      const { id } = parseCampaignRef(ref);
      const tpl = await call(
        config,
        deps,
        "/api/templates",
        { method: "POST", body: JSON.stringify({ data: { type: "template", attributes: { name: c.name, editor_type: "CODE", html: c.html, text: c.text } } }) },
        `${NAME} gabarit`,
      );
      const msg = await messageOf(config, deps, id);
      await call(
        config,
        deps,
        "/api/campaign-message-assign-template",
        {
          method: "POST",
          body: JSON.stringify({
            data: { type: "campaign-message", id: msg.id, relationships: { template: { data: { type: "template", id: tpl.data.id } } } },
          }),
        },
        `${NAME} contenu`,
      );
    },
    async sendCampaign(config, deps, ref) {
      const { id, listId, expected } = parseCampaignRef(ref);
      // 1. The campaign is a draft that targets this single list, with no exclusion removed.
      const camp = await call(config, deps, `/api/campaigns/${encodeURIComponent(id)}`, {}, `${NAME} campagne`);
      const a = camp?.data?.attributes ?? {};
      if (a.status !== "Draft")
        throw new ConnectorError(
          `${NAME} : la campagne n'est plus un brouillon (${String(a.status)}), envoi refusé`,
          "definite",
          undefined,
          "notDraft",
          undefined,
          "invalid",
        );
      const included: string[] = (a.audiences?.included ?? []).map(String);
      if (included.length !== 1 || included[0] !== listId)
        throw new ConnectorError(
          `${NAME} : la campagne ne vise plus la seule liste de la cohorte, envoi refusé`,
          "definite",
          undefined,
          "targetChanged",
          undefined,
          "invalid",
        );
      const msg = await messageOf(config, deps, id);
      const sendOptions = msg.attributes?.definition?.send_options ?? msg.attributes?.send_options ?? {};
      if (sendOptions.is_ignoring_unsubscribes === true)
        throw new ConnectorError(
          `${NAME} : la campagne écrirait aux désinscrits, envoi refusé`,
          "definite",
          undefined,
          "ignoresUnsubscribes",
          undefined,
          "invalid",
        );
      // 2. Members of the list (unsubscribed included): never more than the cohort.
      const members = await profileCount(config, deps, listId);
      if (members === null) throw targetNotReady(NAME, "nombre de profils de la liste illisible");
      assertTargetSize(NAME, members, expected);
      // 3. Recipient estimate by Klaviyo (unsubscribed and suppressed removed).
      await call(
        config,
        deps,
        "/api/campaign-recipient-estimation-jobs",
        { method: "POST", body: JSON.stringify({ data: { type: "campaign-recipient-estimation-job", id } }) },
        `${NAME} estimation`,
      );
      const job = await pollUntil(
        deps,
        () => call(config, deps, `/api/campaign-recipient-estimation-jobs/${encodeURIComponent(id)}`, {}, `${NAME} estimation`),
        (r: any) => ["complete", "cancelled"].includes(String(r?.data?.attributes?.status)),
      );
      if (!job || job.data.attributes.status !== "complete") throw targetNotReady(NAME, "estimation en cours");
      const est = await call(config, deps, `/api/campaign-recipient-estimations/${encodeURIComponent(id)}`, {}, `${NAME} estimation`);
      assertTargetSize(NAME, est?.data?.attributes?.estimated_recipient_count, expected);
      // 4. Send order (a single attempt: the engine classifies the outcome).
      await call(
        config,
        deps,
        "/api/campaign-send-jobs",
        { method: "POST", body: JSON.stringify({ data: { type: "campaign-send-job", id } }) },
        `${NAME} envoi`,
      );
    },
    async campaignStatus(config, deps, ref) {
      const res = await call(config, deps, `/api/campaigns/${encodeURIComponent(bareId(ref))}`, {}, `${NAME} campagne`);
      return P.campaignStates[String(res?.data?.attributes?.status ?? "")] ?? "unknown";
    },
    async sendTest(config, deps, ref, to) {
      const msg = await messageOf(config, deps, bareId(ref));
      const tpl = await call(config, deps, `/api/campaign-messages/${encodeURIComponent(msg.id)}/template`, {}, `${NAME} gabarit`);
      await call(
        config,
        deps,
        "/api/template-preview-send-jobs",
        {
          method: "POST",
          body: JSON.stringify({
            data: {
              type: "template-preview-send-job",
              attributes: { recipients: [to] },
              relationships: { template: { data: { type: "template", id: tpl.data.id } } },
            },
          }),
        },
        `${NAME} test`,
      );
    },
  },
  async stats(config, deps, ref) {
    if (!ref.campaignId) return {};
    // conversion_metric_id is required: the first metric of the account (conversions are not read).
    const metrics = await call(config, deps, "/api/metrics", {}, `${NAME} métriques`);
    const metricId = (metrics.data ?? [])[0]?.id;
    if (!metricId) return {};
    const res = await call(
      config,
      deps,
      "/api/campaign-values-reports",
      {
        method: "POST",
        body: JSON.stringify({
          data: {
            type: "campaign-values-report",
            attributes: {
              statistics: ["recipients", "delivered", "opens_unique", "clicks_unique", "unsubscribe_uniques", "bounced"],
              timeframe: { key: "last_365_days" },
              conversion_metric_id: metricId,
              filter: `equals(campaign_id,${JSON.stringify(bareId(ref.campaignId))})`,
            },
          },
        }),
      },
      `${NAME} statistiques`,
      { retry: true },
    );
    const s = res?.data?.attributes?.results?.[0]?.statistics ?? {};
    const n = (v: unknown) => (typeof v === "number" ? v : undefined);
    return {
      sent: n(s.recipients),
      delivered: n(s.delivered),
      opens: n(s.opens_unique),
      clicks: n(s.clicks_unique),
      unsubscribes: n(s.unsubscribe_uniques),
      bounces: n(s.bounced),
    };
  },
};
