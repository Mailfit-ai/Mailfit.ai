import { afterEach, describe, expect, it } from "vitest";
import { DemoProvider } from "../server/ai/provider.js";
import { automationIdle } from "../server/automation/engine.js";
import { testCondition, testMatch, type Facts } from "../server/automation/conditions.js";
import { graphProblems, type Step, type WorkflowGraph } from "../shared/workflow.js";
import { ADD_KINDS, duplicateStep, filledExits, insertStep, moveStep, removeStep } from "../web/src/lib/workflow-edit.js";
import { exitsOf } from "../web/src/lib/workflow-layout.js";
import { makeWorld, type Client, type World } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";

// Editing a workflow on the canvas: the changes of the editor never break the graph (hundreds of random changes,
// checked after each one and through the database), the server refuses a broken graph and a save made on an older
// version, the draft revision is rewritten while it is being edited. The conditions added on 23/12.

let world: World | undefined;
afterEach(async () => {
  await automationIdle();
  await world?.close();
  world = undefined;
});

let clock = Date.parse("2026-12-23T10:00:00Z");
const now = () => new Date(clock);

async function ready(): Promise<Client> {
  clock = Date.parse("2026-12-23T10:00:00Z");
  world = await makeWorld({ ai: new DemoProvider(fixtures()), deps: { now }, runtime: { featuresForce: ["automation"] } });
  const c = world.client();
  await c.register("owner@example.com", { name: "Exemple SAS" });
  return c;
}

// A seeded pseudo-random generator: a failure can be replayed.
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

// Every exit of the graph (the trigger included), for picking where to add.
const exitsOfGraph = (g: WorkflowGraph) => [{ stepId: null, key: "start" }, ...g.steps.flatMap((s) => exitsOf(s).map((e) => ({ stepId: s.id, key: e.key })))];

function sane(g: WorkflowGraph, before: WorkflowGraph) {
  const p = graphProblems(g);
  expect(p.duplicates).toEqual([]);
  expect(p.dangling).toEqual([]);
  const was = new Set(graphProblems(before).orphans);
  expect(p.orphans.filter((id) => !was.has(id))).toEqual([]);
}

