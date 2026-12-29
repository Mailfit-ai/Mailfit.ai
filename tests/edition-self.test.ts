import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { DemoProvider } from "../server/ai/provider.js";
import { encryptJson } from "../server/security/crypto.js";
import { readRuntime, setEdition, editionAllows } from "../server/env.js";
import { automationIdle, tickAutomation } from "../server/automation/engine.js";
import { waitForRunner } from "../server/sending/service.js";
import { badgeLabel } from "../server/render/badge.js";
import { EDITION_CAPABILITIES, EXAMPLE, PLANS, type Edition } from "../shared/config.js";
import { makeWorld, type Client, type World } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";
import { apiClient } from "./helpers/api.js";

// Local edition (MAILFIT_EDITION=self): one account, no billing, the product notice in every email whatever the
// path, no email with a dead unsubscribe link. Resend simulated: no real email.

beforeAll(() => setEdition("self"));

let world: World;
afterEach(async () => {
  await automationIdle();
  await world?.close();
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const PUBLIC = "https://mailfit.exemple.test";

function resendNet() {
  const sent: any[] = [];
  const fn = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.host !== "api.resend.com") return json({}, 404);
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

const signUp = (c: Client, email: string, organizationName = "Atelier") =>
  c.call("POST", "/api/auth/sign-up/email", { email, password: "mot-de-passe-solide", name: email.split("@")[0], organizationName });

async function ready(net = resendNet()) {
  world = await makeWorld({ ai: new DemoProvider(fixtures()), deps: { fetch: net.fn }, runtime: readRuntime({}) });
  const c = world.client();
  expect((await signUp(c, "owner@example.com", "Exemple SAS")).status).toBe(200);
  await c.ok("POST", "/api/onboarding/example");
  await c.ok("POST", "/api/brand/proposal/accept");
  const acc = await c.ok("GET", "/api/account");
  world.db.$client
    .prepare("UPDATE connections SET provider = 'resend', config_enc = ? WHERE workspace_id = ? AND kind = 'platform'")
    .run(encryptJson({ apiKey: "re_test", maxPerSecond: "1000" }, world.services.masterKey), acc.workspace.id);
  const source = (await c.ok("GET", "/api/connections?kind=source"))[0];
  await c.ok("PUT", "/api/subscribers/rule", { connectionId: source.id });
  return { c, acc, net };
}

async function newsletter(c: Client) {
  const nl = await c.ok("POST", "/api/newsletters", { name: "Décembre" });
  await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "On annonce les modèles partagés et l'export." });
  await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Oui, inclus dans l'offre Équipe. 30 est juste." });
  await c.ok("POST", `/api/newsletters/${nl.id}/versions/actifs/figures`, { figures: ["30"] });
  return nl.id as string;
}

describe("the edition table", () => {
  it("one row per capability, two editions; self is the edition read here", () => {
    for (const row of Object.values(EDITION_CAPABILITIES)) expect(Object.keys(row).sort()).toEqual(["cloud", "self"] satisfies Edition[]);
    expect(editionAllows("billing")).toBe(false);
    expect(editionAllows("removableBadge")).toBe(false);
  });
});

