import { afterEach, describe, expect, it, vi } from "vitest";
import { makeWorld, type World } from "./helpers/world.js";
import { DemoProvider, type AiProvider, type AiRequest, type ChatRequest } from "../server/ai/provider.js";
import realFixtures from "../server/ai/demo/fixtures.json";
import englishFixtures from "../server/ai/demo/fixtures.en.json";
import { systemContext } from "../server/accounts/service.js";
import { ensureGraph } from "../server/graph/service.js";
import { loadAudience, sendableAudience } from "../server/audience/service.js";
import { COHORTS, EXAMPLE, GRAPH, HIDDEN_ATTRIBUTES } from "../shared/config.js";
import { GRAPH_TEXT } from "../shared/messages.js";
import { evalRule, type Profile } from "../server/cohorts/engine.js";
import { invalidateAudience } from "../server/audience/service.js";
import { bucketLabels, computeTrait, quantileBounds, UNKNOWN, type TraitDef, type TraitSpec } from "../server/graph/traits.js";
import { axisSummary, findCrossings } from "../server/graph/graph.js";
import { runDueGraphs } from "../server/graph/service.js";
import { allowedNumbers, numbersIn } from "../server/graph/ai.js";
import { generateExamplePeople } from "../server/data/example.js";
import { ATTRIBUTE_LABELS, EXAMPLE_ATTRIBUTE_LABELS, attrLabel } from "../shared/attributes.js";
import { systemTraits } from "../server/graph/traits.js";

// Contact graph (CONCEPTION.md, section "Le graphe des contacts").

const fx = realFixtures as any;
const GRAPH_TASKS = ["graph-traits", "graph-trait-from-text", "graph-insights", "graph-branches", "graph-gender"];
const fixtures = (extra: Record<string, any> = {}) => ({ ...Object.fromEntries(GRAPH_TASKS.map((t) => [t, fx[t]])), "data-map": fx["data-map"], ...extra });

class SpyProvider implements AiProvider {
  mode = "demo" as const;
  requests: AiRequest<unknown>[] = [];
  inner: DemoProvider;
  fail = new Set<string>();
  constructor(f: any) {
    this.inner = new DemoProvider(f);
  }
  generate<T>(req: AiRequest<T>) {
    this.requests.push(req as AiRequest<unknown>);
    if (this.fail.has(req.task)) return Promise.reject(new Error("IA indisponible"));
    return this.inner.generate(req);
  }
  chat(req: ChatRequest) {
    return this.inner.chat(req);
  }
  count(task: string) {
    return this.requests.filter((r) => r.task === task).length;
  }
}

let world: World;
afterEach(async () => world?.close());

async function ready(spy: AiProvider = new SpyProvider(fixtures()), email = "owner@societe-exemple.fr", name = "Société Exemple", now?: Date) {
  world = await makeWorld({ ai: spy, ...(now && { deps: { now: () => now } }) });
  const c = world.client();
  await c.register(email, { name });
  await c.ok("POST", "/api/onboarding/example");
  // The AI speaks first: the automatic reading (traits, then insights) finishes before the test.
  await vi.waitFor(async () => expect((await c.ok("GET", "/api/graph/insights")).status).not.toBe("running"), { timeout: 10_000 });
  return c;
}

const def = (spec: TraitSpec, extra: Partial<TraitDef> = {}): TraitDef => ({
  id: "t1",
  key: "k",
  origin: "ai",
  name: "Essai",
  description: "",
  kind: "other",
  spec,
  confidence: "high",
  enabled: true,
  edited: false,
  clientText: null,
  position: 0,
  ...extra,
});
const profiles = (rows: Record<string, any>[]): Profile[] => rows.map((attrs, i) => ({ email: `p${i}@exemple.fr`, attrs }));
const env = { now: new Date("2026-12-21T00:00:00Z") };
const label = (col: ReturnType<typeof computeTrait>, i: number) => (col.codes[i] === UNKNOWN ? col.unknownLabel : col.labels[col.codes[i]]);
const axis = (g: any, key: string) => g.axes.find((a: any) => a.key === key);

