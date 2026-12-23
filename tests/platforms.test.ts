import { pullResult } from "../server/connectors/types.js";
import { describe, expect, it } from "vitest";
import { EXAMPLE } from "../shared/config.js";
import { hasConnector, PLATFORMS, SOURCES } from "../shared/integrations.js";
import { PLATFORM_CONNECTORS, SOURCE_CONNECTORS } from "../server/connectors/registry.js";
import { brevoPlatform } from "../server/connectors/platforms/brevo.js";
import { mailchimpPlatform, mailchimpHost } from "../server/connectors/platforms/mailchimp.js";
import { hubspotPlatform } from "../server/connectors/platforms/hubspot.js";
import { resendPlatform } from "../server/connectors/platforms/resend.js";
import { hubspotCrmSource } from "../server/connectors/sources/hubspot-crm.js";
import { pipedriveSource } from "../server/connectors/sources/pipedrive.js";
import { examplePlatform, exampleSource } from "../server/data/example.js";
import { header, mockFetch } from "./helpers/http.js";

const content = {
  name: "N - C",
  subject: "Objet",
  preheader: "Pré",
  html: "<p>h</p>",
  text: "t",
  fromName: "Marque",
  fromEmail: "news@example.com",
  replyTo: "",
};

describe("catalog and connectors: the declared capabilities are the implemented ones", () => {
  it("each newsletter tool", () => {
    for (const spec of PLATFORMS.filter(hasConnector)) {
      const c = PLATFORM_CONNECTORS.find((x) => x.id === spec.id);
      expect(c, spec.id).toBeTruthy();
      const cap = spec.capabilities;
      expect(!!c!.readAudience, `${spec.id} readAudience`).toBe(cap.readAudience !== "no");
      expect(!!c!.pastCampaigns, `${spec.id} pastCampaigns`).toBe(cap.pastCampaigns !== "no");
      if (cap.send === "direct") expect(c!.direct, spec.id).toBeTruthy();
      if (cap.send === "campaigns") expect(c!.campaigns?.sendCampaign, spec.id).toBeTruthy();
      // Manual mode: never a simulated send.
      if (cap.send === "manual") expect(c!.campaigns && !c!.campaigns.sendCampaign).toBe(true);
      if (cap.sendTest) expect(!!(c!.direct || c!.campaigns?.sendTest), spec.id).toBe(true);
      expect(!!c!.stats, `${spec.id} stats`).toBe(cap.stats.length > 0);
    }
    expect(PLATFORM_CONNECTORS).toHaveLength(PLATFORMS.filter(hasConnector).length);
    // The "coming soon" providers have no connector.
    for (const spec of PLATFORMS.filter((p) => !hasConnector(p))) expect(PLATFORM_CONNECTORS.find((x) => x.id === spec.id)).toBeUndefined();
  });
  it("each source, and Pipedrive is only a source", () => {
    for (const spec of SOURCES)
      expect(
        SOURCE_CONNECTORS.find((x) => x.id === spec.id),
        spec.id,
      ).toBeTruthy();
    expect(SOURCE_CONNECTORS).toHaveLength(SOURCES.length);
    expect(PLATFORMS.some((p) => p.id.includes("pipedrive"))).toBe(false);
  });
});