describe("canvas editing never breaks the graph", () => {
  it("hundreds of random additions, removals, duplications and moves, saved and read back", async () => {
    const c = await ready();
    const w = await c.ok("POST", "/api/workflows", { name: "Aléatoire" });
    let version: string = w.version;
    const random = rng(2312);
    const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)];
    let g: WorkflowGraph = { start: null, steps: [] };
    for (let i = 0; i < 600; i++) {
      const before = g;
      const roll = random();
      if (roll < 0.5 || !g.steps.length) {
        if (g.steps.length >= 55) continue;
        const r = insertStep(g, pick(exitsOfGraph(g)), pick(ADD_KINDS));
        if (r.id) g = r.graph;
      } else if (roll < 0.75) {
        const id = pick(g.steps).id;
        const filled = filledExits(g, id);
        const keep = random() < 0.2 ? "__none" : filled.length ? pick(filled).key : undefined;
        const r = removeStep(g, id, keep);
        expect(r.removed[0]).toBe(id);
        g = r.graph;
        for (const gone of r.removed) expect(g.steps.some((s) => s.id === gone)).toBe(false);
      } else if (roll < 0.85) {
        if (g.steps.length >= 55) continue;
        g = duplicateStep(g, pick(g.steps).id)?.graph ?? g;
      } else {
        g = moveStep(g, pick(g.steps).id, random() < 0.5 ? "up" : "down") ?? g;
      }
      sane(g, before);
      // Saved every few changes, as the editor does, then read back from the database.
      if (i % 7 === 0) {
        const saved = await c.ok("PATCH", `/api/workflows/${w.id}`, { graph: g, baseVersion: version });
        version = saved.version;
        const back = await c.ok("GET", `/api/workflows/${w.id}`);
        expect(back.graph).toEqual(JSON.parse(JSON.stringify(g)));
      }
    }
  }, 60_000);

  it("removing a step keeps the path going, its other paths go with it, undo is the graph before", () => {
    const send = (id: string, next: string | null): Step => ({ id, type: "send", templateId: "", variables: {}, next });
    const g: WorkflowGraph = {
      start: "a",
      steps: [
        send("a", "c"),
        { id: "c", type: "condition", branches: [{ label: "Pro", conditions: [], next: "b1" }], defaultNext: "d1" },
        send("b1", "end"),
        send("d1", "d2"),
        send("d2", "end"),
        { id: "end", type: "exit" },
      ],
    };
    // Default: the first path goes on; the steps only the other path reached go too, the shared end stays.
    const r = removeStep(g, "c");
    expect(r.removed).toEqual(["c", "d1", "d2"]);
    expect(r.graph.steps.find((s) => s.id === "a")).toMatchObject({ next: "b1" });
    expect(r.graph.steps.map((s) => s.id)).toEqual(["a", "b1", "end"]);
    // Keeping "Otherwise".
    expect(removeStep(g, "c", "default").removed).toEqual(["c", "b1"]);
    // Nothing kept: everything below goes, the trigger's path stops at "a".
    const none = removeStep(g, "c", "__none");
    expect(none.graph.steps.map((s) => s.id)).toEqual(["a"]);
    expect(none.graph.steps[0]).toMatchObject({ next: null });
    // A step in the middle of a line: the line closes up.
    expect(removeStep(g, "d1").graph.steps.find((s) => s.id === "c")).toMatchObject({ defaultNext: "d2" });
    // The first step: the trigger leads to what followed it.
    expect(removeStep(g, "a").graph.start).toBe("c");
  });

  it("move up and down inside a path, duplicate right after", () => {
    const send = (id: string, next: string | null): Step => ({ id, type: "send", templateId: id, variables: {}, next });
    const g: WorkflowGraph = { start: "a", steps: [send("a", "b"), send("b", "c"), send("c", null)] };
    const up = moveStep(g, "b", "up")!;
    expect(up.start).toBe("b");
    expect(up.steps.find((s) => s.id === "b")).toMatchObject({ next: "a" });
    expect(up.steps.find((s) => s.id === "a")).toMatchObject({ next: "c" });
    expect(moveStep(g, "a", "up")).toBeNull();
    expect(moveStep(g, "c", "down")).toBeNull();
    const dup = duplicateStep(g, "a")!;
    expect(dup.graph.steps.find((s) => s.id === "a")).toMatchObject({ next: dup.id });
    expect(dup.graph.steps.find((s) => s.id === dup.id)).toMatchObject({ templateId: "a", next: "b" });
  });
});

describe("the server keeps the graph whole and the versions apart", () => {
  it("refuses a broken graph, a save on an older version; rewrites the draft revision while it is edited", async () => {
    const c = await ready();
    const w = await c.ok("POST", "/api/workflows", { name: "Intégrité" });
    const send = (id: string, next: string | null) => ({ id, type: "send", templateId: "", variables: {}, next });
    const url = `/api/workflows/${w.id}`;
    // An exit to a step that does not exist, a step that no path reaches, the same id twice: refused.
    expect((await c.call("PATCH", url, { graph: { start: "a", steps: [send("a", "ghost")] } })).status).toBe(400);
    expect((await c.call("PATCH", url, { graph: { start: "a", steps: [send("a", null), send("b", null)] } })).status).toBe(400);
    expect((await c.call("PATCH", url, { graph: { start: "a", steps: [send("a", null), send("a", null)] } })).status).toBe(400);
    expect((await c.call("PATCH", url, { graph: { start: "zz", steps: [send("a", null)] } })).status).toBe(400);
    // A whole graph: saved, in the same draft revision (one revision per editing session).
    const one = await c.ok("PATCH", url, { graph: { start: "a", steps: [send("a", "b"), send("b", null)] }, baseVersion: w.version });
    expect(one.revision).toBe(1);
    // A save made on the version before: refused, nothing written.
    const stale = await c.call("PATCH", url, { name: "Écrasé", baseVersion: w.version });
    expect(stale.status).toBe(409);
    expect(stale.json.code).toBe("workflowConflict");
    expect((await c.ok("GET", url)).name).toBe("Intégrité");
    // On the right version: saved.
    const two = await c.ok("PATCH", url, { name: "Renommé", baseVersion: one.version });
    expect(two.name).toBe("Renommé");
    // Long after (another editing session): a new revision.
    clock += 2 * 3_600_000;
    const three = await c.ok("PATCH", url, { graph: { start: "a", steps: [send("a", null)] } });
    expect(three.revision).toBe(2);
    const revs = await c.ok("GET", `${url}/revisions`);
    expect(revs.map((r: any) => r.revision)).toEqual(expect.arrayContaining([1, 2]));
  });
});