describe("traits", () => {
  it("number buckets: rounded quantile bounds, empty bucket removed, exact rule for each bucket", () => {
    // Discrete values (prices): a 50 to 55 bucket would be empty.
    const values = [...Array(40).fill(0), ...Array(30).fill(49), ...Array(60).fill(97), ...Array(20).fill(290)];
    const bounds = quantileBounds(values);
    for (let i = 1; i < bounds.length; i++) expect(values.some((v) => v >= bounds[i - 1] && v < bounds[i])).toBe(true);
    const ps = profiles(values.map((v) => ({ paid: v })));
    const col = computeTrait(def({ method: "numberBuckets", field: "paid", bounds, labels: bucketLabels(bounds, "number") }), ps, env);
    // Each contact is in the bucket whose cohort engine rule recognizes it.
    ps.forEach((p, i) => expect(evalRule(col.rules[col.codes[i]]!, p.attrs, env.now)).toBe(true));
    expect(new Set(col.codes).size).toBe(bounds.length + 1);
  });

  it("dates: age and recency in buckets; text, rules, several groups at once, manual corrections", () => {
    const day = 86_400_000;
    const at = (d: number) => new Date(env.now.getTime() - d * day).toISOString().slice(0, 10);
    const ps = profiles([
      { since: at(10), plan: "Pro", ex: true, api: false },
      { since: at(400), plan: "Essentiel", ex: true, api: true },
      { plan: "Pro" },
      { since: at(100), plan: "Rare" },
    ]);
    const dates = computeTrait(def({ method: "dateBuckets", field: "since", days: [30, 365], labels: ["Nouveau", "Installé", "Ancien"] }), ps, env);
    expect([0, 1, 2, 3].map((i) => label(dates, i))).toEqual(["Nouveau", "Ancien", GRAPH_TEXT.unknown, "Installé"]);
    const multi = computeTrait(
      def({
        method: "rules",
        multi: true,
        otherLabel: "Aucune",
        rules: [
          { label: "Export", groups: [[{ attr: "ex", op: "eq", values: ["true"] }]] },
          { label: "API", groups: [[{ attr: "api", op: "eq", values: ["true"] }]] },
        ],
      }),
      ps,
      env,
    );
    expect(label(multi, 0)).toBe("Export");
    expect(label(multi, 1)).toMatch(/Export/);
    expect(label(multi, 1)).toMatch(/API/);
    expect(label(multi, 2)).toBe("Aucune");
    const overrides = new Map([["p0@exemple.fr", new Map([["k", "Ancien"]])]]);
    const fixed = computeTrait(def({ method: "dateBuckets", field: "since", days: [30, 365], labels: ["Nouveau", "Installé", "Ancien"] }), ps, {
      ...env,
      overrides,
    });
    expect(label(fixed, 0)).toBe("Ancien");
  });

  it("computed at sync, stored; origin, quality, sparse and unbalanced axes flagged", async () => {
    const c = await ready();
    const g = await c.ok("GET", "/api/graph");
    expect(g.status).toBe("ok");
    expect(g.runs.at(-1).trigger).toBe("first");
    expect(g.contacts).toBeGreaterThan(2000);
    // Each axis: headcounts + not filled in = contacts in the graph.
    for (const a of g.axes) expect(a.values.reduce((n: number, v: any) => n + v.count, 0) + a.unknown).toBe(g.contacts);
    expect(
      axis(g, "f-plan")
        .values.map((v: any) => v.label)
        .sort(),
    ).toEqual(["Essentiel", "Pro", "Équipe"].sort());
    // NPS: 5 % filled in (sparse); beta testers: unbalanced.
    expect(axis(g, "f-nps_score")?.quality.flags ?? ["sparse"]).toContain("sparse");
    expect(axis(g, "f-beta_tester").quality.flags).toContain("unbalanced");
    expect(axis(g, "b-emailType").values.length).toBe(2);
    // Gender: disabled by default.
    expect(axis(g, "b-gender")).toBeUndefined();
    expect(g.gender).toMatchObject({ enabled: false, available: true });
    // Levers are axes: a lever shares its fields with the axis that carries it.
    const card = await c.ok("GET", `/api/graph/contact?i=0`);
    const plan = card.traits.find((t: any) => t.key === "f-plan");
    expect(plan.fields[0]).toMatchObject({ name: "plan" });
    expect(plan.provenance).toMatch(/plan/i);
    // Stored: one row per contact in the snapshot.
    const ws = world.db.$client.prepare("SELECT COUNT(*) AS n FROM graph_contact_traits").get() as { n: number };
    expect(ws.n).toBe(g.contacts);
  });

  it("the AI proposes rules on the field inventory only; the code runs them; the client turns off, renames, adds", async () => {
    const spy = new SpyProvider(fixtures());
    const c = await ready(spy);
    const s = await c.ok("POST", "/api/graph/traits/propose");
    expect(s.status).toBe("ok");
    const sent = spy.requests.find((r) => r.task === "graph-traits")!.user;
    expect(sent).not.toMatch(/@/);
    expect(sent).not.toMatch(/Dupont|Martin|Bernard/);
    const g = await c.ok("GET", "/api/graph");
    const cycle = axis(g, "ia-cycle-de-vie");
    expect(cycle.values.map((v: any) => v.label)).toEqual(expect.arrayContaining(["Actif", "Résilié", "En essai"]));
    // The mechanical trait of the field taken over by the AI disappears: no two axes for the same thing.
    const replaced = g.traits.find((t: any) => t.key === "f-total_paid");
    expect(replaced.supersededBy).toBeTruthy();
    expect(axis(g, "f-total_paid")).toBeUndefined();
    // A second request with no data change does not call the AI again.
    await c.ok("POST", "/api/graph/traits/propose");
    expect(spy.count("graph-traits")).toBe(1);
    // Turn off, rename; the correction survives a new proposal.
    const t = g.traits.find((x: any) => x.key === "ia-cycle-de-vie");
    await c.ok("PATCH", `/api/graph/traits/${t.id}`, { name: "Étape client", enabled: false });
    await c.ok("POST", "/api/graph/traits/propose", { force: true });
    const g2 = await c.ok("GET", "/api/graph");
    expect(g2.traits.find((x: any) => x.key === "ia-cycle-de-vie")).toMatchObject({ name: "Étape client", enabled: false, edited: true });
    expect(axis(g2, "ia-cycle-de-vie")).toBeUndefined();
    // Free text: rule by the AI, headcounts by the code.
    const added = await c.ok("POST", "/api/graph/traits", { text: "les gros clients, plus de 1 000 € payés" });
    const g3 = await c.ok("GET", "/api/graph");
    const mine = g3.axes.find((a: any) => a.traitId === added.id);
    expect(mine.origin).toBe("client");
    expect(mine.values.find((v: any) => v.label === "Gros clients").count).toBeGreaterThan(0);
    // An AI trait can be turned off; only a client trait can be deleted.
    expect((await c.call("DELETE", `/api/graph/traits/${t.id}`)).status).toBe(409);
    await c.ok("DELETE", `/api/graph/traits/${added.id}`);
  });
});

