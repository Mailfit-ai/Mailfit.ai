import zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client as McpClient, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { DemoProvider } from "../server/ai/provider.js";
import { encryptJson } from "../server/security/crypto.js";
import { waitForRunner } from "../server/sending/service.js";
import { readRuntime } from "../server/env.js";
import { analyticsEnabled, flushAnalytics, forwardLogLine, startAnalytics, stopAnalytics } from "../server/analytics/index.js";
import { ROUTE_EVENTS } from "../server/analytics/http.js";
import { ANALYTICS, API, EXAMPLE } from "../shared/config.js";
import {
  CONNECTOR_MESSAGE_MAX,
  CONNECTOR_PROPS,
  connectorErrorMessage,
  errorClassOf,
  PRODUCT_EVENTS,
  originParams,
  redactDeep,
  redactText,
  redactUrl,
} from "../shared/analytics.js";
import { makeWorld, type World } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";
import { apiClient, injectFetch } from "./helpers/api.js";

// Audience analytics (PostHog): nothing without a key; with a key, everything that would go out is checked here. Never a secret,
// never the address of a client's contact (only the user's own address, on their person profile).

const KEY = "phc_cleDeTestAnalytics0123456789abcdef";
const PASSWORD = "mot-de-passe-solide";
const RESEND_KEY = "re_SecretDeTestResend_9f8e7d6c5b4a";
const WRONG_KEY = "re_MauvaiseCleDeTest_0a1b2c3d4e5f";

let world: World | undefined;
afterEach(async () => {
  await stopAnalytics();
  await world?.close();
  world = undefined;
  vi.restoreAllMocks();
});

interface Sent {
  url: string;
  body: string;
}

// PostHog transport replaced: every request is kept (decompressed), nothing goes out.
function capture() {
  const sent: Sent[] = [];
  const fetch: typeof globalThis.fetch = (async (input: any, init: RequestInit = {}) => {
    let buf: Buffer;
    const b: any = init.body;
    if (typeof b === "string") buf = Buffer.from(b);
    else if (b instanceof Uint8Array) buf = Buffer.from(b);
    else if (b instanceof ArrayBuffer) buf = Buffer.from(new Uint8Array(b));
    else if (b && typeof b.arrayBuffer === "function") buf = Buffer.from(await b.arrayBuffer());
    else buf = Buffer.from(String(b ?? ""));
    if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
    sent.push({ url: String(input), body: buf.toString("utf8") });
    return new Response(JSON.stringify({ status: 1 }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { sent, fetch };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

// Simulated Resend: the right key passes, the wrong one is refused; every sent email is kept.
function fakeResend() {
  const sent: any[] = [];
  const fn = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.host !== "api.resend.com") return json({}, 404);
    const auth = new Headers(init.headers).get("authorization") ?? "";
    if (auth.includes(WRONG_KEY)) return json({ message: `API key is invalid: ${WRONG_KEY}` }, 401);
    if (url.pathname === "/domains") return json({ data: [{ name: EXAMPLE.domain, status: "verified" }] });
    if (url.pathname === "/contacts") return json({ data: [], has_more: false });
    if (url.pathname === "/emails" && init.method === "POST") {
      sent.push(JSON.parse(String(init.body)));
      return json({ id: `re_${sent.length}` });
    }
    return json({}, 404);
  }) as typeof fetch;
  return { fn, sent };
}

async function settle() {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 20));
  await flushAnalytics();
}

// Every event sent, with the place where an address is allowed (the person's profile only).
function events(sent: Sent[]): any[] {
  const out: any[] = [];
  for (const s of sent) {
    try {
      const body = JSON.parse(s.body);
      if (Array.isArray(body.batch)) out.push(...body.batch);
      else if (body.event) out.push(body);
    } catch {
      // logs (OTLP): read back as text
    }
  }
  return out;
}

// Sent text, without the user's address where it is allowed ($set.email of their profile).
function withoutOwnEmail(sent: Sent[], own: string): string {
  return sent
    .map((s) => s.body)
    .join("\n")
    .replaceAll(`"email":"${own}"`, `"email":"[utilisateur]"`);
}

