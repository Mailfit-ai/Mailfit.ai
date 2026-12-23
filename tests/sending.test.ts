import crypto from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { DemoProvider } from "../server/ai/provider.js";
import { encryptJson } from "../server/security/crypto.js";
import { setSesClientFactory } from "../server/connectors/platforms/ses.js";
import { ConnectorError, httpJson, type DirectOps, type OutgoingEmail } from "../server/connectors/types.js";
import { runDueSchedules, waitForRunner, zonedToUtc } from "../server/sending/service.js";
import { setOrgPlan } from "../server/billing/quota.js";
import { Scope } from "../server/db/scope.js";
import { tokenFor, unsubscribePage } from "../server/unsubscribe/service.js";
import { openDb } from "../server/db/index.js";
import { freezeRecipients, runSend } from "../server/sending/engine.js";
import { ExclusionSet } from "../server/exclusions/filter.js";
import { initCampaignSends, runCampaigns, campaignRows } from "../server/sending/campaigns.js";
import { personalize, translateTags, providerFieldMap } from "../server/render/merge.js";
import { badgeLabel, badgeMarkers, contrast, withBadge } from "../server/render/badge.js";
import { safeError } from "../server/connections/service.js";
import { verifySvix, verifySns, snsStringToSign, snsCertAllowed, parseSesEvent } from "../server/sending/provider-webhooks.js";
import { brokenLinks } from "../server/sending/checks.js";
import { EXAMPLE, FREE_GUARD, PRODUCT_BADGE, OUR_UNSUBSCRIBE_TAG, PLANS, PRODUCT, UNSUBSCRIBE_TAGS, planOf } from "../shared/config.js";
import { makeWorld, type Client, type World } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";
import { mockFetch } from "./helpers/http.js";

// Send (CONCEPTION.md, sections 1 to 3): each behavior through the real path, provider responses
// simulated from their official documentation. No network call.

let world: World;
afterEach(async () => world?.close());

const PAID = PLANS.find((p) => !p.free)!.id;

async function ready(opts: Parameters<typeof makeWorld>[0] = {}, email = "owner@example.com") {
  world = await makeWorld({ ai: new DemoProvider(fixtures()), ...opts });
  const c = world.client();
  await c.register(email, { name: "Exemple SAS" });
  await c.ok("POST", "/api/onboarding/example");
  await c.ok("POST", "/api/brand/proposal/accept");
  return c;
}

async function newsletter(c: Client, name = "Décembre") {
  const nl = await c.ok("POST", "/api/newsletters", { name });
  await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "On annonce les modèles partagés et l'export." });
  await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Oui, inclus dans l'offre Équipe. 30 est juste." });
  await c.ok("POST", `/api/newsletters/${nl.id}/versions/actifs/figures`, { figures: ["30"] });
  return nl.id as string;
}

async function usePlatform(c: Client, provider: string, config: Record<string, string>) {
  const acc = await c.ok("GET", "/api/account");
  world.db.$client
    .prepare("UPDATE connections SET provider = ?, config_enc = ? WHERE workspace_id = ? AND kind = 'platform'")
    .run(provider, encryptJson(config, world.services.masterKey), acc.workspace.id);
  return acc;
}

async function subscribeAll(c: Client) {
  const source = (await c.ok("GET", "/api/connections?kind=source"))[0];
  return c.ok("PUT", "/api/subscribers/rule", { connectionId: source.id });
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// Simulated Resend: /domains (verified domain), /emails (send), /contacts (empty).
function resendFetch(onEmail: (body: any, n: number) => Response | undefined = () => undefined) {
  const sent: any[] = [];
  const fn = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.host !== "api.resend.com") return json({}, 404);
    if (url.pathname === "/domains") return json({ data: [{ name: EXAMPLE.domain, status: "verified" }] });
    if (url.pathname === "/contacts") return json({ data: [], has_more: false });
    if (url.pathname === "/emails" && init.method === "POST") {
      const body = JSON.parse(String(init.body));
      const r = onEmail(body, sent.length);
      if (r) return r;
      sent.push({ body, headers: init.headers });
      return json({ id: `re_${sent.length}` });
    }
    return json({}, 404);
  }) as typeof fetch;
  return { fn, sent };
}

