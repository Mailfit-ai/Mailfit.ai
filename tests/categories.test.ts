import { afterEach, describe, expect, it } from "vitest";
import { DemoProvider } from "../server/ai/provider.js";
import { encryptJson } from "../server/security/crypto.js";
import { waitForRunner } from "../server/sending/service.js";
import { loadExclusions } from "../server/sending/engine.js";
import { Scope } from "../server/db/scope.js";
import { EXAMPLE, PLANS, UNSUBSCRIBE } from "../shared/config.js";
import { setOrgPlan } from "../server/billing/quota.js";
import { makeWorld, type Client, type World } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";

// Unsubscribe categories: settings, newsletter filed by the assistant, reader page, one click (RFC 8058),
// send that excludes those unsubscribed from the category only, statistics, isolation between workspaces.

let world: World;
afterEach(async () => world?.close());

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

async function useResend(c: Client) {
  const acc = await c.ok("GET", "/api/account");
  world.db.$client
    .prepare("UPDATE connections SET provider = ?, config_enc = ? WHERE workspace_id = ? AND kind = 'platform'")
    .run("resend", encryptJson({ apiKey: "re_test", maxPerSecond: "1000" }, world.services.masterKey), acc.workspace.id);
  // Paid plan: several sends in the same test.
  setOrgPlan(world.db, acc.organization.id, PLANS.find((p) => !p.free)!.id);
  const source = (await c.ok("GET", "/api/connections?kind=source"))[0];
  await c.ok("PUT", "/api/subscribers/rule", { connectionId: source.id });
  return acc.workspace.id as string;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function resendFetch() {
  const sent: any[] = [];
  const fn = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.host !== "api.resend.com") return json({}, 404);
    if (url.pathname === "/domains") return json({ data: [{ name: EXAMPLE.domain, status: "verified" }] });
    if (url.pathname === "/contacts") return json({ data: [], has_more: false });
    if (url.pathname === "/emails" && init.method === "POST") {
      sent.push({ body: JSON.parse(String(init.body)), headers: init.headers });
      return json({ id: `re_${sent.length}` });
    }
    return json({}, 404);
  }) as typeof fetch;
  return { fn, sent };
}

const form = (url: string, payload: string, ip = "10.0.0.1") =>
  world.app.inject({ method: "POST", url, headers: { "content-type": "application/x-www-form-urlencoded" }, payload, remoteAddress: ip });
const count = (sql: string, ...args: unknown[]) => (world.db.$client.prepare(sql).get(...args) as { n: number }).n;

