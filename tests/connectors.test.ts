import { pullResult } from "../server/connectors/types.js";
import { describe, expect, it } from "vitest";
import { stripeSource } from "../server/connectors/sources/stripe.js";
import { posthogSource } from "../server/connectors/sources/posthog.js";
import { csvSource } from "../server/connectors/sources/csv.js";
import { resendPlatform } from "../server/connectors/platforms/resend.js";
import { sesPlatform, setSesClientFactory } from "../server/connectors/platforms/ses.js";
import { mockFetch } from "./helpers/http.js";

const resendSender = resendPlatform.direct!;
const sesSender = sesPlatform.direct!;

const T = (iso: string) => Math.floor(Date.parse(iso) / 1000);

describe("Stripe connector (simulated HTTP)", () => {
  it("paginates and computes plan, interval, status, cancellation, payments", async () => {
    const customers = [
      { id: "cus_1", email: "Jean@Example.com", created: T("2025-01-01"), currency: "eur" },
      { id: "cus_2", email: "lea@example.com", created: T("2025-02-01") },
      { id: "cus_3", email: null, created: T("2025-02-01") },
    ];
    const { deps, calls } = mockFetch((url) => {
      const after = url.searchParams.get("starting_after");
      if (url.pathname.endsWith("/customers")) {
        return after ? { body: { data: customers.slice(2), has_more: false } } : { body: { data: customers.slice(0, 2), has_more: true } };
      }
      if (url.pathname.endsWith("/subscriptions")) {
        expect(url.searchParams.get("status")).toBe("all");
        return {
          body: {
            data: [
              {
                id: "sub_old",
                customer: "cus_1",
                status: "canceled",
                created: T("2025-01-01"),
                canceled_at: T("2025-06-01"),
                items: { data: [{ price: { product: "prod_start", recurring: { interval: "month" } } }] },
              },
              {
                id: "sub_new",
                customer: "cus_1",
                status: "active",
                created: T("2025-07-01"),
                items: { data: [{ price: { product: "prod_grow", recurring: { interval: "year" }, currency: "eur" } }] },
              },
              {
                id: "sub_2",
                customer: "cus_2",
                status: "canceled",
                created: T("2025-02-01"),
                canceled_at: T("2026-03-01"),
                items: { data: [{ price: { product: "prod_scale", nickname: "Scale", recurring: { interval: "month" } } }] },
              },
            ],
            has_more: false,
          },
        };
      }
      if (url.pathname.endsWith("/invoices")) {
        return {
          body: {
            data: [
              { customer: "cus_1", amount_paid: 97000, status_transitions: { paid_at: T("2025-07-01") } },
              { customer: "cus_1", amount_paid: 3700, created: T("2025-03-01") },
            ],
            has_more: false,
          },
        };
      }
      return { status: 404, body: {} };
    });
    const { records } = pullResult(await stripeSource.pull({ apiKey: "rk_test", planMapping: "prod_grow=Grow\nprod_start=Start" }, deps));
    expect(calls.every((c) => (c.init.headers as any).Authorization === "Bearer rk_test")).toBe(true);
    expect(calls.filter((c) => c.url.pathname.endsWith("/customers"))).toHaveLength(2);
    expect(records).toHaveLength(2);
    const jean = records.find((r) => r.email === "jean@example.com")!;
    expect(jean.attrs).toMatchObject({
      plan: "Grow",
      billing_interval: "year",
      subscription_status: "active",
      canceled_at: null,
      total_paid: 1007,
      currency: "EUR",
    });
    expect(jean.attrs.last_payment_at).toBe("2025-07-01T00:00:00.000Z");
    const lea = records.find((r) => r.email === "lea@example.com")!;
    expect(lea.attrs).toMatchObject({ plan: "Scale", subscription_status: "canceled", canceled_at: "2026-03-01T00:00:00.000Z", total_paid: 0 });
  });

  it("an HTTP error comes up without the key", async () => {
    const { deps } = mockFetch(() => ({ status: 401, body: { error: { message: "Invalid API Key" } } }));
    await expect(stripeSource.pull({ apiKey: "rk_secret_123" }, deps)).rejects.toThrow(/clé refusée/);
    await expect(stripeSource.pull({ apiKey: "rk_secret_123" }, deps)).rejects.not.toThrow(/rk_secret_123/);
  });
});

