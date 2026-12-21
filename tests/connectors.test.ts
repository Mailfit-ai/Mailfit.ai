import { pullResult } from "../server/connectors/types.js";
import { describe, expect, it } from "vitest";
import { posthogSource } from "../server/connectors/sources/posthog.js";
import { sesPlatform, setSesClientFactory } from "../server/connectors/platforms/ses.js";
import { mockFetch } from "./helpers/http.js";

const resendSender = resendPlatform.direct!;
const sesSender = sesPlatform.direct!;

const T = (iso: string) => Math.floor(Date.parse(iso) / 1000);

describe("PostHog connector (simulated HTTP)", () => {
  it("refuses a host outside the offered list (the key never goes elsewhere)", async () => {
    const { deps, calls } = mockFetch(() => ({ body: {} }));
    await expect(posthogSource.pull({ apiKey: "k", projectId: "1", host: "http://exemple" }, deps)).rejects.toThrow(/hôte non proposé/);
    await expect(posthogSource.test({ apiKey: "k", projectId: "1", host: "https://attaquant.example" }, deps)).rejects.toThrow(/hôte non proposé/);
    expect(calls).toHaveLength(0);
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
