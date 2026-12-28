import crypto from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { DemoProvider } from "../server/ai/provider.js";
import { encryptJson } from "../server/security/crypto.js";
import { ConnectorError, type Config, type ConnectorDeps, type OutgoingEmail } from "../server/connectors/types.js";
import { getPlatform, PLATFORM_CONNECTORS } from "../server/connectors/registry.js";
import { postmarkPlatform } from "../server/connectors/platforms/postmark.js";
import { sendgridPlatform } from "../server/connectors/platforms/sendgrid.js";
import { mailgunPlatform } from "../server/connectors/platforms/mailgun.js";
import { mailjetPlatform, quoteMessageIds } from "../server/connectors/platforms/mailjet.js";
import { newsletterRef, parseAddress } from "../server/connectors/platforms/direct-common.js";
import { waitForRunner } from "../server/sending/service.js";
import { Scope } from "../server/db/scope.js";
import { openDb } from "../server/db/index.js";
import { freezeRecipients, requeueFailed, runSend } from "../server/sending/engine.js";
import { ExclusionSet } from "../server/exclusions/filter.js";
import {
  parseMailgunEvent,
  parseMailjetEvents,
  parsePostmarkEvent,
  parseSendgridEvents,
  secretValid,
  verifyBasic,
  verifyMailgun,
  verifySendgrid,
} from "../server/sending/provider-webhooks.js";
import { EXAMPLE, OUR_UNSUBSCRIBE_TAG, PRODUCT, WEBHOOKS } from "../shared/config.js";
import { hasConnector, integrationSpec, isConnectable } from "../shared/integrations.js";
import { makeWorld, type Client, type World } from "./helpers/world.js";
import { addClosedBetaFixture, BETA_FIXTURE_ID } from "./helpers/closed-beta-fixture.js";
import { fixtures } from "./helpers/fixtures.js";

// Direct send never tried on a real account (unverified): Postmark, SendGrid, Mailgun, Mailjet. Responses simulated from the official documentation
// (read on 22/12/2026); no network call.

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const deps = (fetch: typeof globalThis.fetch): ConnectorDeps => ({ fetch, now: () => new Date(), sleep: async () => {} }) as ConnectorDeps;
const MSG: OutgoingEmail = {
  to: "lea@example.com",
  from: `"Exemple" <newsletter@${EXAMPLE.domain}>`,
  replyTo: `contact@${EXAMPLE.domain}`,
  subject: "Sujet",
  html: "<p>Bonjour</p>",
  text: "Bonjour",
  idempotencyKey: "nl_abc123:lea@example.com",
  listUnsubscribe: "https://app.example/api/u/tok",
};

// Simulated provider: each request kept; the send response is chosen per test.
function fake(onSend: (req: { url: URL; init: RequestInit; body: any }) => Response, reads: Record<string, unknown> = {}) {
  const calls: { url: URL; init: RequestInit; body: any }[] = [];
  const fn = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const body = init.body instanceof FormData ? init.body : init.body ? JSON.parse(String(init.body)) : null;
    const req = { url, init, body };
    calls.push(req);
    if ((init.method ?? "GET") === "POST") return onSend(req);
    const hit = Object.entries(reads).find(([p]) => url.pathname === p || url.pathname.startsWith(`${p}`));
    return hit && hit[1] !== undefined ? json(hit[1]) : json({}, 404);
  }) as typeof fetch;
  return { fn, calls };
}

