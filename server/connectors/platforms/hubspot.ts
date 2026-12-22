import { PROVIDERS, SOURCE_LIMITS } from "../../../shared/config.js";
import type { Attributes } from "../../../shared/types.js";
import { normalizeEmail } from "../../cohorts/profiles.js";
import { chunk, ConnectorError, httpJson, toIso, type Config, type ConnectorDeps, type PlatformConnector, type HttpOptions, type TestCheck } from "../types.js";

// HubSpot Marketing (developers.hubspot.com, read on 21/12/2026).
// - Auth: "Authorization: Bearer <token>". Private apps can no longer be created since
//   26/10/2026 (HubSpot changelog): the client creates a service key (Development > Keys > Service
//   keys), reserved for the super admin or whoever has access to the development tools. The token
//   of an old private app still works.
// - Permissions (scopes): crm.objects.contacts.read, crm.schemas.contacts.read, crm.lists.read,
//   crm.lists.write, crm.segments.read (adding members), marketing.email.read and marketing.email.write
//   (drafts). The test tries each read and names the missing permission (403 MISSING_SCOPES).
// - /v3 paths: still served (end announced for September 2027); the dated paths (2026-09) will
//   replace them.
// - Rate: 100 requests per 10 seconds on the free and Starter plans: calls are spaced out.
// - Audience: GET /crm/v3/objects/contacts (100 per page, cursor paging.next.after).
//   Unsubscribed: property "Unsubscribed from all email" (internal name hs_email_optout, not confirmed by the docs).
// - Past campaigns: GET /marketing/v3/emails; the docs give NO rendered HTML, only
//   content.plainTextVersion: we only take the tone from it.
// - Send: publishing a marketing email through the API requires Marketing Hub Enterprise (or the
//   "transactional emails" add-on). Honest degraded mode: the product creates a MANUAL list per cohort
//   (POST /crm/v3/lists, then PUT /memberships/add) and an email draft; the user pastes the
//   HTML and clicks "Send" in HubSpot. No simulated send.
// - Statistics: GET /marketing/v3/emails/{id}?includeStats=true, stats.counters (sent, open,
//   delivered documented; the other keys are not, so they are not read).

const P = PROVIDERS.hubspot;

export function hubspotCall(config: Config, deps: ConnectorDeps, path: string, init: RequestInit = {}, what = "HubSpot", opts: HttpOptions = {}) {
  if (!config.token) throw new ConnectorError("HubSpot : jeton manquant", "account", undefined, undefined, 401, "credentials");
  return httpJson(
    deps,
    `${P.apiBase}${path}`,
    { ...init, headers: { Authorization: `Bearer ${config.token}`, "content-type": "application/json", ...(init.headers ?? {}) } },
    what,
    // Batch searches and reads (POST) change nothing: redone after a 429.
    {
      retry: opts.retry ?? (init.method === undefined || /\/(search|batch\/read)$/.test(path)),
      pace: { key: `hubspot:${String(config.token).slice(-6)}`, ms: SOURCE_LIMITS.hubspot.paceMs },
    },
  );
}

export async function hubspotContacts(config: Config, deps: ConnectorDeps, properties: string[]) {
  const out: { id: string; properties: Record<string, string | null> }[] & { truncated?: boolean } = [];
  let after: string | undefined;
  do {
    // Bound: beyond maxContacts, the read stops and says so.
    if (out.length >= SOURCE_LIMITS.hubspot.maxContacts) {
      out.truncated = true;
      break;
    }
    const qs = new URLSearchParams({ limit: String(P.contactsPage), properties: properties.join(",") });
    if (after) qs.set("after", after);
    const page = await hubspotCall(config, deps, `/crm/v3/objects/contacts?${qs}`, {}, "HubSpot contacts");
    for (const r of page.results ?? []) out.push({ id: String(r.id), properties: r.properties ?? {} });
    after = page.paging?.next?.after;
  } while (after);
  return out;
}

const AUDIENCE_PROPS = ["email", "firstname", "hs_email_optout", "hs_language", "createdate"];

