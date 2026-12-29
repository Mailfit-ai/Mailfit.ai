import { afterEach, describe, expect, it } from "vitest";
import { bestSlotFromLocalHours } from "../server/timing/zones.js";
import { paidEventWithin, seenWithin, holdoutReport } from "../server/holdout/results.js";
import { timingOf } from "../server/timing/contacts.js";
import { pauseInterruptedSends, runDueSchedules, runDueWaves, waitForRunner } from "../server/sending/service.js";
import { systemContext } from "../server/accounts/service.js";
import { DemoProvider } from "../server/ai/provider.js";
import { HOLDOUT } from "../shared/config.js";
import { makeWorld, type World } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";

// Features that cross each other: restart during waves, send alerts for pauses
// written outside the engine, real connector data (PostHog, Stripe) in each one's time zone, and the
// measurement of the single version.

let world: World;
afterEach(async () => world?.close());
const tick = () => new Promise((r) => setImmediate(r));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// Direct send in waves (simulated Resend), as in versions.test.ts, stopped before the first wave.
async function wavesStarted(fetchOverride?: (url: URL, init: RequestInit) => Response | null) {
  const sent: any[] = [];
  const fetchFn = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const o = fetchOverride?.(url, init);
    if (o) return o;
    if (url.pathname === "/domains") return json({ data: [{ name: "example.com", status: "verified" }] });
    if (url.pathname === "/contacts") return json({ data: [], has_more: false });
    if (url.pathname === "/emails" && init.method === "POST") {
      sent.push(JSON.parse(String(init.body)));
      return json({ id: `re_${sent.length}` });
    }
    return json({}, 404);
  }) as typeof fetch;
  const clock = { now: new Date("2026-12-21T08:30:00Z") };
  world = await makeWorld({ ai: new DemoProvider(fixtures()), deps: { fetch: fetchFn, now: () => clock.now } });
  const c = world.client();
  await c.register("owner@example.com", { name: "Exemple SAS" });
  await c.ok("POST", "/api/onboarding/example");
  await c.ok("POST", "/api/brand/proposal/accept");
  const acc = await c.ok("GET", "/api/account");
  const { encryptJson } = await import("../server/security/crypto.js");
  world.db.$client
    .prepare("UPDATE connections SET provider = ?, config_enc = ? WHERE workspace_id = ? AND kind = 'platform'")
    .run("resend", encryptJson({ apiKey: "re_test", maxPerSecond: "1000" }, world.services.masterKey), acc.workspace.id);
  const source = (await c.ok("GET", "/api/connections?kind=source"))[0];
  await c.ok("PUT", "/api/subscribers/rule", { connectionId: source.id });
  const nl = await c.ok("POST", "/api/newsletters", { name: "Décembre" });
  const id = nl.id as string;
  await c.ok("POST", `/api/newsletters/${id}/messages`, { text: "On annonce les modèles partagés et l'export." });
  await c.ok("POST", `/api/newsletters/${id}/messages`, { text: "Oui, inclus dans l'offre Équipe. 30 est juste." });
  await c.ok("POST", `/api/newsletters/${id}/versions/actifs/figures`, { figures: ["30"] });
  await c.ok("PATCH", `/api/newsletters/${id}/options`, { timing: { mode: "local", localTime: "09:00", localDay: "2026-12-21" } });
  return { c, acc, id, sent, clock };
}

