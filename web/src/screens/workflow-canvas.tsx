import * as React from "react";
import {
  ArrowDown,
  ArrowUp,
  Clock,
  Copy,
  GitBranch,
  Hourglass,
  LocateFixed,
  LogOut,
  Mail,
  Minus,
  MoreHorizontal,
  MoveUp,
  PenLine,
  Plus,
  Trash2,
  Webhook,
  Zap,
} from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger, Tip } from "../components/ui";
import { layoutWorkflow, type Exit, type LayoutEdge, type LayoutNode } from "../lib/workflow-layout";
import { ADD_KINDS, canDuplicate, moveStep, type AddKind } from "../lib/workflow-edit";
import type { Checklist, EditorData, Step, WorkflowGraph, WorkflowSettings } from "../lib/automation";
import { cn } from "../lib/utils";
import { fmt, t } from "../i18n";
import { AUTOMATION } from "../../../shared/config";
import { eventLabel } from "../components/event-combobox";
import { exitName, stepProblems, stepSummary, stepTitle } from "./workflow-names";

// Workflow canvas: dotted background, cards linked from top to bottom (automatic layout, workflow-layout.ts), a short
// wait as a pill on the link, a "+" between two steps and at the end of each path, zoom and recentering at the
// bottom. Cards are buttons in the order of the flow: Tab goes through them, Enter opens their panel.

const C = AUTOMATION.canvas;
const W = () => t.automation.wf;
const K = () => t.automation.wf.canvas;

// Selected card: "trigger" or a step id; null: the workflow's own settings.
export type Selection = string | null;

interface View {
  x: number;
  y: number;
  z: number;
}

const clampZ = (z: number) => Math.min(C.zoom.max, Math.max(C.zoom.min, z));

export const STEP_ICONS: Record<string, React.ReactNode> = {
  send: <Mail />,
  wait: <Clock />,
  waitEvent: <Hourglass />,
  condition: <GitBranch />,
  update: <PenLine />,
  exit: <LogOut />,
};

const ADD_ICONS: Record<AddKind, React.ReactNode> = {
  send: <Mail />,
  waitDuration: <Clock />,
  waitDate: <Clock />,
  waitEvent: <Hourglass />,
  condition: <GitBranch />,
  branches: <GitBranch />,
  update: <PenLine />,
  exit: <LogOut />,
};

const iconOf = (s: Step) => STEP_ICONS[s.type === "wait" && s.wait.mode === "event" ? "waitEvent" : s.type];

