import type { Checklist, Condition, EditorData, Step, WorkflowGraph } from "../lib/automation";
import type { Exit } from "../lib/workflow-layout";
import { attrName, fieldValues, fmt, plural, readableTags, t } from "../i18n";
import { conditionBlocks, CONDITIONS, linkShown, type MatchMode } from "../../../shared/workflow";
import { eventLabel } from "../components/event-combobox";

// What the editor says about a step, a condition or an exit, in words: the canvas, the panel, the checklist and the
// removal dialog read the same names. No identifier is ever shown.

const W = () => t.automation.wf;

// A duration with its unit, plural by language ("1 jour", "3 jours").
function durationText(amount: number, unit: string): string {
  const u = W().steps.unitForms[unit];
  return u ? plural(amount, u) : `${amount} ${unit}`;
}

export const stepTitle = (s: Step) => s.label || (s.type === "wait" && s.wait.mode === "event" ? W().steps.waitMode.event : W().steps.types[s.type]);

// One line under the title of a card: what the step does; missing: a field still to fill.
export function stepSummary(s: Step, data: EditorData): { text: string; missing: boolean } {
  const S = W().steps;
  const K = W().canvas;
  switch (s.type) {
    case "send": {
      const tpl = data.templates.find((m) => m.id === s.templateId);
      return tpl ? { text: readableTags(tpl.subject, tpl.variables) || tpl.name, missing: false } : { text: S.templateNone, missing: true };
    }
    case "wait":
      if (s.wait.mode === "duration") return { text: durationText(s.wait.amount, s.wait.unit), missing: false };
      if (s.wait.mode === "date")
        return s.wait.trait ? { text: fmt(K.untilDate, { trait: attrName(s.wait.trait) }), missing: false } : { text: S.trait, missing: true };
      return s.wait.event
        ? { text: fmt(K.untilEvent, { event: eventLabel(s.wait.event), delay: durationText(s.wait.amount, s.wait.unit) }), missing: false }
        : { text: S.event, missing: true };
    case "condition":
      return { text: plural(s.branches.length + 1, K.paths), missing: false };
    case "update":
      return s.trait ? { text: fieldValues([{ field: s.trait, value: s.value }]), missing: false } : { text: S.trait, missing: true };
    case "exit":
      return { text: S.exitHint, missing: false };
  }
}

// A step named for a list (links, checklist, removal): its title and what it does.
export function stepName(s: Step, data: EditorData): string {
  const sum = stepSummary(s, data);
  return sum.missing || s.type === "exit" ? stepTitle(s) : `${stepTitle(s)} · ${sum.text}`;
}

// A condition as a phrase: its name, then its settings in words.
function conditionText(c: Condition, data: EditorData): string {
  const C = W().conditions;
  const spec = CONDITIONS[c.id];
  if (!spec) return c.id;
  const parts = spec.params.flatMap((p) => {
    const v = c.params[p.key];
    if (v === undefined || v === "" || (Array.isArray(v) && !v.length)) return [];
    switch (p.kind) {
      case "addressTypes":
        return [(v as string[]).map((x) => C.addressTypes[x] ?? x).join(", ")];
      case "weekdays":
        return [(v as number[]).map((d) => C.weekdays[d - 1] ?? d).join(", ")];
      case "trait":
      case "companyTrait":
        return [attrName(String(v))];
      case "operator":
        return [C.ops[String(v)] ?? String(v)];
      case "event":
        return [eventLabel(String(v))];
      case "template":
        return [data.templates.find((m) => m.id === v)?.name ?? C.anyTemplate];
      case "percent":
        return [`${v} %`];
      case "hour":
        return [fmt(C.hourValue, { h: Number(v) })];
      case "number":
        return [`${(C.params[p.key] ?? p.key).toLowerCase()} ${v}`];
      case "link":
        return [linkShown(v)];
      default:
        return [String(v)];
    }
  });
  return parts.length ? `${C.names[c.id]}${t.common.colon}${parts.join(" ")}` : C.names[c.id];
}