describe("server restart during a send in waves", () => {
  it("a newsletter waiting only for its future waves keeps its schedule; an interrupted send pauses and warns", async () => {
    const { c, id, sent, clock } = await wavesStarted();
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    await c.ok("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    await waitForRunner(id);
    expect(sent.length).toBe(0);

    // Restart before the first wave: nothing is interrupted.
    pauseInterruptedSends(world.db, clock.now);
    await tick();
    expect((await c.ok("GET", `/api/newsletters/${id}`)).status).toBe("sending");
    expect(world.emails("owner@example.com").some((m) => m.kind === "sendPaused")).toBe(false);

    // The wave goes out at its time, without "Reprendre" (Resume).
    clock.now = new Date("2026-12-21T09:01:00Z");
    await runDueWaves(world.services);
    await waitForRunner(id);
    expect(sent.length).toBeGreaterThan(0);

    // A send left "en cours" (in progress) at restart: "redémarrage" (restart) pause, with the alert.
    world.db.$client
      .prepare(
        "UPDATE sends SET status = 'sending' WHERE newsletter_id = ? AND status = 'pending' AND rowid = (SELECT MIN(rowid) FROM sends WHERE newsletter_id = ? AND status = 'pending')",
      )
      .run(id, id);
    pauseInterruptedSends(world.db, clock.now);
    await tick();
    const nl = await c.ok("GET", `/api/newsletters/${id}`);
    expect(nl.status).toBe("paused");
    expect(nl.pauseReason).toBe("restart");
    expect(world.emails("owner@example.com").some((m) => m.kind === "sendPaused")).toBe(true);
  });

  it("a wave already due at restart (server stopped at the wave time): pause, to decide", async () => {
    const { c, id, clock } = await wavesStarted();
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    await c.ok("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    await waitForRunner(id);
    pauseInterruptedSends(world.db, new Date("2026-12-21T09:30:00Z"));
    clock.now = new Date("2026-12-21T09:30:00Z");
    expect((await c.ok("GET", `/api/newsletters/${id}`)).status).toBe("paused");
  });
});

describe("send alerts written outside the engine", () => {
  it("launch failure of a scheduled newsletter: pause with an alert", async () => {
    world = await makeWorld();
    const c = world.client();
    await c.register("prog@exemple.fr", { name: "Prog" });
    const nl = await c.ok("POST", "/api/newsletters", { name: "Lettre programmée" });
    // Scheduled without a written version: the launch fails at the scheduled time.
    world.db.$client.prepare("UPDATE newsletters SET status = 'scheduled', scheduled_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", nl.id);
    await runDueSchedules(world.services);
    await tick();
    expect((await c.ok("GET", `/api/newsletters/${nl.id}`)).status).toBe("paused");
    const mail = world.emails("prog@exemple.fr").find((m) => m.kind === "sendPaused");
    expect(mail?.subject).toContain("Lettre programmée");
  });

  it("key revoked at sync: scheduled newsletters paused, alert; manual disconnection: no alert", async () => {
    const revoked = { on: false };
    const { c, id } = await wavesStarted((_url) => (revoked.on ? json({ message: "API key is invalid" }, 401) : null));
    world.db.$client.prepare("UPDATE newsletters SET status = 'scheduled', scheduled_at = ? WHERE id = ?").run("2099-01-01T00:00:00.000Z", id);
    const platform = (await c.ok("GET", "/api/connections?kind=platform"))[0];
    revoked.on = true;
    await c.call("POST", `/api/connections/${platform.id}/sync`);
    await tick();
    const nl = await c.ok("GET", `/api/newsletters/${id}`);
    expect(nl.status).toBe("paused");
    expect(nl.pauseReason).toBe("integrationRevoked");
    expect(world.emails("owner@example.com").filter((m) => m.kind === "sendPaused").length).toBe(1);

    // Rescheduled then integration disconnected by the team: pause, without an alert.
    world.db.$client.prepare("UPDATE newsletters SET status = 'scheduled', pause_reason = NULL WHERE id = ?").run(id);
    await c.ok("POST", `/api/connections/${platform.id}/disconnect`);
    await tick();
    expect((await c.ok("GET", `/api/newsletters/${id}`)).pauseReason).toBe("integrationDisconnected");
    expect(world.emails("owner@example.com").filter((m) => m.kind === "sendPaused").length).toBe(1);
  });
});

describe("real connector data in the choice of versions", () => {
  it("usage slot read from the PostHog activity hours (local time, weekend share)", () => {
    const hours = new Array(24).fill(0);
    hours[18] = 10;
    hours[19] = 6;
    hours[8] = 2;
    expect(bestSlotFromLocalHours(hours, 0.05)).toEqual({ hour: 18, days: [1, 2, 3, 4, 5], events: 18 });
    expect(bestSlotFromLocalHours(hours, 0.9)?.days).toEqual([6, 7]);
    expect(bestSlotFromLocalHours(hours, null)?.days).toBeNull();
    expect(bestSlotFromLocalHours(new Array(24).fill(0), 0.5)).toBeNull();
  });

  it("each person's time: an imported active_hours field gives the slot, the time zone comes from the timezone field", async () => {
    world = await makeWorld();
    const c = world.client();
    await c.register("tz@exemple.fr", { name: "Tz" });
    const hours = new Array(24).fill(0);
    hours[20] = 12;
    const csv = `email,timezone,active_hours,weekend_share\nana@client.fr,America/Montreal,"${hours.join(",")}",0.02\n`;
    await c.ok("POST", "/api/connections", { provider: "csv", label: "Fichier", config: { content: csv } });
    const ctx = systemContext(world.services, (await c.ok("GET", "/api/account")).workspace.id, (await c.ok("GET", "/api/account")).user.id)!;
    const t = timingOf(ctx, "ana@client.fr")!;
    expect(t.timezone).toBe("America/Montreal");
    expect(t.bestHour).toBe(20);
    expect(t.bestDays).toEqual([1, 2, 3, 4, 5]);
    expect(t.events).toBe(12);
  });

  it("single version: dated Stripe payments (renewals excluded) and last PostHog visit within the window", () => {
    const from = Date.parse("2026-12-01T09:00:00Z");
    expect(paidEventWithin([Date.parse("2026-12-03T10:00:00Z")], from, 7)).toBe(true);
    expect(paidEventWithin([Date.parse("2026-12-20T10:00:00Z")], from, 7)).toBe(false);
    expect(paidEventWithin(undefined, from, 7)).toBe(false);
    expect(seenWithin({ last_seen_at: "2026-12-02T08:00:00Z" }, from, 7)).toBe(true);
    expect(seenWithin({ last_seen_at: "2026-11-30T08:00:00Z" }, from, 7)).toBe(false);
    expect(seenWithin({}, from, 7)).toBe(false);
  });

  it("single version: a dated Stripe payment counts, a renewal does not", async () => {
    world = await makeWorld({ ai: new DemoProvider(fixtures()) });
    const c = world.client();
    const acc = await c.register("mesure@exemple.fr", { name: "Mesure" });
    await c.ok("POST", "/api/onboarding/example");
    const ws = acc.workspace.id;
    const ctx = systemContext(world.services, ws, acc.user.id)!;
    const nl = world.db.$client
      .prepare(
        "SELECT n.id FROM newsletters n WHERE n.workspace_id = ? AND EXISTS (SELECT 1 FROM sends s WHERE s.newsletter_id = n.id AND s.cohort_id = ?) LIMIT 1",
      )
      .get(ws, HOLDOUT.cohortId) as { id: string };
    const before = holdoutReport(ctx, nl.id)!;
    const payment = (r: typeof before) => r.outcomes.find((o) => o.outcome === "payment")!.comparison!;
    // A person of the single version without a payment: a renewal changes nothing, a payment counts.
    const who = world.db.$client
      .prepare(
        "SELECT s.email, COALESCE(p.due_at, n.sent_at) AS at FROM sends s JOIN newsletters n ON n.id = s.newsletter_id LEFT JOIN send_plan p ON p.newsletter_id = s.newsletter_id AND p.email = s.email WHERE s.newsletter_id = ? AND s.cohort_id = ?",
      )
      .all(nl.id, HOLDOUT.cohortId) as { email: string; at: string }[];
    const source = (await c.ok("GET", "/api/connections?kind=source"))[0];
    const insert = world.db.$client.prepare(
      "INSERT INTO source_events (workspace_id, connection_id, email, type, at, amount, currency, ref) VALUES (?, ?, ?, ?, ?, 10, 'EUR', ?)",
    );
    const at = (iso: string) => new Date(Date.parse(iso) + 3_600_000).toISOString();
    let found = false;
    for (const w of who) {
      insert.run(ws, source.id, w.email, "renewal", at(w.at), `r_${w.email}`);
      const mid = payment(holdoutReport(ctx, nl.id)!);
      expect(mid.holdout.conversions).toBe(payment(before).holdout.conversions);
      insert.run(ws, source.id, w.email, "payment", at(w.at), `p_${w.email}`);
      const after = payment(holdoutReport(ctx, nl.id)!);
      if (after.holdout.conversions === payment(before).holdout.conversions + 1) {
        found = true;
        break;
      }
      world.db.$client.prepare("DELETE FROM source_events WHERE email = ?").run(w.email);
    }
    expect(found).toBe(true);
  });
});

describe("images in versions", () => {
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

  it("placed in all versions or a single one, seen in the preview, sent in the email", async () => {
    const { c, id, sent } = await wavesStarted();
    await c.ok("PATCH", `/api/newsletters/${id}/options`, { timing: { mode: "same" } });
    const shared = await c.ok("POST", "/api/media", { data: PNG, alt: "Bandeau de décembre", usage: "newsletter", newsletterId: id });
    const own = await c.ok("POST", "/api/media", { data: PNG, alt: "Capture de l'export", usage: "newsletter", newsletterId: id });
    const versions = await c.ok("GET", `/api/newsletters/${id}/versions`);
    const withVersion = versions.filter((v: any) => v.version);
    const [first, second] = withVersion.map((v: any) => v.cohort.id);
    await c.ok("POST", `/api/newsletters/${id}/images`, { mediaId: shared.id, position: "top" });
    const placed = await c.ok("POST", `/api/newsletters/${id}/images`, { mediaId: own.id, cohortId: first, position: "afterIntro" });
    expect(placed.length).toBe(2);
    // Unknown slot or version: refused.
    expect((await c.call("POST", `/api/newsletters/${id}/images`, { mediaId: own.id, position: "partout" })).status).toBe(400);
    expect((await c.call("POST", `/api/newsletters/${id}/images`, { mediaId: own.id, cohortId: "inconnue" })).status).toBe(400);

    const after = await c.ok("GET", `/api/newsletters/${id}/versions`);
    const html = (cid: string) => after.find((v: any) => v.cohort.id === cid).version.previewHtml as string;
    expect(html(first)).toContain(shared.id);
    expect(html(first)).toContain(own.id);
    expect(html(first).indexOf(shared.id)).toBeLessThan(html(first).indexOf(own.id));
    expect(html(second)).toContain(shared.id);
    expect(html(second)).not.toContain(own.id);
    expect(html(first)).toContain(`alt="Capture de l'export"`);

    // An image that has been placed is not deleted from the library.
    expect((await c.call("DELETE", `/api/media/${own.id}`)).status).toBe(409);

    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect(pf.problems).toEqual([]);
    await c.ok("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    await waitForRunner(id);
    expect(sent.length).toBe(pf.recipientCount);
    expect(sent.every((m) => m.html.includes(shared.id))).toBe(true);
    expect(sent.some((m) => m.html.includes(own.id))).toBe(true);
    expect(sent.some((m) => !m.html.includes(own.id))).toBe(true);
    // Sent: no more image changes.
    expect((await c.call("DELETE", `/api/newsletters/${id}/images/${placed[0].id}`)).status).toBe(409);
  });
});

describe("number of versions: a single source, the computation", () => {
  it("the reasons from the AI or the demo never repeat a number of versions", async () => {
    const { withoutVersionCount } = await import("../server/versions/count-text.js");
    expect(withoutVersionCount("Par usage du produit : 3 versions. Plus utile pour une relance.")).toBe("Par usage du produit. Plus utile pour une relance.");
    expect(withoutVersionCount("Par ancienneté : 2 versions, mais les nouveautés sont les mêmes.")).toBe("Par ancienneté, mais les nouveautés sont les mêmes.");
    expect(withoutVersionCount("Cinq versions : les anglophones lisent en anglais.")).toBe("Les anglophones lisent en anglais.");
    expect(withoutVersionCount("Je vous propose 5 versions : la langue change tout.")).toBe("La langue change tout.");
    expect(withoutVersionCount("Le pays ne change rien.")).toBe("Le pays ne change rien.");
  });

  it("demo: the proposed axis, the other axes and the reason for the number write no number; the label comes from the computation", async () => {
    world = await makeWorld({ ai: new DemoProvider(fixtures()) });
    const c = world.client();
    await c.register("axes@exemple.fr", { name: "Axes" });
    await c.ok("POST", "/api/onboarding/example");
    const nl = await c.ok("POST", "/api/newsletters", { name: "Décembre" });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "On annonce les modèles partagés et l'export." });
    const view = await c.ok("GET", `/api/newsletters/${nl.id}/axes`);
    const options = await c.ok("GET", `/api/newsletters/${nl.id}/options`);
    const texts = [
      view.chosen?.reason ?? "",
      options.countReason ?? "",
      ...view.candidates.map((x: any) => x.reason ?? ""),
      ...view.candidates.map((x: any) => x.discardReason ?? ""),
    ];
    for (const s of texts) expect(s).not.toMatch(/\d+\s+versions?|\b(deux|trois|quatre|cinq|six)\s+versions/i);
  });
});

// Subscription and quotas: a real send counts its versions within the subscription period,
// the single version consumes none, and a payment left unpaid after the grace period makes the plan free.
describe("quotas: single version, subscription period, grace period", () => {
  it("a send counts its versions within the billing period, without the single version", async () => {
    const { c, acc, id, clock } = await wavesStarted();
    const { PLANS, PRODUCT_BADGE } = await import("../shared/config.js");
    const { setOrgPlan, quotaState } = await import("../server/billing/quota.js");
    const paid = PLANS.find((p) => !p.free)!;
    const orgId = acc.organization.id as string;
    setOrgPlan(world.db, orgId, paid.id);
    // Subscription from 10 December to 10 January; a version from 5 December (same calendar month) is not counted.
    world.db.$client
      .prepare(
        "INSERT INTO billing_accounts (org_id, customer_id, subscription_id, status, plan_id, period_start, period_end, updated_at) VALUES (?, 'cus_1', 'sub_1', 'active', ?, ?, ?, ?)",
      )
      .run(orgId, paid.id, "2026-12-10T00:00:00.000Z", "2027-01-10T00:00:00.000Z", clock.now.toISOString());
    world.db.$client
      .prepare(
        "INSERT INTO version_usage (org_id, month, workspace_id, newsletter_id, cohort_id, created_at, free) VALUES (?, '2026-12', ?, 'ancienne', 'c', '2026-12-05T10:00:00.000Z', 0)",
      )
      .run(orgId, acc.workspace.id);
    let q = quotaState(world.db, orgId, clock.now);
    expect(q).toMatchObject({ periodKind: "billing", used: 0, limit: paid.personalizationsPerMonth });

    await c.ok("PATCH", `/api/newsletters/${id}/options`, { timing: { mode: "same" } });
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect(pf.problems).toEqual([]);
    await c.ok("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    await waitForRunner(id);
    const counted = (world.db.$client.prepare("SELECT cohort_id AS c FROM version_usage WHERE newsletter_id = ?").all(id) as { c: string }[]).map((r) => r.c);
    expect(counted.length).toBeGreaterThan(0);
    // The single version goes out (if the audience allows it) but is not counted.
    if (!HOLDOUT.countsInQuota) expect(counted).not.toContain(HOLDOUT.cohortId);
    expect(pf.quota.consume).toBe(counted.length);
    q = quotaState(world.db, orgId, clock.now);
    expect(q.used).toBe(counted.length);
    // Paid plan: no free plan notice.
    const nl = await c.ok("GET", `/api/newsletters/${id}`);
    expect(nl.status).toBe("done");

    // Payment failed longer ago than the grace period: free plan, calendar month counter, required notice.
    world.db.$client.prepare("UPDATE billing_accounts SET status = 'past_due', past_due_since = ? WHERE org_id = ?").run("2026-12-01T00:00:00.000Z", orgId);
    q = quotaState(world.db, orgId, clock.now);
    expect(q.plan).toBe(PLANS.find((p) => p.free)!.id);
    expect(q.periodKind).toBe("month");
    const nl2 = await c.ok("POST", "/api/newsletters", { name: "Après la grâce" });
    await c.ok("POST", `/api/newsletters/${nl2.id}/messages`, { text: "On annonce les modèles partagés et l'export." });
    await c.ok("POST", `/api/newsletters/${nl2.id}/messages`, { text: "Oui, inclus dans l'offre Équipe. 30 est juste." });
    const v = (await c.ok("GET", `/api/newsletters/${nl2.id}/versions`)).find((x: any) => x.version);
    expect(v.version.previewHtml).toContain(PRODUCT_BADGE.marker);
    expect(String(PRODUCT_BADGE.labels.fr)).toContain("{product}");
  });
});

describe("billing emails", () => {
  it("payment refused and back to the free plan: owners and admins warned, not members", async () => {
    world = await makeWorld();
    const owner = world.client();
    const acc = await owner.register("patronne@exemple.fr", { name: "Exemple SAS" });
    for (const [email, role] of [
      ["admin@exemple.fr", "admin"],
      ["membre@exemple.fr", "member"],
    ] as const) {
      const inv = await owner.ok("POST", "/api/team/invitations", { email, role });
      const m = world.client();
      await m.signUp(email);
      await m.ok("POST", `/api/invitations/${inv.id}/accept`);
    }
    const { billingNotice } = await import("../server/billing/notify.js");
    billingNotice(world.services, acc.organization.id, { kind: "paymentFailed", graceUntil: "2026-12-28T00:00:00.000Z" });
    billingNotice(world.services, acc.organization.id, { kind: "backToFree" });
    await tick();
    await tick();
    const kinds = (to: string) => world.emails(to).map((e: any) => e.kind);
    expect(kinds("patronne@exemple.fr")).toEqual(expect.arrayContaining(["paymentFailed", "backToFree"]));
    expect(kinds("admin@exemple.fr")).toEqual(expect.arrayContaining(["paymentFailed", "backToFree"]));
    expect(kinds("membre@exemple.fr")).not.toContain("paymentFailed");
    const failed = world.emails("patronne@exemple.fr").find((e: any) => e.kind === "paymentFailed")!;
    expect(failed.text).toContain("28 décembre 2026");
    expect(failed.text).toContain("/app/reglages/billing");
  });
});

// The graph behind the choice of versions: all axes of the graph (inferred traits and
// crossings included), discarded ones with their reason, numbers of versions and computed group sizes.
describe("versions per graph branch", () => {
  it("the editor offers the graph axes; a branch without an attribute rule becomes groups by address", async () => {
    world = await makeWorld({ ai: new DemoProvider(fixtures()) });
    const c = world.client();
    await c.register("graphe@exemple.fr", { name: "Graphe" });
    await c.ok("POST", "/api/onboarding/example");
    const nl = await c.ok("POST", "/api/newsletters", { name: "Décembre" });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "On annonce les modèles partagés et l'export." });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Oui, inclus dans l'offre Équipe. 30 est juste." });
    const view = await c.ok("GET", `/api/newsletters/${nl.id}/axes`);
    // An axis named by the AI after a lever or a field is mapped back to the graph axis that reads that field.
    const acc = await c.ok("GET", "/api/account");
    const ctx = systemContext(world.services, acc.workspace.id, acc.user.id)!;
    const { resolveAxisIds } = await import("../server/versions/axes.js");
    expect(resolveAxisIds(ctx, ["champ:plan", "t:b-zone", "inconnu"], { text: "" })).toEqual(["t:f-plan", "t:b-zone", "inconnu"]);
    const ids = view.candidates.map((x: any) => x.id);
    for (const id of ["t:f-plan", "t:b-emailType", "t:b-zone"]) expect(ids).toContain(id);
    expect(ids.some((id: string) => id.includes("+"))).toBe(true);
    expect(view.candidates.some((x: any) => x.discarded && x.discardReason)).toBe(true);
    for (const x of view.candidates) {
      const kept = x.groups.length;
      expect(x.versions === kept || x.versions === kept + 1).toBe(true);
    }
    // Branch without an attribute rule: address type.
    const emailType = view.candidates.find((x: any) => x.id === "t:b-emailType");
    await c.ok("POST", `/api/newsletters/${nl.id}/axes`, { ids: ["t:b-emailType"] });
    const after = await c.ok("GET", `/api/newsletters/${nl.id}`);
    const named = after.cohorts.filter((x: any) => !x.isFallback);
    expect(named.map((x: any) => x.name).sort()).toEqual(emailType.groups.map((g: any) => g.name).sort());
    const cost = await c.ok("GET", `/api/newsletters/${nl.id}/cost`);
    expect(cost.versions).toBeGreaterThanOrEqual(named.length);
    const v2 = await c.ok("GET", `/api/newsletters/${nl.id}/axes`);
    expect(v2.chosen.ids).toEqual(["t:b-emailType"]);
    // Group sizes come from the computation (addresses of the branch).
    const counts = await c.ok("GET", `/api/newsletters/${nl.id}/versions`);
    expect(counts.length).toBeGreaterThanOrEqual(named.length);
  });
});

