import { PROVIDERS } from "../../../shared/config.js";
import type { Attributes } from "../../../shared/types.js";
import { normalizeEmail } from "../../cohorts/profiles.js";
import { chunk, ConnectorError, httpJson, type Config, type ConnectorDeps, type HttpOptions, type PlatformConnector, type TestCheck } from "../types.js";
import { assertTargetSize, bareId, campaignRef, listRef, parseCampaignRef, parseListRef, targetNotReady } from "./target.js";

// Customer.io, NEVER TRIED ON A REAL ACCOUNT (unverified): written from docs.customer.io/integrations/api (pages of the operations and their
// OpenAPI specification, read on 22/12/2026), without a test on a real account.
// - App API (Bearer, private key): api.customer.io or api-eu.customer.io. Track API (Basic site_id:key):
//   track.customer.io or track-eu.customer.io. Region chosen by the client.
// - Test: GET /v1/workspaces (workspace name) and, on the Track side, GET /api/v1/accounts/region.
// - Audience: GET /v1/segments/{id}/membership (chosen segment) or POST /v1/customers (filter "email exists"),
//   limit ≤ 1000, continued with "next"; attributes through POST /v1/customers/attributes?id_type=cio_id (≤ 100);
//   attribute "unsubscribed" true = unsubscribed.
// - Target of a cohort: a MANUAL segment created for it (POST /v1/segments), filled through the Track API
//   (POST /api/v1/segments/{id}/add_customers?id_type=email, ≤ 1000): only existing people get in.
// - Send: a one-off broadcast (POST /v1/newsletters, recipients = this single segment, without send_now: draft), then
//   POST /v1/newsletters/{id}/send. Without subscription_topic_id, Customer.io only writes to subscribed people.
// - Before the send: the broadcast is a draft (send_state "drafted", no sent_at) that targets this single segment
//   (recipient_segment_ids); the segment is computed (state "finished"); its number of people
//   (GET /v1/segments/{id}/customer_count) is at most equal to the cohort. Segment being computed or still empty: we
//   wait, we do not send.
// - No documented test send for a one-off broadcast. Statistics: GET /v1/newsletters/{id}/metrics (series).
// - Transactional API ruled out: forbidden for marketing (transactional FAQ) and send_to_unsubscribed
//   is true by default.
// - Rate: App API 10 requests per second, 429 with Retry-After.
// Not documented (to check at the first try): the delay before entering a manual segment, the shape of "from",
// the other values of send_state, the shape of the response of /v1/customers/attributes.

const P = PROVIDERS.customerio;
const NAME = "Customer.io";

function region(config: Config): string {
  const r = String(config.region || "us");
  if (!(P.regions as readonly string[]).includes(r)) throw new ConnectorError(`${NAME} : région inconnue`, "account", undefined, undefined, 400, "invalid");
  return r;
}

function app(config: Config, deps: ConnectorDeps, path: string, init: RequestInit = {}, what = NAME, opts: HttpOptions = {}) {
  if (!config.appApiKey) throw new ConnectorError(`${NAME} : clé manquante`, "account", undefined, undefined, 401, "credentials");
  return httpJson(
    deps,
    `${P.app[region(config)]}${path}`,
    {
      ...init,
      headers: { Authorization: `Bearer ${config.appApiKey}`, accept: "application/json", "content-type": "application/json", ...(init.headers ?? {}) },
    },
    what,
    { pace: { key: `customerio:${String(config.appApiKey).slice(-6)}`, ms: P.readPaceMs }, ...opts },
  );
}

function track(config: Config, deps: ConnectorDeps, path: string, init: RequestInit = {}, what = NAME, opts: HttpOptions = {}) {
  if (!config.siteId || !config.trackApiKey)
    throw new ConnectorError(`${NAME} : identifiants Track manquants`, "account", undefined, undefined, 401, "credentials");
  const basic = Buffer.from(`${config.siteId}:${config.trackApiKey}`).toString("base64");
  return httpJson(
    deps,
    `${P.track[region(config)]}${path}`,
    { ...init, headers: { Authorization: `Basic ${basic}`, accept: "application/json", "content-type": "application/json", ...(init.headers ?? {}) } },
    what,
    opts,
  );
}

const truthy = (v: unknown) => v === true || v === 1 || (typeof v === "string" && ["true", "1"].includes(v.toLowerCase()));

function attrsOf(a: Record<string, unknown>): Attributes {
  const out: Attributes = {};
  for (const [k, v] of Object.entries(a ?? {})) {
    if (k === "email" || k === "unsubscribed" || k === "id" || k === "cio_id") continue;
    if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[k.toLowerCase()] = v as any;
  }
  if (typeof a?.created_at === "number") out.subscribed_at = new Date(Number(a.created_at) * 1000).toISOString();
  return out;
}