describe("a single account", () => {
  it("the first sign-up creates the owner, the organization and the workspace, without an email to confirm; the second is refused", async () => {
    world = await makeWorld({ runtime: readRuntime({}) });
    const meta = await world.client().ok("GET", "/api/meta");
    expect(meta).toMatchObject({ edition: "self", signupOpen: true, plans: [], analytics: null });
    const c = world.client();
    expect((await signUp(c, "lea@example.com", "Atelier Léa")).status).toBe(200);
    const acc = await c.ok("GET", "/api/account");
    expect(acc.organization.name).toBe("Atelier Léa");
    expect(acc.workspace.id).toBeTruthy();
    expect(acc.quota).toBeNull();
    expect(acc.billing).toBeNull();
    expect(world.emails().length).toBe(0);
    expect((await world.client().ok("GET", "/api/meta")).signupOpen).toBe(false);
    const other = await signUp(world.client(), "autre@example.com");
    expect(other.status).toBe(403);
    expect(other.json.code).toBe("signupClosed");
    expect((world.db.$client.prepare('SELECT COUNT(*) AS n FROM "user"').get() as { n: number }).n).toBe(1);
  });

  it("no second organization, no agency, no client workspace", async () => {
    const { c } = await ready();
    expect((await c.call("POST", "/api/account/organization", { name: "Deux", type: "company" })).json.code).toBe("oneOrganization");
    expect((await c.call("POST", "/api/account/organization", { name: "Agence", type: "agency" })).json.code).toBe("agencyUnavailable");
    expect((await c.call("PATCH", "/api/organization", { type: "agency" })).json.code).toBe("agencyUnavailable");
    expect((await c.call("POST", "/api/clients", { name: "Client" })).status).toBeGreaterThanOrEqual(400);
  });

  it("a teammate joins through the invitation link, without an email service; sign-up stays closed to anyone else", async () => {
    const { c, acc } = await ready();
    const inv = await c.ok("POST", "/api/team/invitations", { email: "mate@example.com", role: "member" });
    expect(inv.link).toContain(inv.id);
    const signUpInvited = (cl: Client, email: string, invitationId: string) =>
      cl.call("POST", "/api/auth/sign-up/email", { email, password: "mot-de-passe-solide", name: "Mate", invitationId });
    // Without the invitation, or with it for another address, or with a made-up id: closed.
    expect((await signUp(world.client(), "mate@example.com")).json.code).toBe("signupClosed");
    expect((await signUpInvited(world.client(), "stranger@example.com", inv.id)).json.code).toBe("signupClosed");
    expect((await signUpInvited(world.client(), "mate@example.com", "inv_made_up")).json.code).toBe("signupClosed");
    const mate = world.client();
    expect((await signUpInvited(mate, "mate@example.com", inv.id)).status).toBe(200);
    await mate.ok("POST", `/api/invitations/${inv.id}/accept`);
    const mine = await mate.ok("GET", "/api/account");
    expect(mine.organization.id).toBe(acc.organization.id);
    // The owner is still there, and nobody else can sign up.
    expect((await c.ok("GET", "/api/account")).authenticated).toBe(true);
    expect((await signUpInvited(world.client(), "mate2@example.com", inv.id)).json.code).toBe("signupClosed");
  });
});

describe("no billing", () => {
  it("no payment or back-office route; versions without a cap", async () => {
    const { c } = await ready();
    for (const [method, url] of [
      ["GET", "/api/billing"],
      ["POST", "/api/billing/checkout"],
      ["POST", "/api/billing/portal"],
      ["POST", "/api/billing/webhook"],
    ] as const)
      expect((await c.call(method, url, method === "POST" ? {} : undefined)).status, url).toBe(404);
    const routes = (world.app as any).routeList as { url: string }[];
    expect(routes.some((r) => r.url.startsWith("/api/billing"))).toBe(false);
    const meta = await c.ok("GET", "/api/meta");
    expect(JSON.stringify(meta)).not.toMatch(/priceMonthly|personalizationsPerMonth/);
    expect(PLANS.length).toBeGreaterThan(0);
  });
});

