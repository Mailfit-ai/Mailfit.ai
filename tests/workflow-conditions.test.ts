import { afterEach, describe, expect, it } from "vitest";
import { DemoProvider } from "../server/ai/provider.js";
import { systemContext } from "../server/accounts/service.js";
import { automationIdle } from "../server/automation/engine.js";
import { testCondition, testMatch, type Facts } from "../server/automation/conditions.js";
import { AUTOMATION, UNSUBSCRIBE } from "../shared/config.js";
import { conditionBlocks, linkKey, linkMatches, offeredLinks, withBlocks, type Condition } from "../shared/workflow.js";
import { conditionsText } from "../web/src/screens/workflow-names.js";
import { stepsBefore } from "../web/src/lib/workflow-edit.js";
import { t } from "../web/src/i18n/index.js";
import { makeWorld, type Client, type World } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";

// Conditions added on 24/12: "A cliqué sur le lien" (clicked the link) and blocks of conditions, (A and B) or
// (C and D), one level only. A list saved before blocks loads, reads and decides exactly as before.

let world: World | undefined;
afterEach(async () => {
  await automationIdle();
  await world?.close();
  world = undefined;
});

const clock = Date.parse("2026-12-24T10:00:00Z");
async function ready(): Promise<Client> {
  world = await makeWorld({ ai: new DemoProvider(fixtures()), deps: { now: () => new Date(clock) }, runtime: { featuresForce: ["automation"] } });
  const c = world.client();
  await c.register("owner@example.com", { name: "Exemple SAS" });
  return c;
}

const f = (extra: Partial<Facts> = {}): Facts => ({
  email: "jeanne@atelier-lumiere.fr",
  now: new Date("2026-12-23T10:00:00Z"),
  tz: "Europe/Paris",
  traits: {},
  runId: "run_x",
  workflowId: "wf_x",
  enteredAt: new Date("2026-12-20T10:00:00Z"),
  salt: "c1",
  ctx: null,
  sim: {},
  ...extra,
});

const link = (url: string): Condition => ({ id: "clickedLink", params: { url } });
const yes: Condition = { id: "addressType", params: { types: ["professional"] } };
const no: Condition = { id: "addressType", params: { types: ["personal"] } };

describe("clicked the link", () => {
  it("contains the typed text, case and tracking parameters ignored", () => {
    const clicked = "https://www.Atelier.example/Tarifs/?utm_source=mailfit&utm_medium=email&fbclid=abc#haut";
    expect(linkKey(clicked)).toBe("atelier.example/tarifs");
    expect(linkMatches(clicked, "atelier.example/tarifs")).toBe(true);
    expect(linkMatches(clicked, "HTTPS://ATELIER.EXAMPLE/TARIFS")).toBe(true);
    expect(linkMatches(clicked, "/tarifs")).toBe(true);
    expect(linkMatches(clicked, "atelier.example/tarifs?utm_campaign=noel")).toBe(true);
    expect(linkMatches(clicked, "atelier.example/contact")).toBe(false);
    // Other parameters count: they say which link.
    expect(linkMatches("https://atelier.example/offre?code=noel", "offre?code=noel")).toBe(true);
    expect(linkMatches("https://atelier.example/offre?code=ete", "offre?code=noel")).toBe(false);
    // Nothing typed: never true.
    expect(linkMatches(clicked, "")).toBe(false);
    expect(linkMatches(clicked, "   ")).toBe(false);
  });

  it("the unsubscribe link is never offered and never counts", () => {
    const unsub = `https://app.example${UNSUBSCRIBE.path}/tok123?c=promo`;
    expect(linkMatches(unsub, "app.example")).toBe(false);
    expect(
      offeredLinks([unsub, "https://atelier.example/a?utm_source=x", "https://atelier.example/a", "https://x.example/{{code}}", "mailto:a@b.example"]),
    ).toEqual(["https://atelier.example/a?utm_source=x"]);
  });

  it("condition: true, false, in the simulation", () => {
    expect(testCondition(link("atelier.example/tarifs"), f({ sim: { clickedLinks: ["https://atelier.example/tarifs?utm_source=x"] } }))).toBe(true);
    expect(testCondition(link("atelier.example/tarifs"), f({ sim: { clickedLinks: ["https://atelier.example/contact"] } }))).toBe(false);
    expect(testCondition(link("atelier.example/tarifs"), f({ sim: {} }))).toBe(false);
    expect(testCondition(link(""), f({ sim: { clickedLinks: ["https://atelier.example/tarifs"] } }))).toBe(false);
  });

  it("condition: the clicks recorded for the emails of this journey only", async () => {
    const c = await ready();
    const acc = await c.ok("GET", "/api/account");
    const ctx = systemContext(world!.services, acc.workspace.id, "system")!;
    const db = world!.db.$client;
    const ws = acc.workspace.id;
    const sendRow = db.prepare(
      "INSERT INTO api_model_sends (id, workspace_id, model_id, cohort_id, email, status, created_at, source, run_id) VALUES (?, ?, ?, 'c1', ?, 'sent', ?, 'workflow', ?)",
    );
    const click = db.prepare(
      "INSERT INTO send_events (workspace_id, newsletter_id, cohort_id, email, type, at, provider_event_id, detail) VALUES (?, ?, 'c1', ?, 'clicked', ?, ?, ?)",
    );
    sendRow.run("s1", ws, "tpl_a", "lea@forge.example", "2026-12-24T09:00:00Z", "run_1");
    click.run(ws, "tpl_a", "lea@forge.example", "2026-12-24T09:30:00Z", "p1", "https://forge.example/Offre?utm_source=mailfit");
    click.run(ws, "tpl_a", "lea@forge.example", "2026-12-24T09:31:00Z", "p2", `https://app.example${UNSUBSCRIBE.path}/tok`);
    // Another journey's email, clicked: not this journey.
    sendRow.run("s2", ws, "tpl_b", "lea@forge.example", "2026-12-24T09:00:00Z", "run_2");
    click.run(ws, "tpl_b", "lea@forge.example", "2026-12-24T09:40:00Z", "p3", "https://forge.example/contact");
    const real = (runId: string) => f({ email: "lea@forge.example", runId, ctx, sim: undefined });
    expect(testCondition(link("forge.example/offre"), real("run_1"))).toBe(true);
    expect(testCondition(link("FORGE.example/OFFRE/"), real("run_1"))).toBe(true);
    expect(testCondition(link("forge.example/contact"), real("run_1"))).toBe(false);
    expect(testCondition(link("app.example"), real("run_1"))).toBe(false);
    expect(testCondition(link("forge.example/contact"), real("run_2"))).toBe(true);
    // The suivi existant (any click of the journey) is unchanged.
    expect(testCondition({ id: "clickedJourney", params: {} }, real("run_1"))).toBe(true);
  });
});

