import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../server/db/index.js";
import { Scope } from "../server/db/scope.js";
import { setNewsletterStatus } from "../server/sending/engine.js";
import { campaignRows, initCampaignSends, runCampaigns } from "../server/sending/campaigns.js";
import { klaviyoPlatform } from "../server/connectors/platforms/klaviyo.js";
import { activecampaignPlatform } from "../server/connectors/platforms/activecampaign.js";
import { customerioPlatform } from "../server/connectors/platforms/customerio.js";
import { allowedRecipients, campaignRef, listRef, parseCampaignRef } from "../server/connectors/platforms/target.js";
import { ConnectorError, type ConnectorDeps, type PlatformConnector } from "../server/connectors/types.js";
import { betaOpenFor } from "../server/connections/closed-beta.js";
import { displayOrder, hasConnector, isConnectable, PLATFORMS, platformSpec, SOURCES } from "../shared/integrations.js";
import { UNSUBSCRIBE_TAGS } from "../shared/config.js";
import { mockFetch } from "./helpers/http.js";
import { makeWorld, type World } from "./helpers/world.js";
import { addClosedBetaFixture, BETA_FIXTURE_ID } from "./helpers/closed-beta-fixture.js";

// The seven sending tools opened to everyone on 22/12/2026, never tried on a real account.
const SEVEN = ["postmark", "sendgrid", "mailgun", "mailjet", "klaviyo", "activecampaign", "customerio"];

// Campaign mode, never tried on a real account (unverified): Klaviyo, ActiveCampaign, Customer.io. Fake servers modeled on the official
// documentation (read on 22/12/2026). Key point: a version never goes to more people than its cohort.

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// State of the fake provider, shared by the three: the target has `members` people; `estimate` (Klaviyo);
// `ready`: segment computed, import and estimate finished; `targetOk`: the campaign still targets the only target
// created; `send`: answer to the send order; `after`: state read back from the provider after an uncertain order.
interface FakeState {
  members: number;
  estimate?: number;
  ready: boolean;
  targetOk: boolean;
  draft: boolean;
  send: { status: number; body?: unknown };
  after: "sent" | "draft" | "odd";
}

type Fake = {
  connector: PlatformConnector;
  config: Record<string, string>;
  sendPath: (p: string, m: string) => boolean;
  handler: (s: FakeState, url: URL, init: RequestInit, body: any) => { status?: number; body?: unknown };
};

const KLAVIYO: Fake = {
  connector: klaviyoPlatform,
  config: { apiKey: "pk_test" },
  sendPath: (p) => p === "/api/campaign-send-jobs",
  handler(s, url, init, body) {
    const m = String(init.method ?? "GET");
    const p = url.pathname;
    if (p === "/api/lists" && m === "GET") return { body: { data: [] } };
    if (p === "/api/lists" && m === "POST") return { status: 201, body: { data: { id: "LST1", attributes: { name: body.data.attributes.name } } } };
    if (p === "/api/profile-bulk-import-jobs") return { status: 202, body: { data: { id: "JOB1" } } };
    if (p === "/api/profile-bulk-import-jobs/JOB1")
      return { body: { data: { id: "JOB1", attributes: { status: s.ready ? "complete" : "processing", failed_count: 0 } } } };
    if (p === "/api/campaigns" && m === "POST") return { status: 201, body: { data: { id: "CMP1" } } };
    if (p === "/api/templates") return { status: 201, body: { data: { id: "TPL1" } } };
    if (p === "/api/campaigns/CMP1/campaign-messages")
      return { body: { data: [{ id: "MSG1", attributes: { definition: { channel: "email", content: { subject: "S" } } } }] } };
    if (p === "/api/campaign-message-assign-template") return { body: { data: { id: "MSG1" } } };
    if (p === "/api/campaigns/CMP1") {
      const status = s.after === "sent" && !s.draft ? "Sent" : s.after === "odd" && !s.draft ? "Cancelled: Internal Error" : "Draft";
      return { body: { data: { id: "CMP1", attributes: { status, audiences: { included: s.targetOk ? ["LST1"] : ["LST1", "ALL"], excluded: [] } } } } };
    }
    if (p === "/api/lists/LST1") return { body: { data: { id: "LST1", attributes: { name: "c", profile_count: s.members } } } };
    if (p === "/api/campaign-recipient-estimation-jobs") return { status: 202, body: { data: { id: "CMP1" } } };
    if (p === "/api/campaign-recipient-estimation-jobs/CMP1") return { body: { data: { attributes: { status: s.ready ? "complete" : "processing" } } } };
    if (p === "/api/campaign-recipient-estimations/CMP1") return { body: { data: { attributes: { estimated_recipient_count: s.estimate ?? s.members } } } };
    if (p === "/api/campaign-send-jobs") return s.send;
    return { status: 404, body: { errors: [{ status: 404, code: "not_found" }] } };
  },
};

