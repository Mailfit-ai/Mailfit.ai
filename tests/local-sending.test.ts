import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DemoProvider } from "../server/ai/provider.js";
import { encryptJson } from "../server/security/crypto.js";
import { readRuntime, setEdition } from "../server/env.js";
import { waitForRunner } from "../server/sending/service.js";
import { setSesClientFactory } from "../server/connectors/platforms/ses.js";
import { PLATFORM_CONNECTORS } from "../server/connectors/registry.js";
import { runLocalFeedback } from "../server/sending/local-feedback.js";
import { EXAMPLE, IMAGES, LOCAL_SENDING } from "../shared/config.js";
import { PLATFORMS } from "../shared/integrations.js";
import { FakeSes, SES_TAG } from "./helpers/fake-ses.js";
import { makeWorld, type Client, type World } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";
import { apiClient } from "./helpers/api.js";

// Local edition without a public address, sending through Amazon SES (a fake SES written from its documentation,
// tests/helpers/fake-ses.ts): the link and the headers of SES's subscription management, embedded images,
// unsubscribes and bounces read back, and a block as soon as one point is missing. No real email, no real account.

beforeAll(() => setEdition("self"));

let world: World;
let ses: FakeSes;
beforeEach(() => {
  ses = new FakeSes();
  setSesClientFactory(() => ses.client());
});
afterEach(async () => world?.close());

const SES_CONFIG = { accessKeyId: "AKIDTEST", secretAccessKey: "test", region: "eu-west-3", maxPerSecond: "1000" };
const PUBLIC = "https://mailfit.exemple.test";
const LOCAL_LINK = /127\.0\.0\.1|localhost|\/api\/u\/|\/api\/media\//;
const SES_LINK = /https:\/\/unsubscribe\.ses-fake\.example\/u\/[A-Za-z0-9_-]+/;

const signUp = (c: Client) =>
  c.call("POST", "/api/auth/sign-up/email", { email: "owner@example.com", password: "mot-de-passe-solide", name: "owner", organizationName: "Exemple SAS" });

async function ready(provider: "ses" | "resend" = "ses") {
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const fetch = (async (input: any) => {
    const url = new URL(String(input));
    if (url.pathname === "/domains") return json({ data: [{ name: EXAMPLE.domain, status: "verified" }] });
    if (url.pathname === "/contacts") return json({ data: [], has_more: false });
    return json({ id: "re_1" });
  }) as typeof globalThis.fetch;
  world = await makeWorld({ ai: new DemoProvider(fixtures()), runtime: readRuntime({}), deps: { fetch } });
  const c = world.client();
  expect((await signUp(c)).status).toBe(200);
  await c.ok("POST", "/api/onboarding/example");
  await c.ok("POST", "/api/brand/proposal/accept");
  const acc = await c.ok("GET", "/api/account");
  const config = provider === "ses" ? SES_CONFIG : { apiKey: "re_test", maxPerSecond: "1000" };
  world.db.$client
    .prepare("UPDATE connections SET provider = ?, config_enc = ? WHERE workspace_id = ? AND kind = 'platform'")
    .run(provider, encryptJson(config, world.services.masterKey), acc.workspace.id);
  const source = (await c.ok("GET", "/api/connections?kind=source"))[0];
  await c.ok("PUT", "/api/subscribers/rule", { connectionId: source.id });
  await c.ok("PATCH", "/api/workspace", { fromName: "Exemple", fromEmail: `news@${EXAMPLE.domain}`, replyTo: "" });
  return c;
}

const jpeg = (bytes: number) =>
  Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 1, 0, 2, 0, 3, 0, 0, 0]), Buffer.alloc(bytes, 7)]);

async function newsletter(c: Client, name = "Décembre", images: number[] = [20_000]) {
  const nl = await c.ok("POST", "/api/newsletters", { name });
  await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "On annonce les modèles partagés et l'export." });
  await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Oui, inclus dans l'offre Équipe. 30 est juste." });
  await c.ok("POST", `/api/newsletters/${nl.id}/versions/actifs/figures`, { figures: ["30"] });
  const ids: string[] = [];
  for (const [i, size] of images.entries()) {
    const img = await c.ok("POST", "/api/media", { data: jpeg(size).toString("base64"), alt: `Capture ${i + 1}`, usage: "newsletter", newsletterId: nl.id });
    await c.ok("POST", `/api/newsletters/${nl.id}/images`, { mediaId: img.id, position: "top" });
    ids.push(img.id);
  }
  return { id: nl.id as string, images: ids };
}

const problems = async (c: Client, id: string) => (await c.ok("GET", `/api/newsletters/${id}/preflight`)).problems as string[];