describe("blocks of conditions", () => {
  const A = (v: boolean, block?: number): Condition => ({ ...(v ? yes : no), ...(block ? { block } : {}) });
  it("the four combinations: AND inside and OR between, OR inside and AND between", () => {
    // (A and B) or (C and D)
    expect(testMatch([A(true), A(true), A(false, 1), A(false, 1)], "all", f())).toBe(true);
    expect(testMatch([A(true), A(false), A(true, 1), A(true, 1)], "all", f())).toBe(true);
    expect(testMatch([A(true), A(false), A(false, 1), A(true, 1)], "all", f())).toBe(false);
    expect(testMatch([A(true), A(false), A(false, 1), A(true, 1)], undefined, f())).toBe(false);
    // (A or B) and (C or D)
    expect(testMatch([A(false), A(true), A(true, 1), A(false, 1)], "any", f())).toBe(true);
    expect(testMatch([A(false), A(true), A(false, 1), A(false, 1)], "any", f())).toBe(false);
    expect(testMatch([A(false), A(false), A(true, 1), A(true, 1)], "any", f())).toBe(false);
    expect(testMatch([A(true), A(true), A(true, 1), A(true, 1)], "any", f())).toBe(true);
  });

  it("a list saved before blocks decides as before", () => {
    for (const list of [[A(true), A(false)], [A(true), A(true)], [A(false), A(false)], []])
      for (const match of [undefined, "all", "any"] as const) {
        const before = match === "any" && list.length ? list.some((c) => testCondition(c, f())) : list.every((c) => testCondition(c, f()));
        expect(testMatch(list, match, f())).toBe(before);
      }
  });

  it("numbering: blocks compacted, a single block carries no number", () => {
    expect(withBlocks(conditionBlocks([A(true, 3), A(false), A(true, 3)]))).toEqual([A(false), A(true, 1), A(true, 1)]);
    expect(withBlocks([[], [A(true)]])).toEqual([A(true)]);
    expect(conditionBlocks([A(true), A(false)])).toHaveLength(1);
  });

  it("read as one sentence, no brackets, no identifier", () => {
    const C = t.automation.wf.conditions;
    const data = { templates: [] } as never;
    const one = conditionsText([yes, no], "any", data);
    expect(one).toBe([yes, no].map((c) => conditionsText([c], undefined, data)).join(C.orJoin));
    const two = conditionsText([yes, link("atelier.example/tarifs"), { ...no, block: 1 }], "all", data);
    expect(two).toContain(C.blocksOrJoin);
    expect(two).toContain("atelier.example/tarifs");
    // The only brackets are those of a label ("Personal (Gmail, Outlook...)"), never around a block.
    expect(two.replace(C.blocksOrJoin, "|")).not.toMatch(/[[\]{}]|clickedLink|addressType|\(Address|\)\|/);
  });
});

