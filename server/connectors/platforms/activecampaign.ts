import { PROVIDERS } from "../../../shared/config.js";
import { platformSpec } from "../../../shared/integrations.js";
import type { Attributes } from "../../../shared/types.js";
import { normalizeEmail } from "../../cohorts/profiles.js";
import {
  chunk,
  ConnectorError,
  httpJson,
  UNREADABLE_CODE,
  type Config,
  type ConnectorDeps,
  type HttpOptions,
  type PlatformConnector,
  type TestCheck,
} from "../types.js";
import { assertTargetSize, bareId, campaignRef, listRef, parseCampaignRef, parseListRef, pollUntil, targetNotReady } from "./target.js";

// ActiveCampaign, NEVER TRIED ON A REAL ACCOUNT (unverified): written from developers.activecampaign.com (pages /reference/*.md, read on
// 22/12/2026), without a test on a real account.
// - Address: https://<account>.api-us1.com/api/3, "Api-Token" header. Test: GET /users/me.
// - Audience: the subscriber list (listId, required): GET /contacts?listid=&status=1 (active), status=2
//   (unsubscribed) and 3 (bounced); limit ≤ 100, offset.
// - Target of a cohort: a list created for it (POST /lists), filled by POST /import/bulk_import
//   (≤ 250 contacts, subscribe [{ listid }], asynchronous: GET /import/info?batchId=). The import never subscribes
//   an unsubscribed, bounced or excluded contact.
// - Campaign: POST /campaign (type single), PUT /campaigns/{id}/edit (listIds = [this list]),
//   POST /messages and POST /campaignMessages (or PUT /messages/{id} if the message already exists).
// - Before the send: status 0 (draft), no segment, active subscribers of the list
//   (GET /contacts?listid=&status=1, meta.total) at most equal to the cohort; empty list = we wait.
//   Then send date = now (edit scheduledDate) and PUT /campaigns/{id}/enable: the response must say
//   succeeded = 1 (a refusal comes back as HTTP 200 with succeeded = 0).
// - Test: POST /campaigns/test-send. Statistics: GET /campaigns/{id} (send_amt, uniqueopens,
//   subscriberclicks, unsubscribes, hardbounces, softbounces).
// - Rate: 5 requests per second per account, 429 with Retry-After; import: 100 requests per minute.
// Not documented (to check at the first real try): the format of scheduledDate, the exact shape of the response
// of POST /campaign, and the exclusion of unsubscribed contacts by a list campaign (deduced from the status model).

const P = PROVIDERS.activecampaign;
const NAME = "ActiveCampaign";
const URL_PATTERN = new RegExp(platformSpec("activecampaign")!.fields.find((f) => f.key === "apiUrl")!.pattern!);

function base(config: Config): string {
  const url = String(config.apiUrl ?? "").trim();
  // Address entered by the client: only a *.api-us1.com host over https (never another server).
  if (!URL_PATTERN.test(url)) throw new ConnectorError(`${NAME} : adresse de l'API invalide`, "account", undefined, undefined, 400, "invalid");
  return `${url.replace(/\/+$/, "")}${P.apiPath}`;
}

function call(config: Config, deps: ConnectorDeps, path: string, init: RequestInit = {}, what = NAME, opts: HttpOptions = {}) {
  if (!config.apiKey) throw new ConnectorError(`${NAME} : clé manquante`, "account", undefined, undefined, 401, "credentials");
  return httpJson(
    deps,
    `${base(config)}${path}`,
    { ...init, headers: { "Api-Token": config.apiKey, accept: "application/json", "content-type": "application/json", ...(init.headers ?? {}) } },
    what,
    { pace: { key: `activecampaign:${String(config.apiKey).slice(-6)}`, ms: P.readPaceMs }, ...opts },
  );
}

const total = (res: any): number => Number(res?.meta?.total ?? 0);

function attrsOf(c: any): Attributes {
  const out: Attributes = {};
  if (c.firstName) out.first_name = c.firstName;
  if (c.lastName) out.last_name = c.lastName;
  if (c.cdate) {
    const t = Date.parse(c.cdate);
    if (Number.isFinite(t)) out.subscribed_at = new Date(t).toISOString();
  }
  return out;
}

