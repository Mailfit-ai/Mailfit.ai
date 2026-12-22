import { PROVIDERS } from "../../../shared/config.js";
import type { Attributes } from "../../../shared/types.js";
import { normalizeEmail } from "../../cohorts/profiles.js";
import { chunk, ConnectorError, httpJson, type Config, type ConnectorDeps, type PlatformConnector, type HttpOptions, type TestCheck } from "../types.js";

// Brevo, API v3 (developers.brevo.com, read on 21/12/2026).
// - Auth: "api-key" header.
// - Audience: GET /contacts (limit ≤ 1000, offset), emailBlacklisted = unsubscribed.
// - Past campaigns: GET /emailCampaigns?status=sent then GET /emailCampaigns/{id} (htmlContent).
// - Send: one list per cohort (POST /contacts/lists, folderId required), adding 150 addresses at a time,
//   POST /emailCampaigns, POST /emailCampaigns/{id}/sendNow, test through /sendTest.
// - Statistics: GET /emailCampaigns/{id}?statistics=globalStats.
// - Campaign state: GET /emailCampaigns/{id}, status field (PROVIDERS.brevo.campaignStates; not tried).
// Warning: campaign routes are limited to about 100 calls per hour on the base plan.
// - Subscriber list (listId): GET /contacts/lists/{id}/contacts (limit ≤ 500); a contact whose
//   listUnsubscribed contains this list is unsubscribed, like emailBlacklisted.
// - Folder and lists: paginated search (limit 50); a list with the same name in our folder is
//   reused (no duplicate when a step is replayed).
// - Errors: { code, message }; unauthorized = key refused, permission_denied = missing permission,
//   not_enough_credits = sending credits used up, account_under_validation = account being validated.
// - Rate: 10 requests per second on contacts (x-sib-ratelimit-* headers): reads are spaced out.

const P = PROVIDERS.brevo;

function classifyBrevo(e: unknown): unknown {
  if (!(e instanceof ConnectorError)) return e;
  if (e.code === "unauthorized") e.reason = "credentials";
  else if (e.code === "permission_denied") e.reason = "permissions";
  else if (e.code === "not_enough_credits" || e.code === "account_under_validation") {
    e.reason = "quota";
    e.kind = "account";
  }
  return e;
}

async function call(config: Config, deps: ConnectorDeps, path: string, init: RequestInit = {}, what = "Brevo", opts: HttpOptions = {}) {
  if (!config.apiKey) throw new ConnectorError("Brevo : clé manquante", "account", undefined, undefined, 401, "credentials");
  const read = !init.method || init.method === "GET";
  try {
    return await httpJson(
      deps,
      `${P.apiBase}${path}`,
      { ...init, headers: { "api-key": config.apiKey, accept: "application/json", "content-type": "application/json", ...(init.headers ?? {}) } },
      what,
      read ? { ...opts, pace: { key: `brevo:${String(config.apiKey).slice(-6)}`, ms: P.readPaceMs } } : opts,
    );
  } catch (e) {
    throw classifyBrevo(e);
  }
}

// Walks through a list paginated by offset (Brevo: limit ≤ 50 for folders and lists).
async function findPaged(config: Config, deps: ConnectorDeps, path: string, key: string, match: (x: any) => boolean, what: string): Promise<any | null> {
  for (let offset = 0; offset < P.maxPagedScan; offset += P.foldersPage) {
    const res = await call(config, deps, `${path}${path.includes("?") ? "&" : "?"}limit=${P.foldersPage}&offset=${offset}`, {}, what).catch((e) => {
      // Empty or new folder: nothing to reuse.
      if (e instanceof ConnectorError && e.status === 404) return {};
      throw e;
    });
    const items: any[] = res[key] ?? [];
    const found = items.find(match);
    if (found) return found;
    if (items.length < P.foldersPage) return null;
  }
  return null;
}

async function folderId(config: Config, deps: ConnectorDeps): Promise<number> {
  if (config.folderId && Number(config.folderId) > 0) return Number(config.folderId);
  const found = await findPaged(config, deps, "/contacts/folders", "folders", (f) => f.name === P.folderName, "Brevo dossiers");
  if (found) return Number(found.id);
  const created = await call(config, deps, `/contacts/folders`, { method: "POST", body: JSON.stringify({ name: P.folderName }) }, "Brevo dossier");
  return Number(created.id);
}

