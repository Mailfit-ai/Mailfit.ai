import { describe, expect, it } from "vitest";
import { AUTOMATION } from "../shared/config.js";
import { linkShown, type WorkflowGraph } from "../shared/workflow.js";
import { layoutWorkflow } from "../web/src/lib/workflow-layout.js";
import { conditionsText } from "../web/src/screens/workflow-names.js";

// Canvas of a workflow: each path of a condition keeps its own column and its label, even when several paths lead
// to the same step (or lead nowhere yet); two labels never sit on each other.

const C = AUTOMATION.canvas;

// A condition with `branches` branches, each path (branches, then "Otherwise") going to `to(i)`.
function graph(branches: number, to: (i: number) => string | null): WorkflowGraph {
  return {
    start: "c",
    steps: [
      {
        id: "c",
        type: "condition",
        branches: Array.from({ length: branches }, (_, i) => ({ label: "", conditions: [], next: to(i) })),
        defaultNext: to(branches),
      },
      { id: "fin", type: "exit" },
      { id: "autre", type: "exit" },
    ],
  };
}

function labels(g: WorkflowGraph) {
  return layoutWorkflow(g)
    .edges.filter((e) => e.from === "c" && e.label)
    .map((e) => e.label!);
}

// Two labels at the same height are at least a label apart: they can never overlap.
function apart(list: { x: number; y: number }[]) {
  for (let i = 0; i < list.length; i++)
    for (let j = i + 1; j < list.length; j++)
      if (Math.abs(list[i].y - list[j].y) < 20) expect(Math.abs(list[i].x - list[j].x)).toBeGreaterThanOrEqual(C.labelMaxWidth);
}

describe("labels of the paths of a condition", () => {
  for (const paths of [2, 3, 4]) {
    it(`${paths} paths to the same step: one label each, side by side`, () => {
      const l = labels(graph(paths - 1, () => "fin"));
      expect(l).toHaveLength(paths);
      expect(new Set(l.map((p) => p.x)).size).toBe(paths);
      apart(l);
    });
    it(`${paths} paths leading nowhere yet, or mixed: one label each`, () => {
      for (const g of [graph(paths - 1, () => null), graph(paths - 1, (i) => (i % 2 ? "fin" : null)), graph(paths - 1, (i) => (i ? "fin" : "autre"))]) {
        const l = labels(g);
        expect(l).toHaveLength(paths);
        apart(l);
      }
    });
  }

  it("the lanes stay inside the drawing", () => {
    const lay = layoutWorkflow(graph(3, () => "fin"));
    for (const e of lay.edges)
      if (e.label) {
        expect(e.label.x - C.labelMaxWidth / 2).toBeGreaterThanOrEqual(-C.columnGap);
        expect(e.label.x + C.labelMaxWidth / 2).toBeLessThanOrEqual(lay.width + C.columnGap);
      }
  });

  it("a link is shown by its domain and its path", () => {
    expect(linkShown("https://www.atelier.example/tarifs/?utm_source=x#haut")).toBe("atelier.example/tarifs");
    expect(linkShown("atelier.example/offre")).toBe("atelier.example/offre");
    const text = conditionsText([{ id: "clickedLink", params: { url: "https://atelier.example/demarrer" } }], "all", { templates: [] } as never);
    expect(text).toContain("atelier.example/demarrer");
    expect(text).not.toContain("https://");
  });
});