async function contactsOfList(config: Config, deps: ConnectorDeps, listId: string, status: number): Promise<any[]> {
  const out: any[] = [];
  for (let offset = 0; ; offset += P.contactsPage) {
    const page = await call(
      config,
      deps,
      `/contacts?listid=${encodeURIComponent(listId)}&status=${status}&limit=${P.contactsPage}&offset=${offset}`,
      {},
      `${NAME} contacts`,
    );
    const items: any[] = page.contacts ?? [];
    out.push(...items);
    if (items.length < P.contactsPage) return out;
  }
}

async function activeCount(config: Config, deps: ConnectorDeps, listId: string): Promise<number> {
  return total(await call(config, deps, `/contacts?listid=${encodeURIComponent(listId)}&status=1&limit=1`, {}, `${NAME} liste`));
}

async function campaignMessageOf(config: Config, deps: ConnectorDeps, campaignId: string): Promise<any | null> {
  const res = await call(config, deps, `/campaigns/${encodeURIComponent(campaignId)}/campaignMessages`, {}, `${NAME} messages`);
  return (res.campaignMessages ?? [])[0] ?? null;
}

// Send date "now", in ISO 8601 format with offset (format not specified by the documentation).
const isoNow = (deps: ConnectorDeps) =>
  deps
    .now()
    .toISOString()
    .replace(/\.\d{3}Z$/, "+00:00");

function messageBody(c: {
  subject: string;
  preheader: string;
  html: string;
  text: string;
  fromName: string;
  fromEmail: string;
  replyTo: string;
  name: string;
}) {
  return {
    message: {
      name: c.name,
      subject: c.subject,
      preheader_text: c.preheader,
      fromname: c.fromName,
      fromemail: c.fromEmail,
      reply2: c.replyTo || c.fromEmail,
      html: c.html,
      text: c.text,
      format: "mime",
    },
  };
}

