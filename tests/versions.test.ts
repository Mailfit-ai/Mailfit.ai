import { afterEach, describe, expect, it } from "vitest";
import { HOLDOUT, STATS_VIEW, TIMING } from "../shared/config.js";
import { orderBranches } from "../server/stats/service.js";
import type { Cohort } from "../shared/types.js";
import { drawValue, inHoldout } from "../server/holdout/draw.js";
import { compare, comparePooled, type Comparison } from "../server/holdout/measure.js";
import { paidWithin, returnedWithin, returnMeasurable } from "../server/holdout/results.js";
import { bestSlot, parseHistogram, resolveTimezone } from "../server/timing/zones.js";
import { distribution, planTimes, waveOf, type TimingPerson } from "../server/timing/plan.js";
import { cohortOf, mergeCohorts, makeFallback } from "../server/cohorts/engine.js";
import { reduceCohorts } from "../server/versions/choice.js";
import { crossAxes, type AxisCandidate } from "../server/versions/axes.js";
import { DemoProvider } from "../server/ai/provider.js";
import { makeWorld, type World } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";

const NOW = new Date("2026-12-21T07:00:00.000Z");

describe("single version: draw", () => {
  it("is stable, independent of order, and close to the requested share", () => {
    const emails = Array.from({ length: 5000 }, (_, i) => `p${i}@exemple.test`);
    const a = emails.filter((e) => inHoldout("nl_1", e, 0.1));
    const b = [...emails].reverse().filter((e) => inHoldout("nl_1", e, 0.1));
    expect(new Set(a)).toEqual(new Set(b));
    expect(a.length / emails.length).toBeGreaterThan(0.085);
    expect(a.length / emails.length).toBeLessThan(0.115);
    // Another newsletter draws other people.
    const c = emails.filter((e) => inHoldout("nl_2", e, 0.1));
    expect(c.filter((e) => a.includes(e)).length).toBeLessThan(a.length * 0.3);
    expect(drawValue("nl_1", emails[0])).toBe(drawValue("nl_1", emails[0]));
  });
});

