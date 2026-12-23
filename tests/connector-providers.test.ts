import { afterEach, describe, expect, it } from "vitest";
import { mockFetch, header } from "./helpers/http.js";
import { pullResult, retryAfterOf, ConnectorError } from "../server/connectors/types.js";
import { activeHoursOf, buildActivityQuery, buildPersonsQuery, posthogSource, utcOffsetHours } from "../server/connectors/sources/posthog.js";
import { mongodbSource, setMongoClientFactory, type MongoLike } from "../server/connectors/sources/mongodb.js";
import { stripeSource } from "../server/connectors/sources/stripe.js";
import { pipedriveSource } from "../server/connectors/sources/pipedrive.js";
import { csvSource, parseCsvDetailed } from "../server/connectors/sources/csv.js";
import { resendPlatform, classify } from "../server/connectors/platforms/resend.js";
import { sesPlatform, setSesClientFactory } from "../server/connectors/platforms/ses.js";
import { brevoPlatform } from "../server/connectors/platforms/brevo.js";
import { mailchimpPlatform } from "../server/connectors/platforms/mailchimp.js";
import { hubspotPlatform } from "../server/connectors/platforms/hubspot.js";
import { providerFieldMap, translateTags } from "../server/render/merge.js";
import { isConnectable, MERGE_SYNTAXES, PLATFORMS } from "../shared/integrations.js";
import { UNSUBSCRIBE_TAGS } from "../shared/config.js";

// Simulated responses modeled on the official documentation read on 21/12/2026 (see each connector).

const ID1 = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const ID2 = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";