describe("Brevo (HTTP simulated from developers.brevo.com)", () => {
  it("test, paginated audience with unsubscribes, past campaigns as HTML", async () => {
    const page = (offset: number) =>
      Array.from({ length: offset === 0 ? 1000 : 2 }, (_, i) => ({
        email: `P${offset + i}@Example.com`,
        emailBlacklisted: offset + i === 1,
        attributes: { PRENOM: "Léa", PLAN: "Pro" },
        createdAt: "2025-01-01T00:00:00.000Z",
      }));
    const { deps, calls } = mockFetch((url) => {
      if (url.pathname === "/v3/account") return { body: { companyName: "Marque", email: "a@example.com" } };
      if (url.pathname === "/v3/contacts" && url.searchParams.get("limit") === "1") return { body: { contacts: [], count: 1002 } };
      if (url.pathname === "/v3/contacts") return { body: { contacts: page(Number(url.searchParams.get("offset"))), count: 1002 } };
      if (url.pathname === "/v3/contacts/lists") return { body: { lists: [], count: 4 } };
      if (url.pathname === "/v3/emailCampaigns") return { body: { campaigns: [{ id: 7, name: "Nov", subject: "S", sentDate: "2026-11-01" }], count: 12 } };
      if (url.pathname === "/v3/emailCampaigns/7") return { body: { id: 7, htmlContent: "<html>passé</html>" } };
      return { status: 404, body: {} };
    });
    expect(await brevoPlatform.test({ apiKey: "xkeysib" }, deps)).toMatchObject({ account: "Marque", contacts: 1002, lists: 4, campaigns: 12 });
    expect(header(calls[0].init, "api-key")).toBe("xkeysib");
    const aud = await brevoPlatform.readAudience!({ apiKey: "k" }, deps);
    expect(aud.records).toHaveLength(1002);
    expect(aud.records[0]).toMatchObject({ email: "p0@example.com", attrs: { prenom: "Léa", plan: "Pro" } });
    expect(aud.unsubscribed).toEqual(["p1@example.com"]);
    const past = await brevoPlatform.pastCampaigns!({ apiKey: "k" }, deps);
    expect(past[0].html).toBe("<html>passé</html>");
  });

  it("one list per cohort (folder required, batches of 150), then campaign, send, test and statistics", async () => {
    const { deps, calls } = mockFetch((url, init) => {
      if (url.pathname === "/v3/contacts/folders" && init.method !== "POST") return { body: { folders: [] } };
      if (url.pathname === "/v3/contacts/folders") return { status: 201, body: { id: 3 } };
      if (url.pathname === "/v3/contacts/lists") return { status: 201, body: { id: 41 } };
      if (url.pathname === "/v3/contacts/lists/41/contacts/add") return { status: 201, body: { contacts: { success: [], failure: ["x@example.com"] } } };
      if (url.pathname === "/v3/emailCampaigns" && init.method === "POST") return { status: 201, body: { id: 99 } };
      if (url.pathname === "/v3/emailCampaigns/99/sendNow") return { status: 204, body: undefined };
      if (url.pathname === "/v3/emailCampaigns/99/sendTest") return { status: 204, body: undefined };
      if (url.pathname === "/v3/emailCampaigns/99")
        return {
          body: {
            statistics: { globalStats: { sent: 300, delivered: 296, uniqueViews: 120, uniqueClicks: 30, unsubscriptions: 2, hardBounces: 1, softBounces: 3 } },
          },
        };
      return { status: 404, body: {} };
    });
    const emails = Array.from({ length: 300 }, (_, i) => `p${i}@example.com`);
    const list = await brevoPlatform.campaigns!.createList({ apiKey: "k" }, deps, { name: "N - C", size: emails.length });
    expect(list).toEqual({ listId: "41" });
    expect(await brevoPlatform.campaigns!.addContacts({ apiKey: "k" }, deps, "41", emails)).toEqual({ missing: 2 });
    const listCall = calls.find((c) => c.url.pathname === "/v3/contacts/lists")!;
    expect(listCall.body).toEqual({ name: "N - C", folderId: 3 });
    expect(calls.filter((c) => c.url.pathname.endsWith("/contacts/add")).map((c) => c.body.emails.length)).toEqual([150, 150]);
    const { campaignId } = await brevoPlatform.campaigns!.createCampaign({ apiKey: "k" }, deps, content, "41");
    const create = calls.find((c) => c.url.pathname === "/v3/emailCampaigns" && c.init.method === "POST")!;
    expect(create.body).toMatchObject({
      subject: "Objet",
      previewText: "Pré",
      sender: { name: "Marque", email: "news@example.com" },
      htmlContent: "<p>h</p>",
      recipients: { listIds: [41] },
    });
    await brevoPlatform.campaigns!.sendCampaign!({ apiKey: "k" }, deps, campaignId);
    await brevoPlatform.campaigns!.sendTest!({ apiKey: "k" }, deps, campaignId, "moi@example.com");
    expect(calls.find((c) => c.url.pathname.endsWith("/sendTest"))!.body).toEqual({ emailTo: ["moi@example.com"] });
    expect(await brevoPlatform.stats!({ apiKey: "k" }, deps, { campaignId })).toEqual({
      sent: 300,
      delivered: 296,
      opens: 120,
      clicks: 30,
      unsubscribes: 2,
      bounces: 4,
    });
  });

  it("insufficient credits (402): permanent error", async () => {
    const { deps } = mockFetch(() => ({ status: 402, body: { code: "not_enough_credits" } }));
    await expect(brevoPlatform.campaigns!.sendCampaign!({ apiKey: "k" }, deps, "1")).rejects.toMatchObject({ transient: false });
  });
});