describe("crossings", () => {
  const col = (key: string, field: string, labels: string[], codes: number[]) =>
    computeTrait(def({ method: "value", field }, { key, name: key }), profiles(codes.map((c) => ({ [field]: labels[c] }))), env);

  it("a strong link is found and stated in one sentence; below the thresholds or on the same field, it is not", () => {
    const n = 1000;
    // 300 "Pro", 80 % of them in France; 700 "Essentiel", 40 % of them in France.
    const plan = Array.from({ length: n }, (_, i) => (i < 300 ? 0 : 1));
    const country = Array.from({ length: n }, (_, i) => (i < 300 ? (i < 240 ? 0 : 1) : i < 300 + 280 ? 0 : 1));
    const a = col("plan", "plan", ["Pro", "Essentiel"], plan);
    const b = col("pays", "pays", ["FR", "BE"], country);
    const found = findCrossings([a, b], [axisSummary(a), axisSummary(b)]);
    const pro = found.find((x) => x.labelA === "Pro" && x.labelB === "FR")!;
    expect(pro).toBeTruthy();
    expect(pro.text).toBe("80 % des contacts « Pro » (plan) ont « FR » pour pays, contre 52 % de l'ensemble.");
    // Same gap on headcounts that are too small: nothing.
    const small = Array.from({ length: 60 }, (_, i) => (i < 20 ? 0 : 1));
    const smallC = Array.from({ length: 60 }, (_, i) => (i < 16 ? 0 : i < 20 ? 1 : i < 30 ? 0 : 1));
    const sa = col("plan", "plan", ["Pro", "Essentiel"], small);
    const sb = col("pays", "pays", ["FR", "BE"], smallC);
    expect(findCrossings([sa, sb], [axisSummary(sa), axisSummary(sb)])).toEqual([]);
    expect(GRAPH.crossings.minBoth).toBeGreaterThan(16);
    // Two axes on the same field are not crossed.
    const twin = col("plan2", "plan", ["Pro", "Essentiel"], plan);
    expect(findCrossings([a, twin], [axisSummary(a), axisSummary(twin)])).toEqual([]);
  });

  it("on the example data: the intended correlations show up", async () => {
    const c = await ready();
    const g = await c.ok("GET", "/api/graph");
    const texts = g.crossings.map((x: any) => x.text).join("\n");
    expect(texts).toMatch(/« Équipe »|« Pro »/);
    for (const x of g.crossings) {
      expect(x.countBoth).toBeGreaterThanOrEqual(GRAPH.crossings.minBoth);
      expect(x.shareInA - x.shareAll).toBeGreaterThanOrEqual(GRAPH.crossings.minDelta);
    }
  });
});

describe("snapshots", () => {
  it("one dated snapshot per data change, movements counted; otherwise every week", async () => {
    const c = await ready();
    const g1 = await c.ok("GET", "/api/graph");
    const before = g1.runs.length;
    // No change: no new snapshot.
    await c.ok("GET", "/api/graph");
    expect((await c.ok("GET", "/api/graph")).runs.length).toBe(before);
    // 40 trial accounts move to the paid plan at the source.
    const db = world.db.$client;
    const rows = db.prepare("SELECT rowid, email FROM source_records WHERE json_extract(attrs, '$.subscription_status') = 'trialing' LIMIT 40").all() as {
      rowid: number;
      email: string;
    }[];
    expect(rows.length).toBe(40);
    // Only those in the graph count (unsubscribed people are not in it).
    const inGraph = rows.filter((r) => db.prepare("SELECT 1 FROM graph_contact_traits WHERE email = ?").get(r.email)).length;
    expect(inGraph).toBeGreaterThan(30);
    for (const r of rows) db.prepare("UPDATE source_records SET attrs = json_set(attrs, '$.subscription_status', 'active') WHERE rowid = ?").run(r.rowid);
    db.prepare("UPDATE connections SET last_sync_at = ?").run(new Date().toISOString());
    invalidateAudience(g1.sources.length ? (db.prepare("SELECT id FROM workspaces").get() as { id: string }).id : "");
    const g2 = await c.ok("GET", "/api/graph");
    expect(g2.runs.length).toBe(before + 1);
    expect(g2.movements).toContainEqual(
      expect.objectContaining({ from: "En essai", to: "Actif", count: inGraph, text: expect.stringContaining(`${inGraph} personnes`) }),
    );
    // One week later, with no change at all: weekly snapshot by the scheduler.
    const later = new Date(Date.now() + (GRAPH.refreshDays + 1) * 86_400_000);
    world.services.deps.now = () => later;
    db.prepare("UPDATE graph_runs SET at = ?").run(new Date(Date.now() - (GRAPH.refreshDays + 1) * 86_400_000).toISOString());
    expect(runDueGraphs(world.services)).toBe(1);
    const g3 = await c.ok("GET", "/api/graph");
    expect(g3.run.trigger).toBe("weekly");
    expect(g3.movements).toEqual([]);
    expect(Date.parse(g3.nextRunAt) - Date.parse(g3.run.at)).toBe(GRAPH.refreshDays * 86_400_000);
    // Manual rerun.
    expect((await c.ok("POST", "/api/graph/rebuild")).run.trigger).toBe("manual");
  });
});