// A list of conditions as one phrase, joined by "and" or "or"; in blocks, the blocks joined by "; or else" (or
// "; and also"), never brackets. Empty: everyone.
export function conditionsText(list: Condition[], match: MatchMode | undefined, data: EditorData): string {
  const C = W().conditions;
  if (!list.length) return C.everyone;
  return conditionBlocks(list)
    .map((b) => b.map((c) => conditionText(c, data)).join(match === "any" ? C.orJoin : C.andJoin))
    .join(match === "any" ? C.blocksAndJoin : C.blocksOrJoin);
}

// The name of one exit of a step: a branch (its label, otherwise its conditions), "Otherwise", arrived / not arrived.
export function exitName(graph: WorkflowGraph, exit: Exit, data: EditorData): string | null {
  const s = graph.steps.find((x) => x.id === exit.stepId);
  if (!s) return null;
  if (s.type === "condition") {
    if (exit.key === "default" || exit.key === "defaultNext") return W().steps.otherwise;
    const i = Number(exit.key.slice("branch:".length));
    const b = s.branches[i];
    if (!b) return null;
    // Without a name, several branches are told apart by their number.
    const text = b.label || conditionsText(b.conditions, b.match, data);
    return b.label || s.branches.length === 1 ? text : `${fmt(W().canvas.branchN, { n: i + 1 })} · ${text}`;
  }
  if (s.type === "wait" && s.wait.mode === "event") return exit.key === "timeoutNext" ? W().steps.notArrived : W().steps.arrived;
  return null;
}

// What is wrong with a step, in sentences, from the checklist the server computed (blocking) and from the step itself.
export interface StepProblem {
  text: string;
  blocking: boolean;
}

export function stepProblems(step: Step, graph: WorkflowGraph, checklist: Checklist, data: EditorData): StepProblem[] {
  const P = W().problems;
  const out: StepProblem[] = [];
  const item = (id: string) => checklist.items.find((i) => i.id === id && !i.ok);
  const warn = (id: string) => checklist.warnings.find((w) => w.id === id);
  for (const p of item("templates")?.detail?.problems ?? [])
    if (p.stepId === step.id) out.push({ text: P.template[p.why] ?? P.template.missing, blocking: true });
  for (const d of item("paths")?.detail?.dangling ?? [])
    if (d.stepId === step.id) {
      const key = d.exit === "defaultNext" ? "default" : d.exit;
      out.push({ text: fmt(P.exitEmpty, { exit: exitName(graph, { stepId: step.id, key }, data) ?? W().steps.next }), blocking: true });
    }
  if ((item("loops")?.detail?.steps ?? []).includes(step.id)) out.push({ text: P.loop, blocking: true });
  if ((item("links")?.detail?.steps ?? []).includes(step.id)) out.push({ text: P.linkEmpty, blocking: true });
  const tpl = step.type === "send" ? data.templates.find((m) => m.id === step.templateId) : undefined;
  const varName = (n: string) => tpl?.variables.find((v) => v.name === n)?.label || n;
  for (const v of warn("variables")?.detail?.steps ?? [])
    if (v.stepId === step.id) out.push({ text: fmt(P.variables, { list: v.variables.map(varName).join(", ") }), blocking: false });
  if ((warn("unreachable")?.detail?.steps ?? []).includes(step.id)) out.push({ text: P.unreachable, blocking: false });
  if (warn("textOnlyCondition")?.detail?.stepId === step.id) out.push({ text: W().checklist.warnings.textOnlyCondition, blocking: false });
  if ((warn("marketingConsent")?.detail?.steps ?? []).includes(step.id)) out.push({ text: P.marketing, blocking: false });
  if (step.type === "condition" && step.branches.some((b) => !b.conditions.length)) out.push({ text: P.emptyBranch, blocking: false });
  return out;
}