export const hubspotPlatform: PlatformConnector = {
  kind: "platform",
  id: "hubspot",
  async test(config, deps) {
    const account = await hubspotCall(config, deps, "/account-info/v3/details", {}, "HubSpot compte");
    const contacts = await hubspotCall(
      config,
      deps,
      "/crm/v3/objects/contacts/search",
      { method: "POST", body: JSON.stringify({ limit: 1 }) },
      "HubSpot contacts",
    );
    const checks: TestCheck[] = [{ id: "permissionOk", level: "ok", vars: { permission: "crm.objects.contacts.read" } }];
    // Each useful permission, tried separately: the missing one is named.
    const probe = async (permission: string, path: string, init: RequestInit = {}) => {
      try {
        const r = await hubspotCall(config, deps, path, init, "HubSpot");
        checks.push({ id: "permissionOk", level: "ok", vars: { permission } });
        return r;
      } catch (e) {
        if (!(e instanceof ConnectorError) || e.status !== 403) throw e;
        checks.push({ id: "permissionMissing", level: "warn", vars: { permission } });
        return null;
      }
    };
    await probe("crm.lists.read", "/crm/v3/lists/search", { method: "POST", body: JSON.stringify({ count: 1, offset: 0 }) });
    const emails = await probe("marketing.email.read", "/marketing/v3/emails?limit=1");
    checks.push({ id: "hubspotDrafts", level: "ok" });
    return { account: `Portail ${account.portalId}`, contacts: Number(contacts.total ?? 0), campaigns: Number(emails?.total ?? 0), checks };
  },
  async readAudience(config, deps) {
    const rows = await hubspotContacts(config, deps, AUDIENCE_PROPS);
    const records = [];
    const unsubscribed: string[] = [];
    for (const r of rows) {
      const email = normalizeEmail(r.properties.email);
      if (!email) continue;
      if (String(r.properties.hs_email_optout ?? "").toLowerCase() === "true") unsubscribed.push(email);
      const attrs: Attributes = {};
      if (r.properties.firstname) attrs.first_name = r.properties.firstname;
      if (r.properties.hs_language) attrs.language = r.properties.hs_language;
      if (r.properties.createdate) attrs.subscribed_at = toIso(r.properties.createdate);
      records.push({ email, attrs });
    }
    return { records, unsubscribed };
  },
  async pastCampaigns(config, deps) {
    const res = await hubspotCall(config, deps, `/marketing/v3/emails?limit=${P.pastCampaigns}&isPublished=true&sort=-publishDate`, {}, "HubSpot emails");
    return (res.results ?? [])
      .map((e: any) => ({
        id: String(e.id),
        name: String(e.name ?? ""),
        subject: String(e.subject ?? ""),
        sentAt: e.publishDate ?? null,
        html: "",
        text: String(e.content?.plainTextVersion ?? ""),
      }))
      .filter((e: any) => e.text);
  },
  campaigns: {
    async createList(config, deps, { name }) {
      const created = await hubspotCall(
        config,
        deps,
        "/crm/v3/lists",
        { method: "POST", body: JSON.stringify({ name, objectTypeId: "0-1", processingType: "MANUAL" }) },
        "HubSpot liste",
      );
      return { listId: String(created.list?.listId ?? created.listId) };
    },
    async addContacts(config, deps, listId, emails) {
      let missing = 0;
      for (const part of chunk(emails, P.batchRead)) {
        const read = await hubspotCall(
          config,
          deps,
          "/crm/v3/objects/contacts/batch/read",
          { method: "POST", body: JSON.stringify({ idProperty: "email", properties: ["email"], inputs: part.map((id) => ({ id })) }) },
          "HubSpot contacts",
        );
        const ids: string[] = (read.results ?? []).map((r: any) => String(r.id));
        missing += part.length - ids.length;
        for (const batch of chunk(ids, P.listAddBatch)) {
          // PUT memberships/add: adding a member already present has no effect.
          await hubspotCall(config, deps, `/crm/v3/lists/${listId}/memberships/add`, { method: "PUT", body: JSON.stringify(batch) }, "HubSpot liste", {
            retry: true,
          });
        }
      }
      return { missing };
    },
    async createCampaign(config, deps, c, listId) {
      // Draft: name, subject, sender and list. The HTML is pasted into the HubSpot editor
      // (the API documents no raw HTML field).
      const res = await hubspotCall(
        config,
        deps,
        "/marketing/v3/emails",
        {
          method: "POST",
          body: JSON.stringify({
            name: c.name,
            subject: c.subject,
            // replyTo = sending address (and reply address without customReplyTo); customReplyTo = "reply to".
            from: { fromName: c.fromName, replyTo: c.fromEmail, ...(c.replyTo && c.replyTo !== c.fromEmail ? { customReplyTo: c.replyTo } : {}) },
            // List identifiers expected as strings.
            ...(listId ? { to: { contactIlsLists: { include: [String(listId)], exclude: [] } } } : {}),
          }),
        },
        "HubSpot email",
      );
      return { campaignId: String(res.id) };
    },
    campaignUrl(_config, campaignId) {
      return `${P.campaignEditUrl}${encodeURIComponent(campaignId)}`;
    },
  },
  async stats(config, deps, ref) {
    if (!ref.campaignId) return {};
    const res = await hubspotCall(config, deps, `/marketing/v3/emails/${ref.campaignId}?includeStats=true`, {}, "HubSpot statistiques");
    const c = res.stats?.counters ?? {};
    const n = (v: unknown) => (typeof v === "number" ? v : undefined);
    return { sent: n(c.sent), delivered: n(c.delivered), opens: n(c.open) };
  },
};