describe("which branch to split on", () => {
  it("ranking by the AI on aggregates; groups and headcounts by the code; axes set aside with their reason", async () => {
    const spy = new SpyProvider(fixtures());
    const c = await ready(spy);
    await c.ok("POST", "/api/graph/traits/propose");
    const r = await c.ok("POST", "/api/graph/branches", { brief: "Nous lançons l'export CSV en un clic et l'accès API pour toutes les offres payantes." });
    expect(r.aiError).toBeNull();
    expect(r.mode).toBe("ai");
    const sent = spy.requests.find((x) => x.task === "graph-branches")!.user;
    expect(sent).not.toMatch(/@/);
    expect(r.recommended[0].axes).toEqual(["t:ia-cycle-de-vie"]);
    for (const o of r.recommended) {
      expect(o.reason.length).toBeGreaterThan(20);
      expect(o.groups.length).toBeGreaterThanOrEqual(2);
      for (const g of o.groups) expect(g.count).toBeGreaterThanOrEqual(COHORTS.minSize);
      expect(o.groups.reduce((n: number, g: any) => n + g.count, 0) + o.others).toBe(r.contacts);
    }
    // A combination of two axes: crossed groups.
    const combo = r.recommended.find((o: any) => o.axes.length === 2);
    expect(combo.groups[0].values).toHaveLength(2);
    // A value with a rule shows up in the cohort engine.
    expect(r.recommended[0].groups.every((g: any) => g.rule)).toBe(true);
    // All the other axes have a reason.
    const all = (await c.ok("GET", "/api/graph")).axes.length;
    expect(r.rejected.length + r.recommended.filter((o: any) => o.axes.length === 1).length).toBe(all);
    expect(r.rejected.find((x: any) => x.axis === "t:ia-satisfaction-nps").reason).toBeTruthy();
    // Same brief, same graph: answer kept, no new call.
    await c.ok("POST", "/api/graph/branches", { brief: "Nous lançons l'export CSV en un clic et l'accès API pour toutes les offres payantes." });
    expect(spy.count("graph-branches")).toBe(1);
  });

  it("the code has the last word: a sparse axis recommended by the AI is set aside; without AI, a rule-based ranking", async () => {
    const spy = new SpyProvider(
      fixtures({
        "graph-branches": {
          "*": {
            recommended: [
              { axes: ["t:f-beta_tester"], reason: "Les testeurs changent tout." },
              { axes: ["t:f-plan"], reason: "Chaque offre a ses fonctions." },
            ],
            rejected: [],
          },
        },
      }),
    );
    const c = await ready(spy);
    const r = await c.ok("POST", "/api/graph/branches", { brief: "Une nouveauté pour les offres payantes." });
    expect(r.aiError).toBeNull();
    expect(r.recommended.map((o: any) => o.axes[0])).toEqual(["t:f-plan"]);
    spy.fail.add("graph-branches");
    const r2 = await c.ok("POST", "/api/graph/branches", { brief: "Un message sur le prix des offres et les paiements." });
    expect(r2.mode).toBe("rules");
    expect(r2.aiError).toBeTruthy();
    expect(r2.recommended.length).toBeGreaterThan(0);
    expect(r2.rejected.find((x: any) => x.axis === "t:f-beta_tester").reason).toMatch(/%/);
    expect((await c.call("POST", "/api/graph/branches", { brief: " " })).status).toBe(400);
  });
});

describe("gender inferred from the first name", () => {
  it("turned on in one click, on the list of distinct first names only; unknown below the threshold; correctable; deleted in one click", async () => {
    const spy = new SpyProvider(fixtures());
    const c = await ready(spy);
    await c.ok("POST", "/api/graph/gender");
    const req = spy.requests.find((r) => r.task === "graph-gender")!;
    const sent = JSON.parse(req.user);
    expect(Object.keys(sent)).toEqual(["prenoms"]);
    expect(req.user).not.toMatch(/@/);
    // Distinct first names: no duplicate, no last name.
    expect(new Set(sent.prenoms.map((p: string) => p.toLowerCase())).size).toBe(sent.prenoms.length);
    expect(sent.prenoms.every((p: string) => !/\s/.test(p))).toBe(true);
    const g = await c.ok("GET", "/api/graph");
    const gender = axis(g, "b-gender");
    expect(gender.values.map((v: any) => v.label).sort()).toEqual([GRAPH_TEXT.gender.female, GRAPH_TEXT.gender.male].sort());
    expect(gender.unknown).toBeGreaterThan(0);
    // Camille (mixed, confidence 0.75 < threshold): unknown.
    const t = await c.ok("GET", "/api/graph/contacts?q=&limit=100&f=" + encodeURIComponent(JSON.stringify({ "b-gender": [-1] })));
    expect(t.total).toBe(gender.unknown);
    const camille = t.items.find((x: any) => String(x.attrs.first_name).startsWith("Camille"));
    expect(camille).toBeTruthy();
    // Corrected by hand: the correction wins and shows in the contact card.
    await c.ok("PUT", "/api/graph/overrides", { email: camille.email, trait: "b-gender", value: GRAPH_TEXT.gender.female });
    const card = await c.ok("GET", `/api/graph/contact?email=${encodeURIComponent(camille.email)}`);
    expect(card.traits.find((x: any) => x.key === "b-gender")).toMatchObject({
      value: GRAPH_TEXT.gender.female,
      override: { value: GRAPH_TEXT.gender.female },
    });
    expect((await c.call("PUT", "/api/graph/overrides", { email: camille.email, trait: "f-plan", value: "Pro" })).status).toBe(400);
    // Deleted in one click: first names, corrections, axis.
    await c.ok("DELETE", "/api/graph/gender");
    const g2 = await c.ok("GET", "/api/graph");
    expect(axis(g2, "b-gender")).toBeUndefined();
    const left = world.db.$client.prepare("SELECT (SELECT COUNT(*) FROM graph_names) + (SELECT COUNT(*) FROM graph_overrides) AS n").get() as { n: number };
    expect(left.n).toBe(0);
  });
});