describe("single version: decision rule", () => {
  it("does not conclude without enough people or answers, and says what is missing", () => {
    const r = compare({ n: 900, conversions: 60 }, { n: 40, conversions: 1 });
    expect(r.verdict).toBe("insufficient");
    expect(r.ratio).toBeNull();
    expect(r.missing).toEqual({ holdoutPeople: HOLDOUT.minPerArm - 40 });
    expect(compare({ n: 400, conversions: 5 }, { n: 400, conversions: 2 }).missing).toEqual({ conversions: HOLDOUT.minConversions - 7 });
  });
  it("declares a clear gap and the multiplier", () => {
    const r = compare({ n: 1200, conversions: 108 }, { n: 200, conversions: 6 });
    expect(r.verdict).toBe("better");
    expect(r.gapPoints).toBe(6);
    expect(r.ratio).toBe(3);
  });
  it("gives no multiplier when the single version has too few answers", () => {
    const r = compare({ n: 3000, conversions: 150 }, { n: 300, conversions: 2 });
    expect(r.verdict).toBe("better");
    expect(r.ratio).toBeNull();
  });
  it("no clear gap, or the single version ahead", () => {
    expect(compare({ n: 1000, conversions: 50 }, { n: 200, conversions: 9 }).verdict).toBe("noDifference");
    expect(compare({ n: 1000, conversions: 20 }, { n: 300, conversions: 30 }).verdict).toBe("worse");
  });
  // Several newsletters measured together, each one a stratum (Cochran-Mantel-Haenszel). Expected values computed
  // by hand: per newsletter E = n1·m / N, V = n1·n2·m·(N - m) / (N²·(N - 1)); z = Σ(a - E) / √ΣV; rates weighted
  // by n1·n2 / N.
  describe("several newsletters together", () => {
    const send = (pn: number, pc: number, hn: number, hc: number) => ({ personalized: { n: pn, conversions: pc }, holdout: { n: hn, conversions: hc } });
    it("a clear gap once added up, while no send concludes alone", () => {
      const strata = [1, 2, 3, 4].map(() => send(500, 40, 100, 5));
      for (const s of strata) expect(compare(s.personalized, s.holdout).verdict).toBe("insufficient");
      // Per send: E = 37.5, a - E = 2.5, V = 5.791; z = 10 / √23.16 = 2.08.
      const r = comparePooled(strata);
      expect(r).toMatchObject({ verdict: "better", newsletters: 4, gapPoints: 3, ratio: 1.6, z: 2.08 });
      expect(r.personalized).toMatchObject({ n: 2000, conversions: 160 });
      expect(r.holdout).toMatchObject({ n: 400, conversions: 20 });
      expect(r.personalized.rate).toBeCloseTo(0.08, 10);
      expect(r.holdout.rate).toBeCloseTo(0.05, 10);
    });
    it("no gap", () => {
      expect(comparePooled([1, 2, 3, 4].map(() => send(500, 30, 100, 6)))).toMatchObject({ verdict: "noDifference", gapPoints: 0, ratio: null, z: 0 });
    });
    it("the single version ahead", () => {
      // Per send: m = 33, E = 27.5, a - E = -2.5, V = 4.338; z = -10 / √17.35 = -2.4. No multiplier.
      expect(comparePooled([1, 2, 3, 4].map(() => send(500, 25, 100, 8)))).toMatchObject({ verdict: "worse", gapPoints: -3, ratio: null, z: -2.4 });
    });
    it("a single send: the same verdict as that send alone", () => {
      // E = 1000·92 / 1300 = 70.77, a - E = 9.23, V = 15.19: z = 2.37 (2.37 for the send alone too).
      const r = comparePooled([send(1000, 80, 300, 12)]);
      expect(r).toMatchObject({ verdict: "better", newsletters: 1, gapPoints: 4, ratio: 2, z: 2.37 });
      expect(compare({ n: 1000, conversions: 80 }, { n: 300, conversions: 12 }).verdict).toBe("better");
    });
    it("sends going opposite ways cancel out", () => {
      // 10 % against 5 %, then 5 % against 10 %: a - E = +4.17 then -4.17.
      expect(comparePooled([send(500, 50, 100, 5), send(500, 25, 100, 10)])).toMatchObject({ verdict: "noDifference", gapPoints: 0, z: 0 });
    });
    it("a send with another base rate does not bias the result", () => {
      // 10 % on both sides, then 30 % on both sides: no gap. Simply added up, 12 % against 28 % would read as a loss.
      const strata = [send(900, 90, 100, 10), send(100, 30, 900, 270)];
      expect(compare({ n: 1000, conversions: 120 }, { n: 1000, conversions: 280 }).verdict).toBe("worse");
      expect(comparePooled(strata)).toMatchObject({ verdict: "noDifference", gapPoints: 0, z: 0 });
    });
    it("too few responses: says what is missing", () => {
      const r = comparePooled([1, 2, 3].map(() => send(200, 3, 60, 1)));
      expect(r).toMatchObject({ verdict: "insufficient", gapPoints: null, ratio: null, missing: { conversions: 8 } });
    });
    it("a send without readers on one side does not count", () => {
      expect(comparePooled([send(500, 40, 0, 0)])).toMatchObject({ verdict: "insufficient", newsletters: 0 });
    });
  });
  it("payment and return measured within the window", () => {
    const sent = Date.parse("2026-12-01T09:00:00Z");
    expect(paidWithin({ payments: "2026-12-03T10:00:00Z" }, sent, 7)).toBe(true);
    expect(paidWithin({ payments: "2026-12-09T10:00:00Z" }, sent, 7)).toBe(false);
    expect(paidWithin({ payments: "2026-11-30T10:00:00Z" }, sent, 7)).toBe(false);
    // Return: active after the send without having been active in the days before.
    expect(returnedWithin({ active_days: "2026-11-10,2026-12-02" }, sent, 7)).toBe(true);
    expect(returnedWithin({ active_days: "2026-11-28,2026-12-02" }, sent, 7)).toBe(false);
  });
});