describe("Mailchimp (HTTP simulated from mailchimp.com/developer)", () => {
  it("host taken from the key, Bearer, members and unsubscribes", async () => {
    expect(mailchimpHost("abc-us19")).toBe("https://us19.api.mailchimp.com");
    expect(mailchimpHost("abc")).toBe("https://api.mailchimp.com");
    const { deps, calls } = mockFetch((url) => {
      if (url.pathname === "/3.0/lists" && url.searchParams.get("count") === "1") return { body: { lists: [{ id: "L1" }] } };
      if (url.pathname === "/3.0/lists/L1/members")
        return {
          body: {
            members: [
              {
                email_address: "A@example.com",
                status: "subscribed",
                merge_fields: { FNAME: "Ana", PLAN: "" },
                language: "fr",
                location: { country_code: "FR" },
              },
              { email_address: "b@example.com", status: "unsubscribed", merge_fields: {} },
              { email_address: "c@example.com", status: "cleaned", merge_fields: {} },
            ],
          },
        };
      return { status: 404, body: {} };
    });
    const aud = await mailchimpPlatform.readAudience!({ apiKey: "k-us19" }, deps);
    expect(calls[0].url.host).toBe("us19.api.mailchimp.com");
    expect(header(calls[0].init, "Authorization")).toBe("Bearer k-us19");
    expect(aud.records[0]).toMatchObject({ email: "a@example.com", attrs: { fname: "Ana", language: "fr", country: "FR" } });
    expect(aud.unsubscribed).toEqual(["b@example.com", "c@example.com"]);
  });

  it('static segment in batches of 500, campaign on that segment, content, send, report without "delivered"', async () => {
    const { deps, calls } = mockFetch((url, init) => {
      if (url.pathname === "/3.0/lists/L1/segments") return { body: { id: 55 } };
      if (url.pathname === "/3.0/lists/L1/segments/55")
        return { body: { total_added: init.body ? JSON.parse(String(init.body)).members_to_add.length - 1 : 0 } };
      if (url.pathname === "/3.0/campaigns") return { body: { id: "c9" } };
      if (url.pathname === "/3.0/campaigns/c9/content") return { body: {} };
      if (url.pathname === "/3.0/campaigns/c9/actions/send") return { status: 204, body: undefined };
      if (url.pathname === "/3.0/reports/c9")
        return {
          body: {
            emails_sent: 1000,
            opens: { unique_opens: 400 },
            clicks: { unique_subscriber_clicks: 50 },
            unsubscribed: 3,
            bounces: { hard_bounces: 2, soft_bounces: 1 },
          },
        };
      return { status: 404, body: {} };
    });
    const cfg = { apiKey: "k-us1", audienceId: "L1" };
    const emails = Array.from({ length: 1000 }, (_, i) => `p${i}@example.com`);
    const list = await mailchimpPlatform.campaigns!.createList(cfg, deps, { name: "N", size: emails.length });
    expect(list).toEqual({ listId: "L1:55" });
    expect(await mailchimpPlatform.campaigns!.addContacts(cfg, deps, list.listId, emails)).toEqual({ missing: 2 });
    expect(calls.filter((c) => c.url.pathname === "/3.0/lists/L1/segments/55")).toHaveLength(2);
    const { campaignId } = await mailchimpPlatform.campaigns!.createCampaign(cfg, deps, content, list.listId);
    // Content set after the identifier is saved (a resume does not recreate the campaign).
    await mailchimpPlatform.campaigns!.setContent!(cfg, deps, campaignId, content);
    const create = calls.find((c) => c.url.pathname === "/3.0/campaigns")!;
    expect(create.body).toMatchObject({
      type: "regular",
      recipients: { list_id: "L1", segment_opts: { saved_segment_id: 55 } },
      settings: { subject_line: "Objet", from_name: "Marque", reply_to: "news@example.com" },
    });
    expect(calls.find((c) => c.url.pathname === "/3.0/campaigns/c9/content")!.body).toEqual({ html: "<p>h</p>", plain_text: "t" });
    await mailchimpPlatform.campaigns!.sendCampaign!(cfg, deps, campaignId);
    const stats = await mailchimpPlatform.stats!(cfg, deps, { campaignId });
    expect(stats).toEqual({ sent: 1000, opens: 400, clicks: 50, unsubscribes: 3, bounces: 3 });
    expect(stats.delivered).toBeUndefined();
  });
});

