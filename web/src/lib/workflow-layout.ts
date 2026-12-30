import { AUTOMATION } from "../../../shared/config";
import { nextsOf, type Step, type WorkflowGraph } from "../../../shared/workflow";

// Automatic layout of a workflow on the canvas, from top to bottom: nothing is placed by hand, nothing is saved.
// The trigger card on top, each step below the one that leads to it, the exits of a step side by side (branches),
// a step reached by several paths centered under them, a way back up (loop) drawn on the side. A short wait is a
// pill on the link. An exit that leads nowhere ends with a "+" to add the next step.

const C = AUTOMATION.canvas;

// Where a link starts: the trigger, or one exit of a step (nextsOf keys, "branch:i" and "default" for a condition).
export interface Exit {
  stepId: string | null;
  key: string;
}

export type LayoutNode =
  | { kind: "trigger"; key: string; x: number; y: number; w: number; h: number }
  | { kind: "step"; key: string; step: Step; pill: boolean; x: number; y: number; w: number; h: number; order: number }
  | { kind: "add"; key: string; exit: Exit; x: number; y: number; w: number; h: number };

export interface LayoutEdge {
  key: string;
  from: string;
  to: string;
  exit: Exit;
  // Branch label (condition, wait for an event): set by the screen from the exit.
  back: boolean;
  // Path in canvas coordinates (SVG "d"), the place of a label and of the "+" that inserts a step.
  d: string;
  label: { x: number; y: number } | null;
  insert: { x: number; y: number } | null;
}

export interface Layout {
  nodes: LayoutNode[];
  edges: LayoutEdge[];
  width: number;
  height: number;
}

// Exits of a step with their target (null: leads nowhere yet).
export function exitsOf(step: Step): { key: string; next: string | null }[] {
  if (step.type === "condition") return [...step.branches.map((b, i) => ({ key: `branch:${i}`, next: b.next })), { key: "default", next: step.defaultNext }];
  return nextsOf(step);
}

// A wait with one exit (a duration, a date of the record) is drawn as a pill on the link.
const isPill = (s: Step) => s.type === "wait" && s.wait.mode !== "event";

const sizeOf = (s: Step) => (isPill(s) ? { w: C.pillWidth, h: C.pillHeight } : { w: C.cardWidth, h: C.cardHeight });