export const activecampaignPlatform: PlatformConnector = {
  kind: "platform",
  id: "activecampaign",
  async test(config, deps) {
    const me = await call(config, deps, "/users/me", {}, `${NAME} compte`);
    const lists = await call(config, deps, "/lists?limit=1", {}, `${NAME} listes`);
    const checks: TestCheck[] = [];
    let contacts: number | undefined;
    if (config.listId) {
      const list = await call(config, deps, `/lists/${encodeURIComponent(config.listId)}`, {}, `${NAME} liste`).catch((e) => {
        if (e instanceof ConnectorError && e.status === 404) return null;
        throw e;
      });
      if (list?.list) {
        contacts = await activeCount(config, deps, config.listId);
        checks.push({ id: "listFound", level: "ok", vars: { name: String(list.list.name ?? config.listId), n: contacts } });
      } else checks.push({ id: "listNotFound", level: "error", vars: { id: config.listId } });
    }
    return { account: String(new URL(String(config.apiUrl)).hostname.split(".")[0] || me?.user?.email || NAME), lists: total(lists), contacts, checks };
  },
  async readAudience(config, deps) {
    if (!config.listId) throw new ConnectorError(`${NAME} : liste des abonnés manquante`, "account", undefined, undefined, 400, "invalid");
    const records = [];
    const unsubscribed: string[] = [];
    // List subscription status: 1 active, 2 unsubscribed, 3 bounced.
    for (const status of [1, 2, 3]) {
      for (const c of await contactsOfList(config, deps, config.listId, status)) {
        const email = normalizeEmail(c.email);
        if (!email) continue;
        if (status !== 1) unsubscribed.push(email);
        records.push({ email, attrs: attrsOf(c) });
      }
    }
    return { records, unsubscribed };
  },
  async pastCampaigns(config, deps) {
    const res = await call(config, deps, `/campaigns?filters[status]=5&orders[sdate]=DESC&limit=${P.pastCampaigns}`, {}, `${NAME} campagnes`);
    const out = [];
    for (const c of (res.campaigns ?? []).slice(0, P.pastCampaigns)) {
      const cm = await campaignMessageOf(config, deps, String(c.id));
      if (!cm?.messageid) continue;
      const m = (await call(config, deps, `/messages/${encodeURIComponent(cm.messageid)}`, {}, `${NAME} message`))?.message;
      if (!m?.html) continue;
      out.push({
        id: String(c.id),
        name: String(c.name ?? ""),
        subject: String(m.subject ?? ""),
        sentAt: c.sdate ?? null,
        html: m.html,
        text: String(m.text ?? ""),
      });
    }
    return out;
  },
  campaigns: {
    async createList(config, deps, { name, size }) {
      const res = await call(config, deps, "/lists", { method: "POST", body: JSON.stringify({ list: { name } }) }, `${NAME} liste`);
      return { listId: listRef(res.list.id, size) };
    },
    async addContacts(config, deps, ref, emails) {
      const { id: listId } = parseListRef(ref);
      let missing = 0;
      for (const part of chunk(emails, P.importBatch)) {
        const body = { contacts: part.map((email) => ({ email, subscribe: [{ listid: Number(listId) }] })), exclude_automations: true };
        const res = await call(config, deps, "/import/bulk_import", { method: "POST", body: JSON.stringify(body) }, `${NAME} import`, {
          pace: { key: `activecampaign-import:${String(config.apiKey).slice(-6)}`, ms: P.importPaceMs },
        }).catch((e) => {
          // Same batch resent within 24 hours (replayed step): "Duplicate request detected", already imported.
          if (e instanceof ConnectorError && e.status === 400) return null;
          throw e;
        });
        if (!res?.batchId) continue;
        const info = await pollUntil(
          deps,
          () => call(config, deps, `/import/info?batchId=${encodeURIComponent(res.batchId)}`, {}, `${NAME} import`),
          (r: any) => ["completed", "failed", "interrupted"].includes(String(r?.status)),
        );
        if (!info) throw targetNotReady(NAME, "import en cours");
        if (info.status !== "completed")
          throw new ConnectorError(`${NAME} : import ${String(info.status)}`, "definite", undefined, undefined, undefined, "invalid");
        missing += Array.isArray(info.failure) ? info.failure.length : 0;
      }
      return { missing };
    },
    async createCampaign(config, deps, c, ref) {
      parseListRef(ref);
      const res = await call(config, deps, "/campaign", { method: "POST", body: JSON.stringify({ name: c.name, type: "single" }) }, `${NAME} campagne`);
      const id = res?.id ?? res?.campaign?.id;
      if (!id) throw new ConnectorError(`${NAME} : campagne sans identifiant`, "definite", undefined, undefined, undefined, "unavailable");
      return { campaignId: campaignRef(id, ref!) };
    },
    // Target and content, replayable: the target is set again, the existing message is updated (never a second one).
    async setContent(config, deps, ref, c) {
      const { id, listId } = parseCampaignRef(ref);
      await call(
        config,
        deps,
        `/campaigns/${encodeURIComponent(id)}/edit`,
        {
          method: "PUT",
          body: JSON.stringify({
            listIds: [Number(listId)],
            linkTrackingEnabled: true,
            readTrackingEnabled: true,
            ...(config.addressId ? { addressId: Number(config.addressId) } : {}),
          }),
        },
        `${NAME} campagne`,
      );
      const existing = await campaignMessageOf(config, deps, id);
      if (existing?.messageid) {
        await call(
          config,
          deps,
          `/messages/${encodeURIComponent(existing.messageid)}`,
          { method: "PUT", body: JSON.stringify(messageBody(c)) },
          `${NAME} message`,
        );
        return;
      }
      const msg = await call(config, deps, "/messages", { method: "POST", body: JSON.stringify(messageBody(c)) }, `${NAME} message`);
      await call(
        config,
        deps,
        "/campaignMessages",
        { method: "POST", body: JSON.stringify({ campaignMessage: { campaignid: Number(id), messageid: Number(msg.message.id) } }) },
        `${NAME} message`,
      );
    },
    async sendCampaign(config, deps, ref) {
      const { id, listId, expected } = parseCampaignRef(ref);
      // 1. Draft, without a segment (a segment would change the target).
      const camp = (await call(config, deps, `/campaigns/${encodeURIComponent(id)}`, {}, `${NAME} campagne`))?.campaign ?? {};
      if (String(camp.status) !== "0")
        throw new ConnectorError(
          `${NAME} : la campagne n'est plus un brouillon (statut ${String(camp.status)}), envoi refusé`,
          "definite",
          undefined,
          "notDraft",
          undefined,
          "invalid",
        );
      if (camp.segmentid && String(camp.segmentid) !== "0")
        throw new ConnectorError(`${NAME} : un segment a été ajouté à la campagne, envoi refusé`, "definite", undefined, "targetChanged", undefined, "invalid");
      // 2. Active subscribers of the cohort's list: never more than the cohort; list still empty = import not visible yet.
      const n = await activeCount(config, deps, listId);
      if (n === 0 && expected > 0) throw targetNotReady(NAME, "liste encore vide");
      assertTargetSize(NAME, n, expected);
      // 3. Send date now, then start. A refusal comes back as HTTP 200 with succeeded = 0.
      await call(
        config,
        deps,
        `/campaigns/${encodeURIComponent(id)}/edit`,
        { method: "PUT", body: JSON.stringify({ listIds: [Number(listId)], scheduledDate: isoNow(deps) }) },
        `${NAME} campagne`,
      );
      const res = await call(config, deps, `/campaigns/${encodeURIComponent(id)}/enable`, { method: "PUT" }, `${NAME} envoi`);
      // Response without a readable "succeeded": the start may have happened, so uncertain (never replayed).
      if (res?.succeeded === undefined || res?.succeeded === null || !Number.isFinite(Number(res.succeeded))) {
        throw new ConnectorError(`${NAME} : réponse de mise en route illisible`, "timeout", undefined, UNREADABLE_CODE, undefined, "unavailable");
      }
      if (Number(res.succeeded) !== 1) throw new ConnectorError(`${NAME} : mise en route refusée`, "definite", undefined, "notEnabled", undefined, "invalid");
    },
    async campaignStatus(config, deps, ref) {
      const camp = (await call(config, deps, `/campaigns/${encodeURIComponent(bareId(ref))}`, {}, `${NAME} campagne`))?.campaign ?? {};
      return P.campaignStates[String(camp.status ?? "")] ?? "unknown";
    },
    async sendTest(config, deps, ref, to) {
      const id = bareId(ref);
      const cm = await campaignMessageOf(config, deps, id);
      if (!cm?.messageid) throw new ConnectorError(`${NAME} : message de la campagne introuvable`, "definite", undefined, undefined, 404, "notFound");
      const m = (await call(config, deps, `/messages/${encodeURIComponent(cm.messageid)}`, {}, `${NAME} message`))?.message ?? {};
      await call(
        config,
        deps,
        "/campaigns/test-send",
        { method: "POST", body: JSON.stringify({ campaignId: Number(id), messageId: Number(cm.messageid), subject: String(m.subject ?? ""), toEmail: to }) },
        `${NAME} test`,
      );
    },
  },
  async stats(config, deps, ref) {
    if (!ref.campaignId) return {};
    const c = (await call(config, deps, `/campaigns/${encodeURIComponent(bareId(ref.campaignId))}`, {}, `${NAME} statistiques`))?.campaign ?? {};
    const n = (v: unknown) => (v === undefined || v === null || v === "" || !Number.isFinite(Number(v)) ? undefined : Number(v));
    const hard = n(c.hardbounces);
    const soft = n(c.softbounces);
    return {
      sent: n(c.send_amt),
      opens: n(c.uniqueopens),
      clicks: n(c.subscriberclicks),
      unsubscribes: n(c.unsubscribes),
      bounces: hard === undefined && soft === undefined ? undefined : (hard ?? 0) + (soft ?? 0),
    };
  },
};