// The "+" menu: the kinds of step, an exit step only at the end of a path.
function AddMenu({ exit, end, onAdd, children }: { exit: Exit; end: boolean; onAdd: (exit: Exit, kind: AddKind) => void; children: React.ReactNode }) {
  const A = K().add;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      <DropdownMenuContent align="center" className="w-60" data-testid="wf-add-menu">
        <DropdownMenuLabel>{A.title}</DropdownMenuLabel>
        {ADD_KINDS.filter((k) => end || k !== "exit").map((k) => (
          <DropdownMenuItem key={k} onSelect={() => onAdd(exit, k)} data-testid={`wf-add-${k}`}>
            {ADD_ICONS[k]}
            {A.kinds[k]}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const plusClass =
  "flex items-center justify-center rounded-full border bg-background text-muted-foreground shadow-xs outline-none transition-colors hover:border-brand hover:text-brand focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-3.5";

export type StepAction = "duplicate" | "up" | "down" | "remove";

export function WorkflowCanvas({
  graph,
  settings,
  data,
  checklist,
  selected,
  onSelect,
  onAdd,
  onStepAction,
  reveal: revealTarget,
  readOnly,
  inset,
}: {
  graph: WorkflowGraph;
  settings: WorkflowSettings;
  data: EditorData;
  checklist: Checklist;
  selected: Selection;
  onSelect: (s: Selection) => void;
  onAdd: (exit: Exit, kind: AddKind) => void;
  onStepAction: (id: string, action: StepAction) => void;
  // A step to bring into view (just added, picked in a list): n changes on each request.
  reveal?: { id: string; n: number } | null;
  readOnly?: boolean;
  // Height kept free at the top for what the screen lays over the canvas (action bar, notes): never under it.
  inset?: number;
}) {
  const layout = React.useMemo(() => layoutWorkflow(graph), [graph]);
  const topInset = Math.max(C.topInset, inset ?? 0);
  const insetRef = React.useRef(topInset);
  const box = React.useRef<HTMLDivElement>(null);
  const [view, setView] = React.useState<View | null>(null);
  const viewRef = React.useRef(view);
  const drag = React.useRef<{ px: number; py: number; x: number; y: number } | null>(null);

  // Steps with a problem: red when it blocks the activation, amber for a warning (the panel says which, in words).
  const flags = React.useMemo(() => {
    const m = new Map<string, "error" | "warning">();
    for (const s of graph.steps) {
      const ps = stepProblems(s, graph, checklist, data);
      if (ps.length) m.set(s.id, ps.some((p) => p.blocking) ? "error" : "warning");
    }
    return m;
  }, [graph, checklist, data]);

  // Top of the flow, at 100 % (narrowed when it is wider than the screen).
  const top = React.useCallback(() => {
    const el = box.current;
    if (!el) return;
    const z = clampZ(Math.min(1, (el.clientWidth - C.fitPadding * 2) / layout.width));
    setView({ z, x: (el.clientWidth - layout.width * z) / 2, y: insetRef.current });
  }, [layout.width]);
  // The whole flow on screen.
  const fit = React.useCallback(() => {
    const el = box.current;
    if (!el) return;
    const z = clampZ(Math.min(1, (el.clientWidth - C.fitPadding * 2) / layout.width, (el.clientHeight - insetRef.current - C.fitPadding) / layout.height));
    setView({ z, x: (el.clientWidth - layout.width * z) / 2, y: Math.max(insetRef.current, (el.clientHeight - layout.height * z) / 2) });
  }, [layout.width, layout.height]);
  // When what lies over the top grows or shrinks, the flow moves down or up as much: nothing goes under it.
  React.useEffect(() => {
    const delta = topInset - insetRef.current;
    insetRef.current = topInset;
    if (delta) setView((v) => (v ? { ...v, y: v.y + delta } : v));
  }, [topInset]);
  React.useEffect(() => {
    if (!view) top();
    // First view only: later changes keep the position the person chose.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [top]);

  const zoomBy = (factor: number, cx?: number, cy?: number) =>
    setView((v) => {
      if (!v || !box.current) return v;
      const z = clampZ(v.z * factor);
      const px = cx ?? box.current.clientWidth / 2;
      const py = cy ?? box.current.clientHeight / 2;
      return { z, x: px - ((px - v.x) * z) / v.z, y: py - ((py - v.y) * z) / v.z };
    });

  // The background of the canvas: the wheel moves the view (with Ctrl or Cmd, or a pinch on a trackpad, it zooms around
  // the pointer), a drag moves it, a click goes back to the workflow's settings; with the focus on the canvas, the
  // arrows move the view and + and - zoom.
  const selectRef = React.useRef(onSelect);
  React.useLayoutEffect(() => {
    viewRef.current = view;
    selectRef.current = onSelect;
  });
  React.useEffect(() => {
    const el = box.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) zoomBy(Math.exp(-e.deltaY * C.zoom.wheelFactor), e.clientX - r.left, e.clientY - r.top);
      else setView((v) => (v ? { ...v, x: v.x - e.deltaX, y: v.y - e.deltaY } : v));
    };
    const onDown = (e: PointerEvent) => {
      if ((e.target as HTMLElement).closest("button,a,[role=menu]") || !viewRef.current) return;
      drag.current = { px: e.clientX, py: e.clientY, x: viewRef.current.x, y: viewRef.current.y };
      el.setPointerCapture(e.pointerId);
    };
    const onMove = (e: PointerEvent) => {
      const d = drag.current;
      if (d) setView((v) => (v ? { ...v, x: d.x + e.clientX - d.px, y: d.y + e.clientY - d.py } : v));
    };
    const onUp = (e: PointerEvent) => {
      const d = drag.current;
      drag.current = null;
      if (d && Math.abs(e.clientX - d.px) + Math.abs(e.clientY - d.py) < C.clickSlop) selectRef.current(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.target !== el) return;
      const k = C.keyStep;
      const moves: Record<string, [number, number]> = { ArrowLeft: [k, 0], ArrowRight: [-k, 0], ArrowUp: [0, k], ArrowDown: [0, -k] };
      if (moves[e.key]) {
        e.preventDefault();
        setView((v) => (v ? { ...v, x: v.x + moves[e.key][0], y: v.y + moves[e.key][1] } : v));
      } else if (e.key === "+" || e.key === "=") zoomBy(1 + C.zoom.step);
      else if (e.key === "-") zoomBy(1 / (1 + C.zoom.step));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("pointerdown", onDown);
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("keydown", onKey);
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("pointerdown", onDown);
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onUp);
      el.removeEventListener("keydown", onKey);
    };
    // zoomBy only reads refs and the state setter.
  }, []);

  // A card reached with the keyboard, just added or picked in a list is brought into view (at a readable zoom).
  const reveal = React.useCallback(
    (n: LayoutNode, readable = false) =>
      setView((v) => {
        const el = box.current;
        if (!v || !el) return v;
        const z = readable ? Math.max(v.z, Math.min(1, C.zoom.readable)) : v.z;
        const base = z === v.z ? v : { ...v, z, x: el.clientWidth / 2 - (n.x + n.w / 2) * z, y: el.clientHeight / 2 - (n.y + n.h / 2) * z };
        const left = base.x + n.x * z;
        const right = base.x + (n.x + n.w) * z;
        const upper = base.y + n.y * z;
        const lower = base.y + (n.y + n.h) * z;
        const m = C.fitPadding;
        let { x, y } = base;
        if (left < m) x += m - left;
        else if (right > el.clientWidth - m) x -= right - (el.clientWidth - m);
        if (upper < insetRef.current) y += insetRef.current - upper;
        else if (lower > el.clientHeight - m) y -= lower - (el.clientHeight - m);
        return x === v.x && y === v.y && z === v.z ? v : { z, x, y };
      }),
    [],
  );
  React.useEffect(() => {
    if (!revealTarget) return;
    const n = layout.nodes.find((x) => x.key === revealTarget.id);
    if (n) reveal(n, true);
    // Only when a new request comes (n), on the layout of that moment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealTarget?.n]);

  const steps = layout.nodes.filter((n): n is Extract<LayoutNode, { kind: "step" }> => n.kind === "step").sort((a, b) => a.y - b.y || a.x - b.x);
  // Cards in the order of the flow, from top to bottom then left to right: the order of Tab and of a screen reader.
  const ordered = [...layout.nodes].sort((a, b) => a.y - b.y || a.x - b.x);
  const position = (key: string) => steps.findIndex((n) => n.key === key) + 1;

  return (
    <div
      ref={box}
      role="application"
      aria-roledescription={K().region}
      aria-label={K().region}
      tabIndex={0}
      className="relative h-full w-full touch-none overflow-hidden bg-canvas outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      style={{
        backgroundImage: "radial-gradient(var(--border) 1px, transparent 1px)",
        backgroundSize: `${C.dotGap * (view?.z ?? 1)}px ${C.dotGap * (view?.z ?? 1)}px`,
        backgroundPosition: `${view?.x ?? 0}px ${view?.y ?? 0}px`,
      }}
      data-testid="wf-canvas"
    >
      {view && (
        <div className="absolute left-0 top-0 origin-top-left" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.z})` }}>
          <svg className="pointer-events-none absolute left-0 top-0 overflow-visible" width={layout.width} height={layout.height} aria-hidden>
            <defs>
              <marker id="wf-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0 0 L8 4 L0 8 z" fill="var(--input)" />
              </marker>
            </defs>
            {layout.edges.map((e) => (
              <path
                key={e.key}
                d={e.d}
                fill="none"
                stroke="var(--input)"
                strokeWidth={1.25}
                strokeDasharray={e.back ? "5 4" : undefined}
                markerEnd={layout.nodes.find((n) => n.key === e.to)?.kind === "add" ? undefined : "url(#wf-arrow)"}
              />
            ))}
          </svg>
          {ordered.map((n) => (
            <React.Fragment key={n.key}>
              <div className="group absolute" style={{ left: n.x, top: n.y, width: n.w, height: n.h }}>
                {n.kind === "trigger" ? (
                  <TriggerCard settings={settings} selected={selected === "trigger"} onSelect={() => onSelect("trigger")} onFocus={() => reveal(n)} />
                ) : n.kind === "step" ? (
                  <>
                    <StepCard
                      node={n}
                      data={data}
                      selected={selected === n.key}
                      flag={flags.get(n.key) ?? null}
                      position={fmt(K().position, { n: position(n.key), total: steps.length })}
                      onSelect={() => onSelect(n.key)}
                      onFocus={() => reveal(n)}
                    />
                    {!readOnly && <StepMenu graph={graph} step={n.step} pill={n.pill} selected={selected === n.key} onAction={onStepAction} />}
                  </>
                ) : readOnly ? null : (
                  <AddMenu exit={n.exit} end onAdd={onAdd}>
                    <button
                      type="button"
                      className={cn(plusClass, "size-full border-dashed")}
                      aria-label={K().add.title}
                      onFocus={() => reveal(n)}
                      data-testid={`wf-plus-${n.exit.stepId ?? "trigger"}-${n.exit.key}`}
                    >
                      <Plus />
                    </button>
                  </AddMenu>
                )}
              </div>
              {/* The links leaving a card come right after it (Tab goes from a card to the "+" below it). */}
              {layout.edges
                .filter((e) => e.from === n.key)
                .map((e) => (
                  <EdgeDecor key={e.key} edge={e} graph={graph} data={data} onAdd={onAdd} readOnly={readOnly} />
                ))}
            </React.Fragment>
          ))}
        </div>
      )}
      <Controls onIn={() => zoomBy(1 + C.zoom.step)} onOut={() => zoomBy(1 / (1 + C.zoom.step))} onTop={top} onFit={fit} />
    </div>
  );
}

// The menu of a card: duplicate, move up or down its path, remove. What is not possible here is not offered.
function StepMenu({
  graph,
  step,
  pill,
  selected,
  onAction,
}: {
  graph: WorkflowGraph;
  step: Step;
  pill: boolean;
  selected: boolean;
  onAction: (id: string, a: StepAction) => void;
}) {
  const M = K().menu;
  const items: { a: StepAction; icon: React.ReactNode; label: string; ok: boolean }[] = [
    { a: "duplicate", icon: <Copy />, label: M.duplicate, ok: canDuplicate(graph, step.id) },
    { a: "up", icon: <ArrowUp />, label: M.up, ok: !!moveStep(graph, step.id, "up") },
    { a: "down", icon: <ArrowDown />, label: M.down, ok: !!moveStep(graph, step.id, "down") },
  ];
  const shown = items.filter((i) => i.ok);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={cn(
            "absolute flex size-6 items-center justify-center rounded-md text-muted-foreground outline-none transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:opacity-100 [&_svg]:size-4",
            pill ? "-right-7 top-1/2 -translate-y-1/2" : "right-1.5 top-1.5",
            selected ? "opacity-100" : "opacity-0 group-hover:opacity-100",
          )}
          aria-label={fmt(M.label, { step: stepTitle(step) })}
          data-testid={`wf-menu-${step.id}`}
        >
          <MoreHorizontal />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-52">
        {shown.map((i) => (
          <DropdownMenuItem key={i.a} onSelect={() => onAction(step.id, i.a)} data-testid={`wf-menu-${i.a}`}>
            {i.icon}
            {i.label}
          </DropdownMenuItem>
        ))}
        {shown.length > 0 && <DropdownMenuSeparator />}
        <DropdownMenuItem className="text-destructive focus:text-destructive" onSelect={() => onAction(step.id, "remove")} data-testid="wf-menu-remove">
          <Trash2 />
          {W().steps.remove}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function EdgeDecor({
  edge,
  graph,
  data,
  onAdd,
  readOnly,
}: {
  edge: LayoutEdge;
  graph: WorkflowGraph;
  data: EditorData;
  onAdd: (exit: Exit, kind: AddKind) => void;
  readOnly?: boolean;
}) {
  const label = exitName(graph, edge.exit, data);
  return (
    <>
      {label && edge.label && (
        <Tip content={label}>
          <span
            className="absolute -translate-x-1/2 -translate-y-1/2 truncate rounded-full border bg-background px-2 py-0.5 text-[11px] font-medium text-muted-foreground shadow-xs"
            style={{ left: edge.label.x, top: edge.label.y, maxWidth: C.labelMaxWidth }}
            data-testid="wf-edge-label"
          >
            {label}
          </span>
        </Tip>
      )}
      {edge.insert && !readOnly && (
        <div className="absolute -translate-x-1/2 -translate-y-1/2" style={{ left: edge.insert.x, top: edge.insert.y }}>
          <AddMenu exit={edge.exit} end={false} onAdd={onAdd}>
            <button
              type="button"
              className={cn(plusClass, "size-5")}
              aria-label={K().add.between}
              data-testid={`wf-insert-${edge.exit.stepId ?? "trigger"}-${edge.exit.key}`}
            >
              <Plus />
            </button>
          </AddMenu>
        </div>
      )}
    </>
  );
}

const cardClass = (selected: boolean) =>
  cn(
    "flex size-full items-center gap-3 rounded-xl border bg-card px-3.5 text-left shadow-xs outline-none transition-[border-color,box-shadow] hover:border-input/60 focus-visible:ring-2 focus-visible:ring-ring",
    selected && "border-brand ring-2 ring-brand/25 hover:border-brand",
  );

function TriggerCard({ settings, selected, onSelect, onFocus }: { settings: WorkflowSettings; selected: boolean; onSelect: () => void; onFocus: () => void }) {
  const T = W().trigger;
  const webhook = settings.trigger.source === "webhook";
  const chosen = webhook || !!settings.trigger.event;
  const text = webhook ? T.webhook : chosen ? eventLabel(settings.trigger.event) : T.choose;
  return (
    <button
      type="button"
      className={cn(cardClass(selected), !chosen && "border-dashed border-brand/60 bg-brand-soft/40")}
      aria-pressed={selected}
      aria-label={`${T.title}${t.common.colon}${text}`}
      onClick={onSelect}
      onFocus={onFocus}
      data-testid="wf-node-trigger"
    >
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-brand [&_svg]:size-4">
        {webhook ? <Webhook /> : <Zap />}
      </span>
      <span className="grid min-w-0">
        <span className="text-xs text-muted-foreground">{T.title}</span>
        <span className={cn("truncate text-sm font-medium", !chosen && "text-brand")}>{text}</span>
      </span>
    </button>
  );
}

function StepCard({
  node,
  data,
  selected,
  flag,
  position,
  onSelect,
  onFocus,
}: {
  node: Extract<LayoutNode, { kind: "step" }>;
  data: EditorData;
  selected: boolean;
  flag: "error" | "warning" | null;
  position: string;
  onSelect: () => void;
  onFocus: () => void;
}) {
  const s = node.step;
  const sum = stepSummary(s, data);
  const label = `${position}${t.common.colon}${stepTitle(s)}, ${sum.text}${flag ? `. ${K().flag[flag]}` : ""}`;
  if (node.pill)
    return (
      <button
        type="button"
        className={cn(
          "flex size-full items-center justify-center gap-1.5 rounded-full border bg-background px-3 text-xs font-medium shadow-xs outline-none transition-colors hover:border-input/60 focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-3.5 [&_svg]:text-muted-foreground",
          selected && "border-brand ring-2 ring-brand/25",
          (flag === "error" || sum.missing) && !selected && "border-destructive/60",
        )}
        aria-pressed={selected}
        aria-label={label}
        onClick={onSelect}
        onFocus={onFocus}
        data-testid={`wf-node-${s.id}`}
      >
        <Clock />
        <span className="truncate">{sum.text}</span>
      </button>
    );
  return (
    <button
      type="button"
      className={cn(cardClass(selected), flag === "error" && !selected && "border-destructive/60")}
      aria-pressed={selected}
      aria-label={label}
      onClick={onSelect}
      onFocus={onFocus}
      data-testid={`wf-node-${s.id}`}
    >
      <span
        className={cn(
          "flex size-8 shrink-0 items-center justify-center rounded-lg [&_svg]:size-4",
          s.type === "send"
            ? "bg-success-soft text-success"
            : s.type === "condition"
              ? "bg-tone-violet-soft text-tone-violet-ink"
              : "bg-muted text-muted-foreground",
        )}
      >
        {iconOf(s)}
      </span>
      <span className="grid min-w-0 flex-1 pr-5">
        <span className="truncate text-sm font-medium">{stepTitle(s)}</span>
        <span className={cn("truncate text-xs", sum.missing ? "text-warning" : "text-muted-foreground")}>{sum.text}</span>
      </span>
      {flag && <span className={cn("size-2 shrink-0 rounded-full", flag === "error" ? "bg-destructive" : "bg-warning")} aria-hidden data-testid="wf-flag" />}
    </button>
  );
}

function Controls({ onIn, onOut, onTop, onFit }: { onIn: () => void; onOut: () => void; onTop: () => void; onFit: () => void }) {
  const Z = K().controls;
  const items: [string, string, React.ReactNode, () => void][] = [
    ["in", Z.zoomIn, <Plus key="i" />, onIn],
    ["out", Z.zoomOut, <Minus key="o" />, onOut],
    ["top", Z.top, <MoveUp key="t" />, onTop],
    ["fit", Z.fit, <LocateFixed key="f" />, onFit],
  ];
  return (
    <div className="absolute bottom-4 right-4 flex items-center gap-0.5 rounded-xl border bg-background p-1 shadow-md">
      {items.map(([id, label, icon, fn]) => (
        <Tip key={label} content={label}>
          <button
            type="button"
            className="flex size-8 items-center justify-center rounded-md text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-4"
            aria-label={label}
            onClick={fn}
            data-testid={`wf-zoom-${id}`}
          >
            {icon}
          </button>
        </Tip>
      ))}
    </div>
  );
}