describe("each person's time: time zone and slot", () => {
  it("time zone: field, then city, then country, then the workspace; never guessed", () => {
    expect(resolveTimezone({ timezone: "America/Toronto", country: "FR" }, "Europe/Paris")).toEqual({ tz: "America/Toronto", source: "timezone" });
    expect(resolveTimezone({ city: "Montréal", country: "CA" }, "Europe/Paris")).toEqual({ tz: "America/Toronto", source: "city" });
    expect(resolveTimezone({ country: "GB" }, "Europe/Paris")).toEqual({ tz: "Europe/London", source: "country" });
    expect(resolveTimezone({ country: "CA" }, "Europe/Paris").source).toBe("countryMulti");
    expect(resolveTimezone({ timezone: "Pas/Un_Fuseau" }, "Europe/Paris")).toEqual({ tz: "Europe/Paris", source: "workspace" });
    expect(resolveTimezone({}, "Europe/Paris")).toEqual({ tz: "Europe/Paris", source: "workspace" });
  });
  it("slot: most frequent local hour, the weekend for those who only come on weekends", () => {
    // 13:00 UTC on a weekday = 8:00 in Toronto (winter time).
    const week = parseHistogram("1:13:5,2:13:4,3:13:5,4:13:3,5:14:1");
    expect(bestSlot(week, "America/Toronto", NOW)).toEqual({ hour: 8, days: [1, 2, 3, 4, 5], events: 18 });
    const weekend = parseHistogram("6:9:6,7:9:5,1:18:1");
    expect(bestSlot(weekend, "Europe/Paris", NOW)?.days).toEqual([6, 7]);
    expect(bestSlot(parseHistogram("1:9:2"), "Europe/Paris", NOW)).toBeNull();
  });
});

describe("each person's time: plan and waves", () => {
  const person = (email: string, tz: string, bestHour: number | null = null, cohortId = "a"): TimingPerson => ({
    email,
    cohortId,
    tz,
    tzSource: "city",
    bestHour,
    bestDays: null,
  });
  const base = { localTime: "09:00", localDay: "2026-12-22", bestStart: null, bestWindowDays: 2 };

  it("9:00 for each person", () => {
    const dues = planTimes(
      [person("p@x", "Europe/Paris"), person("l@x", "Europe/London"), person("m@x", "America/Toronto")],
      { mode: "local", ...base },
      NOW,
      "Europe/Paris",
    );
    expect(dues.get("p@x")!.dueAt.toISOString()).toBe("2026-12-22T08:00:00.000Z");
    expect(dues.get("l@x")!.dueAt.toISOString()).toBe("2026-12-22T09:00:00.000Z");
    expect(dues.get("m@x")!.dueAt.toISOString()).toBe("2026-12-22T14:00:00.000Z");
    for (const d of dues.values()) expect(d.local).toBe("09:00");
    const dist = distribution(dues.values());
    expect(dist.total).toBe(3);
    expect(dist.waves).toHaveLength(3);
    expect(dist.first).toBe("2026-12-22T08:00:00.000Z");
    expect(dist.last).toBe("2026-12-22T14:00:00.000Z");
  });
  it("an hour already passed for the person goes out the next day", () => {
    // 7:00 UTC: 9:00 has already passed in Tokyo (0:00 UTC), not yet in Paris (8:00 UTC).
    const dues = planTimes(
      [person("t@x", "Asia/Tokyo"), person("p@x", "Europe/Paris")],
      { mode: "local", ...base, localDay: "2026-12-21" },
      NOW,
      "Europe/Paris",
    );
    expect(dues.get("t@x")!.dueAt.toISOString()).toBe("2026-12-22T00:00:00.000Z");
    expect(dues.get("p@x")!.dueAt.toISOString()).toBe("2026-12-21T08:00:00.000Z");
  });
  it("best time: their slot, otherwise their group's, otherwise the chosen hour", () => {
    const people = [
      person("u@x", "Europe/Paris", 20),
      ...Array.from({ length: TIMING.minGroupMembers }, (_, i) => person(`g${i}@x`, "Europe/Paris", 13, "b")),
      person("n@x", "Europe/Paris", null, "b"),
      person("f@x", "Europe/Paris", null, "c"),
    ];
    const dues = planTimes(people, { mode: "best", ...base }, NOW, "Europe/Paris");
    expect(dues.get("u@x")).toMatchObject({ kind: "usage", local: "20:00" });
    expect(dues.get("n@x")).toMatchObject({ kind: "group", local: "13:00" });
    expect(dues.get("f@x")).toMatchObject({ kind: "fallback", local: "09:00" });
    for (const d of dues.values()) expect(d.dueAt.getTime()).toBeGreaterThan(NOW.getTime());
  });
  it("waves in fifteen-minute steps", () => {
    expect(waveOf(new Date("2026-12-22T08:07:30Z"))).toBe("2026-12-22T08:00:00.000Z");
    expect(waveOf(new Date("2026-12-22T08:15:00Z"))).toBe("2026-12-22T08:15:00.000Z");
  });
});