describe("HubSpot Marketing (HTTP simulated from developers.hubspot.com): manual mode", () => {
  it("audience with unsubscribes, MANUAL list filled by identifiers, draft without sending", async () => {
    const { deps, calls } = mockFetch((url, init) => {
      if (url.pathname === "/crm/v3/objects/contacts" && !url.searchParams.get("after"))
        return {
          body: { results: [{ id: "1", properties: { email: "A@example.com", hs_email_optout: "true", firstname: "Ana" } }], paging: { next: { after: "2" } } },
        };
      if (url.pathname === "/crm/v3/objects/contacts") return { body: { results: [{ id: "2", properties: { email: "b@example.com", hs_language: "fr" } }] } };
      if (url.pathname === "/crm/v3/lists") return { body: { list: { listId: "77" } } };
      if (url.pathname === "/crm/v3/objects/contacts/batch/read") {
        const inputs = JSON.parse(String(init.body)).inputs as { id: string }[];
        return { body: { results: inputs.filter((x) => x.id !== "absent@example.com").map((x, i) => ({ id: String(100 + i) })) } };
      }
      if (url.pathname === "/crm/v3/lists/77/memberships/add") return { body: { recordsIdsAdded: [] } };
      if (url.pathname === "/marketing/v3/emails") return { body: { id: "e5" } };
      return { status: 404, body: {} };
    });
    const aud = await hubspotPlatform.readAudience!({ token: "pat" }, deps);
    expect(aud.records.map((r) => r.email)).toEqual(["a@example.com", "b@example.com"]);
    expect(aud.unsubscribed).toEqual(["a@example.com"]);
    const list = await hubspotPlatform.campaigns!.createList({ token: "pat" }, deps, { name: "N", size: 2 });
    expect(list).toEqual({ listId: "77" });
    expect(await hubspotPlatform.campaigns!.addContacts({ token: "pat" }, deps, "77", ["a@example.com", "absent@example.com"])).toEqual({ missing: 1 });
    expect(calls.find((c) => c.url.pathname === "/crm/v3/lists")!.body).toEqual({ name: "N", objectTypeId: "0-1", processingType: "MANUAL" });
    expect(calls.find((c) => c.url.pathname.endsWith("/memberships/add"))!.init.method).toBe("PUT");
    await hubspotPlatform.campaigns!.createCampaign({ token: "pat" }, { ...deps }, { ...content, replyTo: "reponses@example.com" }, "77");
    const email = calls.find((c) => c.url.pathname === "/marketing/v3/emails")!.body;
    // Gap 2 of the report: replyTo = sending address, customReplyTo = "reply-to"; lists as strings.
    expect(email.from).toEqual({ fromName: "Marque", replyTo: "news@example.com", customReplyTo: "reponses@example.com" });
    expect(email.to.contactIlsLists.include).toEqual(["77"]);
    expect(hubspotPlatform.campaigns!.sendCampaign).toBeUndefined();
    expect(header(calls[0].init, "Authorization")).toBe("Bearer pat");
  });
});

describe("Resend (HTTP simulated from resend.com/docs)", () => {
  it("User-Agent required, paginated contacts, statistics by message identifiers", async () => {
    const { deps, calls } = mockFetch((url) => {
      if (url.pathname === "/contacts" && !url.searchParams.get("after"))
        return { body: { data: [{ id: "c1", email: "a@example.com", unsubscribed: false }], has_more: true } };
      if (url.pathname === "/contacts") return { body: { data: [{ id: "c2", email: "b@example.com", unsubscribed: true }], has_more: false } };
      if (url.pathname === "/emails/metrics")
        return { body: { totals: { sent: 2, delivered: 2, unique_opened: 1, unique_clicked: 0, unsubscribed: 0, bounced: 0 } } };
      return { status: 404, body: {} };
    });
    const aud = await resendPlatform.readAudience!({ apiKey: "re" }, deps);
    expect(aud.records).toHaveLength(2);
    expect(aud.unsubscribed).toEqual(["b@example.com"]);
    expect(calls[1].url.searchParams.get("after")).toBe("c1");
    expect(header(calls[0].init, "User-Agent")).toBeTruthy();
    const stats = await resendPlatform.stats!({ apiKey: "re" }, deps, { messageIds: ["m1", "m2"] });
    expect(stats).toMatchObject({ sent: 2, delivered: 2, opens: 1, clicks: 0 });
    // Repeated parameters without brackets (resend.com/docs/api-reference/emails/get-metrics).
    expect(calls.at(-1)!.url.searchParams.getAll("email_id")).toEqual(["m1", "m2"]);
    expect(calls.at(-1)!.url.searchParams.get("metrics")).toContain("unique_opened");
  });
});