describe("conditions added on 23/12", () => {
  const f = (traits: Record<string, unknown> = {}, extra: Partial<Facts> = {}): Facts => ({
    email: "jeanne@atelier-lumiere.fr",
    now: new Date("2026-12-23T10:00:00Z"),
    tz: "Europe/Paris",
    traits,
    runId: "run_x",
    workflowId: "wf_x",
    enteredAt: new Date("2026-12-20T10:00:00Z"),
    salt: "c1",
    ctx: null,
    sim: {},
    ...extra,
  });
  it("hour of the day, does not contain, dates before and after, never did, all or at least one", () => {
    // 10:00 UTC is 11:00 in Paris.
    expect(testCondition({ id: "hourOfDay", params: { from: 9, to: 12 } }, f())).toBe(true);
    expect(testCondition({ id: "hourOfDay", params: { from: 12, to: 18 } }, f())).toBe(false);
    expect(testCondition({ id: "hourOfDay", params: { from: 22, to: 12 } }, f())).toBe(true);
    expect(testCondition({ id: "hourOfDay", params: { from: 9, to: 9 } }, f())).toBe(false);
    expect(testCondition({ id: "traitCompare", params: { trait: "plan", op: "notContains", value: "pro" } }, f({ plan: "Équipe" }))).toBe(true);
    expect(testCondition({ id: "traitCompare", params: { trait: "plan", op: "notContains", value: "pro" } }, f({ plan: "Pro annuel" }))).toBe(false);
    expect(testCondition({ id: "traitCompare", params: { trait: "plan", op: "notContains", value: "pro" } }, f({}))).toBe(true);
    // Dates: compared as dates (lt: before, gt: after), not as text.
    expect(testCondition({ id: "traitCompare", params: { trait: "renewal_at", op: "lt", value: "2027-02-01" } }, f({ renewal_at: "2027-01-10" }))).toBe(true);
    expect(testCondition({ id: "traitCompare", params: { trait: "renewal_at", op: "gt", value: "2027-02-01" } }, f({ renewal_at: "2027-01-10" }))).toBe(false);
    expect(
      testCondition({ id: "traitCompare", params: { trait: "renewal_at", op: "gt", value: "2026-12-31" } }, f({ renewal_at: "2027-01-10T08:00:00Z" })),
    ).toBe(true);
    expect(testCondition({ id: "neverDid", params: { event: "project.created", days: 7 } }, f({}, { sim: { events: {} } }))).toBe(true);
    expect(testCondition({ id: "neverDid", params: { event: "project.created", days: 7 } }, f({}, { sim: { events: { "project.created": 1 } } }))).toBe(false);
    const pro = { id: "addressType", params: { types: ["professional"] } };
    const gmail = { id: "addressType", params: { types: ["personal"] } };
    expect(testMatch([pro, gmail], undefined, f())).toBe(false);
    expect(testMatch([pro, gmail], "all", f())).toBe(false);
    expect(testMatch([pro, gmail], "any", f())).toBe(true);
    expect(testMatch([], "any", f())).toBe(true);
  });

  it("a branch in « at least one » mode is saved as such, the others stay as they were", async () => {
    const c = await ready();
    const w = await c.ok("POST", "/api/workflows", {
      graph: {
        start: "c",
        steps: [
          {
            id: "c",
            type: "condition",
            branches: [
              { label: "A", conditions: [], match: "any", next: null },
              { label: "B", conditions: [], match: "bogus", next: null },
            ],
            defaultNext: null,
          },
        ],
      },
      settings: { trigger: { event: "user.signed_up", conditions: [], match: "any" } },
    });
    expect(w.graph.steps[0].branches[0].match).toBe("any");
    expect(w.graph.steps[0].branches[1].match).toBeUndefined();
    expect(w.settings.trigger.match).toBe("any");
  });
});