const ACTIVECAMPAIGN: Fake = {
  connector: activecampaignPlatform,
  config: { apiUrl: "https://compte.api-us1.com", apiKey: "k", listId: "1" },
  sendPath: (p) => p === "/api/3/campaigns/55/enable",
  handler(s, url, init) {
    const m = String(init.method ?? "GET");
    const p = url.pathname.replace(/^\/api\/3/, "");
    if (p === "/lists" && m === "POST") return { status: 201, body: { list: { id: "7" } } };
    if (p === "/import/bulk_import") return { body: { success: 1, batchId: "B1" } };
    if (p === "/import/info") return { body: { status: s.ready ? "completed" : "active", success: [], failure: [] } };
    if (p === "/campaign") return { status: 201, body: { id: 55, name: "c", type: "single" } };
    if (p === "/campaigns/55/edit") return { body: { succeeded: 1 } };
    if (p === "/campaigns/55/campaignMessages") return { body: { campaignMessages: [] } };
    if (p === "/messages" && m === "POST") return { status: 201, body: { message: { id: "9" } } };
    if (p === "/campaignMessages") return { status: 201, body: { campaignMessage: { id: "3" } } };
    if (p === "/campaigns/55") {
      const status = s.draft ? "0" : s.after === "sent" ? "5" : s.after === "odd" ? "4" : "0";
      return { body: { campaign: { id: "55", status, segmentid: s.targetOk ? "0" : "12" } } };
    }
    if (p === "/contacts" && url.searchParams.get("listid") === "7") return { body: { contacts: [], meta: { total: String(s.ready ? s.members : 0) } } };
    if (p === "/campaigns/55/enable") return s.send;
    return { status: 404, body: { message: "No Result found" } };
  },
};

const CUSTOMERIO: Fake = {
  connector: customerioPlatform,
  config: { appApiKey: "sk_us_x", siteId: "site", trackApiKey: "trk", region: "eu" },
  sendPath: (p) => p === "/v1/newsletters/88/send",
  handler(s, url, init) {
    const m = String(init.method ?? "GET");
    const p = url.pathname;
    if (url.host === "track-eu.customer.io" && p === "/api/v1/segments/12/add_customers") return { body: {} };
    if (url.host !== "api-eu.customer.io") return { status: 404, body: {} };
    if (p === "/v1/segments" && m === "POST") return { body: { segment: { id: 12, type: "manual", state: "build" } } };
    if (p === "/v1/newsletters" && m === "POST") return { body: { newsletter: { id: 88, send_state: "drafted", recipient_segment_ids: [12] } } };
    if (p === "/v1/newsletters/88") {
      const sent = !s.draft && s.after === "sent";
      return {
        body: {
          newsletter: {
            id: 88,
            send_state: s.draft || s.after === "draft" ? "drafted" : "odd",
            sent_at: sent ? 1766400000 : null,
            content_ids: [5],
            recipient_segment_ids: s.targetOk ? [12] : [12, 13],
          },
        },
      };
    }
    if (p === "/v1/newsletters/88/contents/5") return { body: { content: { id: 5 } } };
    if (p === "/v1/segments/12") return { body: { segment: { id: 12, state: s.ready ? "finished" : "build" } } };
    if (p === "/v1/segments/12/customer_count") return { body: { count: s.ready ? s.members : 0, segment_id: 12 } };
    if (p === "/v1/newsletters/88/send") return s.send;
    return { status: 404, body: { errors: [{ detail: "not found" }] } };
  },
};