describe("saving, checklist, simulation", () => {
  it("a workflow in the former format is saved, read and simulated exactly as before", async () => {
    const c = await ready();
    const branches = [
      { label: "Pro", conditions: [yes, { id: "country", params: { values: ["fr"] } }], match: "any", next: "fin" },
      { label: "Perso", conditions: [no], next: "fin" },
    ];
    const settings = { trigger: { event: "user.signed_up", conditions: [yes, no], match: "any" } };
    const w = await c.ok("POST", "/api/workflows", {
      name: "Ancien",
      settings,
      graph: {
        start: "c",
        steps: [
          { id: "c", type: "condition", branches, defaultNext: "fin" },
          { id: "fin", type: "exit" },
        ],
      },
    });
    expect(w.graph.steps[0].branches).toEqual(branches);
    expect(w.settings.trigger).toEqual(settings.trigger);
    expect(JSON.stringify(w.graph)).not.toContain('"block"');
    const sim = await c.ok("POST", `/api/workflows/${w.id}/simulate`, { email: "jeanne@atelier-lumiere.example" });
    expect(sim.timeline.find((x: any) => x.kind === "branch").detail.branch).toBe(0);
    const perso = await c.ok("POST", `/api/workflows/${w.id}/simulate`, { email: "jeanne@gmail.com" });
    expect(perso.timeline.find((x: any) => x.kind === "branch").detail.branch).toBe(1);
  });

  it("blocks: saved, limits, the trigger refuses the link, a link left empty blocks the activation", async () => {
    const c = await ready();
    const L = AUTOMATION.workflow.conditionBlocks;
    const graph = (conditions: unknown[]) => ({
      start: "c",
      steps: [
        { id: "c", type: "condition", branches: [{ label: "", conditions, next: "fin" }], defaultNext: "fin" },
        { id: "fin", type: "exit" },
      ],
    });
    const w = await c.ok("POST", "/api/workflows", { name: "Blocs", graph: graph([yes, { ...link(""), block: 5 }, { ...no, block: 2 }]) });
    expect(w.graph.steps[0].branches[0].conditions).toEqual([yes, { ...no, block: 1 }, { id: "clickedLink", params: {}, block: 2 }]);
    const full = Array.from({ length: L.max }, (_, b) => Array.from({ length: L.conditionsEach }, () => ({ ...yes, block: b })));
    expect((await c.call("PATCH", `/api/workflows/${w.id}`, { graph: graph(full.flat()), version: w.version })).status).toBe(200);
    const again = await c.ok("GET", `/api/workflows/${w.id}`);
    expect((await c.call("PATCH", `/api/workflows/${w.id}`, { graph: graph([...full.flat(), { ...yes, block: L.max }]), version: again.version })).status).toBe(
      400,
    );
    expect(
      (await c.call("PATCH", `/api/workflows/${w.id}`, { graph: graph(Array.from({ length: L.conditionsEach + 1 }, () => yes)), version: again.version }))
        .status,
    ).toBe(400);
    expect(
      (await c.call("PATCH", `/api/workflows/${w.id}`, { settings: { trigger: { event: "x", conditions: [link("a")] } }, version: again.version })).status,
    ).toBe(400);
    // Empty link: blocking point that names the step; filled: the point is green.
    const empty = await c.ok("PATCH", `/api/workflows/${w.id}`, { graph: graph([link("")]), version: again.version });
    expect(empty.checklist.items.find((i: any) => i.id === "links")).toMatchObject({ ok: false, detail: { steps: ["c"] } });
    const filled = await c.ok("PATCH", `/api/workflows/${w.id}`, { graph: graph([link("atelier.example/tarifs")]), version: empty.version });
    expect(filled.checklist.items.find((i: any) => i.id === "links")).toMatchObject({ ok: true });
    // Simulation: clicked, or not.
    const clicked = await c.ok("POST", `/api/workflows/${w.id}/simulate`, { clickedLinks: ["https://atelier.example/tarifs?utm_source=x"] });
    expect(clicked.timeline.find((x: any) => x.kind === "branch").detail.branch).toBe(0);
    const not = await c.ok("POST", `/api/workflows/${w.id}/simulate`, { clickedLinks: [] });
    expect(not.timeline.find((x: any) => x.kind === "branch").detail.branch).toBe(-1);
  });

  it("the links offered are those of the emails sent before the condition", () => {
    const g = {
      start: "m1",
      steps: [
        { id: "m1", type: "send" as const, templateId: "a", next: "c" },
        { id: "c", type: "condition" as const, branches: [{ label: "", conditions: [], next: "m2" }], defaultNext: "fin" },
        { id: "m2", type: "send" as const, templateId: "b", next: "fin" },
        { id: "fin", type: "exit" as const },
      ],
    };
    expect(stepsBefore(g, "c").map((s) => s.id)).toEqual(["m1"]);
    expect(stepsBefore(g, "fin").map((s) => s.id)).toEqual(["m1", "c", "m2"]);
  });
});