describe("groups: refusal, merge, number of versions", () => {
  const c = (id: string, value: string, extra: Partial<Cohort> = {}): Cohort => ({
    id,
    name: id,
    rule: { groups: [[{ attr: "plan", op: "eq", values: [value] }]] },
    angle: "",
    isFallback: false,
    skip: false,
    ...extra,
  });
  const now = new Date();

  it('a refused group sends its readers to the closest one, to "tous les autres" (everyone else) or nowhere', () => {
    const fb = makeFallback();
    const closest = [c("a", "A", { refused: { to: "closest", target: "b" } }), c("b", "B"), fb];
    expect(cohortOf(closest, { plan: "A" }, now)).toBe("b");
    const toFallback = [c("a", "A", { refused: { to: "fallback" } }), c("b", "B"), fb];
    expect(cohortOf(toFallback, { plan: "A" }, now)).toBe(fb.id);
    const none = [c("a", "A", { refused: { to: "none" }, skip: true }), c("b", "B"), fb];
    expect(cohortOf(none, { plan: "A" }, now)).toBe("a");
    // A refusal loop ends in "tous les autres" (everyone else).
    const loop = [c("a", "A", { refused: { to: "closest", target: "b" } }), c("b", "B", { refused: { to: "closest", target: "a" } }), fb];
    expect(cohortOf(loop, { plan: "A" }, now)).toBe(fb.id);
  });
  it("the merge keeps one group, combines the rules and redirects the refusals", () => {
    const merged = mergeCohorts([c("a", "A"), c("b", "B"), c("x", "X", { refused: { to: "closest", target: "b" } }), makeFallback()], "a", "b");
    expect(merged.map((x) => x.id)).not.toContain("b");
    expect(merged.find((x) => x.id === "a")!.rule.groups).toHaveLength(2);
    expect(merged.find((x) => x.id === "x")!.refused).toEqual({ to: "closest", target: "a" });
  });
  it("reducing the number of versions merges the smallest groups, never the accepted ones", () => {
    const cohorts = [c("a", "A", { status: "accepted" }), c("b", "B"), c("d", "D"), c("e", "E"), makeFallback()];
    const counts = new Map([
      ["a", 10],
      ["b", 400],
      ["d", 50],
      ["e", 30],
      ["tous-les-autres", 500],
    ]);
    const out = reduceCohorts(cohorts, counts, 3);
    const active = out.filter((x) => !x.skip && !x.refused);
    expect(active).toHaveLength(3);
    expect(active.map((x) => x.id)).toContain("a");
    expect(reduceCohorts(cohorts, counts, 3)).toEqual(out);
  });
  it("statistics per branch: a branch measured on too few newsletters comes after the others", () => {
    const b = (name: string, newsletters: number, gapPoints: number | null) => ({ name, newsletters, clicks: { verdict: "better", gapPoints } as Comparison });
    const few = STATS_VIEW.branchMinNewsletters - 1;
    const enough = STATS_VIEW.branchMinNewsletters;
    const out = orderBranches([
      b("seule-forte", few, 6.6),
      b("confirmee-faible", enough, 1.2),
      b("seule-faible", few, 3.7),
      b("confirmee-forte", enough + 1, 5.4),
      b("sans-ecart", enough, null),
    ]);
    expect(out.map((x) => x.name)).toEqual(["confirmee-forte", "confirmee-faible", "sans-ecart", "seule-forte", "seule-faible"]);
  });
  it("crossing two axes: each pair of groups", () => {
    const axis = (id: string, attr: string, values: string[]): AxisCandidate => ({
      id,
      leverId: null,
      name: id,
      kind: "other",
      reason: "",
      versions: values.length,
      coverage: 1,
      rank: 1,
      discarded: false,
      discardReason: null,
      groups: values.map((v) => ({ name: v, rule: { groups: [[{ attr, op: "eq", values: [v] }]] }, ruleText: "", count: 100 })),
    });
    const crossed = crossAxes(axis("offre", "plan", ["Pro", "Équipe"]), axis("langue", "language", ["fr", "en"]));
    expect(crossed).toHaveLength(4);
    expect(crossed[0].rule.groups[0]).toHaveLength(2);
  });
});