describe("PostHog: aggregated, bounded read, paginated by key", () => {
  it("people through the persons table (no OFFSET), activity over a bounded window", () => {
    const q = buildPersonsQuery(10000, ID1);
    expect(q).toMatch(/FROM persons/);
    expect(q).toMatch(/id > toUUID\('0190a1b2/);
    expect(q).toMatch(/LIMIT 10000/);
    expect(q).not.toMatch(/OFFSET/);
    const a = buildActivityQuery([ID1, "pas-un-uuid' OR 1=1"]);
    expect(a).toMatch(/INTERVAL 30 DAY/);
    expect(a).toContain(`'${ID1}'`);
    expect(a).not.toContain("OR 1=1");
    expect(() => buildPersonsQuery(10, "x' OR 1=1")).toThrow();
  });

  it("time zone, country, last activity and activity hours in local time", async () => {
    const { deps, calls } = mockFetch((_u, init) => {
      const q = JSON.parse(String(init.body)).query.query as string;
      if (q.includes("FROM persons"))
        return {
          body: {
            columns: ["id", "email", "last_seen_at", "timezone", "country", "city"],
            results: [
              [ID1, "jean@example.com", "2026-12-20T10:00:00Z", "Europe/Paris", "FR", "Marseille"],
              [ID2, "ana@example.com", null, null, "BR", null],
            ],
          },
        };
      return {
        body: {
          columns: ["person_id", "hour", "weekend", "events"],
          results: [
            [ID1, 8, 0, 10],
            [ID1, 9, 1, 2],
          ],
        },
      };
    });
    const r = pullResult(await posthogSource.pull({ apiKey: "phx_x", projectId: "1" }, deps));
    expect(calls).toHaveLength(2);
    const jean = r.records.find((x) => x.email === "jean@example.com")!;
    // 8 h UTC = 9 h in Paris in December.
    expect(activeHoursOf(jean.attrs.active_hours)![9]).toBe(10);
    expect(jean.attrs).toMatchObject({ timezone: "Europe/Paris", country: "FR", last_seen_at: "2026-12-20T10:00:00.000Z", peak_hour: 9, weekend_share: 0.17 });
    const ana = r.records.find((x) => x.email === "ana@example.com")!;
    expect(ana.attrs).toMatchObject({ timezone: null, country: "BR", active_hours: null, events_30d: 0 });
  });

  it("refuses the public project key with a clear message", async () => {
    const { deps, calls } = mockFetch(() => ({ body: {} }));
    await expect(posthogSource.test({ apiKey: "phc_public", projectId: "1" }, deps)).rejects.toThrow(/clé personnelle/);
    expect(calls).toHaveLength(0);
  });

  it("a 429 is retried after the requested wait", async () => {
    let n = 0;
    const { deps } = mockFetch(() => (n++ === 0 ? { status: 429, body: { type: "throttled" } } : { body: { columns: ["c"], results: [[3]] } }));
    expect((await posthogSource.test({ apiKey: "phx_x", projectId: "1" }, deps)).records).toBe(3);
    expect(n).toBe(2);
  });

  it("time offset of a time zone", () => {
    expect(utcOffsetHours("Europe/Paris", new Date("2026-12-21T00:00:00Z"))).toBe(1);
    expect(utcOffsetHours("Pas/UnFuseau", new Date())).toBeNull();
  });
});

// Simulated MongoDB driver: no database is opened.
function fakeMongo(opts: { privileges?: any[]; users?: any[]; docs?: any[]; collections?: string[] }) {
  const finds: any[] = [];
  const client: MongoLike = {
    connect: async () => undefined,
    close: async () => undefined,
    db: () => ({
      command: async () => ({
        authInfo: { authenticatedUsers: opts.users ?? [{ user: "lecteur", db: "app" }], authenticatedUserPrivileges: opts.privileges ?? [] },
      }),
      listCollections: () => ({ toArray: async () => (opts.collections ?? ["users"]).map((name) => ({ name })) }),
      collection: () => ({
        estimatedDocumentCount: async () => (opts.docs ?? []).length,
        aggregate: (pipeline: any[]) => ({ toArray: async () => (expect(pipeline[0]).toHaveProperty("$sample"), opts.docs ?? []) }),
        find: (filter: any, options: any) => {
          finds.push({ filter, options });
          const after = filter?._id?.$gt;
          const rows = (opts.docs ?? []).filter((d) => after === undefined || d._id > after).slice(0, options.limit);
          return { toArray: async () => rows };
        },
      }),
    }),
  };
  setMongoClientFactory(() => client);
  return { finds };
}

describe("MongoDB: strict read only (simulated driver)", () => {
  afterEach(() => setMongoClientFactory(null));
  const cfg = { uri: "mongodb+srv://lecteur:x@cluster0.exemple-public.net/app", database: "app", collection: "users", mapping: "email=user.email\nplan=plan" };
  const deps = { ...mockFetch(() => ({ body: {} })).deps, allowPrivateHosts: ["cluster0.exemple-public.net"] };

  it("refuses a user who can write, naming their permissions", async () => {
    fakeMongo({ privileges: [{ resource: { db: "app", collection: "" }, actions: ["find", "insert", "update"] }] });
    await expect(mongodbSource.test(cfg, deps)).rejects.toThrow(/insert, update/);
  });

  it("refuses a server without a user", async () => {
    fakeMongo({ users: [] });
    await expect(mongodbSource.pull(cfg, deps)).rejects.toThrow(/utilisateur MongoDB dédié/);
  });

  it("reads in pages sorted on _id, bounded in time, and reports when the bound is reached", async () => {
    const docs = Array.from({ length: 2500 }, (_, i) => ({ _id: i, user: { email: `u${i}@example.com` }, plan: "Grow", secret: "x" }));
    const { finds } = fakeMongo({ privileges: [{ resource: { db: "app", collection: "" }, actions: ["find"] }], docs });
    const r = pullResult(await mongodbSource.pull(cfg, deps));
    expect(r.records).toHaveLength(2500);
    expect(r.truncated).toBe(false);
    expect(finds).toHaveLength(3);
    expect(finds[0].options).toMatchObject({ sort: { _id: 1 }, limit: 1000, maxTimeMS: 20000, projection: { _id: 1, "user.email": 1, plan: 1 } });
    expect(finds[1].filter).toEqual({ _id: { $gt: 999 } });
    expect(JSON.stringify(r.records)).not.toContain("secret");
  });

  it("missing collection: clear message; help choosing fields from a sample", async () => {
    fakeMongo({ collections: ["orders"], docs: [{ _id: 1, email: "a@b.fr", profil: { pays: "FR" } }] });
    await expect(mongodbSource.test(cfg, deps)).rejects.toThrow(/Collection introuvable/);
    fakeMongo({ collections: ["users"], docs: [{ _id: 1, email: "a@b.fr", profil: { pays: "FR" } }] });
    const d = await mongodbSource.discover!({ ...cfg }, deps);
    expect(d.collections).toEqual(["users"]);
    expect(d.fields.map((f) => f.path)).toEqual(expect.arrayContaining(["email", "profil.pays"]));
  });

  it("requires the email field in the mapping", async () => {
    fakeMongo({});
    await expect(mongodbSource.pull({ ...cfg, mapping: "plan=plan" }, deps)).rejects.toThrow(/champ email/);
  });
});

describe("Stripe: pinned version, bounded period, dated payments", () => {
  const T = (d: string) => Date.parse(d) / 1000;
  it("Stripe-Version header, invoices from created[gte], country and payment events", async () => {
    const { deps, calls } = mockFetch((url) => {
      if (url.pathname.endsWith("/customers"))
        return { body: { data: [{ id: "cus_1", email: "Jean@Example.com", created: T("2025-01-01"), address: { country: "FR" } }], has_more: false } };
      if (url.pathname.endsWith("/subscriptions"))
        return {
          body: {
            data: [
              {
                customer: "cus_1",
                status: "active",
                created: 1,
                items: {
                  data: [{ quantity: 2, price: { id: "price_1", product: "prod_1", unit_amount: 2900, recurring: { interval: "month" }, currency: "eur" } }],
                },
              },
            ],
            has_more: false,
          },
        };
      return {
        body: {
          data: [{ id: "in_1", customer: "cus_1", amount_paid: 5800, currency: "eur", status_transitions: { paid_at: T("2026-12-01") } }],
          has_more: false,
        },
      };
    });
    const r = pullResult(await stripeSource.pull({ apiKey: "rk_live_x" }, deps));
    expect(calls.every((c) => header(c.init, "Stripe-Version") === "2026-12-16.endive")).toBe(true);
    const inv = calls.find((c) => c.url.pathname.endsWith("/invoices"))!;
    expect(Number(inv.url.searchParams.get("created[gte]"))).toBe(T("2026-12-21") - 400 * 86400);
    expect(r.records[0].attrs).toMatchObject({ country: "FR", subscription_amount: 58, total_paid: 58 });
    expect(r.records[0].events).toEqual([{ type: "payment", at: "2026-12-01T00:00:00.000Z", amount: 58, currency: "EUR", ref: "in_1" }]);
  });

  it("refuses the publishable key; names the missing permission in the test", async () => {
    const none = mockFetch(() => ({ body: {} }));
    await expect(stripeSource.test({ apiKey: "pk_live_x" }, none.deps)).rejects.toThrow(/clé restreinte/);
    expect(none.calls).toHaveLength(0);
    const { deps } = mockFetch((url) =>
      url.pathname.endsWith("/invoices") ? { status: 403, body: { error: { type: "invalid_request_error" } } } : { body: { data: [] } },
    );
    const t = await stripeSource.test({ apiKey: "rk_live_x" }, deps);
    expect(t.checks).toContainEqual({ id: "permissionMissing", level: "warn", vars: { permission: "Invoices" } });
  });

  it("Stripe-Should-Retry: false: no retry", async () => {
    let n = 0;
    const fn = (async () => {
      n++;
      return new Response(JSON.stringify({ error: { type: "api_error" } }), { status: 500, headers: { "stripe-should-retry": "false" } });
    }) as typeof fetch;
    await expect(stripeSource.pull({ apiKey: "rk_live_x" }, { fetch: fn, now: () => new Date(), sleep: async () => {} })).rejects.toThrow();
    expect(n).toBe(3);
  });
});

describe("Pipedrive: without the refused status parameter, custom fields by their name", () => {
  it("deals without status, custom fields translated", async () => {
    const code = "a".repeat(40);
    const { deps, calls } = mockFetch((url) => {
      if (url.pathname === "/v1/users/me") return { body: { data: { company_domain: "maboite", company_name: "Ma boîte" } } };
      if (url.pathname.endsWith("/personFields"))
        return {
          body: {
            data: [{ field_code: code, field_name: "Secteur d'activité", field_type: "enum", is_custom_field: true, options: [{ id: 7, label: "Industrie" }] }],
            additional_data: {},
          },
        };
      if (url.pathname.endsWith("/persons"))
        return { body: { data: [{ id: 1, emails: [{ value: "a@example.com", primary: true }], custom_fields: { [code]: 7 } }], additional_data: {} } };
      return { body: { data: [], additional_data: {} } };
    });
    const r = pullResult(await pipedriveSource.pull({ apiToken: "t" }, deps));
    expect(calls.find((c) => c.url.pathname.endsWith("/deals"))!.url.searchParams.has("status")).toBe(false);
    expect(r.records[0].attrs.secteur_d_activite).toBe("Industrie");
  });
});

describe("CSV: separators, encoding, duplicate columns, limits", () => {
  it("semicolon, BOM, duplicate columns renamed, leading zeros kept", () => {
    const r = parseCsvDetailed("\uFEFFCourriel;Plan;plan;Code postal\njean@example.com;Grow;Pro;01000\n");
    expect(r.separator).toBe(";");
    expect(r.duplicates).toEqual(["plan"]);
    expect(r.records[0].attrs).toEqual({ plan: "Grow", plan_2: "Pro", code_postal: "01000" });
  });

  it("tab and address column found without a recognized header", () => {
    const r = parseCsvDetailed("contact\tville\nana@example.com\tLyon\nleo@example.com\tNice\n");
    expect(r.separator).toBe("\t");
    expect(r.records.map((x) => x.email)).toEqual(["ana@example.com", "leo@example.com"]);
  });

  it("reports an unreadable encoding and invalid addresses", async () => {
    const t = await csvSource.test({ content: "email,nom\nmauvaise,Ren\uFFFD\nok@example.com,Zo\n" }, mockFetch(() => ({ body: {} })).deps);
    expect(t.checks!.map((c) => c.id)).toEqual(["csvRead", "csvInvalidEmails", "csvEncoding"]);
  });

  it("empty file and no email column: clear messages", () => {
    expect(() => parseCsvDetailed("  ")).toThrow(/vide/);
    expect(() => parseCsvDetailed("nom,ville\nA,B\n")).toThrow(/colonne d'adresses/);
  });
});

describe("Resend: keys, domains, tracking", () => {
  it('sending-only key: says clearly that an "accès complet" (full access) key is needed', async () => {
    const { deps } = mockFetch(() => ({
      status: 401,
      body: { statusCode: 401, name: "restricted_api_key", message: "This API key is restricted to only send emails" },
    }));
    await expect(resendPlatform.test({ apiKey: "re_x" }, deps)).rejects.toMatchObject({ reason: "permissions", code: "restricted_api_key" });
  });

  it("verified domain without open tracking: reported", async () => {
    const { deps } = mockFetch((url) => {
      if (url.pathname === "/domains") return { body: { data: [{ id: "d1", name: "exemple.fr", status: "verified" }] } };
      if (url.pathname === "/domains/d1") return { body: { id: "d1", name: "exemple.fr", status: "verified", open_tracking: false, click_tracking: true } };
      if (url.pathname === "/contacts") return { body: { data: [{ id: "c" }], has_more: false } };
      return { body: { data: [] } };
    });
    const t = await resendPlatform.test({ apiKey: "re_x" }, deps);
    expect(t.checks).toContainEqual({ id: "resendTrackingOff", level: "warn", vars: { domain: "exemple.fr" } });
    expect(t.contacts).toBe(1);
  });

  it("documented error codes: quota, rate limit, key", () => {
    const e = (code: string, status: number) => classify(new ConnectorError("x", "definite", undefined, code, status)) as ConnectorError;
    expect(e("daily_quota_exceeded", 429)).toMatchObject({ reason: "quota", kind: "account" });
    expect(e("rate_limit_exceeded", 429).reason).toBe("rate");
    expect(e("missing_api_key", 401)).toMatchObject({ reason: "credentials", kind: "account" });
    expect(e("validation_error", 403).kind).toBe("account");
    expect(e("invalid_parameter", 422).kind).toBe("recipient");
  });

  it("reset headers recognized (Resend, Brevo, Pipedrive)", () => {
    expect(retryAfterOf(new Headers({ "x-sib-ratelimit-reset": "3" }))).toBe(3000);
    expect(retryAfterOf(new Headers({ "x-ratelimit-reset": "2" }))).toBe(2000);
  });
});

describe("Amazon SES: the test says exactly what is missing", () => {
  afterEach(() => setSesClientFactory(() => ({ send: async () => ({}) })));
  const err = (name: string, status = 400) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });

  it("sandbox, no verified identity, no configuration set, missing permission", async () => {
    setSesClientFactory(() => ({
      send: async (cmd: any) => {
        const n = cmd.constructor.name;
        if (n === "GetAccountCommand")
          return {
            ProductionAccessEnabled: false,
            SendingEnabled: true,
            EnforcementStatus: "HEALTHY",
            SendQuota: { Max24HourSend: 200, SentLast24Hours: 0, MaxSendRate: 1 },
          };
        if (n === "ListEmailIdentitiesCommand")
          return { EmailIdentities: [{ IdentityName: "exemple.fr", IdentityType: "DOMAIN", VerificationStatus: "PENDING" }] };
        if (n === "ListSuppressedDestinationsCommand") throw err("AccessDeniedException", 403);
        return {};
      },
    }));
    const t = await sesPlatform.test({ accessKeyId: "AKIA", secretAccessKey: "s", region: "eu-west-3" }, mockFetch(() => ({ body: {} })).deps);
    const ids = t.checks!.map((c) => c.id);
    expect(ids).toEqual(expect.arrayContaining(["sesSandbox", "sesQuota", "sesNoIdentity", "sesNoConfigurationSet", "permissionMissing"]));
    expect(t.checks).toContainEqual({ id: "permissionMissing", level: "warn", vars: { permission: "ses:ListSuppressedDestinations" } });
  });

  it("configuration set without bounces or complaints, or without opens: reported", async () => {
    setSesClientFactory(() => ({
      send: async (cmd: any) => {
        const n = cmd.constructor.name;
        if (n === "GetAccountCommand")
          return { ProductionAccessEnabled: true, SendingEnabled: true, EnforcementStatus: "PROBATION", SendQuota: { Max24HourSend: -1 } };
        if (n === "GetConfigurationSetEventDestinationsCommand")
          return {
            EventDestinations: [{ Enabled: true, SnsDestination: { TopicArn: "arn:aws:sns:eu-west-3:1:t" }, MatchingEventTypes: ["BOUNCE", "DELIVERY"] }],
          };
        if (n === "ListEmailIdentitiesCommand")
          return { EmailIdentities: [{ IdentityName: "exemple.fr", IdentityType: "DOMAIN", VerificationStatus: "SUCCESS" }] };
        return {};
      },
    }));
    const t = await sesPlatform.test(
      { accessKeyId: "AKIA", secretAccessKey: "s", region: "eu-west-3", configurationSet: "news" },
      mockFetch(() => ({ body: {} })).deps,
    );
    const ids = t.checks!.map((c) => c.id);
    expect(ids).toEqual(expect.arrayContaining(["sesProbation", "sesProduction", "sesQuotaUnlimited", "sesIdentities", "sesEventsMissing", "trackingOff"]));
  });

  it('unknown key: cause "credentials", account (not a retry)', async () => {
    setSesClientFactory(() => ({ send: async () => Promise.reject(err("UnrecognizedClientException", 403)) }));
    await expect(
      sesPlatform.test({ accessKeyId: "AKIA", secretAccessKey: "s", region: "eu-west-3" }, mockFetch(() => ({ body: {} })).deps),
    ).rejects.toMatchObject({ reason: "credentials", kind: "account" });
  });

  it("account shut down by AWS (SHUTDOWN): sending impossible", async () => {
    setSesClientFactory(() => ({ send: async () => ({ ProductionAccessEnabled: true, SendingEnabled: true, EnforcementStatus: "SHUTDOWN" }) }));
    expect((await sesPlatform.direct!.account!({}, mockFetch(() => ({ body: {} })).deps)).sendingEnabled).toBe(false);
  });
});

describe("Brevo, Mailchimp, HubSpot", () => {
  it("Brevo: subscriber list, unsubscribed from this list excluded", async () => {
    const { deps, calls } = mockFetch(() => ({
      body: {
        contacts: [
          { email: "a@example.com", listUnsubscribed: [12] },
          { email: "b@example.com", listUnsubscribed: [3] },
        ],
      },
    }));
    const aud = await brevoPlatform.readAudience!({ apiKey: "k", listId: "12" }, deps);
    expect(calls[0].url.pathname).toBe("/v3/contacts/lists/12/contacts");
    expect(aud.unsubscribed).toEqual(["a@example.com"]);
  });

  it("Brevo: a list with the same name in our folder is reused", async () => {
    const { deps, calls } = mockFetch((url) => {
      if (url.pathname === "/v3/contacts/folders") return { body: { folders: [{ id: 5, name: "Mailfit" }] } };
      if (url.pathname === "/v3/contacts/folders/5/lists") return { body: { lists: [{ id: 44, name: "Cohorte A" }] } };
      return { body: { id: 99 } };
    });
    const r = await brevoPlatform.campaigns!.createList({ apiKey: "k", folderId: "5" }, deps, { name: "Cohorte A" } as any);
    expect(r.listId).toBe("44");
    expect(calls.some((c) => c.init.method === "POST")).toBe(false);
  });

  it("Brevo: credits used up = account, not a retry", async () => {
    const { deps } = mockFetch(() => ({ status: 402, body: { code: "not_enough_credits", message: "x" } }));
    await expect(brevoPlatform.campaigns!.sendCampaign!({ apiKey: "k" }, deps, "1")).rejects.toMatchObject({ kind: "account", reason: "quota" });
  });

  it("Mailchimp: requested fields, verified domains, audience to choose", async () => {
    const { deps, calls } = mockFetch((url) => {
      if (url.pathname === "/3.0/") return { body: { account_name: "Compte" } };
      if (url.pathname === "/3.0/lists")
        return {
          body: {
            lists: [
              { id: "a1", name: "Clients" },
              { id: "a2", name: "Prospects" },
            ],
            total_items: 2,
          },
        };
      if (url.pathname === "/3.0/verified-domains") return { body: { domains: [{ domain: "exemple.fr", verified: true, authenticated: true }] } };
      if (url.pathname.endsWith("/members")) return { body: { members: [] } };
      return { body: { total_items: 0 } };
    });
    const t = await mailchimpPlatform.test({ apiKey: "k-us1" }, deps);
    expect(t.checks!.map((c) => c.id)).toEqual(["audienceChoose", "domainsVerified"]);
    expect(await mailchimpPlatform.senders!({ apiKey: "k-us1" }, deps)).toEqual([{ kind: "domain", value: "exemple.fr", verified: true, dkim: "ok" }]);
    await mailchimpPlatform.readAudience!({ apiKey: "k-us1", audienceId: "a1" }, deps);
    expect(calls.at(-1)!.url.searchParams.get("fields")).toContain("members.email_address");
  });

  it("HubSpot: the missing permission is named", async () => {
    const { deps } = mockFetch((url) => {
      if (url.pathname === "/account-info/v3/details") return { body: { portalId: 42 } };
      if (url.pathname === "/marketing/v3/emails") return { status: 403, body: { status: "error", category: "MISSING_SCOPES", message: "x" } };
      return { body: { total: 3 } };
    });
    const t = await hubspotPlatform.test({ token: "pat-na1-x" }, deps);
    expect(t.checks).toContainEqual({ id: "permissionMissing", level: "warn", vars: { permission: "marketing.email.read" } });
  });
});

describe("Registry: a provider is added through its description", () => {
  it("merge field syntax read from the registry (Klaviyo, described without a connector)", () => {
    const fields = providerFieldMap("klaviyo", ["first_name", "ville"]);
    expect(translateTags("Bonjour {{prenom|à vous}}", "klaviyo", fields)).toBe(
      "Bonjour {% if first_name %} {{ first_name }}{% else %} à vous{% endif %}".replace("Bonjour {%", "Bonjour{%"),
    );
    expect(MERGE_SYNTAXES.brevo.firstName).toBe("FIRSTNAME");
  });

  it("unsubscribe tags derived from the registry; upcoming providers do not connect", () => {
    // Klaviyo: {% unsubscribe_link %} gives the address only (help.klaviyo.com, read on 22/12/2026).
    expect(UNSUBSCRIBE_TAGS.klaviyo).toBe("{% unsubscribe_link %}");
    expect(UNSUBSCRIBE_TAGS.brevo).toBe("{{ unsubscribe }}");
    expect(PLATFORMS.filter((p) => !isConnectable(p)).map((p) => p.id)).toEqual(["loops"]);
  });
});