describe("unsubscribe categories", () => {
  it("settings: creation, unique name, order, deletion of a category never used, archiving otherwise", async () => {
    const c = await ready();
    expect(await c.ok("GET", "/api/categories")).toEqual([]);
    const a = await c.ok("POST", "/api/categories", { name: "Promotions", description: "Offres." });
    const b = await c.ok("POST", "/api/categories", { name: "Nouveautés du produit" });
    expect((await c.call("POST", "/api/categories", { name: " promotions " })).status).toBe(409);
    expect((await c.call("POST", "/api/categories", { name: "  " })).status).toBe(400);
    await c.ok("POST", `/api/categories/${b.id}/move`, { delta: -1 });
    expect((await c.ok("GET", "/api/categories")).map((x: any) => x.name)).toEqual(["Nouveautés du produit", "Promotions"]);
    // Never used: deleted.
    await c.ok("DELETE", `/api/categories/${a.id}`);
    // Used by a newsletter: only archivable; once archived, it leaves the draft.
    const id = await newsletter(c);
    await c.ok("PATCH", `/api/newsletters/${id}`, { categoryId: b.id });
    expect((await c.ok("GET", `/api/newsletters/${id}`)).category).toMatchObject({ id: b.id, name: "Nouveautés du produit" });
    expect((await c.call("DELETE", `/api/categories/${b.id}`)).status).toBe(409);
    await c.ok("PATCH", `/api/categories/${b.id}`, { archived: true });
    expect(await c.ok("GET", "/api/categories")).toEqual([]);
    expect((await c.ok("GET", `/api/newsletters/${id}`)).category).toBeNull();
  });

  it("the assistant files the newsletter from the brief; without a chosen category, the send is refused", async () => {
    const c = await ready();
    // No category in the workspace: the action files nothing and the send stays possible.
    const plain = await newsletter(c, "Sans catégorie");
    expect((await c.ok("GET", `/api/newsletters/${plain}`)).category).toBeNull();
    expect((await c.ok("GET", `/api/newsletters/${plain}/preflight`)).checks.some((x: any) => x.id === "noCategory")).toBe(false);
    for (const name of ["Promotions", "Nouveautés du produit", "Informations pratiques"]) await c.ok("POST", "/api/categories", { name });
    const id = await newsletter(c);
    expect((await c.ok("GET", `/api/newsletters/${id}`)).category?.name).toBe("Nouveautés du produit");
    // The previous newsletter has no category: blocked.
    expect((await c.ok("GET", `/api/newsletters/${plain}/preflight`)).checks.find((x: any) => x.id === "noCategory")?.level).toBe("block");
    expect((await c.call("POST", `/api/newsletters/${plain}/send`, { confirm: true, expectedCount: -1 })).status).toBe(409);
  });

  it("reader journey: one click leaves the category only, the next send of that category excludes them, not the others; resubscribe", async () => {
    const { fn, sent } = resendFetch();
    const c = await ready({ deps: { fetch: fn } });
    const wsId = await useResend(c);
    const promo = await c.ok("POST", "/api/categories", { name: "Promotions", description: "Offres et essais offerts." });
    const news = await c.ok("POST", "/api/categories", { name: "Nouveautés du produit", description: "Nouvelles fonctions." });
    const id = await newsletter(c);
    expect((await c.ok("GET", `/api/newsletters/${id}`)).category.id).toBe(news.id);
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect(pf.checks.filter((x: any) => x.level === "block")).toEqual([]);
    await c.ok("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    await waitForRunner(id);
    const who: string = sent[0].body.to[0];
    // Body link and List-Unsubscribe header: the email's category.
    const link = new URL(/href="(http[^"]+\/api\/u\/[^"]+)"/.exec(sent[0].body.html)![1].replace(/&amp;/g, "&"));
    expect(link.searchParams.get(UNSUBSCRIBE.categoryParam)).toBe(news.id);
    const header = String(sent[0].body.headers?.["List-Unsubscribe"] ?? JSON.stringify(sent[0].body));
    expect(header).toContain(`${UNSUBSCRIBE.categoryParam}=${news.id}`);
    const url = link.pathname + link.search;

    // The page: the email's category, the two actions, the list of categories, the notice at the bottom.
    const page = await world.app.inject({ method: "GET", url, remoteAddress: "10.0.0.2" });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("Nouveautés du produit");
    expect(page.body).toContain("Offres et essais offerts.");
    expect(page.body).toContain('value="unsubscribe-category"');
    expect(page.body).toContain('value="unsubscribe"');
    expect(page.body).toContain("Personnalisé avec");
    // GET changes nothing.
    expect(count("SELECT COUNT(*) AS n FROM category_unsubscribes")).toBe(0);

    // One click (RFC 8058): the link's category, nothing else.
    expect((await form(url, "List-Unsubscribe=One-Click")).statusCode).toBe(200);
    expect(count("SELECT COUNT(*) AS n FROM category_unsubscribes WHERE email = ? AND category_id = ?", who, news.id)).toBe(1);
    expect((await c.ok("GET", "/api/exclusions")).some((x: any) => x.value === who)).toBe(false);
    const scope = new Scope(world.db, wsId);
    expect(loadExclusions(scope, news.id).reason(who)).toBe("désinscrit de la catégorie");
    expect(loadExclusions(scope, promo.id).reason(who)).toBeNull();

    // Contact profile and table.
    const card = await c.ok("GET", `/api/contacts/detail?email=${encodeURIComponent(who)}`);
    expect(card.subscriptions.unsubscribedAll).toBe(false);
    expect(card.subscriptions.categories.map((x: any) => [x.name, x.subscribed])).toEqual([
      ["Promotions", true],
      ["Nouveautés du produit", false],
    ]);

    // Statistics: unsubscribed from the category, not from everything.
    const stats = await c.ok("GET", `/api/stats/${id}`);
    expect(stats.category).toMatchObject({ id: news.id });
    expect(stats.cohorts.reduce((a: number, x: any) => a + (x.categoryUnsubscribes ?? 0), 0)).toBe(1);

    // Next send: excluded from a newsletter of the same category, not from another one.
    const sameCat = await newsletter(c, "Janvier");
    const otherCat = await newsletter(c, "Promo de janvier");
    await c.ok("PATCH", `/api/newsletters/${otherCat}`, { categoryId: promo.id });
    const pfSame = await c.ok("GET", `/api/newsletters/${sameCat}/preflight`);
    const pfOther = await c.ok("GET", `/api/newsletters/${otherCat}/preflight`);
    expect(pfOther.recipientCount - pfSame.recipientCount).toBe(1);
    sent.length = 0;
    await c.ok("POST", `/api/newsletters/${sameCat}/send`, { confirm: true, expectedCount: pfSame.recipientCount });
    await waitForRunner(sameCat);
    expect(sent.some((m) => m.body.to[0] === who)).toBe(false);
    sent.length = 0;
    await c.ok("POST", `/api/newsletters/${otherCat}/send`, { confirm: true, expectedCount: pfOther.recipientCount });
    await waitForRunner(otherCat);
    expect(sent.some((m) => m.body.to[0] === who)).toBe(true);

    // Coming back through the same link: the category's box is checked again.
    const saved = await form(url, `action=save&shown=${promo.id}&shown=${news.id}&keep=${promo.id}&keep=${news.id}`);
    expect(saved.body).toContain('role="status"');
    expect(count("SELECT COUNT(*) AS n FROM category_unsubscribes WHERE email = ?", who)).toBe(0);

    // Turn everything off: the boxes do not resubscribe; only the explicit button does.
    await form(url, "action=unsubscribe");
    expect((await c.ok("GET", "/api/exclusions")).some((x: any) => x.value === who)).toBe(true);
    await form(url, `action=save&shown=${promo.id}&keep=${promo.id}`);
    await form(url, "action=resubscribe-category");
    expect((await c.ok("GET", "/api/exclusions")).some((x: any) => x.value === who)).toBe(true);
    await form(url, "action=resubscribe");
    expect((await c.ok("GET", "/api/exclusions")).some((x: any) => x.value === who)).toBe(false);
    // History: every action dated.
    expect(count("SELECT COUNT(*) AS n FROM category_events WHERE email = ?", who)).toBe(2);
    // Three full sends: longer than the default timeout when the machine is loaded.
  }, 30_000);

  it("isolation: a link acts only on its contact and its workspace; a category from another workspace is ignored; rate limited", async () => {
    const { fn, sent } = resendFetch();
    const c = await ready({ deps: { fetch: fn } });
    await useResend(c);
    await c.ok("POST", "/api/categories", { name: "Nouveautés du produit" });
    const id = await newsletter(c);
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    await c.ok("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    await waitForRunner(id);
    const link = new URL(/href="(http[^"]+\/api\/u\/[^"]+)"/.exec(sent[0].body.html)![1].replace(/&amp;/g, "&"));
    const who: string = sent[0].body.to[0];

    // Another workspace and its category, slipped into the link.
    const other = world.client();
    await other.register("autre@example.org", { name: "Autre SARL" });
    const foreign = await other.ok("POST", "/api/categories", { name: "Secret de l'autre espace" });
    const forged = `${link.pathname}?${UNSUBSCRIBE.categoryParam}=${foreign.id}`;
    const page = await world.app.inject({ method: "GET", url: forged, remoteAddress: "10.0.1.1" });
    expect(page.statusCode).toBe(200);
    expect(page.body).not.toContain("Secret de l'autre espace");
    await form(forged, "List-Unsubscribe=One-Click", "10.0.1.1");
    // Nothing written for the other workspace; without a recognized category, the click applies to everything (never less than asked).
    expect(count("SELECT COUNT(*) AS n FROM category_unsubscribes WHERE category_id = ?", foreign.id)).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM exclusions WHERE kind = 'unsubscribed' AND value = ?", who)).toBe(1);
    expect(
      count(
        "SELECT COUNT(*) AS n FROM contacts WHERE email = ? AND workspace_id <> (SELECT workspace_id FROM unsubscribe_tokens WHERE token = ?) AND status = 'unsubscribed'",
        who,
        link.pathname.split("/").pop(),
      ),
    ).toBe(0);
    // Unknown token: 404, without saying anything about the contact.
    const unknown = await world.app.inject({ method: "GET", url: "/api/u/inconnu-0123456789", remoteAddress: "10.0.1.2" });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.body).not.toMatch(/@example\./);
    // Rate limit: beyond the cap per minute, 429.
    let last = 0;
    for (let i = 0; i <= UNSUBSCRIBE.ratePerMinute; i++)
      last = (await world.app.inject({ method: "GET", url: `/api/u/inconnu-${i}0123456789`, remoteAddress: "10.0.9.9" })).statusCode;
    expect(last).toBe(429);
  });
});