describe("with the example data (API)", () => {
  let world: World;
  afterEach(async () => world?.close());

  it("past newsletters: results, cumulative gain, journey, contact card, axes and cost", async () => {
    world = await makeWorld({ ai: new DemoProvider(fixtures()) });
    const c = world.client();
    await c.register("owner@example.com", { name: "Exemple SAS" });
    await c.ok("POST", "/api/onboarding/example");
    // Only once.
    await c.ok("POST", "/api/onboarding/example");
    const sent = await c.ok("GET", "/api/stats");
    expect(sent).toHaveLength(3);
    // The statistics page only shows measured figures.
    const ov = await c.ok("GET", "/api/stats/overview");
    expect(ov.items.map((i: any) => i.id).sort()).toEqual(sent.map((s: any) => s.id).sort());
    for (const it of ov.items) {
      const listed = sent.find((s: any) => s.id === it.id);
      expect(it.versions.reduce((a: number, v: any) => a + (v.clicks ?? 0), 0)).toBe(listed.totals.clicks ?? 0);
      expect(it.branch.length).toBeGreaterThan(0);
    }
    for (const b of ov.branches) {
      expect(b.clicks).not.toBeNull();
      if (b.clicks.verdict === "insufficient") expect(b.clicks.gapPoints).toBeNull();
    }

    const summary = await c.ok("GET", "/api/holdout/summary");
    expect(summary.measured).toBe(3);
    // The three newsletters decided together, the inconclusive one included.
    expect(summary.primary).toMatchObject({ outcome: "conversion", comparison: { verdict: "better", newsletters: 3 } });
    expect(summary.primary.comparison.ratio).toBeGreaterThan(2);
    expect(summary.clicks).toMatchObject({ outcome: "clicks", comparison: { verdict: "better", newsletters: 3 } });

    const webinar = sent.find((s: any) => s.name === "Webinaire francophone");
    const w = await c.ok("GET", `/api/newsletters/${webinar.id}/holdout`);
    expect(w.final).toBe(true);
    expect(w.primary.comparison.verdict).toBe("insufficient");
    expect(w.primary.comparison.missing.holdoutPeople).toBeGreaterThan(0);

    const offer = sent.find((s: any) => s.name === "Novembre : l'offre Équipe");
    const o = await c.ok("GET", `/api/newsletters/${offer.id}/holdout`);
    expect(o.primary.comparison.verdict).toBe("better");
    expect(o.primary.comparison.ratio).toBeGreaterThanOrEqual(2.5);
    expect(o.perVersion.map((v: any) => v.cohortId)).toEqual(expect.arrayContaining(["essentiel", "pro", "equipe", "version-unique"]));
    // The insight is proposed to the account memory (the client validates).
    const memory = await c.ok("GET", "/api/memory");
    expect(JSON.stringify(memory)).toContain("Novembre : l'offre Équipe");

    const progress = await c.ok("GET", `/api/newsletters/${offer.id}/progress`);
    expect(progress.versions.find((v: any) => v.cohortId === "version-unique").totals.sent).toBeGreaterThan(150);
    expect(progress.given.opened).toBe(true);

    const [someone] = await c.ok("GET", `/api/newsletters/${offer.id}/recipients?q=a`);
    const t = await c.ok("GET", `/api/newsletters/${offer.id}/recipients/timeline?email=${encodeURIComponent(someone.email)}`);
    expect(t.reason.cohortName).toBeTruthy();
    expect(t.steps[0].kind).toBe("planned");

    const detail = await c.ok("GET", `/api/contacts/detail?email=${encodeURIComponent(someone.email)}`);
    expect(detail.emails.length).toBeGreaterThan(0);
    expect(detail.timing).not.toBeNull();

    // New newsletter: proposed axes (levers), cost of the versions.
    const nl = await c.ok("POST", "/api/newsletters", { name: "Janvier" });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "On annonce les modèles partagés et l'export." });
    const axes = await c.ok("GET", `/api/newsletters/${nl.id}/axes`);
    expect(axes.candidates.length).toBeGreaterThan(2);
    const offre = axes.candidates.find((a: any) => a.groups.some((g: any) => /Pro/.test(g.name)));
    expect(offre).toBeTruthy();
    const chosen = await c.ok("POST", `/api/newsletters/${nl.id}/axes`, { ids: [offre.id] });
    expect(chosen.chosen.ids).toEqual([offre.id]);
    const cost = await c.ok("GET", `/api/newsletters/${nl.id}/cost`);
    expect(cost.versions).toBeGreaterThan(1);
    expect(cost.holdoutCounted).toBe(HOLDOUT.countsInQuota);
  });
});