describe("AI insights", () => {
  it("on aggregates only; each one points to an axis and a value that exist; kept as long as the graph does not change", async () => {
    const spy = new SpyProvider(fixtures());
    const c = await ready(spy);
    // Automatic reading after the sync (traits, then insights).
    await vi.waitFor(async () => expect((await c.ok("GET", "/api/graph/insights")).status).toBe("ok"));
    await c.ok("POST", "/api/graph/traits/propose");
    const s = await c.ok("POST", "/api/graph/insights/refresh");
    expect(s.status).toBe("ok");
    expect(s.items.length).toBeGreaterThanOrEqual(GRAPH.insights.min);
    const sent = spy.requests.find((r) => r.task === "graph-insights")!.user;
    expect(sent).not.toMatch(/@/);
    const g = await c.ok("GET", "/api/graph");
    for (const it of s.items) {
      const a = g.axes.find((x: any) => x.id === it.axis);
      expect(a).toBeTruthy();
      if (it.value) expect(a.values.some((v: any) => v.label === it.value)).toBe(true);
    }
    expect(g.insights.status).toBe("ok");
    await c.ok("POST", "/api/graph/insights/refresh");
    expect(spy.count("graph-insights")).toBe(1);
    // The graph really changes (60 trials become paid): the next snapshot rereads the insights on its own.
    const db = world.db.$client;
    for (const r of db.prepare("SELECT rowid FROM source_records WHERE json_extract(attrs, '$.subscription_status') = 'trialing' LIMIT 60").all() as {
      rowid: number;
    }[])
      db.prepare("UPDATE source_records SET attrs = json_set(attrs, '$.subscription_status', 'active') WHERE rowid = ?").run(r.rowid);
    db.prepare("UPDATE connections SET last_sync_at = ?").run(new Date().toISOString());
    invalidateAudience((db.prepare("SELECT id FROM workspaces").get() as { id: string }).id);
    expect((await c.ok("GET", "/api/graph")).insights.status).toBe("stale");
    db.prepare("UPDATE graph_runs SET at = ?").run(new Date(Date.now() - (GRAPH.refreshDays + 1) * 86_400_000).toISOString());
    expect(runDueGraphs(world.services)).toBe(1);
    await vi.waitFor(() => expect(spy.count("graph-insights")).toBe(2));
    await vi.waitFor(async () => expect((await c.ok("GET", "/api/graph")).insights.status).toBe("ok"));
  });

  it("the AI speaks first: insights read in the background from the first sync, without a click", async () => {
    const spy = new SpyProvider(fixtures());
    const c = await ready(spy);
    // No POST /refresh: the sync of the example was enough.
    await vi.waitFor(async () => expect((await c.ok("GET", "/api/graph/insights")).status).toBe("ok"));
    // The inferred traits were proposed first: the insights read the full graph.
    expect(spy.count("graph-traits")).toBe(1);
    expect(spy.count("graph-insights")).toBe(1);
    const g = await c.ok("GET", "/api/graph");
    expect(g.insights.items.length).toBeGreaterThanOrEqual(GRAPH.insights.min);
    // Read only once: opening the page does not rerun anything.
    await c.ok("GET", "/api/graph");
    expect(spy.count("graph-insights")).toBe(1);
  });

  it("landing screen: contacts read, sources, insights, cited branches first; seen once", async () => {
    const c = await ready();
    const a = await c.ok("GET", "/api/graph/arrival");
    const g = await c.ok("GET", "/api/graph");
    expect(a.contacts).toBe(g.contacts);
    expect(a.sources).toBe(g.sources.filter((s: any) => s.status === "ok").length);
    expect(a.seen).toBe(false);
    expect(a.insights.items.length).toBeGreaterThanOrEqual(GRAPH.insights.min);
    expect(a.branches.length).toBeGreaterThan(0);
    expect(a.branches.length).toBeLessThanOrEqual(GRAPH.arrival.branches);
    for (const b of a.branches) {
      const ax = g.axes.find((x: any) => x.id === b.axis);
      expect(ax).toBeTruthy();
      for (const grp of b.groups) expect(grp.count).toBeGreaterThan(0);
    }
    // A branch cited by an insight goes before the others.
    const cited = a.insights.items.map((it: any) => it.axis);
    if (a.branches.some((b: any) => cited.includes(b.axis))) expect(cited).toContain(a.branches[0].axis);
    await c.ok("POST", "/api/graph/arrival/seen");
    expect((await c.ok("GET", "/api/graph/arrival")).seen).toBe(true);
  });

  it("call cap reached: the automatic reading stops and says so, the button stays", async () => {
    const spy = new SpyProvider(fixtures());
    world = await makeWorld({ ai: spy });
    const c = world.client();
    await c.register("owner@societe-exemple.fr", { name: "Société Exemple" });
    const acc = await c.ok("GET", "/api/account");
    const ins = world.db.$client.prepare("INSERT INTO ai_usage (org_id, month, workspace_id, task, created_at) VALUES (?, ?, ?, 'chat', ?)");
    const now = new Date().toISOString();
    world.db.$client.transaction(() => {
      for (let i = 0; i < acc.quota.ai.limit; i++) ins.run(acc.organization.id, now.slice(0, 7), acc.workspace.id, now);
    })();
    await c.ok("POST", "/api/onboarding/example");
    await vi.waitFor(async () => expect((await c.ok("GET", "/api/graph/insights")).status).toBe("error"));
    const s = await c.ok("GET", "/api/graph/insights");
    expect(s.error).toBe("aiMonthlyCap");
    expect(spy.count("graph-insights")).toBe(0);
    // No new automatic attempt on the next opening.
    await c.ok("GET", "/api/graph");
    expect((await c.ok("GET", "/api/graph/insights")).status).toBe("error");
  });

  it("a figure missing from the received aggregates is refused", () => {
    expect(numbersIn("Les 2 794 contacts, soit 66 %, et 0,5 point")).toEqual([2794, 66, 0.5]);
    // English-style thousands: a single number ("2,907" is not 2.907).
    expect(numbersIn("113 contacts out of 2,907 (2,794 missing), 92%, 0.5 point, 3, 4 and 5")).toEqual([113, 2907, 2794, 92, 0.5, 3, 4, 5]);
    const allowed = allowedNumbers({
      contacts: 100,
      axes: [{ id: "t:a", nom: "A", famille: "x", valeurs: [{ libelle: "Pro", effectif: 40, part: "40 %" }], renseignes: 40, nonRenseignes: 60, alertes: [] }],
      croisements: [],
      mouvements: [],
    });
    expect(numbersIn("40 Pro sur 100").every((n) => allowed.has(n))).toBe(true);
    expect(allowed.has(73)).toBe(false);
  });
});

