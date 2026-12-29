import { CheckCircle2, ChevronDown, CircleAlert, Plus, Trash2 } from "lucide-react";
import * as React from "react";
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Combobox,
  Field,
  Input,
  Select,
  Textarea,
} from "../components/ui";
import type { Checklist, Condition, EditorData, Step, VariableDef, Workflow, WorkflowGraph } from "../lib/automation";
import { exitsOf } from "../lib/workflow-layout";
import { setExit, stepsBefore } from "../lib/workflow-edit";
import { cn } from "../lib/utils";
import { attrName, fmt, plural, t } from "../i18n";
import { AUTOMATION } from "../../../shared/config";
import { EventCombobox, eventLabel } from "../components/event-combobox";
import {
  ADDRESS_TYPE_VALUES,
  COMPANY_TRAITS,
  conditionBlocks,
  CONDITIONS,
  CONDITION_IDS,
  WAIT_UNITS,
  withBlocks,
  type MatchMode,
  type ParamKind,
} from "../../../shared/workflow";
import { conditionsText, stepName } from "./workflow-names";
import { EmailViewer, type ViewerTarget } from "../components/email-viewer";

// Workflow editor: the fields of a step (panel on the right of the canvas), the conditions, the checklist before
// activation, and the small fields shared by the panels (event name, choice chips).

const W = () => t.automation.wf;

export type Data = Workflow & EditorData & { checklist: Checklist };

export { eventLabel } from "../components/event-combobox";