describe("send in waves (direct send, simulated Resend)", () => {
  let world: World;
  afterEach(async () => world?.close());
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("9:00 for each person: each wave goes out at its time, the single version goes with them, the send ends with the last one", async () => {
    const sent: any[] = [];
    const fetchFn = (async (input: any, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if (url.pathname === "/domains") return json({ data: [{ name: "example.com", status: "verified" }] });
      if (url.pathname === "/contacts") return json({ data: [], has_more: false });
      if (url.pathname === "/emails" && init.method === "POST") {
        sent.push(JSON.parse(String(init.body)));
        return json({ id: `re_${sent.length}` });
      }
      return json({}, 404);
    }) as typeof fetch;
    let now = new Date("2026-12-21T08:30:00Z");
    world = await makeWorld({ ai: new DemoProvider(fixtures()), deps: { fetch: fetchFn, now: () => now } });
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

    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect(pf.problems).toEqual([]);
    expect(pf.timing.mode).toBe("local");
    expect(pf.holdout.count).toBeGreaterThan(0);
    // Badges, cards and send plan give the same headcounts per group.
    const vs = await c.ok("GET", `/api/newsletters/${id}/versions`);
    const detail = await c.ok("GET", `/api/newsletters/${id}`);
    for (const r of pf.recap) {
      expect(vs.find((v: any) => v.cohort.id === r.cohortId)?.cohort.count, r.name).toBe(r.count);
      const card = detail.cohorts.find((x: any) => x.id === r.cohortId);
      if (card) expect(card.count, r.name).toBe(r.count);
    }
    expect(vs.some((v: any) => (v.cohort.drawn ?? 0) > 0)).toBe(true);
    const lines = pf.timing.distribution.lines;
    // Paris has already passed: tomorrow at 9:00; London and Montreal today.
    expect(lines.every((l: any) => l.local === "09:00")).toBe(true);
    expect(pf.timing.distribution.first).toBe("2026-12-21T09:00:00.000Z");
    expect(pf.timing.distribution.last).toBe("2026-12-22T08:00:00.000Z");

    await c.ok("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    const { waitForRunner, runDueWaves } = await import("../server/sending/service.js");
    await waitForRunner(id);
    expect(sent.length).toBe(0);
    expect((await c.ok("GET", `/api/newsletters/${id}`)).status).toBe("sending");

    now = new Date("2026-12-21T09:01:00Z");
    await runDueWaves(world.services);
    await waitForRunner(id);
    const london = sent.length;
    expect(london).toBeGreaterThan(0);
    expect(london).toBeLessThan(pf.recipientCount);
    expect((await c.ok("GET", `/api/newsletters/${id}`)).status).toBe("sending");
    const progress = await c.ok("GET", `/api/newsletters/${id}/progress`);
    expect(progress.nextWave).toBe("2026-12-21T14:00:00.000Z");

    now = new Date("2026-12-22T08:01:00Z");
    await runDueWaves(world.services);
    await waitForRunner(id);
    expect(sent.length).toBe(pf.recipientCount);
    expect((await c.ok("GET", `/api/newsletters/${id}`)).status).toBe("done");
    // The single version went out, with its own subject.
    expect(sent.filter((m) => m.subject === "Les nouveautés de décembre").length).toBe(pf.holdout.count);
    // Quota: the single version does not count.
    expect((await c.ok("GET", "/api/account")).quota.used).toBe(pf.quota.consume);
    expect(pf.quota.consume).toBe(4);
  });

  it('campaigns: "meilleur moment" (best time) unavailable, with the reason', async () => {
    world = await makeWorld({ ai: new DemoProvider(fixtures()) });
    const c = world.client();
    await c.register("owner@example.com", { name: "Exemple SAS" });
    await c.ok("POST", "/api/onboarding/example");
    await c.ok("POST", "/api/brand/proposal/accept");
    const nl = await c.ok("POST", "/api/newsletters", { name: "Décembre" });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "On annonce les modèles partagés et l'export." });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Oui, inclus dans l'offre Équipe. 30 est juste." });
    await c.ok("PATCH", `/api/newsletters/${nl.id}/options`, { timing: { mode: "best" } });
    const pf = await c.ok("GET", `/api/newsletters/${nl.id}/preflight`);
    expect(pf.timing.support.best.ok).toBe(false);
    expect(pf.timing.support.best.reason).toBeTruthy();
    expect(pf.timing.support.local.ok).toBe(true);
    expect(pf.problems).toContain("timingUnavailable");
  });
});

// With only the last visit (PostHog), the return only shows once the
// measurement window is closed.
describe("return to the product, open window", () => {
  it("last visit only: nothing before the end of the window; activity days: right away", () => {
    expect(returnMeasurable({ hasActivity: true, activeDays: false, final: false })).toBe(false);
    expect(returnMeasurable({ hasActivity: true, activeDays: false, final: true })).toBe(true);
    expect(returnMeasurable({ hasActivity: true, activeDays: true, final: false })).toBe(true);
    expect(returnMeasurable({ hasActivity: false, activeDays: false, final: true })).toBe(false);
  });
});