describe("table, export and contact card", () => {
  it("server-side filters, search, sort and pagination; export that neutralizes formulas", async () => {
    const c = await ready();
    const g = await c.ok("GET", "/api/graph");
    const plan = axis(g, "f-plan");
    const pro = plan.values.find((v: any) => v.label === "Pro");
    const page = await c.ok("GET", `/api/graph/contacts?limit=25&sort=f-plan&dir=asc&f=${encodeURIComponent(JSON.stringify({ "f-plan": [pro.index] }))}`);
    expect(page.total).toBe(pro.count);
    expect(page.items).toHaveLength(25);
    expect(page.items.every((x: any) => x.traits["f-plan"] === pro.index)).toBe(true);
    const next = await c.ok("GET", `/api/graph/contacts?limit=25&offset=25&f=${encodeURIComponent(JSON.stringify({ "f-plan": [pro.index] }))}`);
    expect(next.items[0].email).not.toBe(page.items[0].email);
    const one = await c.ok("GET", `/api/graph/contacts?q=${encodeURIComponent(page.items[0].email)}`);
    expect(one.total).toBe(1);
    // A source value that looks like a formula is not executed in the spreadsheet.
    const target = page.items[0].email;
    await c.ok("POST", "/api/connections", { provider: "csv", label: "Fichier", config: { content: `email,societe\n${target},=HYPERLINK("http://x")` } });
    const csv = await c.call("GET", `/api/graph/contacts.csv?columns=societe&q=${encodeURIComponent(target)}`);
    expect(csv.status).toBe(200);
    expect(String(csv.json)).toContain(`"'=HYPERLINK(""http://x"")"`);
  });

  it("graph points: one byte per contact and per axis, sample above the cap", async () => {
    const c = await ready();
    const g = await c.ok("GET", "/api/graph");
    const p = await c.ok("GET", "/api/graph/points?axes=t:f-plan,t:f-country");
    expect(p.count).toBe(g.contacts);
    expect(Buffer.from(p.codes["t:f-plan"], "base64").length).toBe(g.contacts);
    const s = await c.ok("GET", "/api/graph/points?axes=t:f-plan&max=500");
    expect(s).toMatchObject({ sampled: true, count: 500 });
    expect(Buffer.from(s.index, "base64").length).toBe(500 * 4);
  });
});

describe("isolation", () => {
  it("a workspace neither reads nor changes another workspace's graph", async () => {
    const a = await ready();
    const ga = await a.ok("GET", "/api/graph");
    const someone = (await a.ok("GET", "/api/graph/contacts?limit=1")).items[0].email;
    const trait = ga.traits[0];
    const b = world.client();
    await b.register("autre@autre-societe.fr", { name: "Autre société" });
    const gb = await b.ok("GET", "/api/graph");
    expect(gb.status).toBe("none");
    expect(gb.contacts).toBe(0);
    expect((await b.ok("GET", "/api/graph/contacts")).total).toBe(0);
    expect((await b.call("GET", `/api/graph/contact?email=${encodeURIComponent(someone)}`)).status).toBe(404);
    expect((await b.call("PATCH", `/api/graph/traits/${trait.id}`, { enabled: false })).status).toBe(404);
    expect((await b.call("PUT", "/api/graph/overrides", { email: someone, trait: "b-gender", value: "Femme" })).status).toBe(404);
    expect((await b.call("POST", "/api/graph/branches", { brief: "Une nouveauté." })).status).toBe(409);
    expect((await a.ok("GET", "/api/graph")).traits.find((t: any) => t.id === trait.id).enabled).toBe(true);
  });

  it("erasing a person also removes their traits", async () => {
    const c = await ready();
    const someone = (await c.ok("GET", "/api/graph/contacts?limit=1")).items[0].email;
    await c.ok("POST", "/api/subscribers/erase", { email: someone });
    const n = world.db.$client.prepare("SELECT COUNT(*) AS n FROM graph_contact_traits WHERE email = ?").get(someone) as { n: number };
    expect(n.n).toBe(0);
    expect((await c.call("GET", `/api/graph/contact?email=${encodeURIComponent(someone)}`)).status).toBe(404);
  });
});

describe("load", () => {
  it("100,000 contacts: traits and crossings in a few seconds", () => {
    const n = 100_000;
    const plans = ["Essentiel", "Pro", "Équipe"];
    const countries = ["FR", "BE", "CH", "GB", "DE", "CA"];
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const ps: Profile[] = Array.from({ length: n }, (_, i) => {
      const plan = rnd() < 0.5 ? 0 : rnd() < 0.7 ? 1 : 2;
      return {
        email: `c${i}@exemple.fr`,
        attrs: {
          plan: plans[plan],
          country: plan === 1 && rnd() < 0.5 ? "GB" : countries[Math.floor(rnd() * countries.length)],
          total_paid: Math.round(rnd() * 2000 * (plan + 1)),
          last_seen_at: new Date(Date.now() - rnd() * 200 * 86_400_000).toISOString(),
          ex: rnd() < 0.3,
        },
      };
    });
    const t0 = performance.now();
    const defs: TraitDef[] = [
      def({ method: "value", field: "plan" }, { key: "plan" }),
      def({ method: "value", field: "country" }, { key: "country" }),
      def({ method: "numberBuckets", field: "total_paid", bounds: [500, 1500, 3000], labels: ["a", "b", "c", "d"] }, { key: "paid" }),
      def({ method: "dateBuckets", field: "last_seen_at", days: [7, 30, 90], labels: ["a", "b", "c", "d"], recency: true }, { key: "seen" }),
      def(
        { method: "rules", multi: false, otherLabel: "Autres", rules: [{ label: "Export", groups: [[{ attr: "ex", op: "eq", values: ["true"] }]] }] },
        { key: "ex" },
      ),
      def({ method: "builtin", name: "emailType" }, { key: "mail" }),
    ];
    const cols = defs.map((d) => computeTrait(d, ps, env));
    const t1 = performance.now();
    const crossings = findCrossings(cols, cols.map(axisSummary));
    const t2 = performance.now();
    console.log(`charge 100 000 : caractéristiques ${Math.round(t1 - t0)} ms, croisements ${Math.round(t2 - t1)} ms`);
    expect(crossings.some((x) => [x.labelA, x.labelB].sort().join() === "GB,Pro")).toBe(true);
    expect(t2 - t0).toBeLessThan(10_000);
  });
});