describe("audience analytics off without a key", () => {
  it("POSTHOG_KEY missing: no client, no request, even during a full journey", async () => {
    expect(readRuntime({}).analytics).toBeNull();
    expect(readRuntime({ POSTHOG_KEY: "n'importe quoi" }).analytics).toBeNull();
    expect(readRuntime({ POSTHOG_KEY: KEY }).analytics).toMatchObject({ key: KEY, host: ANALYTICS.ingestHost });
    const spy = vi.spyOn(globalThis, "fetch");
    world = await makeWorld({ ai: new DemoProvider(fixtures()) });
    const c = world.client();
    await c.register("owner@example.com", { name: "Exemple SAS" });
    await c.ok("POST", "/api/onboarding/example");
    const meta = await c.ok("GET", "/api/meta");
    expect(meta.analytics).toBeNull();
    const nl = await c.ok("POST", "/api/newsletters", { name: "Décembre" });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "On annonce les modèles partagés et l'export." });
    expect(analyticsEnabled()).toBe(false);
    const toPosthog = spy.mock.calls.filter(([u]) => /posthog/i.test(String(u instanceof Request ? u.url : u)));
    expect(toPosthog).toHaveLength(0);
  });
});

describe("nothing sensitive goes to PostHog", () => {
  it("limit 1: tool connection, API key, MCP, password: no secret in what would go out", async () => {
    const ph = capture();
    const net = fakeResend();
    world = await makeWorld({ ai: new DemoProvider(fixtures()), deps: { fetch: net.fn } });
    expect(startAnalytics({ key: KEY, host: ANALYTICS.ingestHost, environment: "test", db: world.db, fetch: ph.fetch, flushAt: 1 })).toBe(true);
    const c = world.client();
    await c.register("owner@example.com", { name: "Exemple SAS" });
    await c.ok("POST", "/api/onboarding/example");
    // Try a wrong key, then connect a tool with the right one.
    const test = await c.call("POST", "/api/connections/test", { provider: "resend", config: { apiKey: WRONG_KEY } });
    expect(test.status).toBeLessThan(500);
    const bad = await c.call("POST", "/api/connections", { provider: "resend", label: "Resend", config: { apiKey: WRONG_KEY } });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    // Mailfit API key shown once, used by the public API and by the MCP.
    const created = await c.ok("POST", "/api/api-keys", { name: "Intégration", scopes: ["lecture", "ecriture", "envoi"] });
    const api = apiClient(world, created.key);
    await api.ok("GET", "/v1/me");
    const mcp = new McpClient({ name: "client-de-test", version: "1.0.0" }, { versionNegotiation: { mode: "legacy" } });
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(`${world.services.runtime.publicUrl}${API.mcpPath}`), {
        fetch: injectFetch(world),
        requestInit: { headers: { authorization: `Bearer ${created.key}` } },
      }),
    );
    await mcp.listTools();
    await mcp.callTool({ name: "mailfit_count_contacts", arguments: {} });
    await mcp.close();
    // MCP refusal without a key.
    await world.app.inject({
      method: "POST",
      url: API.mcpPath,
      headers: { "content-type": "application/json", authorization: "Bearer mf_live_cleInventee0123456789" },
      payload: "{}",
    });
    await c.call("POST", "/api/auth/sign-out", {});
    await c.signIn("owner@example.com");
    // Server log: a line that would quote a key and an address.
    forwardLogLine(
      JSON.stringify({
        level: 50,
        msg: `échec ${RESEND_KEY} pour lecteur@client.fr`,
        req: { url: `/api/u/jeton-secret-de-lecteur-0123456789?x=1`, headers: { authorization: `Bearer ${created.key}` } },
      }),
    );
    await settle();

    const all = ph.sent.map((s) => s.body).join("\n");
    const cookies = [...c.cookies.values()];
    expect(ph.sent.length).toBeGreaterThan(5);
    for (const secret of [
      PASSWORD,
      RESEND_KEY,
      WRONG_KEY,
      created.key,
      world.services.masterKey,
      ...cookies,
      "jeton-secret-de-lecteur",
      "mf_live_cleInventee",
    ]) {
      expect(all, `secret trouvé : ${secret.slice(0, 12)}`).not.toContain(secret);
    }
    expect(all).not.toContain("lecteur@client.fr");
    const names = new Set(events(ph.sent).map((e) => e.event));
    for (const e of [
      "user_signed_up",
      "terms_accepted",
      "connection_failed",
      "api_key_created",
      "api_called",
      "$mcp_tool_call",
      "$mcp_tools_list",
      "user_logged_out",
      "user_logged_in",
      "$identify",
      "$groupidentify",
    ])
      expect(names, e).toContain(e);
    // Logs go to PostHog Logs (OTLP), masked.
    expect(ph.sent.some((s) => s.url.includes("/logs"))).toBe(true);
  });

  it("limit 2: full simulated send (AI, test, launch, results): no contact address or name", async () => {
    const ph = capture();
    const net = fakeResend();
    world = await makeWorld({ ai: new DemoProvider(fixtures()), deps: { fetch: net.fn } });
    expect(startAnalytics({ key: KEY, host: ANALYTICS.ingestHost, environment: "test", db: world.db, fetch: ph.fetch, flushAt: 1 })).toBe(true);
    const c = world.client();
    await c.register("owner@example.com", { name: "Exemple SAS" });
    await c.ok("POST", "/api/onboarding/example");
    await c.ok("POST", "/api/brand/proposal/accept");
    const acc = await c.ok("GET", "/api/account");
    world.db.$client
      .prepare("UPDATE connections SET provider = ?, config_enc = ? WHERE workspace_id = ? AND kind = 'platform'")
      .run("resend", encryptJson({ apiKey: RESEND_KEY }, world.services.masterKey), acc.workspace.id);
    const source = (await c.ok("GET", "/api/connections?kind=source"))[0];
    await c.ok("PUT", "/api/subscribers/rule", { connectionId: source.id });
    // One more source, with named records.
    await c.ok("POST", "/api/connections", {
      provider: "csv",
      label: "Clients",
      config: { content: "email,prenom,nom\nlecteur.prive@client-exemple.fr,Hortense,Valmont\nautre.lecteur@client-exemple.fr,Gaspard,Delorme\n" },
    });
    const nl = await c.ok("POST", "/api/newsletters", { name: "Décembre" });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "On annonce les modèles partagés et l'export." });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Oui, inclus dans l'offre Équipe." });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Oui, 30 % est juste, c'est mesuré." });
    const pf = await c.ok("GET", `/api/newsletters/${nl.id}/preflight`);
    await c.ok("POST", `/api/newsletters/${nl.id}/test`, { cohortId: "actifs", to: "moi@example.com" });
    await c.ok("POST", `/api/newsletters/${nl.id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    await waitForRunner(nl.id);
    // The recipients, plus the test send.
    expect(net.sent.length).toBe(pf.recipientCount + 1);
    await c.ok("GET", `/api/stats/${nl.id}?refresh=1`);
    await c.ok("GET", "/api/contacts");
    await settle();

    const contacts = new Set<string>([
      ...(world.db.$client.prepare("SELECT email FROM sends").all() as { email: string }[]).map((r) => r.email.toLowerCase()),
      "lecteur.prive@client-exemple.fr",
      "autre.lecteur@client-exemple.fr",
    ]);
    expect(contacts.size).toBeGreaterThan(10);
    const text = withoutOwnEmail(ph.sent, "owner@example.com").toLowerCase();
    for (const email of contacts) expect(text, `adresse de contact trouvée : ${email}`).not.toContain(email);
    for (const name of ["hortense", "valmont", "gaspard", "delorme"]) expect(text).not.toContain(name);
    expect(text).not.toContain(RESEND_KEY.toLowerCase());
    // No event per contact: the number of events does not depend on the number of recipients.
    const evs = events(ph.sent);
    expect(evs.length).toBeLessThan(contacts.size);
    const names = new Set(evs.map((e) => e.event));
    for (const e of [
      "newsletter_created",
      "brief_validated",
      "groups_proposed",
      "versions_generated",
      "test_sent",
      "send_launched",
      "send_completed",
      "results_measured",
      "$ai_generation",
      "send_wave",
      "connector_step",
      "sync_completed",
    ])
      expect(names, e).toContain(e);
    // A single aggregated wave for the whole send (never one event per email).
    const waves = evs.filter((e) => e.event === "send_wave");
    expect(waves).toHaveLength(1);
    expect(waves[0].properties).toMatchObject({
      provider: "resend",
      family: "platform",
      step: "send",
      unverified: false,
      ok: true,
      sent: pf.recipientCount,
      failed: 0,
      uncertain: 0,
    });
    // The user's address is only on their profile (identify), never in a product event.
    for (const e of evs.filter((x) => x.event !== "$identify" && x.event !== "$set"))
      expect(JSON.stringify(e.properties ?? {})).not.toContain("owner@example.com");
    const gen = evs.find((e) => e.event === "$ai_generation");
    expect(gen.properties).toMatchObject({ $ai_provider: "mailfit-demo", $ai_model: "demo" });
    expect(gen.properties.$ai_trace_id).toBeTruthy();
    expect(gen.properties.$groups?.organization ?? gen.properties.$groups?.[ANALYTICS.groups.organization]).toBeTruthy();
  });
});

describe("masking", () => {
  it('browser: the public project key stays in the masked event (without it PostHog answers 401), nothing else named "token"', async () => {
    const { scrub } = await import("../web/src/lib/analytics.js");
    const key = "phc_" + "a".repeat(43);
    const out = scrub({
      event: "$pageview",
      properties: { token: key, $current_url: "https://app.mailfit.ai/app?token=abc", note: "a@b.fr", nested: { token: "jeton-de-session" }, password: "x" },
    });
    expect(out.properties.token).toBe(key);
    expect(out.properties.nested.token).toBe("[masqué]");
    expect(out.properties.password).toBe("[masqué]");
    expect(out.properties.note).toBe("[email]");
    expect(out.properties.$current_url).not.toContain("abc");
    // A value that does not look like a project key stays masked, even in this place.
    expect(scrub({ event: "x", properties: { token: "sk_live_abcdefghijklmnop" } }).properties.token).toBe("[masqué]");
  });

  it("addresses, keys and tokens masked; the profile address kept only where it is allowed", () => {
    expect(redactText("écrire à jean.dupont@exemple.fr")).toBe("écrire à [email]");
    for (const s of [
      "sk_live_abcdefghijklmnop",
      "re_abcdefghijklmnop",
      "xkeysib-0123456789abcdef",
      "AKIAABCDEFGHIJKLMNOP",
      "mf_live_abcdefghijklmnopqrstu",
      "Bearer abc.def.ghi",
      "phx_abcdefghijklmnopqrstuvwxyz",
    ]) {
      expect(redactText(`clé ${s}`), s).not.toContain(s);
    }
    expect(redactDeep({ password: "x", nested: { apiKey: "y", note: "a@b.fr" } })).toEqual({
      password: "[masqué]",
      nested: { apiKey: "[masqué]", note: "[email]" },
    });
    expect(redactDeep({ $set: { email: "a@b.fr" } }, { keep: ["$set.email"] })).toEqual({ $set: { email: "a@b.fr" } });
    expect(redactUrl("https://app.mailfit.ai/reinitialiser?token=abc")).not.toContain("abc");
    expect(redactUrl("https://app.mailfit.ai/api/u/jeton123", ANALYTICS.readerPaths)).toBe("https://app.mailfit.ai/api/u/:jeton");
    expect(redactUrl("/app/contacts/fiche?email=a@b.fr")).not.toContain("a@b.fr");
    expect(originParams("?utm_source=x&ref=lp&placement=hero&email=a@b.fr&utm_campaign=noel", ANALYTICS.originParams, ANALYTICS.originPrefixes, 120)).toEqual({
      utm_source: "x",
      ref: "lp",
      placement: "hero",
      utm_campaign: "noel",
    });
  });

  it("secret fields of every integration (betas included) and the shapes of their keys: masked", async () => {
    const { PLATFORMS, SOURCES } = await import("../shared/integrations.js");
    const secrets = [...PLATFORMS, ...SOURCES].flatMap((s) => s.fields.filter((f) => f.type === "secret").map((f) => f.key));
    for (const k of ["serverToken", "accountToken", "secretKey", "clientSecret", "consumerKey", "consumerSecret", "appApiKey", "trackApiKey", "apiKey"])
      expect(secrets).toContain(k);
    const config = Object.fromEntries(secrets.map((k) => [k, `valeur-${k}`]));
    const out = redactDeep({ provider: "x", fields: config }) as { fields: Record<string, string> };
    for (const k of secrets) expect(out.fields[k], k).toBe("[masqué]");
    for (const s of [
      "shpat_0123456789abcdef0123456789abcdef",
      "ck_0123456789abcdef0123456789abcdef01234567",
      "cs_0123456789abcdef0123456789abcdef01234567",
      "pk_0123456789abcdef0123456789abcdef01",
    ]) {
      expect(redactText(`clé ${s}`), s).not.toContain(s);
    }
  });

  it("every route rule emits a declared event", () => {
    const hit = { params: {}, body: {}, query: { refresh: "1" }, result: { checks: [{ id: "x", level: "block" }], versions: [] }, status: 200, ms: 1 };
    for (const [route, rule] of Object.entries(ROUTE_EVENTS)) {
      for (const e of [rule(hit) ?? []].flat()) expect(Object.keys(PRODUCT_EVENTS), route).toContain(e.event);
    }
  });
});

// Connector steps: a tool never tried on a real account (Mailgun), successes and failures, everything goes out with
// the common properties (CONNECTOR_PROPS); never the key, the domain or a contact's address.
describe("connector steps in PostHog", () => {
  it("refused test, send by wave (aggregated failures), unexpected exception, refused notification", async () => {
    const ph = capture();
    const MG_KEY = "key-0123456789abcdef0123456789abcdef";
    let posts = 0;
    const fn = (async (input: any, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const auth = new Headers(init.headers).get("authorization") ?? "";
      if (!auth.includes(Buffer.from(`api:${MG_KEY}`).toString("base64"))) return json({ message: "Invalid private key" }, 401);
      if (url.pathname === "/v4/domains") return json({ total_count: 1, items: [{ name: EXAMPLE.domain, state: "active" }] });
      if (url.pathname.endsWith("/messages") && init.method === "POST") {
        posts++;
        if (posts === 1) return json({ message: "Internal error" }, 500);
        if (posts === 2)
          return { ok: true, status: 200, headers: new Headers(), text: async () => Promise.reject(new TypeError("terminated")) } as unknown as Response;
        return json({ id: `<mg-${posts}@${EXAMPLE.domain}>`, message: "Queued" });
      }
      return json({}, 404);
    }) as typeof fetch;
    world = await makeWorld({ ai: new DemoProvider(fixtures()), deps: { fetch: fn } });
    expect(startAnalytics({ key: KEY, host: ANALYTICS.ingestHost, environment: "test", db: world.db, fetch: ph.fetch, flushAt: 1 })).toBe(true);
    const c = world.client();
    await c.register("owner@example.com", { name: "Exemple SAS" });
    await c.ok("POST", "/api/onboarding/example");
    await c.ok("POST", "/api/brand/proposal/accept");
    // 1. Connection test refused (wrong key).
    const bad = await c.ok("POST", "/api/connections/test", {
      provider: "mailgun",
      config: { apiKey: "key-ffffffffffffffffffffffffffffffff", domain: EXAMPLE.domain, region: "eu" },
    });
    expect(bad.ok).toBe(false);
    // 2. Send: one 500 (uncertain), one unexpected exception (uncertain), the rest sent.
    const acc = await c.ok("GET", "/api/account");
    world.db.$client
      .prepare("UPDATE connections SET provider = ?, config_enc = ? WHERE workspace_id = ? AND kind = 'platform'")
      .run("mailgun", encryptJson({ apiKey: MG_KEY, domain: EXAMPLE.domain, region: "eu" }, world.services.masterKey), acc.workspace.id);
    const source = (await c.ok("GET", "/api/connections?kind=source"))[0];
    await c.ok("PUT", "/api/subscribers/rule", { connectionId: source.id });
    const nl = await c.ok("POST", "/api/newsletters", { name: "Décembre" });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "On annonce les modèles partagés et l'export." });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Oui, inclus dans l'offre Équipe. 30 est juste." });
    await c.ok("POST", `/api/newsletters/${nl.id}/versions/actifs/figures`, { figures: ["30"] });
    const pf = await c.ok("GET", `/api/newsletters/${nl.id}/preflight`);
    await c.ok("POST", `/api/newsletters/${nl.id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    await waitForRunner(nl.id);
    // 3. Badly signed notification: refused.
    const info = await c.ok("PUT", "/api/sending/webhook", { secret: "cle-de-signature-webhooks-0123" });
    const ts = String(Math.floor(Date.now() / 1000));
    const refused = await world.app.inject({
      method: "POST",
      url: new URL(info.url).pathname,
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({
        signature: { timestamp: ts, token: "t", signature: "0".repeat(64) },
        "event-data": { event: "delivered", recipient: "lecteur@client-exemple.fr" },
      }),
    });
    expect(refused.statusCode).toBe(401);
    await settle();

    const evs = events(ph.sent);
    const step = evs.find((e) => e.event === "connector_step" && e.properties.step === "test" && e.properties.ok === false);
    expect(step?.properties).toMatchObject({ provider: "mailgun", family: "platform", unverified: true, http_status: 401, error_class: "auth" });
    expect(typeof step.properties.duration_ms).toBe("number");
    expect(step.properties.error_message).toBeTruthy();
    const wave = evs.find((e) => e.event === "send_wave");
    expect(wave?.properties).toMatchObject({
      provider: "mailgun",
      family: "platform",
      step: "send",
      unverified: true,
      ok: false,
      uncertain: 2,
      failed: 0,
      sent: pf.recipientCount - 2,
    });
    expect(wave.properties.failed_classes).toEqual(expect.arrayContaining(["network"]));
    expect(evs.filter((e) => e.event === "send_wave")).toHaveLength(1);
    const exc = evs.find((e) => e.event === "$exception" && e.properties.provider === "mailgun");
    expect(exc?.properties).toMatchObject({ step: "send", family: "platform", unverified: true, source: "connector" });
    const hook = evs.find((e) => e.event === "webhook_refused");
    expect(hook?.properties).toMatchObject({ provider: "mailgun", step: "webhook", unverified: true, ok: false, http_status: 401, error_class: "auth" });
    const sync = evs.find((e) => e.event === "sync_completed");
    expect(sync?.properties).toMatchObject({ step: "first_read" });
    expect(["platform", "source"]).toContain(sync.properties.family);
    expect(typeof sync.properties.unverified).toBe("boolean");

    // Nothing sensitive: no key, no account domain in an error message, no contact address.
    const text = withoutOwnEmail(ph.sent, "owner@example.com").toLowerCase();
    expect(text).not.toContain(MG_KEY);
    expect(text).not.toContain("lecteur@client-exemple.fr");
    for (const r of world.db.$client.prepare("SELECT email FROM sends WHERE newsletter_id = ?").all(nl.id) as { email: string }[])
      expect(text).not.toContain(r.email.toLowerCase());
    for (const e of evs.filter((x) => ["connector_step", "send_wave", "webhook_refused", "sync_completed"].includes(x.event))) {
      expect(String(e.properties.error_message ?? "")).not.toContain(EXAMPLE.domain);
    }
  });

  it("all declared steps share the common properties", () => {
    for (const ev of ["connector_step", "send_wave", "webhook_refused", "sync_completed"] as const) {
      for (const p of CONNECTOR_PROPS) expect(PRODUCT_EVENTS[ev] as readonly string[], `${ev}.${p}`).toContain(p);
    }
    expect(errorClassOf({ reason: "credentials" })).toBe("auth");
    expect(errorClassOf({ reason: "permissions" })).toBe("permission");
    expect(errorClassOf({ reason: "rate" })).toBe("quota");
    expect(errorClassOf({ reason: "invalid" })).toBe("format");
    expect(errorClassOf({ reason: "network" })).toBe("network");
    expect(errorClassOf({ kind: "timeout" })).toBe("timeout");
    expect(errorClassOf({ status: 418 })).toBe("format");
    expect(errorClassOf({})).toBe("unknown");
    expect(
      connectorErrorMessage(`Mailgun : domaine mg.client-prive.fr refusé pour lea@client-prive.fr avec ${"x".repeat(50)} key-0123456789abcdef0123456789abcdef`),
    ).not.toMatch(/client-prive|lea@|key-0123/);
    expect(connectorErrorMessage("Customer.io : refus")).toBe("Customer.io : refus");
    expect(connectorErrorMessage("x".repeat(500))!.length).toBeLessThanOrEqual(CONNECTOR_MESSAGE_MAX);
  });
});