describe('the "Personnalisé avec Mailfit" notice goes out in every email', () => {
  it("refused setting, newsletter, test version, single email and workflow", async () => {
    const { c, net } = await ready();
    await c.ok("PUT", "/api/instance/public-address", { url: PUBLIC });
    const label = badgeLabel("fr");
    expect((await c.ok("GET", "/api/sending")).badge).toMatchObject({ shown: true, locked: true });
    expect((await c.call("PATCH", "/api/sending", { badge: false })).status).toBe(403);
    // Even turned off in the database, it stays.
    world.db.$client.prepare("UPDATE workspaces SET show_badge = 0").run();
    const id = await newsletter(c);
    // Test version.
    await c.ok("PATCH", "/api/workspace", { fromName: "Exemple", fromEmail: `news@${EXAMPLE.domain}`, replyTo: "" });
    await c.ok("POST", `/api/newsletters/${id}/test`, { cohortId: "actifs", to: "moi@example.com" });
    expect(net.sent.at(-1).html).toContain(label);
    // Newsletter.
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect(pf.problems).toEqual([]);
    await c.ok("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    await waitForRunner(id);
    const wave = net.sent.filter((m) => !String(m.subject).startsWith("[Test]"));
    expect(wave.length).toBe(pf.recipientCount);
    for (const m of wave) {
      expect(m.html).toContain(label);
      expect(m.html).toContain(`${PUBLIC}/api/u/`);
    }
    // Transactional email (API).
    const api = apiClient(world, (await c.ok("POST", "/api/api-keys", { name: "Produit", scopes: ["lecture", "ecriture", "envoi", "modeles"] })).key);
    const tpl = (await api.ok("POST", "/v1/templates", { newsletterId: id, name: "Commande", kind: "transactional" })).id;
    const person = (await api.ok("GET", "/v1/contacts?limit=1")).data[0];
    const before = net.sent.length;
    const s = await api.ok("POST", `/v1/templates/${tpl}/send`, { email: person.email }, { "idempotency-key": "k1" });
    expect(s.status).toBe("sent");
    expect(net.sent.length).toBe(before + 1);
    expect(net.sent.at(-1).html).toContain(label);
    // Workflow.
    const w = await c.ok("POST", "/api/workflows", {
      name: "Bienvenue",
      settings: { trigger: { event: "user.signed_up" } },
      graph: {
        start: "m1",
        steps: [
          { id: "m1", type: "send", templateId: tpl, next: "fin" },
          { id: "fin", type: "exit" },
        ],
      },
    });
    const sim = await c.ok("POST", `/api/workflows/${w.id}/simulate`, { email: "sim@atelier.example" });
    expect(sim.ok, JSON.stringify(sim.timeline)).toBe(true);
    await c.ok("POST", `/api/workflows/${w.id}/activate`);
    await api.ok("POST", "/v1/events", { name: "user.signed_up", email: "jeanne@atelier-lumiere.example" });
    await automationIdle();
    await tickAutomation(world.services, { force: true });
    await automationIdle();
    const toJeanne = net.sent.filter((m) => [m.to].flat().includes("jeanne@atelier-lumiere.example"));
    expect(toJeanne.length).toBe(1);
    expect(toJeanne[0].html).toContain(label);
  });
});

describe("without a public address", () => {
  it("a direct real send is blocked (unsubscribe on this computer); the public address unblocks it", async () => {
    const { c, net } = await ready();
    const id = await newsletter(c);
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect(pf.checks.find((x: any) => x.id === "localUnsubscribe")).toMatchObject({ level: "block" });
    const r = await c.call("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(net.sent.length).toBe(0);
    // Single email: refused the same way.
    const api = apiClient(world, (await c.ok("POST", "/api/api-keys", { name: "P", scopes: ["lecture", "ecriture", "envoi", "modeles"] })).key);
    const tpl = (await api.ok("POST", "/v1/templates", { newsletterId: id, name: "Commande", kind: "marketing" })).id;
    const person = (await api.ok("GET", "/v1/contacts?limit=1")).data[0];
    const u = await api.call("POST", `/v1/templates/${tpl}/send`, { email: person.email }, { "idempotency-key": "k2" });
    expect(u.json.error.code).toBe("localAddress");
    expect(net.sent.length).toBe(0);
    // Public address refused if local or over http.
    expect((await c.call("PUT", "/api/instance/public-address", { url: "http://127.0.0.1:5470" })).json.code).toBe("publicAddressInvalid");
    expect((await c.call("PUT", "/api/instance/public-address", { url: "http://mailfit.exemple.test" })).json.code).toBe("publicAddressInvalid");
    await c.ok("PUT", "/api/instance/public-address", { url: PUBLIC });
    const after = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect(after.checks.some((x: any) => x.id === "localUnsubscribe")).toBe(false);
    expect(after.problems).toEqual([]);
  });
});

describe("enrichment with the user's key", () => {
  it("without a key: offered but off, without an error; the service is named; with the key: open, key never sent back", async () => {
    const { c } = await ready();
    const off = await c.ok("GET", "/api/enrich");
    expect(off.available).toBe(false);
    expect(off.provider).toMatchObject({ keySet: false });
    expect(off.provider.name).toBeTruthy();
    const view = await c.ok("PUT", "/api/instance/enrich-key", { apiKey: "cle-enrichissement-test" });
    expect(view.enrich).toEqual({ hasKey: true });
    expect(JSON.stringify(view)).not.toContain("cle-enrichissement-test");
    const on = await c.ok("GET", "/api/enrich");
    expect(on.available).toBe(true);
    expect(on.provider.keySet).toBe(true);
    await c.ok("PUT", "/api/instance/enrich-key", { apiKey: "" });
    expect((await c.ok("GET", "/api/enrich")).available).toBe(false);
  });
});