describe('"Écrire à ces contacts" (Write to these contacts) from the graph', () => {
  it("the newsletter opens with this audience: one group, the others receive nothing, the axis in the banner", async () => {
    world = await makeWorld({ ai: new DemoProvider(fixtures()) });
    const c = world.client();
    await c.register("ecrire@exemple.fr", { name: "Écrire" });
    await c.ok("POST", "/api/onboarding/example");
    const graph = await c.ok("GET", "/api/graph");
    const axes = graph.axes ?? graph.summaries ?? graph.run?.axes;
    const zone = axes.find((a: any) => a.id === "t:b-emailType");
    const plan = axes.find((a: any) => a.id === "t:f-plan");
    const nl = await c.ok("POST", "/api/newsletters", { name: "Pour les adresses d'entreprise" });
    const view = await c.ok("POST", `/api/newsletters/${nl.id}/from-graph`, { axis: zone.id, value: "1", axis2: plan.id, value2: "0" });
    expect(view.chosen.ids).toEqual([zone.id, plan.id]);
    const detail = await c.ok("GET", `/api/newsletters/${nl.id}`);
    const groups = detail.cohorts.filter((x: any) => !x.isFallback);
    expect(groups).toHaveLength(1);
    expect(groups[0].name).toBe(`${zone.values.find((v: any) => v.index === 1).label} · ${plan.values.find((v: any) => v.index === 0).label}`);
    expect(detail.cohorts.find((x: any) => x.isFallback).skip).toBe(true);
    const members = await c.ok("GET", `/api/newsletters/${nl.id}/cohorts/${groups[0].id}/members`).catch(() => null);
    if (members) expect(members.total ?? members.count ?? members.items?.length).toBeGreaterThan(0);
    // Unknown value: refused.
    expect((await c.call("POST", `/api/newsletters/${nl.id}/from-graph`, { axis: "t:inconnu", value: "0" })).status).toBe(404);
  });
});