export function layoutWorkflow(graph: WorkflowGraph): Layout {
  const byId = new Map(graph.steps.map((s) => [s.id, s]));
  type Raw = { key: string; size: { w: number; h: number }; make: (x: number, y: number) => LayoutNode };
  const raw = new Map<string, Raw>();
  const children = new Map<string, { to: string; exit: Exit }[]>();
  // Nodes and links: the trigger, every step, a "+" at each exit that leads nowhere.
  raw.set("trigger", {
    key: "trigger",
    size: { w: C.cardWidth, h: C.cardHeight },
    make: (x, y) => ({ kind: "trigger", key: "trigger", x, y, w: C.cardWidth, h: C.cardHeight }),
  });
  const addAt = (exit: Exit) => {
    const key = `add:${exit.stepId ?? "trigger"}:${exit.key}`;
    raw.set(key, { key, size: { w: C.addSize, h: C.addSize }, make: (x, y) => ({ kind: "add", key, exit, x, y, w: C.addSize, h: C.addSize }) });
    return key;
  };
  const target = (next: string | null, exit: Exit) => (next && byId.has(next) ? next : addAt(exit));
  const startExit: Exit = { stepId: null, key: "start" };
  children.set("trigger", [{ to: target(graph.start, startExit), exit: startExit }]);
  graph.steps.forEach((s, order) => {
    const size = sizeOf(s);
    raw.set(s.id, { key: s.id, size, make: (x, y) => ({ kind: "step", key: s.id, step: s, pill: isPill(s), x, y, ...size, order }) });
    children.set(
      s.id,
      exitsOf(s).map((e) => {
        const exit = { stepId: s.id, key: e.key };
        return { to: target(e.next, exit), exit };
      }),
    );
  });

  // Depth-first walk from the trigger, then from each step never reached (drawn to the right): a link to a node
  // still on the walk goes back up.
  const state = new Map<string, 1 | 2>();
  const back = new Set<string>();
  const firstParent = new Map<string, string>();
  const post: string[] = [];
  const roots: string[] = [];
  const walk = (k: string) => {
    state.set(k, 1);
    for (const c of children.get(k) ?? []) {
      const ek = `${k}>${c.exit.key}`;
      if (state.get(c.to) === 1) back.add(ek);
      else if (!state.has(c.to)) {
        firstParent.set(c.to, k);
        walk(c.to);
      }
    }
    state.set(k, 2);
    post.push(k);
  };
  for (const k of ["trigger", ...graph.steps.map((s) => s.id)])
    if (!state.has(k)) {
      roots.push(k);
      walk(k);
    }
  const order = [...post].reverse();
  const forwardParents = new Map<string, string[]>();
  for (const [k, list] of children)
    for (const c of list) if (!back.has(`${k}>${c.exit.key}`)) forwardParents.set(c.to, [...(forwardParents.get(c.to) ?? []), k]);

  // Rank: the longest path from the top (a step reached by several paths sits under the longest one).
  const rank = new Map<string, number>();
  for (const k of order) {
    const ps = forwardParents.get(k) ?? [];
    rank.set(k, ps.length ? Math.max(...ps.map((p) => (rank.get(p) ?? 0) + 1)) : 0);
  }
  // Columns: each step under the step that first leads to it (exits in order, branches side by side, a parent
  // centered over its children); the other links to it come from the side.
  // A step with several exits keeps one column per exit: an exit that joins a step placed elsewhere (or the same
  // step as an earlier exit) gets an empty lane of its own, where its label sits.
  const laneKey = (k: string, exit: Exit) => `lane:${k}:${exit.key}`;
  const treeChildren = (k: string) => {
    const list = children.get(k) ?? [];
    const out: string[] = [];
    for (const c of list) {
      if (back.has(`${k}>${c.exit.key}`)) continue;
      if (firstParent.get(c.to) === k && !out.includes(c.to)) out.push(c.to);
      else if (list.length > 1) out.push(laneKey(k, c.exit));
    }
    return out;
  };
  // Width in columns: a card takes one, a "+" at the end of a path or a lane a narrower one, a parent the sum of
  // its children.
  const width = new Map<string, number>();
  const widthOf = (k: string): number => {
    if (!width.has(k)) {
      const own = k.startsWith("add:") || k.startsWith("lane:") ? C.addColumns : 1;
      width.set(
        k,
        Math.max(
          own,
          treeChildren(k).reduce((a, c) => a + widthOf(c), 0),
        ),
      );
    }
    return width.get(k)!;
  };
  const unit = C.cardWidth + C.columnGap;
  const x = new Map<string, number>();
  const place = (k: string, left: number) => {
    x.set(k, (left + widthOf(k) / 2) * unit);
    // Children narrower than their parent are centered under it.
    const kids = treeChildren(k);
    let acc = left + (widthOf(k) - kids.reduce((a, c) => a + widthOf(c), 0)) / 2;
    for (const c of kids) {
      place(c, acc);
      acc += widthOf(c);
    }
  };
  // The steps never reached form groups to the right.
  roots.reduce((left, root) => {
    place(root, left);
    return left + widthOf(root);
  }, 0);

  // Vertical place of each rank: the tallest node of the rank, then a gap.
  const ranks = Math.max(0, ...rank.values()) + 1;
  const rankH = Array.from({ length: ranks }, () => 0);
  for (const [k, r] of rank) rankH[r] = Math.max(rankH[r], raw.get(k)!.size.h);
  const rankY: number[] = [];
  rankH.reduce((y, h, i) => {
    rankY[i] = y;
    return y + h + C.rankGap;
  }, 0);

  // Nodes: centers in x, tops aligned per rank (a smaller node centered in its rank).
  // A lane counts as a column as wide as its label can be.
  const lanes = [...x.keys()].filter((k) => k.startsWith("lane:"));
  const laneHalf = (C.addColumns * unit) / 2;
  const minX = Math.min(...[...raw.keys()].map((k) => (x.get(k) ?? 0) - raw.get(k)!.size.w / 2), ...lanes.map((k) => x.get(k)! - laneHalf));
  const nodes = new Map<string, LayoutNode>();
  for (const [k, r] of raw) {
    const cx = (x.get(k) ?? 0) - minX;
    const rk = rank.get(k) ?? 0;
    nodes.set(k, r.make(cx - r.size.w / 2, rankY[rk] + (rankH[rk] - r.size.h) / 2));
  }

  // Links: down from the bottom of the source, across, down into the top of the target. A way back goes out on the
  // right and comes back into the right side of its target.
  const edges: LayoutEdge[] = [];
  const maxRight = Math.max(...[...nodes.values()].map((n) => n.x + n.w), ...lanes.map((k) => x.get(k)! - minX + laneHalf));
  for (const [k, list] of children) {
    const a = nodes.get(k)!;
    for (const c of list) {
      const b = nodes.get(c.to)!;
      const isBack = back.has(`${k}>${c.exit.key}`);
      const key = `${k}>${c.exit.key}`;
      const sx = a.x + a.w / 2;
      const sy = a.y + a.h;
      const tx = b.x + b.w / 2;
      const ty = b.y;
      if (isBack) {
        const lx = Math.max(a.x + a.w, b.x + b.w, maxRight) + C.columnGap / 2 + edges.filter((e) => e.back).length * 10;
        const ay = a.y + a.h / 2;
        const by = b.y + b.h / 2;
        edges.push({
          key,
          from: k,
          to: c.to,
          exit: c.exit,
          back: true,
          d: `M ${a.x + a.w} ${ay} H ${lx} V ${by} H ${b.x + b.w}`,
          label: { x: lx, y: (ay + by) / 2 },
          insert: null,
        });
        continue;
      }
      // A link to the next rank, or to the step it placed: the turn just below the source (branches fan out), the
      // label on the way down to the target. Another link: the turn just above the target, the label below the source.
      const lane = x.get(laneKey(k, c.exit));
      if (lane !== undefined) {
        // Its own lane: out of the source, down the lane under its label, into the top of the target.
        const lx = lane - minX;
        const out = sy + C.rankGap * 0.25;
        const join = ty - C.rankGap * 0.25;
        edges.push({
          key,
          from: k,
          to: c.to,
          exit: c.exit,
          back: false,
          d: `M ${sx} ${sy} V ${out} H ${lx} V ${join} H ${tx} V ${ty}`,
          label: { x: lx, y: out + C.labelGap },
          insert: null,
        });
        continue;
      }
      const below = firstParent.get(c.to) === k || (rank.get(c.to) ?? 0) - (rank.get(k) ?? 0) <= 1;
      const turn = below ? sy + C.rankGap * 0.25 : ty - C.rankGap * 0.25;
      const d = sx === tx ? `M ${sx} ${sy} V ${ty}` : `M ${sx} ${sy} V ${turn} H ${tx} V ${ty}`;
      // A step with several exits names each of them.
      const labelled = list.length > 1;
      const tree = firstParent.get(c.to) === k;
      const toAdd = b.kind === "add";
      edges.push({
        key,
        from: k,
        to: c.to,
        exit: c.exit,
        back: false,
        d,
        // A link to a step placed by another one shares its way in: its label on its own horizontal part, no "+".
        label: !labelled ? null : tree ? { x: tx, y: turn + C.labelGap } : sx !== tx ? { x: (sx + tx) / 2, y: turn } : { x: sx, y: sy + C.labelGap },
        insert: toAdd || !tree ? null : { x: tx, y: labelled || sx !== tx ? ty - C.labelGap : (sy + ty) / 2 },
      });
    }
  }
  const all = [...nodes.values()];
  return {
    nodes: all,
    edges,
    width: Math.max(...all.map((n) => n.x + n.w), maxRight + (edges.some((e) => e.back) ? C.columnGap * 2 : 0)),
    height: Math.max(...all.map((n) => n.y + n.h)),
  };
}