// Mechanical shifts (date buckets, sources) come after the movements
// that have a meaning.
describe("ranked movements", () => {
  it("lifecycle first, incoming data next, date buckets last", async () => {
    const { rankMovements, mechanicalAxis } = await import("../server/graph/graph.js");
    const col = (spec: any) => ({ def: { spec } }) as any;
    const sum = (id: string, kind: string) => ({ id, kind, unknownLabel: "Non renseigné" }) as any;
    const cols = [
      col({ method: "dateBuckets", field: "last_payment_at", days: [7, 30], labels: [] }),
      col({ method: "rules", rules: [], multi: false, otherLabel: null }),
      col({ method: "value", field: "country" }),
    ];
    const summaries = [sum("pay", "payment"), sum("life", "payment"), sum("country", "place")];
    const m = (axis: string, from: string, to: string, count: number) => ({ axis, axisName: axis, from, to, count, text: "" });
    const ranked = rankMovements(
      [m("pay", "< 7 j", "7 à 30 j", 361), m("country", "Non renseigné", "FR", 83), m("life", "Pas encore client", "En essai", 113)],
      cols,
      summaries,
    );
    expect(ranked.map((x) => x.axis)).toEqual(["life", "country", "pay"]);
    expect(mechanicalAxis({ method: "builtin", name: "sources" } as any)).toBe(true);
    expect(
      mechanicalAxis({
        method: "rules",
        rules: [{ label: "x", groups: [[{ attr: "last_seen_at", op: "within_days", values: ["7"] }]] }],
        multi: false,
        otherLabel: null,
      } as any),
    ).toBe(true);
  });
});