const FAKES: [string, Fake][] = [
  ["Klaviyo", KLAVIYO],
  ["ActiveCampaign", ACTIVECAMPAIGN],
  ["Customer.io", CUSTOMERIO],
];

function setup(fake: Fake, over: Partial<FakeState> = {}) {
  const state: FakeState = {
    members: 2,
    ready: true,
    targetOk: true,
    draft: true,
    send: { status: 202, body: { data: { id: "CMP1" } } },
    after: "draft",
    ...over,
  };
  if (fake === ACTIVECAMPAIGN && !over.send) state.send = { status: 200, body: { succeeded: 1, message: "Campaign updated." } };
  if (fake === CUSTOMERIO && !over.send) state.send = { status: 200, body: {} };
  const db = openDb(":memory:");
  const scope = new Scope(db, "ws");
  const t0 = new Date("2026-12-22T10:00:00Z");
  db.$client
    .prepare(
      "INSERT INTO newsletters (id, workspace_id, name, brief, cohorts, questions, status, created_at, updated_at) VALUES ('nl', 'ws', 'n', '{}', '[]', '[]', 'sending', ?, ?)",
    )
    .run(t0.toISOString(), t0.toISOString());
  const emails = ["a@example.com", "b@example.com"];
  const cohorts = [
    {
      cohortId: "a",
      listName: "Mailfit n a",
      emails,
      content: { name: "n a", subject: "S", preheader: "P", html: "<p>h</p>", text: "h", fromName: "M", fromEmail: "m@example.com", replyTo: "" },
    },
  ];
  initCampaignSends(scope, "nl", [{ cohortId: "a", recipients: emails.length }]);
  const calls: { method: string; path: string; host: string; body: any; headers: Record<string, string> }[] = [];
  const clock = { now: t0 };
  const fetchFn = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: String(init.method ?? "GET"), path: url.pathname, host: url.host, body, headers: (init.headers ?? {}) as Record<string, string> });
    const r = fake.handler(state, url, init, body);
    if (fake.sendPath(url.pathname, String(init.method)) && (r.status ?? 200) < 300) state.draft = false;
    return r.body === undefined ? new Response(null, { status: r.status ?? 204 }) : json(r.body, r.status ?? 200);
  }) as typeof fetch;
  const deps: ConnectorDeps = { fetch: fetchFn, now: () => clock.now, sleep: async () => {} };
  const nl = () => db.$client.prepare("SELECT status, pause_reason AS reason FROM newsletters").get() as { status: string; reason: string | null };
  const run = () => runCampaigns({ scope, newsletterId: "nl", ops: fake.connector.campaigns!, config: fake.config, deps, cohorts, sleep: async () => {} });
  const resume = (afterSeconds: number) => {
    clock.now = new Date(t0.getTime() + afterSeconds * 1000);
    setNewsletterStatus(scope, "nl", "sending", "paused", null);
    return run();
  };
  const sends = () => calls.filter((c) => fake.sendPath(c.path, c.method));
  const row = () => campaignRows(scope, "nl")[0];
  return { state, calls, deps, nl, run, resume, sends, row };
}