describe("PostHog connector (simulated HTTP)", () => {
  it("refuses a host outside the offered list (the key never goes elsewhere)", async () => {
    const { deps, calls } = mockFetch(() => ({ body: {} }));
    await expect(posthogSource.pull({ apiKey: "k", projectId: "1", host: "http://exemple" }, deps)).rejects.toThrow(/hôte non proposé/);
    await expect(posthogSource.test({ apiKey: "k", projectId: "1", host: "https://attaquant.example" }, deps)).rejects.toThrow(/hôte non proposé/);
    expect(calls).toHaveLength(0);
  });
});

describe("CSV connector", () => {
  it("detects the email column and the separator, types the values", async () => {
    const csv = "\uFEFFE-mail;Plan;Total payé;Actif\nJean@Example.com;Grow;97,5;true\nmauvais;Start;1;false\n";
    const records = await csvSource.pull({ content: csv }, mockFetch(() => ({ body: {} })).deps);
    expect(records).toEqual([{ email: "jean@example.com", attrs: { plan: "Grow", total_paye: 97.5, actif: true } }]);
  });
});

describe("Resend connector (simulated HTTP)", () => {
  it("a single recipient, idempotency key, transient errors recognized", async () => {
    const { deps, calls } = mockFetch(() => ({ body: { id: "re_1" } }));
    const res = await resendSender.send(
      { apiKey: "re_key" },
      { to: "a@example.com", from: "News <n@example.com>", subject: "S", html: "<p>x</p>", text: "x", idempotencyKey: "nl1:a@example.com" },
      deps,
    );
    expect(res.messageId).toBe("re_1");
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.to).toEqual(["a@example.com"]);
    expect((calls[0].init.headers as any)["Idempotency-Key"]).toBe("nl1:a@example.com");
    const rate = mockFetch(() => ({ status: 429, body: { message: "slow down" } }));
    await expect(
      resendSender.send({ apiKey: "k" }, { to: "a@example.com", from: "f@e.co", subject: "", html: "", text: "", idempotencyKey: "k" }, rate.deps),
    ).rejects.toMatchObject({ transient: true });
  });
});

describe("SES connector (simulated AWS client)", () => {
  it("one recipient per email, account rate limit, paginated suppression list", async () => {
    const sent: any[] = [];
    setSesClientFactory(() => ({
      async send(cmd: any) {
        const name = cmd.constructor.name;
        if (name === "SendEmailCommand") {
          sent.push(cmd.input);
          return { MessageId: "ses-1" };
        }
        if (name === "GetAccountCommand") return { SendQuota: { MaxSendRate: 14 } };
        if (name === "ListSuppressedDestinationsCommand") {
          return cmd.input.NextToken
            ? { SuppressedDestinationSummaries: [{ EmailAddress: "B@example.com" }] }
            : { SuppressedDestinationSummaries: [{ EmailAddress: "a@example.com" }], NextToken: "t2" };
        }
        throw new Error(name);
      },
    }));
    const cfg = { accessKeyId: "AK", secretAccessKey: "SK", region: "eu-west-3" };
    const deps = mockFetch(() => ({ body: {} })).deps;
    expect(await sesSender.ratePerSecond(cfg, deps)).toBe(14);
    expect(await sesSender.ratePerSecond({ ...cfg, maxPerSecond: "2" }, deps)).toBe(2);
    expect(await sesSender.suppressedEmails!(cfg, deps)).toEqual(["a@example.com", "b@example.com"]);
    await sesSender.send(cfg, { to: "x@example.com", from: "n@example.com", subject: "S", html: "<p>h</p>", text: "t", idempotencyKey: "k" }, deps);
    expect(sent[0].Destination.ToAddresses).toEqual(["x@example.com"]);
    expect(sent[0].Content.Simple.Body.Html.Data).toBe("<p>h</p>");
    await sesSender.send(
      cfg,
      { to: "y@example.com", from: "n@example.com", subject: "S", html: "", text: "", idempotencyKey: "k2", listUnsubscribe: "https://example.com/u" },
      deps,
    );
    expect(sent[1].Content.Simple.Headers).toEqual([
      { Name: "List-Unsubscribe", Value: "<https://example.com/u>" },
      { Name: "List-Unsubscribe-Post", Value: "List-Unsubscribe=One-Click" },
    ]);
  });

  it("an SES throttling is a transient error", async () => {
    setSesClientFactory(() => ({
      async send() {
        const e: any = new Error("Rate exceeded");
        e.name = "TooManyRequestsException";
        throw e;
      },
    }));
    await expect(
      sesSender.send(
        { region: "eu-west-3" },
        { to: "x@example.com", from: "n@e.co", subject: "", html: "", text: "", idempotencyKey: "k" },
        mockFetch(() => ({ body: {} })).deps,
      ),
    ).rejects.toMatchObject({ transient: true });
  });
});
