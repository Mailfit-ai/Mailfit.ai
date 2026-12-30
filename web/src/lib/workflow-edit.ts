import { reachableSteps, type Step, type WorkflowGraph } from "../../../shared/workflow";
import { exitsOf, type Exit } from "./workflow-layout";

// Changes made on the canvas: add a step at an exit (between two steps or at the end of a path), remove a step (what
// led to it leads to what followed it), duplicate a step, move it up or down its path, link an empty exit to a step.
// Pure functions: the screen keeps the graph. None of them leaves a step that no path reaches (the server refuses it).

// What the "+" menu offers: every kind of step the engine runs, a wait and a condition in their usual forms.
export const ADD_KINDS = ["send", "waitDuration", "waitDate", "waitEvent", "condition", "branches", "update", "exit"] as const;
export type AddKind = (typeof ADD_KINDS)[number];

const newId = (graph: WorkflowGraph, prefix: string) => {
  for (let i = 1; ; i++) if (!graph.steps.some((s) => s.id === `${prefix}${i}`)) return `${prefix}${i}`;
};

function blankStep(kind: AddKind, id: string, next: string | null): Step {
  switch (kind) {
    case "send":
      return { id, type: "send", templateId: "", variables: {}, next };
    case "waitDuration":
      return { id, type: "wait", wait: { mode: "duration", amount: 1, unit: "days" }, next };
    case "waitDate":
      return { id, type: "wait", wait: { mode: "date", trait: "", offsetDays: 0, hour: 9 }, next };
    case "waitEvent":
      return { id, type: "wait", wait: { mode: "event", event: "", amount: 3, unit: "days" }, next, timeoutNext: null };
    case "condition":
      return { id, type: "condition", branches: [{ label: "", conditions: [], next }], defaultNext: null };
    case "branches":
      return {
        id,
        type: "condition",
        branches: [
          { label: "", conditions: [], next },
          { label: "", conditions: [], next: null },
        ],
        defaultNext: null,
      };
    case "update":
      return { id, type: "update", trait: "", value: "", next };
    case "exit":
      return { id, type: "exit" };
  }
}

const prefixOf = (kind: AddKind) => (kind.startsWith("wait") ? "wait" : kind === "branches" ? "condition" : kind);

// The step an exit leads to (null: nowhere).
function targetOf(graph: WorkflowGraph, exit: Exit): string | null {
  if (exit.stepId === null) return graph.start;
  const s = graph.steps.find((x) => x.id === exit.stepId);
  return s ? (exitsOf(s).find((e) => e.key === exit.key)?.next ?? null) : null;
}

function withNext(step: Step, key: string, next: string | null): Step {
  if (key.startsWith("branch:") && step.type === "condition") {
    const i = Number(key.slice("branch:".length));
    return { ...step, branches: step.branches.map((b, j) => (j === i ? { ...b, next } : b)) };
  }
  if ((key === "default" || key === "defaultNext") && step.type === "condition") return { ...step, defaultNext: next };
  if (key === "timeoutNext" && step.type === "wait") return { ...step, timeoutNext: next };
  if (step.type === "exit" || step.type === "condition") return step;
  return { ...step, next };
}

// Points an exit (or the trigger) to a step.
export function setExit(graph: WorkflowGraph, exit: Exit, next: string | null): WorkflowGraph {
  if (exit.stepId === null) return { ...graph, start: next };
  return { ...graph, steps: graph.steps.map((s) => (s.id === exit.stepId ? withNext(s, exit.key, next) : s)) };
}

// A new step at an exit: what the exit led to now follows the new step (its first exit). An exit step only ends a
// path: at an exit that leads somewhere, it is not offered.
export function insertStep(graph: WorkflowGraph, exit: Exit, kind: AddKind): { graph: WorkflowGraph; id: string } {
  const id = newId(graph, prefixOf(kind));
  const after = targetOf(graph, exit);
  if (kind === "exit" && after) return { graph, id: "" };
  const step = blankStep(kind, id, kind === "exit" ? null : after);
  const added = { ...graph, steps: [...graph.steps, step] };
  return { graph: setExit(added, exit, id), id };
}

// The exits of a step that lead to another step: more than one (branches filled, an event wait with both paths),
// removing the step means choosing the one that goes on.
export function filledExits(graph: WorkflowGraph, id: string): { key: string; next: string }[] {
  const step = graph.steps.find((s) => s.id === id);
  const ids = new Set(graph.steps.map((s) => s.id));
  return step ? exitsOf(step).filter((e): e is { key: string; next: string } => !!e.next && e.next !== id && ids.has(e.next)) : [];
}