describe.each(FAKES)("%s: targeting and recipient count check before the send", (_name, fake) => {
  it("full journey: list or segment created for the cohort, check, a single send order", async () => {
    const t = setup(fake);
    await t.run();
    expect(t.row().status).toBe("sent");
    expect(t.sends()).toHaveLength(1);
    // The expected size travels in the stored identifier.
    expect(parseCampaignRef(t.row().campaignId!).expected).toBe(2);
    expect(t.nl().status).toBe("done");
  });

  it("target larger than the cohort: NO send, clean failure", async () => {
    const t = setup(fake, { members: 3 });
    await t.run();
    expect(t.sends()).toHaveLength(0);
    expect(t.row().status).toBe("failed");
    expect(t.row().error).toContain("3 destinataires pour 2 attendus");
    // Resume: the same check still refuses.
    await t.resume(600);
    expect(t.sends()).toHaveLength(0);
  });

  it("target not ready yet at the provider (segment being computed, import or estimate in progress): we wait, nothing goes out", async () => {
    const t = setup(fake, { ready: false });
    await t.run();
    expect(t.sends()).toHaveLength(0);
    expect(t.nl().status).toBe("paused");
    expect(["list_created", "campaign_ready"]).toContain(t.row().status);
    // Ready later: the resume sends, once.
    t.state.ready = true;
    await t.resume(600);
    expect(t.sends()).toHaveLength(1);
    expect(t.row().status).toBe("sent");
  });

  it("the campaign no longer targets the only target created (target changed at the provider): no send", async () => {
    const t = setup(fake, { targetOk: false });
    await t.run();
    expect(t.sends()).toHaveLength(0);
    expect(t.row().status).toBe("failed");
  });

  it("clean 4xx refusal on the send order: failure, never uncertain", async () => {
    const t = setup(fake, { send: { status: 400, body: { errors: [{ code: "invalid" }] } } });
    await t.run();
    expect(t.sends()).toHaveLength(1);
    expect(t.row().status).toBe("failed");
  });

  it("429 on the send order: nothing went out, campaign ready and send paused", async () => {
    const t = setup(fake, { send: { status: 429, body: {} } });
    await t.run();
    expect(t.row().status).toBe("campaign_ready");
    expect(t.nl()).toEqual({ status: "paused", reason: "rate" });
  });

  it('5xx on the send order: uncertain; read back as "sent" at the provider: no second order', async () => {
    const t = setup(fake, { send: { status: 503, body: {} } });
    await t.run();
    expect(t.row().status).toBe("uncertain");
    expect(t.nl()).toEqual({ status: "paused", reason: "providerCheck" });
    t.state.draft = false;
    t.state.after = "sent";
    await t.resume(600);
    expect(t.sends()).toHaveLength(1);
    expect(t.row().status).toBe("sent");
  });

  it("5xx then ambiguous state at the provider: stays uncertain, never resent", async () => {
    const t = setup(fake, { send: { status: 502, body: {} } });
    await t.run();
    t.state.draft = false;
    t.state.after = "odd";
    await t.resume(600);
    expect(t.sends()).toHaveLength(1);
    expect(t.row().status).toBe("uncertain");
    expect(t.nl()).toEqual({ status: "attention", reason: "uncertain" });
  });

  it("timeout on the send order: uncertain", async () => {
    const t = setup(fake);
    const ops = fake.connector.campaigns!;
    const orig = t.deps.fetch;
    t.deps.fetch = (async (input: any, init: RequestInit = {}) => {
      if (fake.sendPath(new URL(String(input)).pathname, String(init.method))) throw Object.assign(new Error("délai"), { name: "TimeoutError" });
      return orig(input, init);
    }) as typeof fetch;
    expect(ops.sendCampaign).toBeTruthy();
    await t.run();
    expect(t.row().status).toBe("uncertain");
  });

  it('unreadable 2xx answer on the send order: uncertain (never a replayed "failure"); read back as "sent": no second order', async () => {
    const t = setup(fake);
    const orig = t.deps.fetch;
    t.deps.fetch = (async (input: any, init: RequestInit = {}) => {
      const res = await orig(input, init);
      return fake.sendPath(new URL(String(input)).pathname, String(init.method)) ? new Response("<html>passerelle</html>", { status: 200 }) : res;
    }) as typeof fetch;
    await t.run();
    expect(t.sends()).toHaveLength(1);
    expect(t.row().status).toBe("uncertain");
    t.state.after = "sent";
    await t.resume(600);
    expect(t.sends()).toHaveLength(1);
    expect(t.row().status).toBe("sent");
  });

  it("unexpected exception on the send order (cut body): uncertain, never replayed while the state is ambiguous", async () => {
    const t = setup(fake);
    const orig = t.deps.fetch;
    t.deps.fetch = (async (input: any, init: RequestInit = {}) => {
      if (fake.sendPath(new URL(String(input)).pathname, String(init.method))) {
        await orig(input, init);
        return { ok: true, status: 200, headers: new Headers(), text: async () => Promise.reject(new TypeError("terminated")) } as unknown as Response;
      }
      return orig(input, init);
    }) as typeof fetch;
    await t.run();
    expect(t.row().status).toBe("uncertain");
    t.state.after = "odd";
    await t.resume(600);
    expect(t.sends()).toHaveLength(1);
    expect(t.row().status).toBe("uncertain");
  });

  it("campaign identifier without target or size (old format): send refused", async () => {
    const t = setup(fake);
    await expect(fake.connector.campaigns!.sendCampaign!(fake.config, t.deps, "55")).rejects.toBeInstanceOf(ConnectorError);
    expect(t.sends()).toHaveLength(0);
  });

  it("never a campaign without a target: createCampaign refuses a missing list", async () => {
    const t = setup(fake);
    const content = { name: "n", subject: "S", preheader: "", html: "<p/>", text: "", fromName: "M", fromEmail: "m@example.com", replyTo: "" };
    await expect(fake.connector.campaigns!.createCampaign(fake.config, t.deps, content, null)).rejects.toBeInstanceOf(ConnectorError);
  });
});