// Public API and MCP (22/12): every API call and MCP tool call carries the operation or the tool, the plan, the duration,
// the success or error class and the status; the announced MCP client; the author of the versions; the rate-limit
// and authentication refusals. Never a key, a contact address or the text of an email.
describe("API and MCP in PostHog", () => {
  it("tools, calls, version author, refusals: everything goes out, nothing sensitive", async () => {
    const ph = capture();
    const net = fakeResend();
    world = await makeWorld({ ai: new DemoProvider(fixtures()), deps: { fetch: net.fn } });
    expect(startAnalytics({ key: KEY, host: ANALYTICS.ingestHost, environment: "test", db: world.db, fetch: ph.fetch, flushAt: 1 })).toBe(true);
    const c = world.client();
    await c.register("owner@example.com", { name: "Exemple SAS" });
    await c.ok("POST", "/api/onboarding/example");
    await c.ok("POST", "/api/brand/proposal/accept");
    const acc = await c.ok("GET", "/api/account");
    world.db.$client
      .prepare("UPDATE connections SET provider = ?, config_enc = ? WHERE workspace_id = ? AND kind = 'platform'")
      .run("resend", encryptJson({ apiKey: RESEND_KEY }, world.services.masterKey), acc.workspace.id);
    const source = (await c.ok("GET", "/api/connections?kind=source"))[0];
    await c.ok("PUT", "/api/subscribers/rule", { connectionId: source.id });
    const created = await c.ok("POST", "/api/api-keys", { name: "Claude", scopes: ["lecture", "ecriture", "envoi"] });
    const mcp = new McpClient({ name: "claude-ai", version: "0.9.1" }, { versionNegotiation: { mode: "legacy" } });
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(`${world.services.runtime.publicUrl}${API.mcpPath}`), {
        fetch: injectFetch(world),
        requestInit: { headers: { authorization: `Bearer ${created.key}` } },
      }),
    );
    const call = async (name: string, args: Record<string, unknown>) => (await mcp.callTool({ name, arguments: args })) as any;
    const SECRET_TEXT = "Texte-de-version-tres-prive-42";
    const draft = (await call("mailfit_create_draft", { brief: "Annonce privée du brief" })).structuredContent;
    const groups = (await call("mailfit_draft_groups", { newsletterId: draft.id })).structuredContent;
    for (const id of groups.missing)
      await call("mailfit_write_version", {
        newsletterId: draft.id,
        cohortId: id,
        version: { subject: "Objet privé", blocks: [{ type: "paragraph", text: SECRET_TEXT.replace("42", "") }] },
      });
    // A tool error (unknown newsletter).
    expect((await call("mailfit_send_plan", { newsletterId: "nl_inconnue" })).isError).toBe(true);
    const plan = (await call("mailfit_send_plan", { newsletterId: draft.id })).structuredContent;
    await call("mailfit_send", { newsletterId: draft.id, expectedCount: plan.recipientCount, confirm: true });
    await waitForRunner(draft.id);
    await mcp.close();
    // API call, authentication refusal, rate-limit refusal.
    const api = apiClient(world, created.key);
    await api.ok("GET", "/v1/me");
    await apiClient(world, "mf_live_cleInventee0123456789").call("GET", "/v1/me");
    const limits = (API as any).rateLimits.free;
    const saved = limits.requestsPerMinute;
    limits.requestsPerMinute = 0;
    try {
      expect((await api.call("GET", "/v1/me")).status).toBe(429);
    } finally {
      limits.requestsPerMinute = saved;
    }
    await settle();

    const evs = events(ph.sent);
    const of = (name: string) => evs.filter((e) => e.event === name);
    const tools = of("mcp_tool_called");
    expect(tools.length).toBeGreaterThan(3);
    const write = tools.find((e) => e.properties.tool === "mailfit_write_version")!;
    expect(write.properties).toMatchObject({
      operation: "writeVersion",
      ok: true,
      status: 200,
      plan: "free",
      client_name: "claude-ai",
      client_version: "0.9.1",
      scope: "write",
    });
    expect(typeof write.properties.duration_ms).toBe("number");
    const failed = tools.find((e) => e.properties.tool === "mailfit_send_plan" && !e.properties.ok)!;
    expect(failed.properties).toMatchObject({ status: 404, error_class: "not_found" });
    expect(of("version_written").every((e) => e.properties.author === "client")).toBe(true);
    expect(of("version_written").length).toBe(groups.missing.length);
    expect(of("newsletter_created").some((e) => e.properties.author === "client")).toBe(true);
    const counted = of("versions_counted")[0];
    expect(counted.properties).toMatchObject({ billed: 0, plan: "free" });
    expect(counted.properties.client_versions).toBeGreaterThan(0);
    expect(counted.properties.client_versions).toBe(counted.properties.versions);
    const called = of("api_called").find((e) => e.properties.operation === "getMe" && e.properties.status === 200)!;
    expect(called.properties).toMatchObject({ plan: "free", error_class: null });
    expect(
      of("api_called").some((e) => e.properties.status === 429 && e.properties.error_class === "rate_limit" && e.properties.error_code === "rateLimited"),
    ).toBe(true);
    expect(of("api_auth_refused").some((e) => e.properties.reason === "invalidKey" && e.properties.status === 401)).toBe(true);
    expect(of("api_rate_limited").some((e) => e.properties.limiter === "workspace" && e.properties.plan === "free")).toBe(true);
    // $mcp_tool_call: the client is known even on a stateless server.
    const mcpCall = of("$mcp_tool_call").find((e) => e.properties.$mcp_tool_name === "mailfit_write_version");
    expect(mcpCall?.properties.$mcp_client_name).toBe("claude-ai");
    expect(mcpCall?.properties.$mcp_response).toBeUndefined();
    // Nothing sensitive: not the key, not the text or subject of a version, not the brief, not a contact address.
    const all = withoutOwnEmail(ph.sent, "owner@example.com");
    for (const s of [created.key, "mf_live_cleInventee", RESEND_KEY, SECRET_TEXT.replace("42", ""), "Objet privé", "Annonce privée du brief"])
      expect(all, s).not.toContain(s);
    for (const r of world.db.$client.prepare("SELECT email FROM sends WHERE newsletter_id = ?").all(draft.id) as { email: string }[])
      expect(all).not.toContain(r.email);
    // Events and properties: all declared (shared/analytics.ts).
    for (const e of ["mcp_tool_called", "version_written", "versions_counted", "api_auth_refused", "api_rate_limited"])
      expect(Object.keys(PRODUCT_EVENTS)).toContain(e);
  });
});