// Removes a step: what led to it now leads to what followed it by the exit kept (by default the first one that leads
// somewhere). The steps only the other exits reached go with it (a step also reached another way stays); steps
// that no path reached before stay as they were. `removed`: the ids taken away, the step first.
export function removeStep(graph: WorkflowGraph, id: string, keep?: string): { graph: WorkflowGraph; removed: string[] } {
  const step = graph.steps.find((s) => s.id === id);
  if (!step) return { graph, removed: [] };
  const filled = filledExits(graph, id);
  const follow = (keep ? filled.find((e) => e.key === keep) : filled[0])?.next ?? null;
  const relink = (v: string | null) => (v === id ? follow : v);
  const before = reachableSteps(graph);
  const linked: WorkflowGraph = {
    start: relink(graph.start),
    steps: graph.steps.filter((s) => s.id !== id).map((s) => exitsOf(s).reduce((acc, e) => (e.next === id ? withNext(acc, e.key, relink(e.next)) : acc), s)),
  };
  const after = reachableSteps(linked);
  const gone = new Set(linked.steps.filter((s) => before.has(s.id) && !after.has(s.id)).map((s) => s.id));
  return { graph: { ...linked, steps: linked.steps.filter((s) => !gone.has(s.id)) }, removed: [id, ...gone] };
}

// A step with a single way out (an email, an update, a wait for a duration or a date): it can be duplicated and moved.
const single = (s: Step | undefined): s is Extract<Step, { next: string | null }> & { type: "send" | "update" | "wait" } =>
  !!s && (s.type === "send" || s.type === "update" || (s.type === "wait" && s.wait.mode !== "event"));

// A copy right after the step.
export function duplicateStep(graph: WorkflowGraph, id: string): { graph: WorkflowGraph; id: string } | null {
  const s = graph.steps.find((x) => x.id === id);
  if (!single(s)) return null;
  const copyId = newId(graph, s.id.replace(/\d+$/, "") || s.type);
  const copy = { ...structuredClone(s), id: copyId, next: s.next } as Step;
  return {
    graph: { ...graph, steps: graph.steps.flatMap((x) => (x.id === id ? [{ ...s, next: copyId }, copy] : [x])) },
    id: copyId,
  };
}

// Exits (the trigger included) that lead to a step.
function incoming(graph: WorkflowGraph, id: string): Exit[] {
  const out: Exit[] = graph.start === id ? [{ stepId: null, key: "start" }] : [];
  for (const s of graph.steps) for (const e of exitsOf(s)) if (e.next === id) out.push({ stepId: s.id, key: e.key });
  return out;
}

// Moves a step one place up (before the step that leads to it) or down (after the step it leads to), inside the
// same path: both steps have a single way out and a single way in. null: not possible here.
export function moveStep(graph: WorkflowGraph, id: string, dir: "up" | "down"): WorkflowGraph | null {
  const byId = new Map(graph.steps.map((s) => [s.id, s]));
  const s = byId.get(id);
  if (!single(s)) return null;
  if (dir === "down") return s.next ? moveStep(graph, s.next, "up") : null;
  const into = incoming(graph, id);
  if (into.length !== 1 || into[0].stepId === null) return null;
  const p = byId.get(into[0].stepId);
  if (!single(p) || p.next !== id) return null;
  const intoP = incoming(graph, p.id);
  if (intoP.length !== 1) return null;
  // in -> p -> s -> after  becomes  in -> s -> p -> after
  const after = s.next;
  if (after === p.id) return null;
  const swapped: WorkflowGraph = {
    ...graph,
    steps: graph.steps.map((x) => (x.id === p.id ? { ...p, next: after } : x.id === id ? { ...s, next: p.id } : x)),
  };
  return setExit(swapped, intoP[0], id);
}

export const canDuplicate = (graph: WorkflowGraph, id: string) => single(graph.steps.find((s) => s.id === id));

// The steps a journey can go through before reaching a step (from the trigger, every exit followed).
export function stepsBefore(graph: WorkflowGraph, stepId: string): Step[] {
  const byId = new Map(graph.steps.map((s) => [s.id, s]));
  const reached = reachableSteps(graph);
  const leadsTo = (from: string) => {
    const seen = new Set<string>();
    const stack = exitsOf(byId.get(from)!).flatMap((e) => (e.next ? [e.next] : []));
    while (stack.length) {
      const id = stack.pop()!;
      if (id === stepId) return true;
      const s = byId.get(id);
      if (!s || seen.has(id)) continue;
      seen.add(id);
      for (const e of exitsOf(s)) if (e.next) stack.push(e.next);
    }
    return false;
  };
  return graph.steps.filter((s) => s.id !== stepId && reached.has(s.id) && leadsTo(s.id));
}