describe("A1: unsubscribe link recognized for each provider (real connector, simulated HTTP)", () => {
  it("Brevo: provider tag, campaign created and sent", async () => {
    const calls: any[] = [];
    const fn = (async (input: any, init: RequestInit = {}) => {
      const url = new URL(String(input));
      calls.push({ path: url.pathname, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : null });
      if (url.pathname === "/v3/senders") return json({ senders: [{ email: `newsletter@${EXAMPLE.domain}`, active: true }] });
      if (url.pathname === "/v3/contacts/folders" && init.method !== "POST") return json({ folders: [] });
      if (url.pathname === "/v3/contacts/folders") return json({ id: 3 }, 201);
      if (url.pathname === "/v3/contacts/lists") return json({ id: calls.length }, 201);
      if (/\/contacts\/add$/.test(url.pathname)) return json({ contacts: { success: [], failure: [] } }, 201);
      if (url.pathname === "/v3/emailCampaigns" && init.method === "POST") return json({ id: 1000 + calls.length }, 201);
      if (/sendNow$/.test(url.pathname)) return new Response(null, { status: 204 });
      return json({}, 404);
    }) as typeof fetch;
    const c = await ready({ deps: { fetch: fn } });
    await usePlatform(c, "brevo", { apiKey: "xkeysib-test" });
    const id = await newsletter(c);
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect(pf.problems).toEqual([]);
    await c.ok("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    await waitForRunner(id);
    const nl = await c.ok("GET", `/api/newsletters/${id}`);
    expect(
      nl.status,
      JSON.stringify([
        nl.pauseReason,
        calls.map((x) => x.method + x.path).slice(0, 12),
        world.db.$client.prepare("SELECT status, error FROM campaign_sends").all(),
      ]),
    ).toBe("done");
    const html = calls.filter((x) => x.path === "/v3/emailCampaigns" && x.method === "POST").map((x) => x.body.htmlContent);
    expect(html.length).toBeGreaterThan(0);
    for (const h of html) {
      expect(h).toContain(`href="${UNSUBSCRIBE_TAGS.brevo}"`);
      // A2: first name translated into the Brevo syntax, with a clean fallback.
      expect(h).toContain("{% if contact.");
      expect(h).not.toMatch(/\{\{prenom/);
    }
  });

  it("Mailchimp: provider tag, segment, content then send", async () => {
    const calls: any[] = [];
    const fn = (async (input: any, init: RequestInit = {}) => {
      const url = new URL(String(input));
      calls.push({ path: url.pathname, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : null });
      if (/\/segments$/.test(url.pathname)) return json({ id: calls.length });
      if (/\/segments\/\d+$/.test(url.pathname)) return json({ total_added: JSON.parse(String(init.body)).members_to_add.length });
      if (url.pathname === "/3.0/campaigns") return json({ id: `c${calls.length}` });
      if (/\/content$/.test(url.pathname)) return json({});
      if (/actions\/send$/.test(url.pathname)) return new Response(null, { status: 204 });
      return json({}, 404);
    }) as typeof fetch;
    const c = await ready({ deps: { fetch: fn } });
    await usePlatform(c, "mailchimp", { apiKey: "k-us1", audienceId: "L1" });
    const id = await newsletter(c);
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect(pf.problems).toEqual([]);
    await c.ok("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    await waitForRunner(id);
    expect((await c.ok("GET", `/api/newsletters/${id}`)).status).toBe("done");
    const contents = calls.filter((x) => /\/content$/.test(x.path)).map((x) => x.body.html);
    for (const h of contents) {
      expect(h).toContain(`href="${UNSUBSCRIBE_TAGS.mailchimp}"`);
      expect(h).toContain("*|IF:");
    }
  });

  it("HubSpot (manual): provider tag, lists and drafts, sender corrected", async () => {
    const calls: any[] = [];
    const fn = (async (input: any, init: RequestInit = {}) => {
      const url = new URL(String(input));
      calls.push({ path: url.pathname, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : null });
      if (url.pathname === "/crm/v3/lists") return json({ list: { listId: String(calls.length) } });
      if (url.pathname === "/crm/v3/objects/contacts/batch/read")
        return json({ results: JSON.parse(String(init.body)).inputs.map((_: unknown, i: number) => ({ id: String(i + 1) })) });
      if (/memberships\/add$/.test(url.pathname)) return json({});
      if (url.pathname === "/marketing/v3/emails") return json({ id: `e${calls.length}` });
      return json({}, 404);
    }) as typeof fetch;
    const c = await ready({ deps: { fetch: fn } });
    await usePlatform(c, "hubspot", { token: "pat-test" });
    const id = await newsletter(c);
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect(pf.problems).toEqual([]);
    await c.ok("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    await waitForRunner(id);
    expect((await c.ok("GET", `/api/newsletters/${id}`)).status).toBe("awaiting_provider");
    const emails = calls.filter((x) => x.path === "/marketing/v3/emails");
    expect(emails.length).toBeGreaterThan(0);
    for (const e of emails) expect(e.body.from.replyTo).toMatch(/@/);
    // HubSpot does not take raw HTML through the API: the code to paste carries the HubSpot tag.
    const versions = await c.ok("GET", `/api/newsletters/${id}/versions`);
    for (const v of versions.filter((x: any) => x.version)) expect(v.version.html).toContain(UNSUBSCRIBE_TAGS.hubspot);
  });

  it("Resend (direct): signed link per recipient, one-click headers, first name replaced, free mention", async () => {
    const { fn, sent } = resendFetch();
    const c = await ready({ deps: { fetch: fn } });
    await usePlatform(c, "resend", { apiKey: "re_test", maxPerSecond: "1000" });
    await subscribeAll(c);
    const id = await newsletter(c);
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect(pf.problems).toEqual([]);
    await c.ok("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    await waitForRunner(id);
    expect((await c.ok("GET", `/api/newsletters/${id}`)).status).toBe("done");
    expect(sent.length).toBe(pf.recipientCount);
    const tokens = new Set<string>();
    for (const { body, headers } of sent) {
      const m = /href="(http[^"]+\/api\/u\/([A-Za-z0-9_-]+)(?:\?l=[a-z]{2})?)"/.exec(body.html);
      expect(m, "lien de désinscription").toBeTruthy();
      tokens.add(m![2]);
      // No email address in the link.
      expect(m![1]).not.toContain("@");
      expect(body.headers["List-Unsubscribe"]).toBe(`<${m![1]}>`);
      expect(body.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
      expect(body.html).not.toContain(OUR_UNSUBSCRIBE_TAG);
      expect(body.html).not.toMatch(/\{\{\s*prenom/);
      expect(body.html).toContain(badgeLabel("fr"));
      expect((headers as Record<string, string>)["Idempotency-Key"]).toBe(`${id}:${body.to[0]}`);
    }
    expect(tokens.size).toBe(sent.length);
  });

  it("after a direct send: send figures without waiting for notifications; a cohort left out of the send keeps its rendering up to date", async () => {
    const { fn } = resendFetch();
    const c = await ready({ deps: { fetch: fn } });
    await usePlatform(c, "resend", { apiKey: "re_test", maxPerSecond: "1000" });
    await subscribeAll(c);
    const id = await newsletter(c);
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    await c.ok("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    await waitForRunner(id);
    const st = await c.ok("GET", `/api/stats/${id}`);
    for (const x of st.cohorts) expect(x.values?.sent).toBe(x.recipients);
    // A cohort with no recipient at launch: no send rows, no frozen copy.
    const versions = await c.ok("GET", `/api/newsletters/${id}/versions`);
    const lone = versions.find((x: any) => x.version)!;
    world.db.$client.prepare("DELETE FROM sends WHERE newsletter_id = ? AND cohort_id = ?").run(id, lone.cohort.id);
    world.db.$client.prepare("UPDATE versions SET html = '<p>ancien rendu</p>' WHERE id = ?").run(lone.version.id);
    const after = (await c.ok("GET", `/api/newsletters/${id}/versions`)).find((x: any) => x.cohort.id === lone.cohort.id);
    expect(after.version.hasUnsubscribe).toBe(true);
    expect(after.version.html).not.toContain("ancien rendu");
  });

  it("SES (direct): sandbox refused with an explanation; unverified sender blocked", async () => {
    let sandbox = true;
    setSesClientFactory(() => ({
      async send(cmd: any) {
        const n = cmd.constructor.name;
        if (n === "GetAccountCommand")
          return { ProductionAccessEnabled: !sandbox, SendingEnabled: true, SendQuota: { Max24HourSend: 200, SentLast24Hours: 0, MaxSendRate: 1 } };
        if (n === "ListEmailIdentitiesCommand")
          return { EmailIdentities: [{ IdentityName: "autre.example", IdentityType: "DOMAIN", VerificationStatus: "SUCCESS" }] };
        return {};
      },
    }));
    const c = await ready();
    await usePlatform(c, "ses", { accessKeyId: "AK", secretAccessKey: "SK", region: "eu-west-3" });
    await subscribeAll(c);
    const id = await newsletter(c);
    let pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect(pf.problems).toEqual(expect.arrayContaining(["sesSandbox", "senderNotVerified"]));
    expect(pf.checks.find((x: any) => x.id === "sesSandbox").message).toMatch(/bac à sable/);
    sandbox = false;
    pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect(pf.problems).toContain("accountQuota");
  });
});

describe("A2: personal fields", () => {
  it("translated for Brevo, Mailchimp and HubSpot, with fallback", () => {
    const fields = (s: string) => providerFieldMap(s as any, ["prenom", "plan"]);
    expect(translateTags("Bonjour {{prenom}},", "brevo", fields("brevo"))).toBe("Bonjour{% if contact.PRENOM %} {{ contact.PRENOM }}{% else %}{% endif %},");
    expect(translateTags("Bonjour {{prenom|à vous}},", "mailchimp", fields("mailchimp"))).toBe("Bonjour*|IF:PRENOM|* *|PRENOM|**|ELSE:|* à vous*|END:IF|*,");
    expect(translateTags("Offre {{plan}}", "hubspot", fields("hubspot"))).toContain("{% if contact.plan %}");
    // Field unknown to the provider: replaced by its fallback.
    expect(translateTags("Ville : {{ville|chez vous}}", "brevo", fields("brevo"))).toBe("Ville : chez vous");
  });

  it('replaced recipient by recipient, "Bonjour," when the first name is missing', () => {
    expect(personalize("Bonjour {{prenom}},", { prenom: "Léa" }, false)).toBe("Bonjour Léa,");
    expect(personalize("Bonjour {{prenom}},", {}, false)).toBe("Bonjour,");
    expect(personalize("<p>Bonjour {{prenom}}</p>", { prenom: "<b>x</b>" }, true)).toBe("<p>Bonjour &lt;b&gt;x&lt;/b&gt;</p>");
  });
});

// Direct send engine, without a server.
function engine(n = 6) {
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
  const status = () => db.$client.prepare("SELECT status, pause_reason AS reason FROM newsletters").get() as { status: string; reason: string | null };
  const rows = () => db.$client.prepare("SELECT status, COUNT(*) AS n FROM sends GROUP BY status").all();
  return { db, scope, status, rows };
}
const versionsById = new Map([["v", { subject: "S", html: `<p>x <a href="${OUR_UNSUBSCRIBE_TAG}">d</a></p>`, text: "x" }]]);
const sender = (send: (msg: OutgoingEmail, i: number) => Promise<{ messageId: string }>, idempotent = true): DirectOps => {
  let i = 0;
  return { idempotent, ratePerSecond: async () => 1000, send: (_c, msg) => send(msg, i++) };
};
const run = (e: ReturnType<typeof engine>, direct: DirectOps, extra: Record<string, unknown> = {}) =>
  runSend({
    scope: e.scope,
    newsletterId: "nl",
    direct,
    config: {},
    deps: { fetch, now: () => new Date() },
    from: "a@b.co",
    versionsById,
    sleep: async () => {},
    unsubscribeUrl: (m: string) => `https://app.example/api/u/${m.length}`,
    ...extra,
  } as any);

describe("A3, A4, A5 and No. 6: account errors, rate limit, timeout, pause", () => {
  it("account quota reached: pause with a reason, nobody marked as failed, resume possible", async () => {
    const e = engine();
    const direct = sender(async (_m, i) => {
      if (i === 2) throw new ConnectorError("Resend : quota du jour", "account", undefined, "daily_quota_exceeded", 429);
      return { messageId: `m${i}` };
    });
    await run(e, direct);
    expect(e.status().status).toBe("paused");
    expect(e.status().reason).toMatch(/^account/);
    expect(e.rows()).toEqual(
      expect.arrayContaining([
        { status: "pending", n: 4 },
        { status: "sent", n: 2 },
      ]),
    );
    e.db.$client.prepare("UPDATE newsletters SET status = 'sending'").run();
    await run(
      e,
      sender(async (_m, i) => ({ messageId: `r${i}` })),
    );
    expect(e.rows()).toEqual([{ status: "sent", n: 6 }]);
  });

  it("rate limit (429): wait according to Retry-After then retry", async () => {
    const e = engine(2);
    const waits: number[] = [];
    let first = true;
    const direct = sender(async () => {
      if (first) {
        first = false;
        throw new ConnectorError("429", "transient", 4000, "rate_limit_exceeded", 429);
      }
      return { messageId: "m" };
    });
    await run(e, direct, { sleep: async (ms: number) => void waits.push(ms) });
    expect(waits).toContain(4000);
    expect(e.rows()).toEqual([{ status: "sent", n: 2 }]);
  });

  it("timeout: SES (without idempotency) uncertain and never resent; Resend resends with the same key", async () => {
    const ses = engine(1);
    let calls = 0;
    await run(
      ses,
      sender(async () => {
        calls++;
        throw new ConnectorError("délai", "timeout");
      }, false),
    );
    expect(calls).toBe(1);
    expect(ses.rows()).toEqual([{ status: "uncertain", n: 1 }]);
    expect(ses.status().status).toBe("attention");
    const resend = engine(1);
    const keys: string[] = [];
    await run(
      resend,
      sender(async (m) => {
        keys.push(m.idempotencyKey);
        if (keys.length === 1) throw new ConnectorError("délai", "timeout");
        return { messageId: "m" };
      }),
    );
    expect(new Set(keys).size).toBe(1);
    expect(resend.rows()).toEqual([{ status: "sent", n: 1 }]);
  });

  it("No. 6: the pause takes effect at the next recipient", async () => {
    const e = engine(60);
    let sent = 0;
    await run(
      e,
      sender(async () => {
        if (++sent === 3) e.db.$client.prepare("UPDATE newsletters SET status = 'paused'").run();
        return { messageId: `m${sent}` };
      }),
    );
    expect(sent).toBe(3);
  });

  it("free plan mention missing from the outgoing HTML: stop before sending", async () => {
    const e = engine(2);
    let sent = 0;
    await run(
      e,
      sender(async () => ({ messageId: `m${++sent}` })),
      { mustContain: badgeMarkers("fr", "https://landing.example") },
    );
    expect(sent).toBe(0);
    expect(e.status()).toEqual({ status: "paused", reason: "badge" });
  });

  it("A10: explicit timeout on each outgoing call", async () => {
    const hang = (async (_u: any, init: RequestInit = {}) =>
      new Promise((_r, reject) =>
        init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("t"), { name: "TimeoutError" }))),
      )) as typeof fetch;
    await expect(httpJson({ fetch: hang, now: () => new Date(), timeoutMs: 20 }, "https://api.example/x", { method: "POST" }, "Essai")).rejects.toMatchObject({
      kind: "timeout",
    });
  });
});

describe("A4 and A6: campaigns", () => {
  function setup() {
    const db = openDb(":memory:");
    const scope = new Scope(db, "ws");
    const now = new Date().toISOString();
    db.$client
      .prepare(
        "INSERT INTO newsletters (id, workspace_id, name, brief, cohorts, questions, status, created_at, updated_at) VALUES ('nl', 'ws', 'n', '{}', '[]', '[]', 'sending', ?, ?)",
      )
      .run(now, now);
    const cohorts = ["a", "b"].map((id) => ({
      cohortId: id,
      listName: id,
      emails: [`${id}@example.com`],
      content: { name: id, subject: "S", preheader: "", html: "<p/>", text: "", fromName: "M", fromEmail: "m@example.com", replyTo: "" },
    }));
    initCampaignSends(
      scope,
      "nl",
      cohorts.map((x) => ({ cohortId: x.cohortId, recipients: 1 })),
    );
    return { db, scope, cohorts };
  }

  it('429 on send: the campaign stays ready, the newsletter pauses (never "finished")', async () => {
    const { db, scope, cohorts } = setup();
    const ops = {
      createList: async () => ({ listId: "L" }),
      addContacts: async () => ({ missing: 0 }),
      createCampaign: async (_c: unknown, _d: unknown, x: { name: string }) => ({ campaignId: `C-${x.name}` }),
      sendCampaign: async () => {
        throw new ConnectorError("429", "transient", undefined, undefined, 429);
      },
    };
    await runCampaigns({ scope, newsletterId: "nl", ops, config: {}, deps: { fetch, now: () => new Date() }, cohorts, sleep: async () => {} });
    expect(campaignRows(scope, "nl").map((r) => r.status)).toEqual(["campaign_ready", "pending"]);
    expect((db.$client.prepare("SELECT status FROM newsletters").get() as any).status).toBe("paused");
  });

  it("list identifier saved as soon as it is created: a resume does not create a second one", async () => {
    const { scope, cohorts } = setup();
    let lists = 0;
    let fail = true;
    const ops = {
      createList: async () => ({ listId: `L${++lists}` }),
      addContacts: async () => {
        if (fail) throw new ConnectorError("panne", "definite");
        return { missing: 0 };
      },
      createCampaign: async () => ({ campaignId: "C" }),
      sendCampaign: async () => {},
    };
    const o = { scope, newsletterId: "nl", ops, config: {}, deps: { fetch, now: () => new Date() }, cohorts: cohorts.slice(0, 1), sleep: async () => {} };
    await runCampaigns(o);
    fail = false;
    scope.prepare("UPDATE newsletters SET status = 'sending' WHERE workspace_id = @ws").run();
    await runCampaigns(o);
    expect(lists).toBe(1);
    expect(campaignRows(scope, "nl")[0]).toMatchObject({ status: "sent", listId: "L1" });
  });
});

describe("hosted unsubscribe", () => {
  it("GET does not unsubscribe; one-click POST excludes right away; resubscribe by the person only; English", async () => {
    const { fn, sent } = resendFetch();
    const c = await ready({ deps: { fetch: fn } });
    await usePlatform(c, "resend", { apiKey: "re_test", maxPerSecond: "1000" });
    await subscribeAll(c);
    const id = await newsletter(c);
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    await c.ok("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    await waitForRunner(id);
    const url = new URL(/href="(http[^"]+\/api\/u\/[^"]+)"/.exec(sent[0].body.html)![1]);
    const who = sent[0].body.to[0];
    const anon = world.client();
    const page = await anon.call("GET", url.pathname);
    expect(page.status).toBe(200);
    expect(page.headers["content-security-policy"]).toContain("form-action 'self'");
    expect(page.json).toContain("Me désinscrire");
    expect((await c.ok("GET", "/api/exclusions")).some((x: any) => x.value === who)).toBe(false);
    // A click from the mail client (RFC 8058), without a browser origin.
    const res = await world.app.inject({
      method: "POST",
      url: url.pathname,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: "List-Unsubscribe=One-Click",
    });
    expect(res.statusCode).toBe(200);
    const ex = (await c.ok("GET", "/api/exclusions")).find((x: any) => x.value === who);
    expect(ex.kind).toBe("unsubscribed");
    expect((await c.del(`/api/exclusions/${ex.id}`)).status).toBe(403);
    const back = await world.app.inject({
      method: "POST",
      url: url.pathname,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: "action=resubscribe",
    });
    expect(back.body).toContain("réinscrit");
    expect((await c.ok("GET", "/api/exclusions")).some((x: any) => x.value === who)).toBe(false);
    expect((await anon.call("GET", `${url.pathname}?l=en`)).json).toContain("Unsubscribe me");
    expect((await anon.call("GET", "/api/u/inconnu-0123456789")).status).toBe(404);
  });
});

describe("provider notifications", () => {
  it("Resend (Svix): signature verified, hard bounce excluded and counted for its version", async () => {
    const { fn, sent } = resendFetch();
    const c = await ready({ deps: { fetch: fn } });
    await usePlatform(c, "resend", { apiKey: "re_test", maxPerSecond: "1000" });
    await subscribeAll(c);
    const secret = `whsec_${Buffer.from("cle-secrete-de-test-0123456789").toString("base64")}`;
    const info = await c.ok("PUT", "/api/sending/webhook", { secret });
    const id = await newsletter(c);
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    await c.ok("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    await waitForRunner(id);
    const who = sent[0].body.to[0];
    const payload = JSON.stringify({
      type: "email.bounced",
      created_at: new Date().toISOString(),
      data: { email_id: "re_1", to: [who], bounce: { type: "Permanent", subType: "General" } },
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = crypto
      .createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
      .update(`msg_1.${ts}.${payload}`)
      .digest("base64");
    const path = new URL(info.url).pathname;
    const bad = await world.app.inject({
      method: "POST",
      url: path,
      headers: { "content-type": "application/json", "svix-id": "msg_1", "svix-timestamp": ts, "svix-signature": "v1,AAAA" },
      payload,
    });
    expect(bad.statusCode).toBe(401);
    const ok = await world.app.inject({
      method: "POST",
      url: path,
      headers: { "content-type": "application/json", "svix-id": "msg_1", "svix-timestamp": ts, "svix-signature": `v1,${sig}` },
      payload,
    });
    expect(ok.statusCode).toBe(200);
    expect((await c.ok("GET", "/api/exclusions")).find((x: any) => x.value === who)?.kind).toBe("bounced");
    const stats = await c.ok("GET", `/api/stats/${id}`);
    expect(stats.cohorts.reduce((a: number, x: any) => a + (x.values?.bounces ?? 0), 0)).toBe(1);
    // Replayed: counted only once.
    await world.app.inject({
      method: "POST",
      url: path,
      headers: { "content-type": "application/json", "svix-id": "msg_1", "svix-timestamp": ts, "svix-signature": `v1,${sig}` },
      payload,
    });
    expect((await c.ok("GET", `/api/stats/${id}`)).cohorts.reduce((a: number, x: any) => a + (x.values?.bounces ?? 0), 0)).toBe(1);
  });

  it("Svix: timestamp too old refused", () => {
    const secret = `whsec_${Buffer.from("k".repeat(24)).toString("base64")}`;
    const body = "{}";
    const ts = 1_000;
    const sig = crypto
      .createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
      .update(`m.${ts}.${body}`)
      .digest("base64");
    expect(verifySvix(secret, { "svix-id": "m", "svix-timestamp": String(ts), "svix-signature": `v1,${sig}` }, body, ts)).toBe(true);
    expect(verifySvix(secret, { "svix-id": "m", "svix-timestamp": String(ts), "svix-signature": `v1,${sig}` }, body, ts + 3600)).toBe(false);
  });

  it("SNS: RSA signature verified, certificate only from an SNS host, complaint read", async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const m: Record<string, string> = {
      Type: "Notification",
      MessageId: "sns-1",
      TopicArn: "arn:aws:sns:eu-west-3:123456789012:ses-events",
      Message: JSON.stringify({
        eventType: "Complaint",
        mail: { messageId: "ses-m1", destination: ["a@example.com"], timestamp: "2026-12-21T00:00:00Z" },
        complaint: { complainedRecipients: [{ emailAddress: "A@example.com" }] },
      }),
      Timestamp: "2026-12-21T00:00:00Z",
      SignatureVersion: "2",
      SigningCertURL: "https://sns.eu-west-3.amazonaws.com/SimpleNotificationService-test.pem",
    };
    m.Signature = crypto.createSign("RSA-SHA256").update(snsStringToSign(m)).sign(privateKey, "base64");
    expect(await verifySns(m, async () => pem)).toBe(true);
    expect(await verifySns({ ...m, Message: "{}" }, async () => pem)).toBe(false);
    expect(snsCertAllowed("https://evil.example/cert.pem")).toBe(false);
    expect(snsCertAllowed("https://sns.eu-west-3.amazonaws.com.evil.example/c.pem")).toBe(false);
    expect(parseSesEvent("sns-1", JSON.parse(m.Message))).toMatchObject([{ type: "complained", email: "a@example.com", messageId: "ses-m1" }]);
  });
});

describe("address book (direct send)", () => {
  it("without designating the subscribers, no direct send; sticky statuses, history, permanent deletion", async () => {
    const { fn } = resendFetch();
    const c = await ready({ deps: { fetch: fn } });
    await usePlatform(c, "resend", { apiKey: "re_test" });
    const id = await newsletter(c);
    expect((await c.ok("GET", `/api/newsletters/${id}/preflight`)).problems).toContain("noSubscriberRule");
    const book = await subscribeAll(c);
    expect(book.subscribed).toBeGreaterThan(0);
    const all = await c.ok("GET", "/api/subscribers");
    expect(all.snapshots.length).toBeGreaterThan(0);
    const who = all.items[0].email;
    await c.ok("POST", "/api/exclusions", { kind: "unsubscribed", values: [who] });
    const source = (await c.ok("GET", "/api/connections?kind=source"))[0];
    await c.ok("POST", `/api/connections/${source.id}/sync`);
    // A sync never resubscribes anyone.
    expect((await c.ok("GET", `/api/subscribers?q=${encodeURIComponent(who)}`)).items[0].status).toBe("unsubscribed");
    expect((await c.ok("GET", `/api/subscribers/history?email=${encodeURIComponent(who)}`)).map((e: any) => e.toStatus)).toEqual([
      "unsubscribed",
      "subscribed",
    ]);
    await c.ok("POST", "/api/subscribers/erase", { email: who });
    expect((await c.ok("GET", `/api/subscribers?q=${encodeURIComponent(who)}`)).items).toEqual([]);
    // The unsubscribe stays: it protects the person from a new send.
    expect((await c.ok("GET", "/api/exclusions")).some((x: any) => x.value === who)).toBe(true);
  });
});

describe("sender (No. 5) and test send", () => {
  it("the draft follows the workspace settings until it is customized; test without a sender: clear message", async () => {
    const { fn, sent } = resendFetch();
    const c = await ready({ deps: { fetch: fn } });
    await usePlatform(c, "resend", { apiKey: "re_test" });
    await c.ok("PATCH", "/api/workspace", { fromName: "", fromEmail: "", replyTo: "" });
    const id = await newsletter(c);
    const r = await c.post(`/api/newsletters/${id}/test`, { cohortId: "actifs", to: "moi@example.com" });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe("noSender");
    await c.ok("PATCH", "/api/workspace", { fromName: "Exemple", fromEmail: `news@${EXAMPLE.domain}`, replyTo: "" });
    expect((await c.ok("GET", `/api/newsletters/${id}`)).sender).toMatchObject({ fromEmail: `news@${EXAMPLE.domain}`, custom: false });
    await c.ok("PATCH", `/api/newsletters/${id}`, { sender: { fromName: "Léa d'Exemple", replyTo: `lea@${EXAMPLE.domain}` } });
    await c.ok("PATCH", "/api/workspace", { fromName: "Autre", fromEmail: `autre@${EXAMPLE.domain}`, replyTo: "" });
    expect((await c.ok("GET", `/api/newsletters/${id}`)).sender).toMatchObject({
      fromName: "Léa d'Exemple",
      fromEmail: `news@${EXAMPLE.domain}`,
      custom: true,
    });
    await c.ok("PUT", `/api/newsletters/${id}/versions/actifs/reply-to`, { replyTo: `actifs@${EXAMPLE.domain}` });
    const t = await c.ok("POST", `/api/newsletters/${id}/test`, { cohortId: "actifs", to: "moi@example.com" });
    expect(t.to).toBe("moi@example.com");
    expect(sent[0].body.reply_to).toBe(`actifs@${EXAMPLE.domain}`);
    expect(sent[0].body.subject).toMatch(/^\[Test\]/);
    expect(sent[0].body.html).toContain(badgeLabel("fr"));
  });
});

describe("product mention and free plan protections", () => {
  it("mention on all plans: enforced on free (turning off = refused), removable when paying, back when returning to free", async () => {
    const c = await ready();
    const id = await newsletter(c);
    const label = badgeLabel("fr");
    expect(label).toContain(PRODUCT.name);
    const version = async () => (await c.ok("GET", `/api/newsletters/${id}/versions`)).find((x: any) => x.cohort.id === "actifs").version;
    // Free plan: present, locked, and turning it off is refused (not ignored).
    let v = await version();
    expect(v.html).toContain(label);
    expect(v.previewHtml).toContain(label);
    expect(v).toMatchObject({ badge: true, badgeLocked: true });
    // Never in the editable content.
    expect(JSON.stringify(v.content)).not.toContain(label);
    expect((await c.ok("GET", "/api/sending")).badge).toEqual({ shown: true, locked: true, setting: PRODUCT_BADGE.shownByDefault });
    const refused = await c.call("PATCH", "/api/sending", { badge: false });
    expect(refused.status).toBe(403);
    expect(refused.json.code).toBe("badgeLocked");
    expect((await c.call("PATCH", "/api/sending", { badge: "non" })).status).toBe(400);
    expect((await version()).html).toContain(label);
    // Paid plan: present by default, then turned off.
    const acc = await c.ok("GET", "/api/account");
    setOrgPlan(world.db, acc.organization.id, PAID);
    v = await version();
    expect(v.html).toContain(label);
    expect(v).toMatchObject({ badge: true, badgeLocked: false });
    expect((await c.ok("PATCH", "/api/sending", { badge: false })).badge).toEqual({ shown: false, locked: false, setting: false });
    v = await version();
    expect(v.html).not.toContain(label);
    expect(v.previewHtml).not.toContain(label);
    expect(v.badge).toBe(false);
    expect((await c.ok("GET", `/api/newsletters/${id}/preflight`)).badge).toBe(false);
    // Back to free: the mention comes back at once, the choice is kept.
    setOrgPlan(world.db, acc.organization.id, "free");
    expect((await version()).html).toContain(label);
    expect((await c.ok("GET", "/api/sending")).badge).toEqual({ shown: true, locked: true, setting: false });
    expect((await c.ok("GET", `/api/newsletters/${id}/preflight`)).badge).toBe(true);
    // Paid again: the previous choice comes back; and it can be turned back on.
    setOrgPlan(world.db, acc.organization.id, PAID);
    expect((await version()).html).not.toContain(label);
    await c.ok("PATCH", "/api/sending", { badge: true });
    expect((await version()).html).toContain(label);
  });

  it("unsubscribe page: same setting as the emails", async () => {
    const c = await ready();
    const acc = await c.ok("GET", "/api/account");
    const token = tokenFor(new Scope(world.db, acc.workspace.id), "lecteur@example.com");
    const page = () => unsubscribePage(world.db, token, { landingUrl: "https://landing.example", lang: "fr" }).html;
    const sent = "Personnalisé avec";
    expect(page()).toContain(sent);
    setOrgPlan(world.db, acc.organization.id, PAID);
    expect(page()).toContain(sent);
    await c.ok("PATCH", "/api/sending", { badge: false });
    expect(page()).not.toContain(sent);
    setOrgPlan(world.db, acc.organization.id, "free");
    expect(page()).toContain(sent);
  });

  it("agency mode: setting per client workspace, agency's plan; a member does not change it", async () => {
    world = await makeWorld();
    const owner = world.client();
    await owner.register("dir@agence.example", { name: "Agence", type: "agency", firstWorkspaceName: "Client Un" });
    const client2 = await owner.ok("POST", "/api/clients", { name: "Client Deux" });
    const acc = await owner.ok("GET", "/api/account");
    // Free plan of the agency: enforced in each client.
    expect((await owner.call("PATCH", "/api/sending", { badge: false })).status).toBe(403);
    setOrgPlan(world.db, acc.organization.id, PAID);
    await owner.ok("PATCH", "/api/sending", { badge: false });
    expect((await owner.ok("GET", "/api/sending")).badge.shown).toBe(false);
    await owner.ok("POST", "/api/account/switch-workspace", { workspaceId: client2.id });
    expect((await owner.ok("GET", "/api/sending")).badge).toEqual({ shown: true, locked: false, setting: true });
    const inv = await owner.ok("POST", "/api/team/invitations", { email: "membre@agence.example", role: "member", workspaceId: client2.id });
    const m = world.client();
    await m.signUp("membre@agence.example");
    await m.ok("POST", `/api/invitations/${inv.link.split("/").pop()}/accept`);
    expect((await m.call("PATCH", "/api/sending", { badge: false })).status).toBe(403);
    expect((await owner.ok("GET", "/api/sending")).badge.shown).toBe(true);
  });

  it("paid plan without the mention: the test send and the real send follow the preview", async () => {
    const { fn, sent } = resendFetch();
    const c = await ready({ deps: { fetch: fn } });
    const acc = await usePlatform(c, "resend", { apiKey: "re_test" });
    await subscribeAll(c);
    setOrgPlan(world.db, acc.organization.id, PAID);
    const label = badgeLabel("fr");
    const id = await newsletter(c);
    await c.ok("POST", `/api/newsletters/${id}/test`, { cohortId: "actifs", to: "moi@example.com" });
    expect(sent.at(-1)!.body.html).toContain(label);
    await c.ok("PATCH", "/api/sending", { badge: false });
    await c.ok("POST", `/api/newsletters/${id}/test`, { cohortId: "actifs", to: "moi@example.com" });
    expect(sent.at(-1)!.body.html).not.toContain(label);
    const before = sent.length;
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect(pf.checks.filter((x: any) => x.id === "badgeMissing")).toEqual([]);
    await c.ok("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    await waitForRunner(id);
    const real = sent.slice(before);
    expect(real.length).toBeGreaterThan(0);
    for (const m of real) expect(m.body.html).not.toContain(label);
  });

  it("readable whatever the brand background", () => {
    for (const bg of ["#ffffff", "#000000", "#0f766e", "#ffe600"]) {
      const { html } = withBadge("<html><body></body></html>", "", "fr", bg, "https://landing.example");
      const color = /[; "]color: (#[0-9a-f]{6})/.exec(html)![1];
      expect(contrast(color, bg)).toBeGreaterThanOrEqual(PRODUCT_BADGE.minContrast);
      expect(html).toContain(`font-size: ${PRODUCT_BADGE.fontSizePx}px`);
    }
    expect(withBadge("<html><body></body></html>", "", "en", "#fff", "https://landing.example").html).toContain("Personalized with");
  });

  it("free quota shared by the organizations that send from the same domain", async () => {
    const c = await ready({}, "a@premiere.example");
    const acc = await c.ok("GET", "/api/account");
    // Another free organization has already used the whole quota from the same sending domain.
    const ins = world.db.$client.prepare(
      "INSERT INTO version_usage (org_id, month, workspace_id, newsletter_id, cohort_id, created_at, from_domain, account_key, free) VALUES ('autre', ?, 'ws', ?, 'c', ?, ?, NULL, 1)",
    );
    const month = new Date().toISOString().slice(0, 7);
    for (let i = 0; i < planOf("free").personalizationsPerMonth; i++) ins.run(month, `nl${i}`, new Date().toISOString(), EXAMPLE.domain);
    const id = await newsletter(c);
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect(pf.problems).toContain("freeQuotaShared");
    const r = await c.post(`/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe("freeQuotaShared");
    expect(r.json.error).toMatch(/commun/);
    // On a paid plan, the quota is the organization's own again.
    setOrgPlan(world.db, acc.organization.id, PAID);
    expect((await c.ok("GET", `/api/newsletters/${id}/preflight`)).problems).not.toContain("freeQuotaShared");
  });

  it("free quota shared by the organizations that connected the same sending account (fingerprint)", async () => {
    const { fn } = resendFetch();
    const c = await ready({ deps: { fetch: fn } });
    await usePlatform(c, "resend", { apiKey: "re_partagee" });
    await subscribeAll(c);
    const { accountKeyOf } = await import("../server/billing/quota.js");
    const key = accountKeyOf("resend", "re_partagee")!;
    expect(key).not.toContain("re_partagee");
    const ins = world.db.$client.prepare(
      "INSERT INTO version_usage (org_id, month, workspace_id, newsletter_id, cohort_id, created_at, from_domain, account_key, free) VALUES ('autre', ?, 'ws', ?, 'c', ?, 'ailleurs.example', ?, 1)",
    );
    const month = new Date().toISOString().slice(0, 7);
    for (let i = 0; i < planOf("free").personalizationsPerMonth; i++) ins.run(month, `nl${i}`, new Date().toISOString(), key);
    const id = await newsletter(c);
    expect((await c.ok("GET", `/api/newsletters/${id}/preflight`)).problems).toContain("freeQuotaShared");
  });

  it("consumer webmail address refused as sender; disposable address refused at sign-up; domain already present flagged", async () => {
    const c = await ready();
    await c.ok("PATCH", "/api/workspace", { fromName: "X", fromEmail: "moi@gmail.com", replyTo: "" });
    const id = await newsletter(c);
    expect((await c.ok("GET", `/api/newsletters/${id}/preflight`)).problems).toContain("senderConsumerDomain");
    const jetable = world.client();
    const r = await jetable.post("/api/auth/sign-up/email", { email: `x@${FREE_GUARD.disposableDomains[0]}`, password: "mot-de-passe-solide", name: "x" });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe("disposableEmail");
    const collegue = world.client();
    await collegue.signUp("collegue@example.com");
    expect((await collegue.ok("GET", "/api/account")).domainHasOrganization).toBe(true);
    const perso = world.client();
    await perso.signUp("perso@gmail.com");
    expect((await perso.ok("GET", "/api/account")).domainHasOrganization).toBe(false);
  });
});

describe("scheduling", () => {
  it("workspace local time converted to UTC (summer and winter)", () => {
    expect(zonedToUtc("2026-12-24T09:00", "Europe/Paris")!.toISOString()).toBe("2026-12-24T08:00:00.000Z");
    expect(zonedToUtc("2026-07-14T09:00", "Europe/Paris")!.toISOString()).toBe("2026-07-14T07:00:00.000Z");
    expect(zonedToUtc("pas une date", "Europe/Paris")).toBeNull();
  });

  it("versions reserved for scheduling, send at the set time, cancellation gives them back", async () => {
    let now = new Date("2026-12-21T10:00:00Z");
    const c = await ready({ deps: { now: () => now } });
    const id = await newsletter(c);
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect((await c.post(`/api/newsletters/${id}/schedule`, { confirm: true, expectedCount: pf.recipientCount, at: "2026-12-21T11:00" })).status).toBe(400);
    const s = await c.ok("POST", `/api/newsletters/${id}/schedule`, { confirm: true, expectedCount: pf.recipientCount, at: "2026-12-22T09:00" });
    expect(s.scheduledAt).toBe("2026-12-22T08:00:00.000Z");
    expect((await c.ok("GET", `/api/newsletters/${id}`)).status).toBe("scheduled");
    expect((await c.ok("GET", "/api/account")).quota.used).toBe(pf.quota.consume);
    await runDueSchedules(world.services);
    expect((await c.ok("GET", `/api/newsletters/${id}`)).status).toBe("scheduled");
    now = new Date("2026-12-22T08:01:00Z");
    await runDueSchedules(world.services);
    await waitForRunner(id);
    const done = await c.ok("GET", `/api/newsletters/${id}`);
    expect(done.status, done.pauseReason).toBe("done");
    const other = await newsletter(c, "Janvier");
    const pf2 = await c.ok("GET", `/api/newsletters/${other}/preflight`);
    await c.ok("POST", `/api/newsletters/${other}/schedule`, { confirm: true, expectedCount: pf2.recipientCount, at: "2026-12-30T09:00" });
    await c.ok("DELETE", `/api/newsletters/${other}/schedule`);
    expect((await c.ok("GET", `/api/newsletters/${other}`)).status).toBe("draft");
    expect((await c.ok("GET", "/api/account")).quota.used).toBe(pf.quota.consume);
  });
});

describe("statistics (No. 8, No. 9, No. 18)", () => {
  it("stay readable after the integration is removed, and the list shows a figure", async () => {
    const c = await ready();
    const id = await newsletter(c);
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    await c.ok("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    await waitForRunner(id);
    const before = await c.ok("GET", `/api/stats/${id}?refresh=1`);
    expect(before.cohorts.some((x: any) => x.values)).toBe(true);
    const list = await c.ok("GET", "/api/stats");
    expect(list.find((x: any) => x.id === id).totals.sent).toBeGreaterThan(0);
    const platform = (await c.ok("GET", "/api/connections?kind=platform"))[0];
    await c.ok("DELETE", `/api/connections/${platform.id}`);
    const after = await c.ok("GET", `/api/stats/${id}`);
    expect(after.disconnected).toBe(true);
    expect(after.cohorts.map((x: any) => x.values)).toEqual(before.cohorts.map((x: any) => x.values));
  });

  it("single-version newsletter (no cohort): its figures are displayed", async () => {
    const c = await ready();
    const nl = await c.ok("POST", "/api/newsletters", { name: "Seule" });
    const acc = await c.ok("GET", "/api/account");
    world.db.$client
      .prepare(
        "UPDATE newsletters SET status = 'done', sent_at = ?, platform_connection_id = (SELECT id FROM connections WHERE kind = 'platform' AND workspace_id = ?) WHERE id = ?",
      )
      .run(new Date().toISOString(), acc.workspace.id, nl.id);
    world.db.$client
      .prepare(
        "INSERT INTO sends (workspace_id, newsletter_id, email, cohort_id, version_id, status, attempts, updated_at) VALUES (?, ?, 'a@example.com', 'tous-les-autres', 'v', 'delegated', 0, 'x')",
      )
      .run(acc.workspace.id, nl.id);
    world.db.$client
      .prepare(
        "INSERT INTO campaign_sends (id, workspace_id, newsletter_id, cohort_id, status, recipients, missing, list_id, campaign_id, error, updated_at) VALUES ('cs1', ?, ?, 'tous-les-autres', 'sent', 1, 0, 'L', 'ex-camp-1', NULL, 'x')",
      )
      .run(acc.workspace.id, nl.id);
    const s = await c.ok("GET", `/api/stats/${nl.id}`);
    expect(s.cohorts).toHaveLength(1);
    expect(s.cohorts[0].name).toBe("Tous les autres");
  });
});

describe("No. 11: integration errors in French, without technical details", () => {
  it("network, credentials, raw answer, required field by its code", async () => {
    expect(safeError("mongodb", {}, Object.assign(new Error("getaddrinfo ENOTFOUND cluster0"), { code: "ENOTFOUND" }))).toMatch(/Adresse introuvable/);
    expect(safeError("brevo", { apiKey: "xkeysib-secret" }, new Error('HTTP 401 {"message":"Key not found xkeysib-secret"}'))).not.toMatch(
      /[{}]|xkeysib-secret/,
    );
    const c = await ready();
    const r = await c.post("/api/connections/test", { provider: "resend", config: {} });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe("requiredField:apiKey");
    expect(r.json.error).not.toContain("apiKey");
  });
});

describe("link check before the send", () => {
  it("a failing link is flagged, a link that answers is not", async () => {
    const { deps } = mockFetch((url) => (url.pathname === "/mort" ? { status: 404, body: {} } : { body: {} }));
    const broken = await brokenLinks(["https://site.example/vivant", "https://site.example/mort"], { ...deps, allowPrivateHosts: ["site.example"] });
    expect(broken).toEqual([{ url: "https://site.example/mort", status: "404" }]);
  });
});