async function segmentCount(config: Config, deps: ConnectorDeps, segmentId: string): Promise<number | null> {
  const res = await app(config, deps, `/v1/segments/${encodeURIComponent(segmentId)}/customer_count`, {}, `${NAME} segment`);
  return typeof res?.count === "number" ? res.count : null;
}

export const customerioPlatform: PlatformConnector = {
  kind: "platform",
  id: "customerio",
  async test(config, deps) {
    const ws = await app(config, deps, "/v1/workspaces", {}, `${NAME} espace`);
    // Track credentials checked too: they are used to fill the segments of the send.
    await track(config, deps, "/api/v1/accounts/region", {}, `${NAME} Track`, { retry: true });
    const checks: TestCheck[] = [];
    let contacts: number | undefined;
    if (config.segmentId) {
      const n = await segmentCount(config, deps, config.segmentId).catch((e) => {
        if (e instanceof ConnectorError && e.status === 404) return null;
        throw e;
      });
      if (n === null) checks.push({ id: "listNotFound", level: "error", vars: { id: config.segmentId } });
      else {
        contacts = n;
        checks.push({ id: "listFound", level: "ok", vars: { name: config.segmentId, n } });
      }
    }
    return { account: String((ws.workspaces ?? [])[0]?.name ?? NAME), contacts, checks };
  },
  async readAudience(config, deps) {
    // 1. Identifiers of the people (chosen segment, or all those who have an email).
    const ids: string[] = [];
    let start = "";
    for (;;) {
      const q = `limit=${P.peoplePage}${start ? `&start=${encodeURIComponent(start)}` : ""}`;
      const page = config.segmentId
        ? await app(config, deps, `/v1/segments/${encodeURIComponent(config.segmentId)}/membership?${q}`, {}, `${NAME} personnes`)
        : await app(
            config,
            deps,
            `/v1/customers?${q}`,
            { method: "POST", body: JSON.stringify({ filter: { attribute: { field: "email", operator: "exists" } } }) },
            `${NAME} personnes`,
            { retry: true },
          );
      for (const i of page.identifiers ?? []) if (i?.cio_id) ids.push(String(i.cio_id));
      if (!page.next || !(page.identifiers ?? []).length) break;
      start = String(page.next);
    }
    // 2. Attributes and unsubscribe, in batches of 100.
    const records = [];
    const unsubscribed: string[] = [];
    for (const part of chunk(ids, P.attributesBatch)) {
      const res = await app(
        config,
        deps,
        "/v1/customers/attributes?id_type=cio_id",
        { method: "POST", body: JSON.stringify({ ids: part }) },
        `${NAME} attributs`,
        { retry: true },
      );
      for (const c of res.customers ?? []) {
        const a = c?.attributes ?? {};
        const email = normalizeEmail(c?.identifiers?.email ?? a.email);
        if (!email) continue;
        if (truthy(c?.unsubscribed ?? a.unsubscribed)) unsubscribed.push(email);
        records.push({ email, attrs: attrsOf(a) });
      }
    }
    return { records, unsubscribed };
  },
  async pastCampaigns(config, deps) {
    const res = await app(config, deps, "/v1/newsletters?limit=20&sort=desc", {}, `${NAME} envois`);
    const sent = (res.newsletters ?? []).filter((n: any) => n?.sent_at).slice(0, P.pastCampaigns);
    const out = [];
    for (const n of sent) {
      const contents = await app(config, deps, `/v1/newsletters/${encodeURIComponent(n.id)}/contents`, {}, `${NAME} contenu`);
      const c = (contents.contents ?? [])[0];
      if (!c?.body) continue;
      out.push({
        id: String(n.id),
        name: String(n.name ?? ""),
        subject: String(c.subject ?? ""),
        sentAt: new Date(Number(n.sent_at) * 1000).toISOString(),
        html: String(c.body),
        text: "",
      });
    }
    return out;
  },
  campaigns: {
    async createList(config, deps, { name, size }) {
      const res = await app(
        config,
        deps,
        "/v1/segments",
        { method: "POST", body: JSON.stringify({ segment: { name, description: name } }) },
        `${NAME} segment`,
      );
      return { listId: listRef(res.segment.id, size) };
    },
    async addContacts(config, deps, ref, emails) {
      const { id } = parseListRef(ref);
      for (const part of chunk(emails, P.segmentAddBatch)) {
        // Replayable: adding a person already in the segment has no effect. An unknown address does not get in.
        await track(
          config,
          deps,
          `/api/v1/segments/${encodeURIComponent(id)}/add_customers?id_type=email`,
          { method: "POST", body: JSON.stringify({ ids: part }) },
          `${NAME} segment`,
          { retry: true },
        );
      }
      // Customer.io does not say who is missing: the number is read again before the send.
      return { missing: 0 };
    },
    async createCampaign(config, deps, c, ref) {
      const list = parseListRef(ref);
      const res = await app(
        config,
        deps,
        "/v1/newsletters",
        {
          method: "POST",
          body: JSON.stringify({
            type: "email",
            name: c.name.slice(0, 190),
            subject: c.subject,
            body: c.html,
            body_plain: c.text,
            preheader_text: c.preheader,
            from: c.fromName ? `${c.fromName} <${c.fromEmail}>` : c.fromEmail,
            // This single segment, nothing else. Without send_now or scheduled_at: a draft.
            recipients: { and: [{ or: [{ segment: { id: Number(list.id) } }] }] },
          }),
        },
        `${NAME} envoi`,
      );
      return { campaignId: campaignRef(res.newsletter.id, ref!) };
    },
    // Content set again on the broadcast's variant (PUT /v1/newsletters/{id}/contents/{content_id}): replayable, and the
    // resume after a failure (which goes through this step again) never creates a second one.
    async setContent(config, deps, ref, c) {
      const { id } = parseCampaignRef(ref);
      const n = (await app(config, deps, `/v1/newsletters/${encodeURIComponent(id)}`, {}, `${NAME} envoi`))?.newsletter ?? {};
      const contentId = (n.content_ids ?? [])[0];
      if (contentId === undefined) throw new ConnectorError(`${NAME} : contenu de l'envoi introuvable`, "definite", undefined, undefined, 404, "notFound");
      await app(
        config,
        deps,
        `/v1/newsletters/${encodeURIComponent(id)}/contents/${encodeURIComponent(String(contentId))}`,
        { method: "PUT", body: JSON.stringify({ subject: c.subject, body: c.html }) },
        `${NAME} contenu`,
      );
    },
    async sendCampaign(config, deps, ref) {
      const { id, listId, expected } = parseCampaignRef(ref);
      // 1. Draft that targets this single segment.
      const n = (await app(config, deps, `/v1/newsletters/${encodeURIComponent(id)}`, {}, `${NAME} envoi`))?.newsletter ?? {};
      if (n.sent_at || n.send_state !== "drafted")
        throw new ConnectorError(`${NAME} : l'envoi n'est plus un brouillon, envoi refusé`, "definite", undefined, "notDraft", undefined, "invalid");
      const segs: string[] = (n.recipient_segment_ids ?? []).map(String);
      if (segs.length !== 1 || segs[0] !== listId)
        throw new ConnectorError(
          `${NAME} : l'envoi ne vise plus le seul segment de la cohorte, envoi refusé`,
          "definite",
          undefined,
          "targetChanged",
          undefined,
          "invalid",
        );
      // 2. Segment computed, and not larger than the cohort.
      const seg = (await app(config, deps, `/v1/segments/${encodeURIComponent(listId)}`, {}, `${NAME} segment`))?.segment ?? {};
      if (seg.state !== "finished") throw targetNotReady(NAME, "segment en calcul");
      const count = await segmentCount(config, deps, listId);
      if (count === 0 && expected > 0) throw targetNotReady(NAME, "segment encore vide");
      assertTargetSize(NAME, count, expected);
      // 3. Send order.
      await app(config, deps, `/v1/newsletters/${encodeURIComponent(id)}/send`, { method: "POST" }, `${NAME} envoi`);
    },
    async campaignStatus(config, deps, ref) {
      const n = (await app(config, deps, `/v1/newsletters/${encodeURIComponent(bareId(ref))}`, {}, `${NAME} envoi`))?.newsletter ?? {};
      if (n.sent_at) return "sent";
      return P.campaignStates[String(n.send_state ?? "")] ?? "unknown";
    },
  },
  async stats(config, deps, ref) {
    if (!ref.campaignId) return {};
    const res = await app(
      config,
      deps,
      `/v1/newsletters/${encodeURIComponent(bareId(ref.campaignId))}/metrics?period=months&steps=12&type=email`,
      {},
      `${NAME} statistiques`,
    );
    const s = res?.metric?.series ?? {};
    const sum = (k: string) => (Array.isArray(s[k]) ? s[k].reduce((a: number, v: unknown) => a + (typeof v === "number" ? v : 0), 0) : undefined);
    return {
      sent: sum("sent"),
      delivered: sum("delivered"),
      opens: sum("opened"),
      clicks: sum("clicked"),
      unsubscribes: sum("unsubscribed"),
      bounces: sum("bounced"),
    };
  },
};