describe("Klaviyo: API details", () => {
  it("headers, campaign that targets only the list, estimate larger than expected = no send", async () => {
    const t = setup(KLAVIYO, { members: 2, estimate: 5 });
    await t.run();
    const create = t.calls.find((c) => c.path === "/api/campaigns" && c.method === "POST")!;
    expect(create.headers.revision).toBe("2026-07-15");
    expect(create.headers.Authorization).toBe("Klaviyo-API-Key pk_test");
    expect(create.body.data.attributes.audiences).toEqual({ included: ["LST1"], excluded: [] });
    expect(t.calls.find((c) => c.path === "/api/profile-bulk-import-jobs")!.body.data.relationships.lists.data).toEqual([{ type: "list", id: "LST1" }]);
    expect(t.sends()).toHaveLength(0);
    expect(t.row().error).toContain("5 destinataires");
  });

  it("audience: unsubscribed and suppressed read, pages followed, never another host", async () => {
    let page = 0;
    const { deps } = mockFetch((_url) => {
      page++;
      if (page === 1)
        return {
          body: {
            data: [
              {
                attributes: {
                  email: "A@Example.com",
                  first_name: "Léa",
                  properties: { plan: "Pro" },
                  subscriptions: { email: { marketing: { can_receive_email_marketing: true } } },
                },
              },
              { attributes: { email: "b@example.com", subscriptions: { email: { marketing: { can_receive_email_marketing: false } } } } },
            ],
            links: { next: "https://a.klaviyo.com/api/profiles?page[cursor]=x" },
          },
        };
      return { body: { data: [{ attributes: { email: "c@example.com" } }], links: { next: null } } };
    });
    const aud = await klaviyoPlatform.readAudience!({ apiKey: "k" }, deps);
    expect(aud.records.map((r) => r.email)).toEqual(["a@example.com", "b@example.com", "c@example.com"]);
    expect(aud.records[0].attrs).toMatchObject({ first_name: "Léa", plan: "Pro" });
    expect(aud.unsubscribed).toEqual(["b@example.com"]);
    const evil = mockFetch(() => ({ body: { data: [], links: { next: "https://ailleurs.example/api/profiles" } } }));
    await expect(klaviyoPlatform.readAudience!({ apiKey: "k" }, evil.deps)).rejects.toThrow(/adresse inattendue/);
    expect(evil.calls).toHaveLength(1);
  });

  it("statistics and state", async () => {
    const { deps, calls } = mockFetch((url) => {
      if (url.pathname === "/api/metrics") return { body: { data: [{ id: "M1" }] } };
      if (url.pathname === "/api/campaign-values-reports")
        return {
          body: {
            data: {
              attributes: {
                results: [{ statistics: { recipients: 10, delivered: 9, opens_unique: 5, clicks_unique: 2, unsubscribe_uniques: 1, bounced: 1 } }],
              },
            },
          },
        };
      if (url.pathname === "/api/campaigns/CMP1") return { body: { data: { attributes: { status: "Sending" } } } };
      return { status: 404, body: {} };
    });
    expect(await klaviyoPlatform.stats!({ apiKey: "k" }, deps, { campaignId: "CMP1~LST1~2" })).toEqual({
      sent: 10,
      delivered: 9,
      opens: 5,
      clicks: 2,
      unsubscribes: 1,
      bounces: 1,
    });
    expect(calls.find((c) => c.url.pathname === "/api/campaign-values-reports")!.body.data.attributes.filter).toBe('equals(campaign_id,"CMP1")');
    expect(await klaviyoPlatform.campaigns!.campaignStatus!({ apiKey: "k" }, deps, "CMP1~LST1~2")).toBe("sending");
  });
});