// Each figure in the stored answers (insights, reasons for the branch ranking, reading of a
// field) is recomputed on the example data, in French and in English (the four other languages get
// English). A new stored answer that cites a figure must state here how it is computed.
describe("stored answers: figures recomputed on the example data", () => {
  it("insights, reasons for the branches set aside, and reading of a field", async () => {
    // The example data is dated from EXAMPLE.referenceDate: the age rules ("plus de 60 jours", more than 60 days)
    // are read at that date, otherwise a contact changes value every day that passes.
    await ready(undefined, undefined, undefined, new Date(EXAMPLE.referenceDate));
    const ws = (world.db.$client.prepare("SELECT id FROM workspaces").get() as { id: string }).id;
    const ctx = systemContext(world.services, ws, "system")!;
    const g = ensureGraph(ctx).g!;
    const total = g.emails.length;
    const col = (id: string) => {
      const k = g.summaries.findIndex((s) => s.id === id);
      expect(k, id).toBeGreaterThanOrEqual(0);
      return { c: g.cols[k], s: g.summaries[k] };
    };
    const idx = (id: string, label: string) => {
      const i = col(id).c.labels.indexOf(label);
      expect(i, `${id} ${label}`).toBeGreaterThanOrEqual(0);
      return i;
    };
    const count = (id: string, label: string) => col(id).s.values.find((v) => v.label === label)?.count ?? 0;
    const unknown = (id: string) => col(id).s.unknown;
    const known = (id: string) => total - unknown(id);
    // Contacts with a value of a, and (if b is given) a value of b; b = null: value of b not filled in.
    const both = (a: string, la: string, b: string, lb: string | null) => {
      const A = col(a).c.codes;
      const B = col(b).c.codes;
      const ia = idx(a, la);
      const ib = lb === null ? -1 : idx(b, lb);
      let n = 0;
      for (let i = 0; i < A.length; i++) if (A[i] === ia && (lb === null ? B[i] === UNKNOWN : B[i] === ib)) n++;
      return n;
    };
    const pct = (x: number) => Math.round(x * 100);
    const LIFE = "t:ia-cycle-de-vie";
    // Insights: axis|value -> cited figures; the "tous" (all) ones are checked separately.
    expect(both(LIFE, "Résilié", "t:ia-niveau-usage", "Inactif")).toBe(count(LIFE, "Résilié"));
    expect(both("t:ia-valeur-client", "Haute valeur", "t:f-plan", "Équipe")).toBe(count("t:ia-valeur-client", "Haute valeur"));
    expect(both(LIFE, "En essai", "t:ia-valeur-client", "Aucun paiement")).toBe(count(LIFE, "En essai"));
    // "Plus ancien" (oldest): last login more than three months ago.
    expect(col("t:ia-recence-connexion").c.def.spec).toMatchObject({ days: [7, 30, 90] });
    const insights: Record<string, number[]> = {
      [`${LIFE}|Résilié`]: [count(LIFE, "Résilié"), pct(both(LIFE, "Résilié", "t:ia-recence-connexion", "Plus ancien") / count(LIFE, "Résilié"))],
      "t:ia-valeur-client|Haute valeur": [
        count("t:ia-valeur-client", "Haute valeur"),
        pct(both("t:ia-valeur-client", "Haute valeur", "t:ia-taille-equipe", "Grande équipe") / count("t:ia-valeur-client", "Haute valeur")),
        // "des clients" (of the customers): the contacts whose team size is known are the customers.
        pct(count("t:ia-taille-equipe", "Grande équipe") / known("t:ia-taille-equipe")),
      ],
      [`${LIFE}|En essai`]: [count(LIFE, "En essai")],
      "t:ia-risque-depart|Risque élevé": [count("t:ia-risque-depart", "Risque élevé")],
      "t:f-language|en": [
        count("t:f-language", "en"),
        pct(count("t:f-language", "en") / total),
        both("t:f-language", "en", "t:f-country", "GB"),
        both("t:f-language", "en", "t:f-country", "DE"),
        both("t:f-language", "en", "t:f-country", null),
      ],
      "t:ia-satisfaction-nps|": [known("t:ia-satisfaction-nps"), total, unknown("t:ia-satisfaction-nps")],
    };
    expect(known("t:ia-taille-equipe")).toBe(sendableAudience(ctx).profiles.filter((p) => p.attrs.plan).length);
    const top = (id: string) => Math.max(...col(id).s.values.map((v) => v.count));
    const rejected: Record<string, number[]> = {
      "t:ia-anciennete-newsletter": [pct(top("t:ia-anciennete-newsletter") / total)],
      "t:ia-taille-equipe": [count("t:ia-taille-equipe", "Équipe moyenne")],
      "t:ia-risque-depart": [count("t:ia-risque-depart", "Hors périmètre")],
      "t:ia-satisfaction-nps": [unknown("t:ia-satisfaction-nps")],
      "t:f-beta_tester": [count("t:f-beta_tester", "Oui")],
      "t:f-language": [count("t:f-language", "en")],
      "t:f-last_payment_at": [unknown("t:f-last_payment_at")],
    };
    const paid = loadAudience(ctx).dictionary.entries.find((e) => e.name === "total_paid")!;
    const sorted = (xs: number[]) => [...xs].sort((a, b) => a - b);
    // The English answers name the values in English: back to the labels of the graph built here (French answers).
    const toFr = new Map<string, string>();
    const frTraits = (fx as any)["graph-traits"]["*"].traits;
    (englishFixtures as any)["graph-traits"]["*"].traits.forEach((t: any, i: number) => {
      const o = frTraits[i];
      t.rules.forEach((r: any, j: number) => toFr.set(r.label, o.rules[j].label));
      t.labels.forEach((l: string, j: number) => toFr.set(l, o.labels[j]));
      if (t.otherLabel) toFr.set(t.otherLabel, o.otherLabel);
    });
    for (const [lang, f] of [
      ["fr", fx],
      ["en", englishFixtures as any],
    ] as const) {
      for (const it of f["graph-insights"]["*"].items) {
        const value = lang === "en" && it.value ? (toFr.get(it.value) ?? it.value) : it.value;
        const key = `${it.axis}|${value ?? ""}`;
        expect(insights[key], `${lang} : constat sans calcul ${key}`).toBeDefined();
        expect(sorted(numbersIn(it.text)), `${lang} : ${it.text}`).toEqual(sorted(insights[key]));
      }
      for (const r of f["graph-branches"]["*"].rejected) {
        const cited = numbersIn(r.reason);
        if (cited.length) expect(sorted(cited), `${lang} : ${r.axis} : ${r.reason}`).toEqual(sorted(rejected[r.axis] ?? []));
      }
      for (const r of f["graph-branches"]["*"].recommended) expect(numbersIn(r.reason), `${lang} : ${r.reason}`).toEqual([]);
      // Reading of a field: the cited range is the one in the data (the thresholds in the description are choices).
      expect(numbersIn(f["graph-trait-from-text"]["*"].reason), lang).toEqual([Number(paid.min), Number(paid.max)]);
    }
  });
});

// The fields of the example data have a label in the interface language; the same field coming
// from a real tool of the client keeps its name.
describe("field labels of the example data", () => {
  it("each field of the example data has a label", () => {
    const names = new Set<string>();
    for (const p of generateExamplePeople()) for (const a of [p.newsletter, p.customer ?? {}]) for (const k of Object.keys(a)) names.add(k);
    // Hidden attributes (activity, payments) are never displayed.
    const missing = [...names].filter((n) => !ATTRIBUTE_LABELS[n] && !EXAMPLE_ATTRIBUTE_LABELS[n] && !HIDDEN_ATTRIBUTES.includes(n));
    expect(missing).toEqual([]);
    // Outside the example data, the original name.
    expect(attrLabel("job_role", false)).toBe("job role");
    expect(attrLabel("job_role", true)).toBe("fonction");
  });

  it("graph and account: translated labels; a real field with the same name keeps its name", async () => {
    const c = await ready();
    expect((await c.ok("GET", "/api/account")).exampleData).toBe(true);
    const names = (g: any) => g.axes.map((a: any) => a.name) as string[];
    const fr = await c.ok("GET", "/api/graph");
    expect(axis(fr, "f-job_role").name).toBe("Fonction");
    expect(names(fr).filter((n) => /^(Job role|Signup source|Paid last 90d|Beta tester|Nps score|Active weeks 12|Addon \w+)$/.test(n))).toEqual([]);
    const ws = (world.db.$client.prepare("SELECT id FROM workspaces").get() as { id: string }).id;
    const { dictionary, profiles } = loadAudience(systemContext(world.services, ws, "system")!);
    const real = systemTraits(dictionary, profiles, { sourceCount: 1, example: false });
    expect(real.find((t) => t.key === "f-job_role")?.name).toBe("Job role");
  });
});