interface Case {
  id: string;
  config: Config;
  ok: () => Response;
  reads: Record<string, unknown>;
}
const CASES: Case[] = [
  {
    id: "postmark",
    config: { serverToken: "pm-server", accountToken: "pm-account", messageStream: "broadcast" },
    ok: () => json({ To: MSG.to, SubmittedAt: "2026-12-22T10:00:00Z", MessageID: "pm-1", ErrorCode: 0, Message: "OK" }),
    reads: {
      "/server": { Name: "Serveur", DeliveryType: "Live", TrackOpens: true, TrackLinks: "HtmlAndText" },
      "/message-streams/broadcast/suppressions/dump": { Suppressions: [{ EmailAddress: "Bloque@example.com" }] },
      "/message-streams/broadcast": {
        ID: "broadcast",
        MessageStreamType: "Broadcasts",
        SubscriptionManagementConfiguration: { UnsubscribeHandlingType: "Custom" },
      },
      "/senders": { TotalCount: 1, SenderSignatures: [{ EmailAddress: `newsletter@${EXAMPLE.domain}`, Domain: EXAMPLE.domain, Confirmed: true }] },
      "/domains": { TotalCount: 1, Domains: [{ Name: EXAMPLE.domain, DKIMVerified: true }] },
    },
  },
  {
    id: "sendgrid",
    config: { apiKey: "SG.test", region: "global" },
    ok: () => new Response(null, { status: 202, headers: { "x-message-id": "sg-1" } }),
    reads: {
      "/v3/scopes": { scopes: ["mail.send", "whitelabel.read"] },
      "/v3/whitelabel/domains": [{ domain: EXAMPLE.domain, valid: true }],
      "/v3/verified_senders": { results: [] },
    },
  },
  {
    id: "mailgun",
    config: { apiKey: "key-test", domain: EXAMPLE.domain, region: "eu" },
    ok: () => json({ id: `<mg-1@${EXAMPLE.domain}>`, message: "Queued. Thank you." }),
    reads: { "/v4/domains": { total_count: 1, items: [{ name: EXAMPLE.domain, state: "active" }] } },
  },
  {
    id: "mailjet",
    config: { apiKey: "mj-key", secretKey: "mj-secret" },
    // MessageID larger than JavaScript's safe integers, as in the documentation.
    ok: () =>
      new Response(`{"Messages":[{"Status":"success","To":[{"Email":"${MSG.to}","MessageUUID":"u","MessageID": 1152921504606846976,"MessageHref":"h"}]}]}`, {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    reads: {
      "/v3/REST/sender": { Count: 1, Total: 1, Data: [{ Email: `*@${EXAMPLE.domain}`, Status: "Active" }] },
      "/v3/REST/dns": { Count: 1, Total: 1, Data: [{ Domain: EXAMPLE.domain, DKIMStatus: "OK", SPFStatus: "OK" }] },
    },
  },
];
const byId = (id: string) => CASES.find((c) => c.id === id)!;

describe("direct send: registry", () => {
  it("the four are open to everyone (no label), never tried on a real account, no idempotency announced", () => {
    for (const c of CASES) {
      const spec = integrationSpec(c.id)!;
      expect(spec.availability).toBeUndefined();
      expect(spec.closedBeta).toBeUndefined();
      expect(spec.unverified).toBe(true);
      expect(hasConnector(spec)).toBe(true);
      expect(isConnectable(spec)).toBe(true);
      expect(PLATFORM_CONNECTORS.some((p) => p.id === c.id)).toBe(true);
      expect(getPlatform(c.id).direct?.idempotent).toBe(false);
    }
  });

  it("newsletter reference only for a newsletter send (never a test or a template)", () => {
    expect(newsletterRef(MSG)).toBe("nl_abc123");
    expect(newsletterRef({ ...MSG, idempotencyKey: `test:row:cohort:${Date.now()}` })).toBeNull();
    expect(newsletterRef({ ...MSG, idempotencyKey: "nl_abc123:autre@example.com" })).toBeNull();
    expect(parseAddress(`"Nom" <a@b.co>`)).toEqual({ email: "a@b.co", name: "Nom" });
    expect(parseAddress("a@b.co")).toEqual({ email: "a@b.co" });
  });
});

describe("closed beta: connection test", () => {
  for (const c of CASES) {
    it(`${c.id}: valid key, verified domain`, async () => {
      const f = fake(c.ok, c.reads);
      const facts = await getPlatform(c.id).test(c.config, deps(f.fn));
      expect(facts.checks!.filter((x) => x.level === "error")).toEqual([]);
      expect(facts.checks!.some((x) => x.id === "domainsVerified" || x.id === "sendersVerified")).toBe(true);
      expect(f.calls.every((x) => (x.init.method ?? "GET") === "GET")).toBe(true);
      const ids = await getPlatform(c.id).senders!(c.config, deps(f.fn));
      expect(ids.some((i) => i.verified && i.value.endsWith(EXAMPLE.domain))).toBe(true);
    });
  }

  it("Postmark: Sandbox server, missing stream, stream that handles unsubscribes", async () => {
    const reads = { ...byId("postmark").reads, "/server": { Name: "S", DeliveryType: "Sandbox", TrackOpens: true, TrackLinks: "None" } };
    const facts = await postmarkPlatform.test(
      { serverToken: "t", messageStream: "absent" },
      deps(fake(() => json({}), { ...reads, "/message-streams/absent": undefined } as any).fn),
    );
    const ids = facts.checks!.map((x) => x.id);
    expect(ids).toEqual(expect.arrayContaining(["postmarkSandbox", "trackingOff", "postmarkStreamMissing", "postmarkNoAccountToken"]));
    const r2 = {
      ...byId("postmark").reads,
      "/message-streams/broadcast": { MessageStreamType: "Transactional", SubscriptionManagementConfiguration: { UnsubscribeHandlingType: "Postmark" } },
    };
    const f2 = await postmarkPlatform.test({ serverToken: "t" }, deps(fake(() => json({}), r2).fn));
    expect(f2.checks!.map((x) => x.id)).toEqual(expect.arrayContaining(["postmarkStreamType", "postmarkProviderUnsubscribe"]));
    // Without the account token, no sender is claimed as verified.
    await expect(postmarkPlatform.senders!({ serverToken: "t" }, deps(fake(() => json({})).fn))).rejects.toThrow();
  });

  it("SendGrid: key without the mail.send permission refused; EU on the European URL", async () => {
    const reads = { ...byId("sendgrid").reads, "/v3/scopes": { scopes: ["whitelabel.read"] } };
    await expect(sendgridPlatform.test({ apiKey: "SG.x" }, deps(fake(() => json({}), reads).fn))).rejects.toMatchObject({
      kind: "account",
      code: "missing_scope",
    });
    const f = fake(() => json({}), byId("sendgrid").reads);
    await sendgridPlatform.test({ apiKey: "SG.x", region: "eu" }, deps(f.fn));
    expect(f.calls.every((x) => x.url.host === "api.eu.sendgrid.com")).toBe(true);
  });

  it("Mailgun: domain missing from the region, or not active yet", async () => {
    const f = await mailgunPlatform.test({ apiKey: "k", domain: "mg.autre.example", region: "us" }, deps(fake(() => json({}), byId("mailgun").reads).fn));
    expect(f.checks).toEqual([{ id: "mailgunDomainMissing", level: "error", vars: { domain: "mg.autre.example", region: "US" } }]);
    const reads = { "/v4/domains": { items: [{ name: EXAMPLE.domain, state: "unverified" }] } };
    const g = await mailgunPlatform.test({ apiKey: "k", domain: EXAMPLE.domain }, deps(fake(() => json({}), reads).fn));
    expect(g.checks![0]).toMatchObject({ id: "mailgunDomainState", level: "error" });
  });
});

describe("closed beta: sending a message", () => {
  it("Postmark: one recipient, stream, unsubscribe headers, newsletter tag", async () => {
    const f = fake(byId("postmark").ok);
    const res = await postmarkPlatform.direct!.send(byId("postmark").config, MSG, deps(f.fn));
    expect(res.messageId).toBe("pm-1");
    const { url, init, body } = f.calls[0];
    expect(url.href).toBe("https://api.postmarkapp.com/email");
    expect((init.headers as any)["X-Postmark-Server-Token"]).toBe("pm-server");
    expect(body).toMatchObject({ To: MSG.to, MessageStream: "broadcast", Tag: "nl_abc123", Metadata: { newsletter: "nl_abc123" }, ReplyTo: MSG.replyTo });
    expect(body.Headers).toEqual([
      { Name: "List-Unsubscribe", Value: `<${MSG.listUnsubscribe}>` },
      { Name: "List-Unsubscribe-Post", Value: "List-Unsubscribe=One-Click" },
    ]);
  });

  it("SendGrid: one personalization, one address, identifier read from X-Message-ID", async () => {
    const f = fake(byId("sendgrid").ok);
    const res = await sendgridPlatform.direct!.send(byId("sendgrid").config, MSG, deps(f.fn));
    expect(res.messageId).toBe("sg-1");
    const { url, body } = f.calls[0];
    expect(url.href).toBe("https://api.sendgrid.com/v3/mail/send");
    expect(body.personalizations).toEqual([{ to: [{ email: MSG.to }], custom_args: { newsletter: "nl_abc123" } }]);
    expect(body.from).toEqual({ email: `newsletter@${EXAMPLE.domain}`, name: "Exemple" });
    expect(body.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(body.categories).toEqual([PRODUCT.slug]);
  });

  it("Mailgun: domain of the chosen region, h: headers, newsletter variable", async () => {
    const f = fake(byId("mailgun").ok);
    const res = await mailgunPlatform.direct!.send(byId("mailgun").config, MSG, deps(f.fn));
    expect(res.messageId).toBe(`mg-1@${EXAMPLE.domain}`);
    const { url, body } = f.calls[0];
    expect(url.href).toBe(`https://api.eu.mailgun.net/v3/${EXAMPLE.domain}/messages`);
    const form = body as FormData;
    expect(form.getAll("to")).toEqual([MSG.to]);
    expect(form.get("h:List-Unsubscribe")).toBe(`<${MSG.listUnsubscribe}>`);
    expect(form.get("v:newsletter")).toBe("nl_abc123");
  });

  it("Mailjet: message identifier read without loss, dedup per campaign only for a newsletter", async () => {
    const f = fake(byId("mailjet").ok);
    const res = await mailjetPlatform.direct!.send(byId("mailjet").config, MSG, deps(f.fn));
    expect(res.messageId).toBe("1152921504606846976");
    const m = f.calls[0].body.Messages;
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ To: [{ Email: MSG.to }], CustomCampaign: `${PRODUCT.slug}-nl_abc123`, DeduplicateCampaign: true });
    expect(m[0].Headers["List-Unsubscribe"]).toBe(`<${MSG.listUnsubscribe}>`);
    await mailjetPlatform.direct!.send(byId("mailjet").config, { ...MSG, idempotencyKey: `test:r:c:${Date.now()}` }, deps(f.fn));
    expect(f.calls[1].body.Messages[0].CustomCampaign).toBeUndefined();
    expect(quoteMessageIds('{"MessageID": 19421777835146490}')).toBe('{"MessageID":"19421777835146490"}');
  });

  it("Postmark: suppression list of the stream read before the send", async () => {
    const out = await postmarkPlatform.direct!.suppressedEmails!(byId("postmark").config, deps(fake(() => json({}), byId("postmark").reads).fn));
    expect(out).toEqual(["bloque@example.com"]);
  });
});

// Error response of each provider, as documented.
const ERRORS: Record<string, (status: number) => Response> = {
  postmark: (s) => json({ ErrorCode: s === 401 ? 10 : 300, Message: "x" }, s),
  sendgrid: (s) => json({ errors: [{ message: "x", field: null }] }, s),
  mailgun: (s) => json({ message: "x" }, s),
  mailjet: (s) =>
    json(
      { Messages: [{ Status: "error", Errors: [{ ErrorIdentifier: "i", ErrorCode: "send-0003", StatusCode: s, ErrorMessage: "x", ErrorRelatedTo: ["To"] }] }] },
      s,
    ),
};

describe("closed beta: error classification (one attempt, never an automatic resend)", () => {
  for (const c of CASES) {
    const send = async (r: () => Response | Promise<Response>) => {
      const f = fake(() => r() as Response);
      const err = await getPlatform(c.id)
        .direct!.send(c.config, MSG, deps(f.fn))
        .catch((e) => e);
      return { err: err as ConnectorError, calls: f.calls.length };
    };

    it(`${c.id}: 400 clean refusal of the message, no retry`, async () => {
      const { err, calls } = await send(() => ERRORS[c.id](400));
      expect(err.kind).toBe("recipient");
      expect(calls).toBe(1);
    });

    it(`${c.id}: 401 key refused, the whole account (pause)`, async () => {
      const { err, calls } = await send(() => ERRORS[c.id](401));
      expect(err.kind).toBe("account");
      expect(calls).toBe(1);
    });

    it(`${c.id}: 429 transient, the engine waits then resumes`, async () => {
      const { err } = await send(() => ERRORS[c.id](429));
      expect(err.kind).toBe("transient");
    });

    it(`${c.id}: 500 uncertain, never redone`, async () => {
      const { err, calls } = await send(() => ERRORS[c.id](500));
      expect(err.kind).toBe("timeout");
      expect(calls).toBe(1);
    });

    it(`${c.id}: network cut, uncertain`, async () => {
      const { err, calls } = await send(() => {
        throw new TypeError("fetch failed");
      });
      expect(err.kind).toBe("timeout");
      expect(calls).toBe(1);
    });

    it(`${c.id}: unreadable 2xx answer (malformed body): uncertain, never a replayable failure`, async () => {
      const { err, calls } = await send(() => new Response("<html>passerelle</html>", { status: 200, headers: { "content-type": "text/html" } }));
      expect(err).toBeInstanceOf(ConnectorError);
      expect(err.kind).toBe("timeout");
      expect(calls).toBe(1);
    });

    it(`${c.id}: through the engine, unreadable, empty answer or unexpected exception: uncertain, "retry failures" resends nothing`, async () => {
      for (const answer of [
        () => new Response("{oups", { status: 200 }),
        // Body cut after the status: an exception that is not a classified error of the connector.
        () => ({ ok: true, status: 200, headers: new Headers(), text: async () => Promise.reject(new TypeError("terminated")) }) as unknown as Response,
      ]) {
        const e = engine(3);
        const f = fake(answer);
        await runSend({
          scope: e.scope,
          newsletterId: "nl",
          direct: getPlatform(c.id).direct!,
          config: c.config,
          deps: deps(f.fn),
          from: `newsletter@${EXAMPLE.domain}`,
          versionsById,
          sleep: async () => {},
          unsubscribeUrl: () => "https://app.example/api/u/t",
        } as any);
        expect(f.calls).toHaveLength(3);
        expect(e.rows()).toEqual([{ status: "uncertain", n: 3 }]);
        expect(requeueFailed(e.scope, "nl")).toBe(0);
        expect(e.status()).toBe("attention");
      }
    });

    it(`${c.id}: through the engine, an exclusion added after the launch is respected (never sent)`, async () => {
      const e = engine(3);
      e.db.$client
        .prepare("INSERT INTO exclusions (id, workspace_id, kind, value, created_at) VALUES ('ex1', 'ws', 'unsubscribed', 'p1@example.com', ?)")
        .run(new Date().toISOString());
      const f = counted(c);
      await runSend({
        scope: e.scope,
        newsletterId: "nl",
        direct: getPlatform(c.id).direct!,
        config: c.config,
        deps: deps(f.fn),
        from: `newsletter@${EXAMPLE.domain}`,
        versionsById,
        sleep: async () => {},
        unsubscribeUrl: () => "https://app.example/api/u/t",
      } as any);
      const bodies = f.calls
        .filter((x) => (x.init.method ?? "GET") === "POST")
        .map((x) => (x.body instanceof FormData ? String(x.body.get("to")) : JSON.stringify(x.body)));
      expect(bodies).toHaveLength(2);
      expect(bodies.some((b) => b.includes("p1@example.com"))).toBe(false);
      expect(e.rows()).toEqual(
        expect.arrayContaining([
          { status: "skipped", n: 1 },
          { status: "sent", n: 2 },
        ]),
      );
    });

    it(`${c.id}: through the engine, an outage leaves the message uncertain and it is never resent`, async () => {
      const e = engine(3);
      const f = fake(() => ERRORS[c.id](503));
      await runSend({
        scope: e.scope,
        newsletterId: "nl",
        direct: getPlatform(c.id).direct!,
        config: c.config,
        deps: deps(f.fn),
        from: `newsletter@${EXAMPLE.domain}`,
        versionsById,
        sleep: async () => {},
        unsubscribeUrl: () => "https://app.example/api/u/t",
      } as any);
      // A single call per recipient: none is retried, all stay uncertain.
      const to = f.calls.map((x) => (x.body instanceof FormData ? x.body.get("to") : JSON.stringify(x.body).match(/p\d@example\.com/)?.[0]));
      expect(to).toHaveLength(3);
      expect(new Set(to).size).toBe(3);
      expect(e.rows()).toEqual([{ status: "uncertain", n: 3 }]);
      expect(e.status()).toBe("attention");
    });
  }

  it("Postmark: 422 account pending approval (412) pauses everything, inactive address (406) only that one", async () => {
    const pending = await postmarkPlatform
      .direct!.send(byId("postmark").config, MSG, deps(fake(() => json({ ErrorCode: 412, Message: "x" }, 422)).fn))
      .catch((e) => e);
    expect(pending.kind).toBe("account");
    const inactive = await postmarkPlatform
      .direct!.send(byId("postmark").config, MSG, deps(fake(() => json({ ErrorCode: 406, Message: "x" }, 422)).fn))
      .catch((e) => e);
    expect(inactive.kind).toBe("recipient");
  });

  it("Mailgun: 420 (recipient limit) transient; 404 missing domain, the whole account", async () => {
    const limited = await mailgunPlatform.direct!.send(byId("mailgun").config, MSG, deps(fake(() => json({ message: "x" }, 420)).fn)).catch((e) => e);
    expect(limited.kind).toBe("transient");
    const missing = await mailgunPlatform
      .direct!.send(byId("mailgun").config, MSG, deps(fake(() => json({ message: "Domain not found" }, 404)).fn))
      .catch((e) => e);
    expect(missing.kind).toBe("account");
  });

  it("Mailjet: sender refused, the whole account; 200 answer without status, uncertain", async () => {
    const from = json({ Messages: [{ Status: "error", Errors: [{ ErrorCode: "send-0010", StatusCode: 400, ErrorRelatedTo: ["From"] }] }] }, 400);
    expect((await mailjetPlatform.direct!.send(byId("mailjet").config, MSG, deps(fake(() => from).fn)).catch((e) => e)).kind).toBe("account");
    const odd = await mailjetPlatform.direct!.send(byId("mailjet").config, MSG, deps(fake(() => json({ Messages: [{}] })).fn)).catch((e) => e);
    expect(odd.kind).toBe("timeout");
  });
});

// Direct send engine, without a server (same setup as tests/sending.test.ts).
function engine(n: number) {
  const db = openDb(":memory:");
  const scope = new Scope(db, "ws");
  const now = new Date().toISOString();
  db.$client
    .prepare(
      "INSERT INTO newsletters (id, workspace_id, name, brief, cohorts, questions, status, created_at, updated_at) VALUES ('nl', 'ws', 'n', '{}', '[]', '[]', 'sending', ?, ?)",
    )
    .run(now, now);
  freezeRecipients(
    scope,
    "nl",
    Array.from({ length: n }, (_, i) => ({ email: `p${i}@example.com`, cohortId: "c", versionId: "v" })),
    new ExclusionSet([]),
    new Set(),
  );
  const status = () => (db.$client.prepare("SELECT status FROM newsletters").get() as { status: string }).status;
  const rows = () => db.$client.prepare("SELECT status, COUNT(*) AS n FROM sends GROUP BY status").all();
  return { db, scope, status, rows };
}
const versionsById = new Map([["v", { subject: "S", html: `<p>x <a href="${OUR_UNSUBSCRIBE_TAG}">d</a></p>`, text: "x" }]]);

describe("closed beta: webhook verification", () => {
  it("Mailgun: HMAC of timestamp + token, timestamp too old refused", () => {
    const key = "cle-de-signature-0123456789";
    const ts = "1766400000";
    const sig = crypto
      .createHmac("sha256", key)
      .update(ts + "tok")
      .digest("hex");
    const now = Number(ts);
    expect(verifyMailgun(key, { signature: { timestamp: ts, token: "tok", signature: sig } }, now)).toBe(true);
    expect(verifyMailgun(key, { signature: { timestamp: ts, token: "autre", signature: sig } }, now)).toBe(false);
    expect(verifyMailgun(key, { signature: { timestamp: ts, token: "tok", signature: sig } }, now + WEBHOOKS.signedReplayWindowSeconds + 1)).toBe(false);
    expect(verifyMailgun(key, {}, now)).toBe(false);
  });

  it("SendGrid: ECDSA over timestamp + raw body; key that is not an EC key refused", () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const pub = publicKey.export({ type: "spki", format: "der" }).toString("base64");
    const body = '[{"event":"delivered"}]';
    const ts = "1766400000";
    const sig = crypto
      .createSign("sha256")
      .update(ts + body)
      .sign(privateKey, "base64");
    const h = { "x-twilio-email-event-webhook-signature": sig, "x-twilio-email-event-webhook-timestamp": ts };
    expect(verifySendgrid(pub, h, body, Number(ts))).toBe(true);
    expect(verifySendgrid(pub, h, body.replace("delivered", "bounce"), Number(ts))).toBe(false);
    expect(verifySendgrid(pub, {}, body, Number(ts))).toBe(false);
    expect(secretValid("ecdsa", pub)).toBe(true);
    const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 1024 }).publicKey.export({ type: "spki", format: "der" }).toString("base64");
    expect(secretValid("ecdsa", rsa)).toBe(false);
    expect(secretValid("hmac", "court")).toBe(false);
  });

  it("basic authentication compared exactly", () => {
    const ok = `Basic ${Buffer.from(`${WEBHOOKS.basicUser}:motdepasse`).toString("base64")}`;
    expect(verifyBasic("motdepasse", { authorization: ok })).toBe(true);
    expect(verifyBasic("motdepasse", { authorization: ok.slice(0, -2) })).toBe(false);
    expect(verifyBasic("motdepasse", {})).toBe(false);
  });

  it("events read according to each provider's documentation", () => {
    expect(
      parsePostmarkEvent("t", { RecordType: "Bounce", ID: 1, Type: "HardBounce", MessageID: "m", Email: "A@x.co", BouncedAt: "2026-12-22T00:00:00Z" }),
    ).toMatchObject([{ type: "bounced", email: "a@x.co", messageId: "m" }]);
    expect(parsePostmarkEvent("t", { RecordType: "Bounce", ID: 2, Type: "Transient", MessageID: "m", Email: "a@x.co" })[0].type).toBe("softBounce");
    expect(
      parsePostmarkEvent("t", {
        RecordType: "SubscriptionChange",
        MessageID: "m",
        Recipient: "a@x.co",
        SuppressSending: true,
        SuppressionReason: "ManualSuppression",
        Origin: "Recipient",
      })[0].type,
    ).toBe("unsubscribed");
    expect(
      parsePostmarkEvent("t", {
        RecordType: "SubscriptionChange",
        MessageID: "m",
        Recipient: "a@x.co",
        SuppressSending: false,
        SuppressionReason: "ManualSuppression",
        Origin: "Recipient",
      }),
    ).toEqual([]);
    expect(
      parseSendgridEvents([{ event: "bounce", type: "blocked", email: "a@x.co", sg_message_id: "sg-1.filter0001", sg_event_id: "e1", timestamp: 1766400000 }]),
    ).toMatchObject([{ type: "softBounce", messageId: "sg-1" }]);
    expect(parseSendgridEvents([{ event: "spamreport", email: "a@x.co", sg_message_id: "sg-1.f", sg_event_id: "e2", timestamp: 1 }])[0].type).toBe(
      "complained",
    );
    expect(
      parseMailgunEvent({
        "event-data": {
          event: "failed",
          severity: "permanent",
          id: "ev",
          recipient: "a@x.co",
          timestamp: 1766400000.5,
          message: { headers: { "message-id": "mg-1@x.co" } },
        },
      }),
    ).toMatchObject([{ type: "bounced", messageId: "mg-1@x.co" }]);
    expect(
      parseMailgunEvent({
        "event-data": { event: "failed", severity: "temporary", id: "ev", recipient: "a@x.co", message: { headers: { "message-id": "m" } } },
      })[0].type,
    ).toBe("softBounce");
    const mj = parseMailjetEvents(
      JSON.parse(
        quoteMessageIds(
          '[{"event":"bounce","time":1766400000,"MessageID": 1152921504606846976,"email":"a@x.co","hard_bounce":true},{"event":"blocked","MessageID": 1,"email":"a@x.co","time":1}]',
        ),
      ),
    );
    expect(mj).toMatchObject([{ type: "bounced", messageId: "1152921504606846976" }]);
  });
});