describe("ActiveCampaign: API details", () => {
  it("account URL: only https://<account>.api-us1.com", async () => {
    const { deps, calls } = mockFetch(() => ({ body: {} }));
    for (const apiUrl of ["http://compte.api-us1.com", "https://169.254.169.254", "https://compte.api-us1.com.ailleurs.example", "https://a.b.api-us1.com"]) {
      await expect(activecampaignPlatform.test({ apiUrl, apiKey: "k", listId: "1" }, deps)).rejects.toThrow(/adresse de l'API invalide/);
    }
    expect(calls).toHaveLength(0);
  });

  it("audience: active, unsubscribed and bounced from the list; refused start (succeeded 0) = failure", async () => {
    const { deps } = mockFetch((url) => {
      const st = url.searchParams.get("status");
      if (url.pathname === "/api/3/contacts")
        return {
          body: {
            contacts: st === "1" ? [{ email: "a@example.com", firstName: "Léa" }] : st === "2" ? [{ email: "b@example.com" }] : [{ email: "c@example.com" }],
            meta: { total: "1" },
          },
        };
      return { status: 404, body: {} };
    });
    const aud = await activecampaignPlatform.readAudience!(ACTIVECAMPAIGN.config, deps);
    expect(aud.records.map((r) => r.email)).toEqual(["a@example.com", "b@example.com", "c@example.com"]);
    expect(aud.unsubscribed).toEqual(["b@example.com", "c@example.com"]);
    const t = setup(ACTIVECAMPAIGN, { send: { status: 200, body: { succeeded: 0, message: "Campaign not updated." } } });
    await t.run();
    expect(t.row().status).toBe("failed");
  });

  it("the existing message is updated instead of creating a second one (replayed step)", async () => {
    const { deps, calls } = mockFetch((url, _init) => {
      if (url.pathname === "/api/3/campaigns/55/campaignMessages") return { body: { campaignMessages: [{ messageid: "9" }] } };
      return { body: {} };
    });
    await activecampaignPlatform.campaigns!.setContent!(ACTIVECAMPAIGN.config, deps, campaignRef(55, listRef(7, 2)), {
      name: "n",
      subject: "S",
      preheader: "",
      html: "<p/>",
      text: "",
      fromName: "M",
      fromEmail: "m@example.com",
      replyTo: "",
    });
    expect(calls.some((c) => c.url.pathname === "/api/3/messages/9" && c.init.method === "PUT")).toBe(true);
    expect(calls.some((c) => c.url.pathname === "/api/3/messages" && c.init.method === "POST")).toBe(false);
    expect(calls.find((c) => c.url.pathname === "/api/3/campaigns/55/edit")!.body.listIds).toEqual([7]);
  });
});

describe("ActiveCampaign: start without a readable answer", () => {
  it('200 without "succeeded": uncertain, never a replayed "failure"', async () => {
    const t = setup(ACTIVECAMPAIGN, { send: { status: 200, body: {} } });
    await t.run();
    expect(t.sends()).toHaveLength(1);
    expect(t.row().status).toBe("uncertain");
  });
});

describe("Customer.io: API details", () => {
  it("one-off send as a draft that targets only the segment; segment filled through the Track API", async () => {
    const t = setup(CUSTOMERIO);
    await t.run();
    const create = t.calls.find((c) => c.path === "/v1/newsletters" && c.method === "POST")!;
    expect(create.body.recipients).toEqual({ and: [{ or: [{ segment: { id: 12 } }] }] });
    expect(create.body.send_now).toBeUndefined();
    const add = t.calls.find((c) => c.path.endsWith("/add_customers"))!;
    expect(add.host).toBe("track-eu.customer.io");
    expect(add.headers.Authorization).toBe(`Basic ${Buffer.from("site:trk").toString("base64")}`);
    expect(add.body.ids).toEqual(["a@example.com", "b@example.com"]);
  });

  it('audience: paginated identifiers then attributes; "unsubscribed" true = unsubscribed', async () => {
    const { deps } = mockFetch((url) => {
      if (url.pathname === "/v1/customers")
        return url.searchParams.get("start")
          ? { body: { identifiers: [{ cio_id: "c2" }], next: "" } }
          : { body: { identifiers: [{ cio_id: "c1" }], next: "n1" } };
      if (url.pathname === "/v1/customers/attributes")
        return {
          body: {
            customers: [
              { identifiers: { email: "A@example.com", cio_id: "c1" }, attributes: { email: "a@example.com", first_name: "Léa", unsubscribed: "false" } },
              { identifiers: { email: "b@example.com", cio_id: "c2" }, attributes: { unsubscribed: "true" } },
            ],
          },
        };
      return { status: 404, body: {} };
    });
    const aud = await customerioPlatform.readAudience!({ ...CUSTOMERIO.config, region: "us" }, deps);
    expect(aud.records.map((r) => r.email)).toEqual(["a@example.com", "b@example.com"]);
    expect(aud.records[0].attrs.first_name).toBe("Léa");
    expect(aud.unsubscribed).toEqual(["b@example.com"]);
  });
});

describe("targets and closed beta", () => {
  it("identifiers: the expected size travels with the target; a dubious identifier is refused", () => {
    expect(campaignRef("CMP1", listRef("LST1", 40))).toBe("CMP1~LST1~40");
    expect(parseCampaignRef("CMP1~LST1~40")).toEqual({ id: "CMP1", listId: "LST1", expected: 40 });
    for (const bad of ["CMP1", "CMP1~LST1", "CMP1~LST1~-1", "CMP1~LST1~2.5", "CMP1~LST1~x", "CMP1~L/1~2", "CMP1~LST1~2~9"])
      expect(() => parseCampaignRef(bad)).toThrow(ConnectorError);
    expect(allowedRecipients(100)).toBe(100);
  });

  it("unsubscribe tags specific to each tool", () => {
    expect(UNSUBSCRIBE_TAGS.klaviyo).toBe("{% unsubscribe_link %}");
    expect(UNSUBSCRIBE_TAGS.activecampaign).toBe("%UNSUBSCRIBELINK%");
    expect(UNSUBSCRIBE_TAGS.customerio).toBe("{% unsubscribe_url %}");
  });

  it('isConnectable: closed beta only for an allowed organization (test entry); "soon" never; the seven are open', () => {
    const fixture = { availability: "beta" as const, closedBeta: true };
    expect(isConnectable(fixture)).toBe(false);
    expect(isConnectable(fixture, { betaOpen: true })).toBe(true);
    expect(hasConnector(fixture)).toBe(true);
    expect(isConnectable({ availability: "beta" })).toBe(true);
    expect(isConnectable(platformSpec("loops")!, { betaOpen: true })).toBe(false);
    expect(hasConnector(platformSpec("loops")!)).toBe(false);
    for (const id of SEVEN) {
      const spec = platformSpec(id)!;
      expect(spec.availability, id).toBeUndefined();
      expect(spec.closedBeta, id).toBeUndefined();
      expect(spec.unverified, id).toBe(true);
      expect(isConnectable(spec), id).toBe(true);
    }
    // No real tool in beta (closed or not): the whole platform is.
    expect([...PLATFORMS, ...SOURCES].filter((p) => p.availability === "beta" || p.closedBeta)).toEqual([]);
    // Never tried: placed after the other available ones, before the "coming soon" ones.
    const order = displayOrder(PLATFORMS.filter((p) => !p.example)).map((p) => p.id);
    expect(order.indexOf("klaviyo")).toBeGreaterThan(order.indexOf("brevo"));
    expect(order.indexOf("loops")).toBe(order.length - 1);
    expect(betaOpenFor({ betaOrgs: ["org1"] }, "org1")).toBe(true);
    expect(betaOpenFor({ betaOrgs: ["org1"] }, "org2")).toBe(false);
    expect(betaOpenFor({ betaOrgs: [] }, "")).toBe(false);
  });
});

describe("closed beta through the API (mechanism kept, test entry)", () => {
  let world: World;
  let fixture: ReturnType<typeof addClosedBetaFixture> | null = null;
  afterEach(async () => {
    fixture?.remove();
    fixture = null;
    await world?.close();
  });

  it("organization not allowed: connection refused like an unknown tool; allowed: the connector is called", async () => {
    fixture = addClosedBetaFixture("klaviyo");
    const hits: string[] = [];
    const fetch = (async (input: any) => {
      hits.push(String(input));
      return json({ data: [{ attributes: { contact_information: { organization_name: "Marque" } } }] });
    }) as typeof globalThis.fetch;
    const betaOrgs: string[] = [];
    world = await makeWorld({ deps: { fetch }, runtime: { betaOrgs } });
    const c = world.client();
    const acc = await c.register("o@beta.example", { name: "Bêta" });
    expect((await c.ok("GET", "/api/account")).betaOpen).toBe(false);
    const refused = await c.post("/api/connections/test", { provider: BETA_FIXTURE_ID, config: { apiKey: "pk_x" } });
    expect(refused.status).toBe(400);
    expect(hits).toHaveLength(0);
    // Interest still possible ("we will let you know when it opens").
    await c.ok("POST", "/api/interests", { provider: BETA_FIXTURE_ID });
    betaOrgs.push(acc.organization.id);
    expect((await c.ok("GET", "/api/account")).betaOpen).toBe(true);
    const ok = await c.ok("POST", "/api/connections/test", { provider: BETA_FIXTURE_ID, config: { apiKey: "pk_x" } });
    expect(ok).toMatchObject({ ok: true, facts: { account: "Marque" } });
    expect(hits[0]).toBe("https://a.klaviyo.com/api/accounts");
    // Creation and reconnection through the routes: refused as soon as the organization leaves BETA_ORGS.
    const create = { provider: BETA_FIXTURE_ID, label: "Fiche", config: { apiKey: "pk_x" } };
    betaOrgs.length = 0;
    const refusedCreate = await c.post("/api/connections", create);
    expect(refusedCreate.status).toBe(400);
    betaOrgs.push(acc.organization.id);
    const conn = await c.ok("POST", "/api/connections", create);
    expect(conn.provider).toBe(BETA_FIXTURE_ID);
    await c.ok("POST", `/api/connections/${conn.id}/disconnect`);
    betaOrgs.length = 0;
    const closed = await c.post(`/api/connections/${conn.id}/reconnect`, { config: create.config });
    expect(closed.status).toBe(400);
    expect(closed.json).toEqual(refusedCreate.json);
    betaOrgs.push(acc.organization.id);
    expect((await c.ok("POST", `/api/connections/${conn.id}/reconnect`, { config: create.config })).id).toBe(conn.id);
  });

  it('Klaviyo connects without BETA_ORGS; /api/meta says nothing about "never tried" or beta', async () => {
    const fetch = (async () => json({ data: [{ attributes: { contact_information: { organization_name: "Marque" } } }] })) as typeof globalThis.fetch;
    world = await makeWorld({ deps: { fetch } });
    const c = world.client();
    await c.register("o@ouvert.example", { name: "Ouvert" });
    expect((await c.ok("GET", "/api/account")).betaOpen).toBe(false);
    expect(await c.ok("POST", "/api/connections/test", { provider: "klaviyo", config: { apiKey: "pk_x" } })).toMatchObject({ ok: true });
    // No interest possible anymore: the tool connects.
    expect((await c.post("/api/interests", { provider: "klaviyo" })).status).toBe(400);
    const meta = await c.ok("GET", "/api/meta");
    const text = JSON.stringify(meta);
    expect(text).not.toContain("unverified");
    expect(text).not.toContain('"beta"');
    expect(meta.platforms.find((p: any) => p.id === "klaviyo").availability).toBeUndefined();
  });
});