// Integrations in the graph: an integration's real data become traits at the
// next poll; disconnecting it removes them without breaking the graph.
describe("real integration data in the graph", () => {
  it("PostHog: time zone, country, city and last visit visible after sync; disconnection = removed", async () => {
    const countries = ["FR", "BE", "CH"];
    const cities = ["Paris", "Lyon", "Bruxelles"];
    const people = Array.from({ length: 90 }, (_, i) => ({
      id: `0190a1b2-c3d4-7e5f-8a9b-${String(i).padStart(12, "0")}`,
      email: `p${i}@client${i % 7}.fr`,
      country: countries[i % 3],
      city: cities[i % 3],
      tz: i % 3 === 1 ? "Europe/Brussels" : i % 3 === 2 ? "Europe/Zurich" : "Europe/Paris",
      seen: new Date(Date.UTC(2026, 11, 20 - (i % 60))).toISOString(),
    }));
    const fetchFn = (async (input: any, init: RequestInit = {}) => {
      const url = String(input);
      if (!url.includes("/query/")) return json({}, 404);
      const q = JSON.parse(String(init.body)).query.query as string;
      if (q.includes("FROM persons")) {
        const after = /id > toUUID\('([^']+)'\)/.exec(q)?.[1];
        const rows = people.filter((p) => !after || p.id > after);
        return json({
          columns: ["id", "email", "last_seen_at", "timezone", "country", "city"],
          results: rows.map((p) => [p.id, p.email, p.seen, p.tz, p.country, p.city]),
        });
      }
      return json({ columns: ["person_id", "hour", "weekend", "events"], results: [] });
    }) as typeof fetch;
    world = await makeWorld({ deps: { fetch: fetchFn, now: () => new Date("2026-12-21T10:00:00Z") } });
    const c = world.client();
    await c.register("donnees@exemple.fr", { name: "Données" });
    const csv = `email,plan\n${people.map((p, i) => `${p.email},${["Pro", "Essentiel"][i % 2]}`).join("\n")}\n`;
    await c.ok("POST", "/api/connections", { provider: "csv", label: "Clients", config: { content: csv } });
    const ph = await c.ok("POST", "/api/connections", { provider: "posthog", label: "PostHog", config: { apiKey: "phx_test", projectId: "1" } });
    await c.ok("POST", "/api/graph/rebuild");
    const ids = (await c.ok("GET", "/api/graph")).axes.map((a: any) => a.id);
    for (const id of ["t:f-country", "t:f-city", "t:b-timezone", "t:f-last_seen_at", "t:f-plan"]) expect(ids).toContain(id);
    const card = await c.ok("GET", `/api/graph/contact?email=${encodeURIComponent(people[1].email)}`);
    expect(card.sources).toEqual(expect.arrayContaining(["Clients", "PostHog"]));
    expect(card.traits.find((t: any) => t.key === "f-country").value).toBe("BE");

    await c.ok("POST", `/api/connections/${(ph.connection ?? ph).id}/disconnect`);
    await c.ok("POST", "/api/graph/rebuild");
    const after = await c.ok("GET", "/api/graph");
    expect(after.status).toBe("ok");
    const left = after.axes.map((a: any) => a.id);
    for (const id of ["t:f-country", "t:f-city", "t:b-timezone", "t:f-last_seen_at"]) expect(left).not.toContain(id);
    expect(left).toContain("t:f-plan");
    expect((await c.ok("GET", `/api/graph/contact?email=${encodeURIComponent(people[1].email)}`)).sources).toEqual(["Clients"]);
  });

  it("deleting a person also removes their traits and their corrections from the graph", async () => {
    world = await makeWorld({ ai: new DemoProvider(fixtures()) });
    const c = world.client();
    await c.register("rgpd@exemple.fr", { name: "Rgpd" });
    await c.ok("POST", "/api/onboarding/example");
    await c.ok("GET", "/api/graph");
    const acc = await c.ok("GET", "/api/account");
    const ws = acc.workspace.id;
    const email = (world.db.$client.prepare("SELECT email FROM graph_contact_traits WHERE workspace_id = ? LIMIT 1").get(ws) as any).email;
    world.db.$client
      .prepare("INSERT INTO graph_overrides (workspace_id, email, trait_key, value, by_name, at) VALUES (?, ?, 'b-gender', 'Femme', 'Rgpd', ?)")
      .run(ws, email, new Date().toISOString());
    await c.ok("POST", "/api/subscribers/erase", { email });
    const n = (t: string) => (world.db.$client.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE workspace_id = ? AND email = ?`).get(ws, email) as any).n;
    expect(n("graph_contact_traits")).toBe(0);
    expect(n("graph_overrides")).toBe(0);
  });
});