describe("Amazon SES without a public address", () => {
  it("the newsletter goes out: SES's unsubscribe link and headers, images embedded, nothing points to this computer", async () => {
    const c = await ready();
    const { id, images } = await newsletter(c);
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect(pf.problems).toEqual([]);
    expect(pf.recipientCount).toBeGreaterThan(3);
    expect(pf.checks.find((x: any) => x.id === "localFeedback")).toMatchObject({ level: "warn" });
    expect(pf.checks.find((x: any) => x.id === "localFeedback").message).toContain(String(LOCAL_SENDING.pollMinutes));
    await c.ok("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    await waitForRunner(id);
    expect(ses.delivered.length).toBe(pf.recipientCount);
    for (const m of ses.delivered) {
      expect(m.listManaged).toBe(true);
      expect(m.html).toMatch(SES_LINK);
      expect(m.text).toMatch(SES_LINK);
      expect(m.html).not.toContain(SES_TAG);
      expect(m.html).not.toMatch(LOCAL_LINK);
      expect(m.text).not.toMatch(LOCAL_LINK);
      expect(m.headers["List-Unsubscribe"]).toMatch(SES_LINK);
      expect(m.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
      // The uploaded image: an inline attachment referenced by its content id.
      expect(m.html).toContain(`cid:${LOCAL_SENDING.contentIdPrefix}${images[0]}`);
      expect(m.attachments).toContainEqual(
        expect.objectContaining({ ContentId: `${LOCAL_SENDING.contentIdPrefix}${images[0]}`, ContentDisposition: "INLINE", ContentType: "image/jpeg" }),
      );
    }
    // SES added each recipient to its contact list (documented behavior).
    expect(ses.contactList!.contacts.size).toBe(pf.recipientCount);
  });

  it("unsubscribes, bounces and complaints read back become exclusions; a later read never resubscribes", async () => {
    const c = await ready();
    const first = await newsletter(c, "Un");
    const pf = await c.ok("GET", `/api/newsletters/${first.id}/preflight`);
    await c.ok("POST", `/api/newsletters/${first.id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    await waitForRunner(first.id);
    const [a, b, d] = ses.delivered;
    ses.clickUnsubscribe(a.html.match(SES_LINK)![0]);
    ses.bounce(b.to, "BOUNCE");
    ses.bounce(d.to, "COMPLAINT");
    await runLocalFeedback(world.services);
    const kinds = (email: string) =>
      (world.db.$client.prepare("SELECT kind FROM exclusions WHERE value = ?").all(email) as { kind: string }[]).map((r) => r.kind).sort();
    expect(kinds(a.to)).toEqual(["unsubscribed"]);
    expect(kinds(b.to)).toEqual(["bounced"]);
    expect(kinds(d.to)).toEqual(["complained"]);
    const status = (email: string) =>
      (world.db.$client.prepare("SELECT status FROM contacts WHERE email = ?").get(email) as { status: string } | undefined)?.status;
    expect([status(a.to), status(b.to), status(d.to)]).toEqual(["unsubscribed", "bounced", "complained"]);
    // The reader opts in again at SES: Mailfit keeps them unsubscribed.
    ses.contactList!.contacts.get(a.to)!.UnsubscribeAll = false;
    await runLocalFeedback(world.services);
    expect(kinds(a.to)).toEqual(["unsubscribed"]);
    // The next newsletter leaves the three out.
    const second = await newsletter(c, "Deux");
    const pf2 = await c.ok("GET", `/api/newsletters/${second.id}/preflight`);
    expect(pf2.recipientCount).toBe(pf.recipientCount - 3);
    const before = ses.delivered.length;
    await c.ok("POST", `/api/newsletters/${second.id}/send`, { confirm: true, expectedCount: pf2.recipientCount });
    await waitForRunner(second.id);
    const again = ses.delivered.slice(before).map((m) => m.to);
    expect(again.length).toBe(pf2.recipientCount);
    expect(again).not.toContain(a.to);
    expect(again).not.toContain(b.to);
    expect(again).not.toContain(d.to);
  });

  it("the suppression list is read from the last read on (StartDate), all of it the first time", async () => {
    const c = await ready();
    ses.bounce("vieux@example.com", "BOUNCE", new Date("2020-01-01T00:00:00Z"));
    await runLocalFeedback(world.services);
    expect(world.db.$client.prepare("SELECT kind FROM exclusions WHERE value = 'vieux@example.com'").get()).toEqual({ kind: "bounced" });
    ses.calls.length = 0;
    ses.bounce("nouveau@example.com", "COMPLAINT");
    await runLocalFeedback(world.services);
    expect(world.db.$client.prepare("SELECT kind FROM exclusions WHERE value = 'nouveau@example.com'").get()).toEqual({ kind: "complained" });
    expect(ses.calls).toContain("ListSuppressedDestinationsCommand");
    void c;
  });

  it("a missing point blocks, and says which: contact list, Easy DKIM, suppression reasons, image weight", async () => {
    const c = await ready();
    const { id } = await newsletter(c);
    ses.contactList = null;
    expect(await problems(c, id)).toContain("localSesContactList");
    ses.contactList = { name: "abonnes", contacts: new Map() };
    ses.dkim[EXAMPLE.domain] = "EXTERNAL";
    expect(await problems(c, id)).toContain("localSesEasyDkim");
    ses.dkim[EXAMPLE.domain] = "AWS_SES";
    ses.suppressedReasons = ["BOUNCE"];
    expect(await problems(c, id)).toContain("localSesSuppression");
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    const r = await c.call("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    expect(r.status).toBe(409);
    expect(ses.delivered.length).toBe(0);
    ses.suppressedReasons = ["BOUNCE", "COMPLAINT"];
    expect(await problems(c, id)).toEqual([]);
    // Images heavier than the table allows (LOCAL_SENDING.inlineImagesMaxBytes): blocked, never sent without them.
    const per = IMAGES.maxBytes - 1024;
    const heavy = await newsletter(
      c,
      "Lourde",
      Array.from({ length: Math.ceil(LOCAL_SENDING.inlineImagesMaxBytes / per) + 1 }, () => per - 64),
    );
    expect(await problems(c, heavy.id)).toContain("localImagesTooHeavy");
  });

  it("a transactional email through the API takes the same path, and is refused when a point is missing", async () => {
    const c = await ready();
    const { id } = await newsletter(c, "Base", []);
    const api = apiClient(world, (await c.ok("POST", "/api/api-keys", { name: "P", scopes: ["lecture", "ecriture", "envoi", "modeles"] })).key);
    const tpl = (await api.ok("POST", "/v1/templates", { newsletterId: id, name: "Relance", kind: "marketing" })).id;
    const person = (await api.ok("GET", "/v1/contacts?limit=1")).data[0];
    const s = await api.ok("POST", `/v1/templates/${tpl}/send`, { email: person.email }, { "idempotency-key": "k1" });
    expect(s.status).toBe("sent");
    const m = ses.delivered.at(-1)!;
    expect(m.listManaged).toBe(true);
    expect(m.html).toMatch(SES_LINK);
    expect(m.html).not.toMatch(LOCAL_LINK);
    // A transactional template that carries the unsubscribe link: through SES's list management too.
    const tx = (await api.ok("POST", "/v1/templates", { newsletterId: id, name: "Reçu", kind: "transactional" })).id;
    await api.ok("POST", `/v1/templates/${tx}/send`, { email: person.email }, { "idempotency-key": "t1" });
    const t = ses.delivered.at(-1)!;
    expect(t.html).not.toMatch(LOCAL_LINK);
    expect(t.listManaged).toBe(true);
    expect(t.html).toMatch(SES_LINK);
    ses.dkim[EXAMPLE.domain] = null;
    // Kept LOCAL_SENDING.readinessCacheMinutes: a new connection setting is read at once.
    world.db.$client
      .prepare("UPDATE connections SET config_enc = ? WHERE kind = 'platform'")
      .run(encryptJson({ ...SES_CONFIG, maxPerSecond: "999" }, world.services.masterKey));
    const other = (await api.ok("GET", "/v1/contacts?limit=2")).data[1];
    const refused = await api.call("POST", `/v1/templates/${tpl}/send`, { email: other.email }, { "idempotency-key": "k2" });
    expect(refused.json.error.code).toBe("localAddress");
    expect(JSON.stringify(refused.json.error)).toContain(EXAMPLE.domain);
  });

  it("with a public address, nothing of this: Mailfit's own page and images, no contact list", async () => {
    const c = await ready();
    await c.ok("PUT", "/api/instance/public-address", { url: PUBLIC });
    const { id } = await newsletter(c);
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect(pf.problems).toEqual([]);
    expect(pf.checks.some((x: any) => String(x.id).startsWith("local"))).toBe(false);
    await c.ok("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    await waitForRunner(id);
    for (const m of ses.delivered) {
      expect(m.listManaged).toBe(false);
      expect(m.html).toContain(`${PUBLIC}/api/u/`);
      expect(m.attachments).toEqual([]);
      expect(m.headers["List-Unsubscribe"]).toContain(`${PUBLIC}/api/u/`);
    }
  });
});

describe("other direct tools without a public address", () => {
  it("Resend stays blocked: no page hosted by Resend for sends through the API", async () => {
    const c = await ready("resend");
    const { id } = await newsletter(c);
    const p = await problems(c, id);
    expect(p).toContain("localUnsubscribe");
    expect(p).toContain("localWebhooks");
    expect(p).toContain("localImages");
  });

  it("the registry says what is covered; the connector implements exactly that", () => {
    for (const spec of PLATFORMS) {
      const cover = spec.capabilities.delivery.withoutPublicAddress;
      const direct = PLATFORM_CONNECTORS.find((x) => x.id === spec.id)?.direct;
      expect(!!(cover?.unsubscribe && direct?.hostedUnsubscribes && direct?.localReadiness) || !cover?.unsubscribe, spec.id).toBe(true);
      expect(!!direct?.hostedUnsubscribes, `${spec.id} hostedUnsubscribes`).toBe(!!cover?.unsubscribe);
      expect(!!direct?.suppressions, `${spec.id} suppressions`).toBe(cover?.bounces === "polled");
      if (cover) expect(spec.capabilities.send, spec.id).toBe("direct");
    }
    expect(PLATFORMS.filter((p) => p.capabilities.delivery.withoutPublicAddress).map((p) => p.id)).toEqual(["ses"]);
  });
});