// ---------- Through the real path: closed beta, send, webhook ----------

let world: World;
afterEach(async () => world?.close());

async function ready(fetch: typeof globalThis.fetch) {
  world = await makeWorld({ ai: new DemoProvider(fixtures()), deps: { fetch } });
  const c = world.client();
  await c.register("owner@example.com", { name: "Exemple SAS" });
  await c.ok("POST", "/api/onboarding/example");
  await c.ok("POST", "/api/brand/proposal/accept");
  return c;
}

async function newsletter(c: Client) {
  const nl = await c.ok("POST", "/api/newsletters", { name: "Décembre" });
  await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "On annonce les modèles partagés et l'export." });
  await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Oui, inclus dans l'offre Équipe. 30 est juste." });
  await c.ok("POST", `/api/newsletters/${nl.id}/versions/actifs/figures`, { figures: ["30"] });
  return nl.id as string;
}

async function usePlatform(c: Client, provider: string, config: Config) {
  const acc = await c.ok("GET", "/api/account");
  world.db.$client
    .prepare("UPDATE connections SET provider = ?, config_enc = ? WHERE workspace_id = ? AND kind = 'platform'")
    .run(provider, encryptJson(config, world.services.masterKey), acc.workspace.id);
  const source = (await c.ok("GET", "/api/connections?kind=source"))[0];
  await c.ok("PUT", "/api/subscribers/rule", { connectionId: source.id });
  return acc;
}