function attrsOf(c: any): Attributes {
  const out: Attributes = {};
  for (const [k, v] of Object.entries(c.attributes ?? {})) {
    if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[k.toLowerCase()] = v as any;
  }
  if (c.createdAt) out.subscribed_at = new Date(c.createdAt).toISOString();
  return out;
}

export const brevoPlatform: PlatformConnector = {
  kind: "platform",
  id: "brevo",
  async test(config, deps) {
    const account = await call(config, deps, "/account", {}, "Brevo compte");
    const contacts = await call(config, deps, "/contacts?limit=1&offset=0", {}, "Brevo contacts");
    const lists = await call(config, deps, "/contacts/lists?limit=1&offset=0", {}, "Brevo listes");
    const campaigns = await call(config, deps, "/emailCampaigns?status=sent&limit=1&offset=0&excludeHtmlContent=true", {}, "Brevo campagnes");
    const checks: TestCheck[] = [];
    if (config.listId) {
      const list = await call(config, deps, `/contacts/lists/${encodeURIComponent(config.listId)}`, {}, "Brevo liste").catch((e) => {
        if (e instanceof ConnectorError && e.status === 404) return null;
        throw e;
      });
      checks.push(
        list
          ? {
              id: "listFound",
              level: "ok",
              vars: { name: String(list.name ?? config.listId), n: Number(list.uniqueSubscribers ?? list.totalSubscribers ?? 0) },
            }
          : { id: "listNotFound", level: "error", vars: { id: config.listId } },
      );
    }
    const senders = await call(config, deps, "/senders", {}, "Brevo expéditeurs").catch(() => null);
    const active = (senders?.senders ?? []).filter((x: any) => x.active === true);
    checks.push(active.length ? { id: "sendersVerified", level: "ok", vars: { n: active.length } } : { id: "sendersNone", level: "warn" });
    return {
      account: account.companyName || account.email,
      contacts: Number(contacts.count ?? 0),
      lists: Number(lists.count ?? 0),
      campaigns: Number(campaigns.count ?? 0),
      checks,
    };
  },
  // Senders of the account: GET /senders (active = verified).
  async senders(config, deps) {
    const res = await call(config, deps, "/senders", {}, "Brevo expéditeurs");
    return (res.senders ?? []).map((x: any) => ({ kind: "email" as const, value: String(x.email ?? "").toLowerCase(), verified: x.active === true }));
  },
  async readAudience(config, deps) {
    const records = [];
    const unsubscribed: string[] = [];
    const listId = config.listId ? Number(config.listId) : null;
    // Subscriber list: only its contacts (limit ≤ 500); otherwise the whole account (limit ≤ 1000).
    const base = listId ? `/contacts/lists/${listId}/contacts` : "/contacts";
    const size = listId ? P.listContactsPage : P.contactsPage;
    for (let offset = 0; ; offset += size) {
      const page = await call(config, deps, `${base}?limit=${size}&offset=${offset}&sort=asc`, {}, "Brevo contacts");
      const contacts: any[] = page.contacts ?? [];
      for (const c of contacts) {
        const email = normalizeEmail(c.email);
        if (!email) continue;
        const listOut = listId !== null && Array.isArray(c.listUnsubscribed) && c.listUnsubscribed.map(Number).includes(listId);
        if (c.emailBlacklisted || listOut) unsubscribed.push(email);
        records.push({ email, attrs: attrsOf(c) });
      }
      if (contacts.length < size) break;
    }
    return { records, unsubscribed };
  },
  async pastCampaigns(config, deps) {
    const list = await call(
      config,
      deps,
      `/emailCampaigns?status=sent&limit=${P.pastCampaigns}&offset=0&sort=desc&excludeHtmlContent=true`,
      {},
      "Brevo campagnes",
    );
    const out = [];
    for (const c of list.campaigns ?? []) {
      const full = await call(config, deps, `/emailCampaigns/${c.id}`, {}, "Brevo campagne");
      if (!full.htmlContent) continue;
      out.push({
        id: String(c.id),
        name: String(c.name ?? ""),
        subject: String(c.subject ?? ""),
        sentAt: c.sentDate ?? null,
        html: full.htmlContent,
        text: "",
      });
    }
    return out;
  },
  campaigns: {
    async createList(config, deps, { name }) {
      const folder = await folderId(config, deps);
      // A list with the same name in our folder (replayed step) is reused.
      const existing = await findPaged(config, deps, `/contacts/folders/${folder}/lists`, "lists", (l) => l.name === name, "Brevo listes");
      if (existing) return { listId: String(existing.id) };
      const list = await call(config, deps, "/contacts/lists", { method: "POST", body: JSON.stringify({ name, folderId: folder }) }, "Brevo liste");
      return { listId: String(list.id) };
    },
    async addContacts(config, deps, listId, emails) {
      let missing = 0;
      for (const part of chunk(emails, P.listAddBatch)) {
        // Adding an address already present has no effect: the step can be replayed safely.
        const res = await call(
          config,
          deps,
          `/contacts/lists/${listId}/contacts/add`,
          { method: "POST", body: JSON.stringify({ emails: part }) },
          "Brevo ajout",
          { retry: true },
        );
        // The docs show { contacts: { success, failure } }; we read both forms.
        const failure = res?.contacts?.failure ?? res?.failure ?? [];
        missing += Array.isArray(failure) ? failure.length : 0;
      }
      return { missing };
    },
    async createCampaign(config, deps, c, listId) {
      const res = await call(
        config,
        deps,
        "/emailCampaigns",
        {
          method: "POST",
          body: JSON.stringify({
            name: c.name,
            subject: c.subject,
            previewText: c.preheader,
            sender: { name: c.fromName, email: c.fromEmail },
            replyTo: c.replyTo || undefined,
            htmlContent: c.html,
            ...(listId ? { recipients: { listIds: [Number(listId)] } } : {}),
          }),
        },
        "Brevo campagne",
      );
      return { campaignId: String(res.id) };
    },
    async updateCampaign(config, deps, campaignId, c) {
      await call(
        config,
        deps,
        `/emailCampaigns/${campaignId}`,
        {
          method: "PUT",
          body: JSON.stringify({ subject: c.subject, previewText: c.preheader, htmlContent: c.html, sender: { name: c.fromName, email: c.fromEmail } }),
        },
        "Brevo campagne",
      );
    },
    async sendCampaign(config, deps, campaignId) {
      await call(config, deps, `/emailCampaigns/${campaignId}/sendNow`, { method: "POST" }, "Brevo envoi");
    },
    // GET /emailCampaigns/{id}: status field (draft, sent, archive, queued, suspended, in_process, inReview).
    async campaignStatus(config, deps, campaignId) {
      const res = await call(config, deps, `/emailCampaigns/${encodeURIComponent(campaignId)}?excludeHtmlContent=true`, {}, "Brevo campagne");
      return P.campaignStates[String(res?.status ?? "")] ?? "unknown";
    },
    async sendTest(config, deps, campaignId, to) {
      await call(config, deps, `/emailCampaigns/${campaignId}/sendTest`, { method: "POST", body: JSON.stringify({ emailTo: [to] }) }, "Brevo test");
    },
    campaignUrl(_config, campaignId) {
      return `${P.campaignEditUrl}${encodeURIComponent(campaignId)}`;
    },
  },
  async stats(config, deps, ref) {
    if (!ref.campaignId) return {};
    const res = await call(config, deps, `/emailCampaigns/${ref.campaignId}?statistics=globalStats&excludeHtmlContent=true`, {}, "Brevo statistiques");
    const g = res?.statistics?.globalStats ?? {};
    const n = (v: unknown) => (typeof v === "number" ? v : undefined);
    const hard = n(g.hardBounces);
    const soft = n(g.softBounces);
    return {
      sent: n(g.sent),
      delivered: n(g.delivered),
      opens: n(g.uniqueViews),
      clicks: n(g.uniqueClicks),
      unsubscribes: n(g.unsubscriptions),
      bounces: hard === undefined && soft === undefined ? undefined : (hard ?? 0) + (soft ?? 0),
    };
  },
};