// Several choices among a few (days, address types): buttons that stay pressed.
export function Chips<V extends string | number>({
  options,
  value,
  onChange,
  label,
}: {
  options: { value: V; label: string }[];
  value: V[];
  onChange: (v: V[]) => void;
  label: string;
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-1.5">
      {options.map((o) => {
        const on = value.includes(o.value);
        return (
          <button
            key={String(o.value)}
            type="button"
            aria-pressed={on}
            className={cn(
              "h-8 rounded-md border px-2.5 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
              on ? "border-brand bg-brand-soft text-brand" : "bg-background text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
            onClick={() => onChange(on ? value.filter((x) => x !== o.value) : [...value, o.value])}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

// Where an exit leads. Empty: it can be linked to a step already in the workflow (a loop, two paths that join);
// otherwise the step it leads to is named (to change it, remove or insert steps on the canvas: nothing is cut off).
const NONE = "__none";
function NextSelect({
  graph,
  self,
  exitKey,
  label,
  id,
  data,
  onChange,
}: {
  graph: WorkflowGraph;
  self: Step;
  exitKey: string;
  label: string;
  id: string;
  data: EditorData;
  onChange: (g: WorkflowGraph) => void;
}) {
  const value = exitsOf(self).find((e) => e.key === exitKey)?.next ?? null;
  const target = value ? graph.steps.find((s) => s.id === value) : undefined;
  if (target)
    return (
      <Field label={label} htmlFor={id}>
        <p id={id} className="rounded-md border bg-muted/30 px-3 py-2 text-sm">
          {stepName(target, data)}
        </p>
      </Field>
    );
  return (
    <Field label={label} htmlFor={id}>
      <Select
        id={id}
        value={NONE}
        onValueChange={(v) => onChange(setExit(graph, { stepId: self.id, key: exitKey }, v === NONE ? null : v))}
        options={[
          { value: NONE, label: W().steps.nextNone },
          ...graph.steps.filter((s) => s.id !== self.id).map((s) => ({ value: s.id, label: stepName(s, data) })),
        ]}
      />
    </Field>
  );
}

// ---------- Conditions ----------

export function ParamInput({
  kind,
  value,
  onChange,
  id,
  data,
  label,
  links = [],
}: {
  kind: ParamKind;
  value: unknown;
  onChange: (v: unknown) => void;
  id: string;
  data: EditorData;
  label: string;
  // "link": the links offered (typing another one stays possible).
  links?: string[];
}) {
  const C = W().conditions;
  const arr = Array.isArray(value) ? value : [];
  switch (kind) {
    case "addressTypes":
      return (
        <Chips
          label={label}
          options={ADDRESS_TYPE_VALUES.map((v) => ({ value: v as string, label: C.addressTypes[v] }))}
          value={arr as string[]}
          onChange={onChange}
        />
      );
    case "weekdays":
      return <Chips label={label} options={C.weekdays.map((d, i) => ({ value: i + 1, label: d }))} value={arr.map(Number)} onChange={onChange} />;
    case "companyTrait":
      return (
        <Select
          id={id}
          value={String(value || NONE)}
          onValueChange={(v) => onChange(v === NONE ? "" : v)}
          options={[{ value: NONE, label: C.params.trait }, ...COMPANY_TRAITS.map((a) => ({ value: a, label: attrName(a) }))]}
        />
      );
    case "operator":
      return (
        <Select id={id} value={String(value ?? "eq")} onValueChange={onChange} options={AUTOMATION.operators.map((o) => ({ value: o, label: C.ops[o] }))} />
      );
    case "template":
      return (
        <Select
          id={id}
          value={String(value || NONE)}
          onValueChange={(v) => onChange(v === NONE ? "" : v)}
          options={[{ value: NONE, label: C.anyTemplate }, ...data.templates.map((m) => ({ value: m.id, label: m.name }))]}
        />
      );
    case "number":
    case "percent":
      return <Input id={id} type="number" value={String(value ?? "")} onChange={(e) => onChange(e.target.value === "" ? undefined : Number(e.target.value))} />;
    case "event":
      return <EventCombobox id={id} value={String(value ?? "")} onChange={onChange} names={data.eventNames} />;
    case "link":
      return <Combobox id={id} value={String(value ?? "")} onChange={onChange} options={links.map((u) => ({ value: u }))} />;
    case "trait":
      return <TraitCombobox id={id} value={String(value ?? "")} onChange={onChange} data={data} />;
    case "hour":
      return (
        <Select
          id={id}
          value={value === undefined ? NONE : String(value)}
          onValueChange={(v) => onChange(v === NONE ? undefined : Number(v))}
          options={[{ value: NONE, label }, ...Array.from({ length: 24 }, (_, h) => ({ value: String(h), label: fmt(C.hourValue, { h }) }))]}
        />
      );
    default:
      return <Input id={id} value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} />;
  }
}

// A characteristic of the contact: typed, or picked among the ones known in the workspace (shown by their name).
function TraitCombobox({ id, value, onChange, data }: { id: string; value: string; onChange: (v: string) => void; data: EditorData }) {
  return <Combobox id={id} value={value} onChange={onChange} options={data.traitNames.map((k) => ({ value: k, label: attrName(k) }))} />;
}

// One condition of a list: which one, its settings, the button that removes it.
function ConditionRow({
  c,
  n,
  idp,
  options,
  data,
  links,
  onChange,
  onRemove,
}: {
  c: Condition;
  n: number;
  idp: string;
  options: { value: string; label: string }[];
  data: EditorData;
  links: string[];
  onChange: (c: Condition) => void;
  onRemove: () => void;
}) {
  const C = W().conditions;
  return (
    <div className="grid gap-2 rounded-md border bg-muted/30 p-2" data-testid="wf-condition">
      <div className="flex items-end gap-2 [&>:first-child]:min-w-0 [&>:first-child]:flex-1">
        <Field label={fmt(C.nth, { n })} htmlFor={idp}>
          <Select id={idp} value={c.id} onValueChange={(v) => onChange({ ...c, id: v, params: {} })} options={options} />
        </Field>
        <Button size="icon" variant="ghost" aria-label={C.remove} onClick={onRemove}>
          <Trash2 />
        </Button>
      </div>
      {CONDITIONS[c.id]?.params.length ? (
        <div className="grid gap-2">
          {CONDITIONS[c.id].params.map((p) => (
            <Field key={p.key} label={C.params[p.key] ?? p.key} htmlFor={`${idp}-${p.key}`}>
              <ParamInput
                kind={p.kind}
                id={`${idp}-${p.key}`}
                label={C.params[p.key] ?? p.key}
                value={c.params[p.key]}
                data={data}
                links={links}
                onChange={(v) => onChange({ ...c, params: { ...c.params, [p.key]: v } })}
              />
            </Field>
          ))}
        </div>
      ) : null}
    </div>
  );
}

const NEW_CONDITION: Condition = { id: "addressType", params: { types: ["professional"] } };

// A list of conditions: all of them (AND) or at least one (OR), read back as a phrase. In blocks: one mode inside a
// block, the other between blocks. where: the trigger never offers the conditions that read the journey's emails.
// links: those of the emails sent before (the "A cliqué sur le lien" field).
export function ConditionsEditor({
  list,
  onChange,
  match,
  onMatch,
  data,
  idp,
  where,
  links = [],
}: {
  list: Condition[];
  onChange: (l: Condition[]) => void;
  match?: MatchMode;
  onMatch?: (m: MatchMode) => void;
  data: EditorData;
  idp: string;
  where: "trigger" | "branch";
  links?: string[];
}) {
  const C = W().conditions;
  const L = AUTOMATION.workflow.conditionBlocks;
  const optionsFor = (current: string) =>
    CONDITION_IDS.filter((id) => where === "branch" || !CONDITIONS[id].journeyOnly || id === current).map((id) => ({
      value: id,
      label: `${C.groups[CONDITIONS[id].group]}${t.common.colon}${C.names[id]}`,
    }));
  const blocks = conditionBlocks(list);
  const several = blocks.length > 1;
  const setBlocks = (bs: Condition[][]) => onChange(withBlocks(bs));
  const setIn = (b: number, i: number, c: Condition) => setBlocks(blocks.map((x, k) => (k === b ? x.map((y, j) => (j === i ? c : y)) : x)));
  const removeIn = (b: number, i: number) => setBlocks(blocks.map((x, k) => (k === b ? x.filter((_, j) => j !== i) : x)));
  const addIn = (b: number) => setBlocks(blocks.length ? blocks.map((x, k) => (k === b ? [...x, NEW_CONDITION] : x)) : [[NEW_CONDITION]]);
  const rows = (b: number) =>
    (blocks[b] ?? []).map((c, i) => (
      <React.Fragment key={i}>
        {several && i > 0 && <p className="text-center text-xs text-muted-foreground">{(match === "any" ? C.orJoin : C.andJoin).trim()}</p>}
        <ConditionRow
          c={c}
          n={i + 1}
          idp={b === 0 ? `${idp}-c${i}` : `${idp}-k${b}-c${i}`}
          options={optionsFor(c.id)}
          data={data}
          links={links}
          onChange={(x) => setIn(b, i, x)}
          onRemove={() => removeIn(b, i)}
        />
      </React.Fragment>
    ));
  const addCondition = (b: number) =>
    (blocks[b]?.length ?? 0) < L.conditionsEach && (
      <span>
        <Button size="sm" variant="outline" onClick={() => addIn(b)} data-testid="wf-add-condition">
          <Plus /> {W().steps.addCondition}
        </Button>
      </span>
    );
  const addBlock = list.length > 0 && blocks.length < L.max && (
    <span>
      <Button size="sm" variant="outline" onClick={() => setBlocks([...blocks, [NEW_CONDITION]])} data-testid="wf-add-block">
        <Plus /> {C.addBlock}
      </Button>
    </span>
  );
  const matchField = (list.length > 1 || several) && onMatch && (
    <Field label={C.matchLabel} htmlFor={`${idp}-match`}>
      <Select
        id={`${idp}-match`}
        value={match ?? "all"}
        onValueChange={(v) => onMatch(v as MatchMode)}
        options={[
          { value: "all", label: several ? C.matchBlocksAll : C.matchAll },
          { value: "any", label: several ? C.matchBlocksAny : C.matchAny },
        ]}
      />
    </Field>
  );
  const reads = list.length > 0 && (
    <p className="text-xs text-muted-foreground" data-testid="wf-conditions-text">
      {fmt(C.reads, { text: conditionsText(list, match, data) })}
    </p>
  );
  if (!several)
    return (
      <div className="grid gap-2">
        {matchField}
        {rows(0)}
        {reads}
        <div className="flex flex-wrap gap-2">
          {addCondition(0)}
          {addBlock}
        </div>
      </div>
    );
  return (
    <div className="grid gap-2">
      {matchField}
      {blocks.map((_, b) => (
        <React.Fragment key={b}>
          {b > 0 && (
            <p className="text-center text-sm font-semibold tracking-wide text-brand" data-testid="wf-block-separator">
              {match === "any" ? C.blockAnd : C.blockOr}
            </p>
          )}
          <div className="grid gap-2 rounded-lg border border-dashed p-2" data-testid="wf-block">
            <p className="text-xs font-medium text-muted-foreground">{fmt(C.blockN, { n: b + 1 })}</p>
            {rows(b)}
            {addCondition(b)}
          </div>
        </React.Fragment>
      ))}
      {reads}
      {addBlock}
    </div>
  );
}

// ---------- A step ----------

// The email a send step sends, as it leaves, "see as" a group or a person (under the step's fields). Read only: nothing
// here touches the graph, so showing it never saves the workflow, and it stays usable in the read-only showcase.
export function SendPreview({ id, groups }: { id: string; groups: { cohortId: string; name: string }[] }) {
  const [target, setTarget] = React.useState<ViewerTarget>({ cohortId: groups[0]?.cohortId ?? "", email: null });
  return <EmailViewer templateId={id} groups={groups} target={target} onTarget={setTarget} compact />;
}

// The fields of the selected step. Every change goes through the graph (its exits can lead anywhere, loops included).
export function StepFields({
  step,
  graph,
  data,
  setGraph,
  readOnly = false,
  preview,
  triggerEvent = "",
}: {
  step: Step;
  graph: WorkflowGraph;
  data: EditorData;
  setGraph: (g: WorkflowGraph) => void;
  // The read-only showcase: every field shown, none changeable; the preview (the email of a send step) stays usable.
  readOnly?: boolean;
  preview?: React.ReactNode;
  // The workflow's entry event: its properties fill the variables of the same name.
  triggerEvent?: string;
}) {
  const S = W().steps;
  const p = `st-${step.id}`;
  const onChange = (n: Step) => setGraph({ ...graph, steps: graph.steps.map((x) => (x.id === step.id ? n : x)) });
  // Links of the emails sent before this step: offered by "A cliqué sur le lien".
  const linksBefore =
    step.type === "condition"
      ? [...new Set(stepsBefore(graph, step.id).flatMap((s) => (s.type === "send" ? (data.templates.find((m) => m.id === s.templateId)?.links ?? []) : [])))]
      : [];
  const next = (key: string, label: string) => (
    <NextSelect graph={graph} self={step} exitKey={key} label={label} id={`${p}-${key}`} data={data} onChange={setGraph} />
  );
  const body = (() => {
    switch (step.type) {
      case "send": {
        const tpl = data.templates.find((m) => m.id === step.templateId);
        return (
          <>
            <Field label={S.template} htmlFor={`${p}-tpl`}>
              <Select
                id={`${p}-tpl`}
                value={step.templateId || NONE}
                onValueChange={(v) => onChange({ ...step, templateId: v === NONE ? "" : v })}
                options={[{ value: NONE, label: S.templateNone }, ...data.templates.map((m) => ({ value: m.id, label: `${m.name} · ${S.kinds[m.kind]}` }))]}
              />
            </Field>
            {!tpl && (
              // No email chosen yet: what the email should say, kept for writing it (workflow drafted by the AI).
              <Field label={t.automation.wfAi.brief} htmlFor={`${p}-brief`}>
                <Textarea
                  id={`${p}-brief`}
                  rows={2}
                  maxLength={AUTOMATION.workflow.briefChars}
                  value={step.brief ?? ""}
                  onChange={(e) => onChange({ ...step, brief: e.target.value || undefined })}
                />
              </Field>
            )}
            {tpl?.variables.length ? (
              <StepVariables
                step={step}
                defs={tpl.variables}
                fromEvent={data.eventProperties?.[triggerEvent] ?? []}
                fromContact={data.traitNames}
                event={triggerEvent}
                onChange={onChange}
              />
            ) : null}
            {next("next", S.next)}
          </>
        );
      }
      case "wait": {
        const w = step.wait;
        const units = WAIT_UNITS.map((u) => ({ value: u, label: S.units[u] }));
        const setMode = (m: string) =>
          onChange({
            id: step.id,
            type: "wait",
            label: step.label,
            next: step.next,
            wait:
              m === "date"
                ? { mode: "date", trait: "", offsetDays: 0, hour: 9 }
                : m === "event"
                  ? { mode: "event", event: "", amount: 3, unit: "days" }
                  : { mode: "duration", amount: 1, unit: "days" },
            ...(m === "event" ? { timeoutNext: null } : {}),
          });
        return (
          <>
            <Field label={S.types.wait} htmlFor={`${p}-mode`}>
              <Select
                id={`${p}-mode`}
                value={w.mode}
                onValueChange={setMode}
                options={(["duration", "date", "event"] as const).map((m) => ({ value: m, label: S.waitMode[m] }))}
              />
            </Field>
            {w.mode === "date" ? (
              <>
                <Field label={S.trait} htmlFor={`${p}-trait`}>
                  <TraitCombobox id={`${p}-trait`} value={w.trait} onChange={(v) => onChange({ ...step, wait: { ...w, trait: v } })} data={data} />
                </Field>
                <div className="grid grid-cols-2 gap-3">
                  <Field label={S.offsetDays} htmlFor={`${p}-off`}>
                    <Input
                      id={`${p}-off`}
                      type="number"
                      value={w.offsetDays}
                      onChange={(e) => onChange({ ...step, wait: { ...w, offsetDays: Number(e.target.value) } })}
                    />
                  </Field>
                  <Field label={S.hour} htmlFor={`${p}-hour`}>
                    <Input
                      id={`${p}-hour`}
                      type="number"
                      min={0}
                      max={23}
                      value={w.hour}
                      onChange={(e) => onChange({ ...step, wait: { ...w, hour: Number(e.target.value) } })}
                    />
                  </Field>
                </div>
              </>
            ) : (
              <>
                {w.mode === "event" && (
                  <Field label={S.event} htmlFor={`${p}-ev`}>
                    <EventCombobox id={`${p}-ev`} value={w.event} onChange={(v) => onChange({ ...step, wait: { ...w, event: v } })} names={data.eventNames} />
                  </Field>
                )}
                <div className="grid grid-cols-2 gap-3">
                  <Field label={w.mode === "event" ? S.maxDelay : S.amount} htmlFor={`${p}-amount`}>
                    <Input
                      id={`${p}-amount`}
                      type="number"
                      min={0}
                      value={w.amount}
                      onChange={(e) => onChange({ ...step, wait: { ...w, amount: Number(e.target.value) } })}
                    />
                  </Field>
                  <Field label={S.unit} htmlFor={`${p}-unit`}>
                    <Select
                      id={`${p}-unit`}
                      value={w.unit}
                      onValueChange={(u) => onChange({ ...step, wait: { ...w, unit: u as (typeof WAIT_UNITS)[number] } })}
                      options={units}
                    />
                  </Field>
                </div>
              </>
            )}
            {next("next", w.mode === "event" ? S.arrived : S.next)}
            {w.mode === "event" && next("timeoutNext", S.notArrived)}
          </>
        );
      }
      case "condition":
        return (
          <>
            {step.branches.map((b, i) => {
              const setB = (patch: Partial<typeof b>) => onChange({ ...step, branches: step.branches.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
              return (
                <div key={i} className="grid gap-3 rounded-lg border p-3" data-testid="wf-branch">
                  <div className="flex items-end gap-2 [&>:first-child]:flex-1">
                    <Field label={S.branchLabel} htmlFor={`${p}-b${i}`}>
                      <Input id={`${p}-b${i}`} value={b.label} onChange={(e) => setB({ label: e.target.value })} />
                    </Field>
                    {step.branches.length > 1 && (
                      <Button
                        size="icon"
                        variant="ghost"
                        aria-label={S.removeBranch}
                        onClick={() => onChange({ ...step, branches: step.branches.filter((_, j) => j !== i) })}
                      >
                        <Trash2 />
                      </Button>
                    )}
                  </div>
                  <ConditionsEditor
                    list={b.conditions}
                    onChange={(l) => setB({ conditions: l })}
                    match={b.match}
                    onMatch={(m) => setB({ match: m === "any" ? "any" : undefined })}
                    data={data}
                    idp={`${p}-b${i}`}
                    where="branch"
                    links={linksBefore}
                  />
                  {next(`branch:${i}`, S.next)}
                </div>
              );
            })}
            {step.branches.length < AUTOMATION.workflow.branchesMax && (
              <span>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => onChange({ ...step, branches: [...step.branches, { label: "", conditions: [], next: null }] })}
                  data-testid="wf-add-branch"
                >
                  <Plus /> {S.addBranch}
                </Button>
              </span>
            )}
            {next("default", S.otherwise)}
          </>
        );
      case "update":
        return (
          <>
            <Field label={S.trait} htmlFor={`${p}-trait`}>
              <TraitCombobox id={`${p}-trait`} value={step.trait} onChange={(v) => onChange({ ...step, trait: v })} data={data} />
            </Field>
            <Field label={S.updateValue} htmlFor={`${p}-value`}>
              <Input id={`${p}-value`} value={step.value} onChange={(e) => onChange({ ...step, value: e.target.value })} />
            </Field>
            {next("next", S.next)}
          </>
        );
      case "exit":
        return <p className="text-sm text-muted-foreground">{S.exitHint}</p>;
    }
  })();
  return (
    <div className="grid gap-4" data-testid={`wf-step-${step.id}`}>
      <fieldset disabled={readOnly} className="contents">
        <Field label={S.label} htmlFor={`${p}-label`}>
          <Input
            id={`${p}-label`}
            placeholder={W().steps.types[step.type]}
            maxLength={AUTOMATION.workflow.labelChars}
            value={step.label ?? ""}
            onChange={(e) => onChange({ ...step, label: e.target.value || undefined })}
          />
        </Field>
      </fieldset>
      {preview}
      <fieldset disabled={readOnly} className="contents">
        {body}
      </fieldset>
    </div>
  );
}

// The values a send step gives its email's variables, folded under one heading. A value comes from the entry event
// when it carries a property of the same name, otherwise from the person's field of the same name; a value typed here
// replaces both. Only what nothing fills is asked for, and the block opens then.
function StepVariables({
  step,
  defs,
  fromEvent,
  fromContact,
  event,
  onChange,
}: {
  step: Extract<Step, { type: "send" }>;
  defs: VariableDef[];
  fromEvent: string[];
  fromContact: string[];
  event: string;
  onChange: (s: Step) => void;
}) {
  const S = W().steps;
  const source = (d: VariableDef): "typed" | "event" | "contact" | "fallback" | "none" =>
    step.variables?.[d.name]
      ? "typed"
      : fromEvent.includes(d.name)
        ? "event"
        : fromContact.includes(d.name)
          ? "contact"
          : d.fallback || !d.required
            ? "fallback"
            : "none";
  const count = (k: ReturnType<typeof source>) => defs.filter((d) => source(d) === k).length;
  const empty = count("none");
  const [open, setOpen] = React.useState(empty > 0);
  const summary = [
    count("event") ? plural(count("event"), S.varsFromEvent) : "",
    count("contact") ? plural(count("contact"), S.varsFromContact) : "",
    empty ? plural(empty, S.varsToFill) : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const hint = (d: VariableDef) => {
    const k = source(d);
    const from = k === "event" ? fmt(S.varFromEvent, { event: eventLabel(event) }) : k === "contact" ? S.varFromContact : "";
    return [from, d.label ? d.name : ""].filter(Boolean).join(" · ") || undefined;
  };
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="grid gap-2 rounded-lg border p-3" data-testid="wf-step-variables">
      <CollapsibleTrigger className="flex w-full items-center justify-between gap-2 text-left text-sm font-medium">
        <span className="grid">
          <span>{fmt(S.varsTitle, { n: defs.length })}</span>
          {summary && <span className="text-xs font-normal text-muted-foreground">{summary}</span>}
        </span>
        <ChevronDown className={cn("size-4 shrink-0 transition-transform", open && "rotate-180")} />
      </CollapsibleTrigger>
      <CollapsibleContent className="grid gap-3 pt-1">
        {defs.map((v) => {
          const id = `st-${step.id}-v-${v.name}`;
          const k = source(v);
          return (
            <Field key={v.name} htmlFor={id} label={v.label || v.name} hint={hint(v)}>
              <Input
                id={id}
                value={step.variables?.[v.name] ?? ""}
                placeholder={k === "event" || k === "contact" ? S.varFromSourcePlaceholder : v.example}
                onChange={(e) => onChange({ ...step, variables: { ...(step.variables ?? {}), [v.name]: e.target.value } })}
              />
            </Field>
          );
        })}
      </CollapsibleContent>
    </Collapsible>
  );
}

// The list before activation. Each point that names steps links to them: a click opens the step on the canvas.
export function ChecklistCard({
  checklist,
  graph,
  data,
  onEnrich,
  onShowStep,
}: {
  checklist: Checklist;
  graph: WorkflowGraph;
  data: EditorData;
  onEnrich: () => void;
  onShowStep: (stepId: string) => void;
}) {
  const C = W().checklist;
  const ids = (detail: Record<string, any> | undefined): string[] => {
    if (!detail) return [];
    const raw = [
      ...(detail.dangling ?? []).map((d: any) => d.stepId),
      ...(detail.problems ?? []).map((d: any) => d.stepId),
      ...(detail.steps ?? []).map((d: any) => (typeof d === "string" ? d : d?.stepId)),
      detail.stepId,
    ];
    return [...new Set(raw.filter((x): x is string => typeof x === "string"))];
  };
  const links = (detail: Record<string, any> | undefined) => {
    const steps = ids(detail)
      .map((id) => graph.steps.find((s) => s.id === id))
      .filter((s): s is Step => !!s);
    if (!steps.length) return null;
    return (
      <span className="mt-0.5 flex flex-wrap gap-1">
        {steps.map((s) => (
          <button
            key={s.id}
            type="button"
            className="max-w-full truncate rounded border bg-background px-1.5 py-0.5 text-left text-xs text-foreground underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => onShowStep(s.id)}
            data-testid={`check-step-${s.id}`}
          >
            {stepName(s, data)}
          </button>
        ))}
      </span>
    );
  };
  return (
    <Card data-testid="wf-checklist">
      <CardHeader className="pb-3">
        <CardTitle className="text-base">{C.title}</CardTitle>
        <CardDescription>{checklist.ready ? C.ready : C.notReady}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-2 text-sm">
        {checklist.items.map((i) => (
          <div key={i.id} className="flex items-start gap-2" data-testid={`check-${i.id}`} data-ok={i.ok}>
            {i.ok ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" /> : <CircleAlert className="mt-0.5 size-4 shrink-0 text-destructive" />}
            <span className="grid min-w-0 grid-cols-[minmax(0,1fr)]">
              {C.items[i.id] ?? i.id}
              {!i.ok && links(i.detail)}
            </span>
          </div>
        ))}
        {checklist.warnings.map((w) => (
          <div key={w.id} className="flex items-start gap-2 text-warning" data-testid={`warn-${w.id}`}>
            <CircleAlert className="mt-0.5 size-4 shrink-0" />
            <span className="grid min-w-0 grid-cols-[minmax(0,1fr)]">
              {C.warnings[w.id] ?? w.id}
              {links(w.detail)}
              {w.id === "suggestEnrich" && (
                <Button size="sm" variant="outline" className="mt-2 justify-self-start" onClick={onEnrich}>
                  {C.enrichAction}
                </Button>
              )}
            </span>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