// Sends a newsletter through the connector; returns the address and the identifier of the first message sent.
async function sendOne(c: Client, provider: string) {
  const id = await newsletter(c);
  const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
  expect(pf.problems).toEqual([]);
  await c.ok("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
  await waitForRunner(id);
  const row = world.db.$client.prepare("SELECT email, provider_message_id AS mid FROM sends WHERE status = 'sent' ORDER BY email LIMIT 1").get() as {
    email: string;
    mid: string;
  };
  expect(row?.mid, provider).toBeTruthy();
  return { id, ...row };
}

// Each sent message gets its own identifier.
function counted(c: Case) {
  let n = 0;
  return fake(() => {
    n++;
    if (c.id === "postmark") return json({ To: "x", MessageID: `pm-${n}`, ErrorCode: 0 });
    if (c.id === "sendgrid") return new Response(null, { status: 202, headers: { "x-message-id": `sg-${n}` } });
    if (c.id === "mailgun") return json({ id: `<mg-${n}@${EXAMPLE.domain}>`, message: "Queued" });
    return new Response(`{"Messages":[{"Status":"success","To":[{"MessageID": ${1152921504606846976n + BigInt(n)}}]}]}`, { status: 200 });
  }, c.reads);
}

describe("closed beta (mechanism kept): opening per organization, on a test entry", { timeout: 60_000 }, () => {
  it("connection refused outside the list, accepted for an allowed organization", async () => {
    const fixture = addClosedBetaFixture("mailgun");
    try {
      const f = fake(byId("mailgun").ok, byId("mailgun").reads);
      const c = await ready(f.fn);
      const acc = await c.ok("GET", "/api/account");
      expect(acc.betaOpen).toBe(false);
      const input = { provider: BETA_FIXTURE_ID, config: byId("mailgun").config };
      expect((await c.call("POST", "/api/connections/test", input)).status).toBe(400);
      world.services.runtime.betaOrgs = [acc.organization.id];
      expect((await c.ok("GET", "/api/account")).betaOpen).toBe(true);
      const tested = await c.ok("POST", "/api/connections/test", input);
      expect(tested.ok).toBe(true);
      expect(tested.facts.checks.some((x: any) => x.id === "domainsVerified")).toBe(true);
      // Another organization: still closed.
      world.services.runtime.betaOrgs = ["org_autre"];
      expect((await c.call("POST", "/api/connections/test", input)).status).toBe(400);
      // Creation: refused outside the list, accepted inside it.
      const create = { ...input, label: "Fiche de test" };
      const refusedCreate = await c.call("POST", "/api/connections", create);
      expect(refusedCreate.status).toBe(400);
      world.services.runtime.betaOrgs = [acc.organization.id];
      const conn = await c.ok("POST", "/api/connections", create);
      expect(conn.provider).toBe(BETA_FIXTURE_ID);
      // Reconnection: refused for an organization removed from the beta, accepted if it comes back.
      await c.ok("POST", `/api/connections/${conn.id}/disconnect`);
      world.services.runtime.betaOrgs = [];
      const closed = await c.call("POST", `/api/connections/${conn.id}/reconnect`, { config: input.config });
      expect(closed.status).toBe(400);
      expect(closed.json).toEqual(refusedCreate.json);
      expect((await c.call("POST", "/api/connections", create)).status).toBe(400);
      world.services.runtime.betaOrgs = [acc.organization.id];
      expect((await c.ok("POST", `/api/connections/${conn.id}/reconnect`, { config: input.config })).id).toBe(conn.id);
    } finally {
      fixture.remove();
    }
  });

  it("the four real tools connect without BETA_ORGS", async () => {
    for (const [i, id] of CASES.map((x) => x.id).entries()) {
      if (i > 0) await world.close();
      const f = fake(byId(id).ok, byId(id).reads);
      const c = await ready(f.fn);
      expect(world.services.runtime.betaOrgs).toEqual([]);
      expect((await c.ok("GET", "/api/account")).betaOpen).toBe(false);
      const tested = await c.ok("POST", "/api/connections/test", { provider: id, config: byId(id).config });
      expect(tested.ok, id).toBe(true);
    }
  });
});

describe("closed beta: simulated real send then feedback through webhook", { timeout: 60_000 }, () => {
  it("Postmark: URL with password; refused without it; hard bounce excluded", async () => {
    const f = counted(byId("postmark"));
    const c = await ready(f.fn);
    await usePlatform(c, "postmark", byId("postmark").config);
    const sent = await sendOne(c, "postmark");
    expect(f.calls.filter((x) => x.init.method === "POST").every((x) => x.body.To && !String(x.body.To).includes(","))).toBe(true);
    const info = (await c.ok("GET", "/api/sending")).webhook;
    expect(info.kind).toBe("basic");
    const url = new URL(info.url);
    expect(url.username).toBe(WEBHOOKS.basicUser);
    const auth = `Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString("base64")}`;
    const payload = JSON.stringify({
      RecordType: "Bounce",
      ID: 42,
      Type: "HardBounce",
      TypeCode: 1,
      MessageID: sent.mid,
      Email: sent.email,
      BouncedAt: new Date().toISOString(),
    });
    const none = await world.app.inject({ method: "POST", url: url.pathname, headers: { "content-type": "application/json" }, payload });
    expect(none.statusCode).toBe(401);
    const wrong = await world.app.inject({
      method: "POST",
      url: url.pathname,
      headers: { "content-type": "application/json", authorization: `Basic ${Buffer.from(`${WEBHOOKS.basicUser}:faux`).toString("base64")}` },
      payload,
    });
    expect(wrong.statusCode).toBe(401);
    expect((await c.ok("GET", "/api/exclusions")).some((x: any) => x.value === sent.email)).toBe(false);
    const ok = await world.app.inject({ method: "POST", url: url.pathname, headers: { "content-type": "application/json", authorization: auth }, payload });
    expect(ok.statusCode).toBe(200);
    expect((await c.ok("GET", "/api/exclusions")).find((x: any) => x.value === sent.email)?.kind).toBe("bounced");
  });

  it("SendGrid: refused without a saved public key or when badly signed; unsubscribe excluded", async () => {
    const f = counted(byId("sendgrid"));
    const c = await ready(f.fn);
    await usePlatform(c, "sendgrid", byId("sendgrid").config);
    const sent = await sendOne(c, "sendgrid");
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const payload = JSON.stringify([
      { event: "unsubscribe", email: sent.email, timestamp: Math.floor(Date.now() / 1000), sg_event_id: "ev-1", sg_message_id: `${sent.mid}.filter0001.1.0` },
    ]);
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = crypto
      .createSign("sha256")
      .update(ts + payload)
      .sign(privateKey, "base64");
    const headers = { "content-type": "application/json", "x-twilio-email-event-webhook-signature": sig, "x-twilio-email-event-webhook-timestamp": ts };
    const before = (await c.ok("GET", "/api/sending")).webhook;
    const path = new URL(before.url).pathname;
    expect((await world.app.inject({ method: "POST", url: path, headers, payload })).statusCode).toBe(401);
    expect((await c.call("PUT", "/api/sending/webhook", { secret: "pas-une-cle" })).status).toBe(400);
    await c.ok("PUT", "/api/sending/webhook", { secret: publicKey.export({ type: "spki", format: "der" }).toString("base64") });
    const forged = await world.app.inject({
      method: "POST",
      url: path,
      headers: {
        ...headers,
        "x-twilio-email-event-webhook-signature": crypto
          .createSign("sha256")
          .update(ts + payload)
          .sign(crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey, "base64"),
      },
      payload,
    });
    expect(forged.statusCode).toBe(401);
    expect((await world.app.inject({ method: "POST", url: path, headers, payload })).statusCode).toBe(200);
    expect((await c.ok("GET", "/api/exclusions")).find((x: any) => x.value === sent.email)?.kind).toBe("unsubscribed");
  });

  it("Mailgun: signing key; wrong signature refused; complaint excluded", async () => {
    const f = counted(byId("mailgun"));
    const c = await ready(f.fn);
    await usePlatform(c, "mailgun", byId("mailgun").config);
    const sent = await sendOne(c, "mailgun");
    const key = "cle-de-signature-webhooks-0123";
    const info = await c.ok("PUT", "/api/sending/webhook", { secret: key });
    expect(info.kind).toBe("hmac");
    const ts = String(Math.floor(Date.now() / 1000));
    const body = (sig: string) =>
      JSON.stringify({
        signature: { timestamp: ts, token: "jeton-unique", signature: sig },
        "event-data": { event: "complained", id: "ev-9", timestamp: Number(ts), recipient: sent.email, message: { headers: { "message-id": sent.mid } } },
      });
    const path = new URL(info.url).pathname;
    expect(
      (await world.app.inject({ method: "POST", url: path, headers: { "content-type": "application/json" }, payload: body("0".repeat(64)) })).statusCode,
    ).toBe(401);
    const sig = crypto
      .createHmac("sha256", key)
      .update(ts + "jeton-unique")
      .digest("hex");
    expect((await world.app.inject({ method: "POST", url: path, headers: { "content-type": "application/json" }, payload: body(sig) })).statusCode).toBe(200);
    expect((await c.ok("GET", "/api/exclusions")).find((x: any) => x.value === sent.email)?.kind).toBe("complained");
  });

  it("Mailjet: URL with password; grouped events; hard bounce excluded", async () => {
    const f = counted(byId("mailjet"));
    const c = await ready(f.fn);
    await usePlatform(c, "mailjet", byId("mailjet").config);
    const sent = await sendOne(c, "mailjet");
    expect(sent.mid).toMatch(/^1152921504606846\d{3}$/);
    const url = new URL((await c.ok("GET", "/api/sending")).webhook.url);
    const auth = `Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString("base64")}`;
    const payload = `[{"event":"bounce","time":${Math.floor(Date.now() / 1000)},"MessageID": ${sent.mid},"email":"${sent.email}","hard_bounce":true,"error":"user unknown"}]`;
    expect((await world.app.inject({ method: "POST", url: url.pathname, headers: { "content-type": "application/json" }, payload })).statusCode).toBe(401);
    expect(
      (await world.app.inject({ method: "POST", url: url.pathname, headers: { "content-type": "application/json", authorization: auth }, payload })).statusCode,
    ).toBe(200);
    expect((await c.ok("GET", "/api/exclusions")).find((x: any) => x.value === sent.email)?.kind).toBe("bounced");
  });
});