describe("CRM sources (simulated HTTP)", () => {
  it("HubSpot CRM: typed and renamed properties", async () => {
    const { deps } = mockFetch((url) => {
      if (url.pathname === "/crm/v3/properties/contacts")
        return {
          body: {
            results: [
              { name: "lifecyclestage", type: "enumeration" },
              { name: "num_associated_deals", type: "number" },
              { name: "createdate", type: "datetime" },
            ],
          },
        };
      if (url.pathname === "/crm/v3/objects/contacts")
        return {
          body: {
            results: [
              { id: "1", properties: { email: "A@example.com", lifecyclestage: "customer", num_associated_deals: "2", createdate: "2025-05-01T10:00:00Z" } },
            ],
          },
        };
      return { status: 404, body: {} };
    });
    const { records } = pullResult(await hubspotCrmSource.pull({ token: "pat" }, deps));
    expect(records[0]).toEqual({ email: "a@example.com", attrs: { lifecycle_stage: "customer", deals_count: 2, contact_since: "2025-05-01T10:00:00.000Z" } });
  });

  it("Pipedrive: company domain, people by cursor, won and open deals", async () => {
    const { deps, calls } = mockFetch((url) => {
      if (url.pathname === "/v1/users/me") return { body: { data: { company_domain: "acme", company_name: "Acme" } } };
      if (url.pathname === "/api/v2/persons" && !url.searchParams.get("cursor"))
        return {
          body: {
            data: [{ id: 1, emails: [{ value: "Lea@Example.com", primary: true }], add_time: "2025-01-02T00:00:00Z", org_id: 9 }],
            additional_data: { next_cursor: "n2" },
          },
        };
      if (url.pathname === "/api/v2/persons")
        return { body: { data: [{ id: 2, emails: [], add_time: "2025-01-02T00:00:00Z" }], additional_data: { next_cursor: null } } };
      if (url.pathname === "/api/v2/deals")
        return {
          body: {
            data: [
              { person_id: 1, status: "won", value: 1200, won_time: "2026-03-01T00:00:00Z" },
              { person_id: 1, status: "open", stage_id: 4, value: 500, update_time: "2026-12-01" },
            ],
          },
        };
      if (url.pathname === "/api/v2/stages") return { body: { data: [{ id: 4, name: "Proposition" }] } };
      return { status: 404, body: {} };
    });
    const { records } = pullResult(await pipedriveSource.pull({ apiToken: "tok" }, deps));
    expect(calls.filter((c) => c.url.host === "acme.pipedrive.com").length).toBeGreaterThan(0);
    expect(header(calls[0].init, "x-api-token")).toBe("tok");
    expect(records).toEqual([
      {
        email: "lea@example.com",
        attrs: {
          contact_since: "2025-01-02T00:00:00.000Z",
          has_organization: true,
          open_deals: 1,
          won_deals: 1,
          won_value: 1200,
          open_deal_stage: "Proposition",
          last_won_at: "2026-03-01T00:00:00.000Z",
        },
      },
    ]);
  });
});

describe("Example (fictional company)", () => {
  it("@example.com addresses and its subdomains only, no real name, unsubscribes, enriched customers", async () => {
    const { deps } = mockFetch(() => ({ body: {} }));
    const aud = await examplePlatform.readAudience!({}, deps);
    expect(aud.records.length).toBe(EXAMPLE.contacts);
    expect(aud.records.every((r) => /@([a-z0-9-]+\.)?example\.com$/.test(r.email))).toBe(true);
    expect(aud.unsubscribed.length).toBeGreaterThan(0);
    const src = pullResult(await exampleSource.pull({}, deps)).records;
    expect(src.length / aud.records.length).toBeGreaterThan(0.6);
    // No real domain in the past campaigns: only example.com and its subdomains.
    const domains = JSON.stringify(await examplePlatform.pastCampaigns!({}, deps)).match(/[a-z0-9.-]+\.(?:com|fr|io|ai|net|org)\b/gi) ?? [];
    expect(domains.filter((d) => !/(^|\.)example\.com$/i.test(d))).toEqual([]);
  });
});
