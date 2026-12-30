import * as React from "react";
import { CircleAlert, PanelRightClose, Settings2, Trash2, TriangleAlert, Webhook, Zap } from "lucide-react";
import { Button, Tabs, TabsContent, TabsList, TabsTrigger, Tip } from "../components/ui";
import type { Checklist, WorkflowGraph, WorkflowSettings } from "../lib/automation";
import { t } from "../i18n";
import { AUTOMATION } from "../../../shared/config";
import { STEP_ICONS, type Selection } from "./workflow-canvas";
import { stepProblems, stepTitle } from "./workflow-names";
import { ChecklistCard, SendPreview, StepFields, type Data } from "./workflow-steps";
import { WorkflowSettingsPanel } from "./workflow-settings-tab";
import { SimulateTab } from "./workflow-simulate";
import { TriggerPanel } from "./workflow-trigger";

// Panel on the right of the canvas. Nothing selected: the workflow's settings, its checklist and the simulation.
// The trigger card: what starts the workflow. A step: its fields.

const W = () => t.automation.wf;
export type PanelTab = "settings" | "simulate";

export function WorkflowPanel({
  d,
  name,
  setName,
  graph,
  setGraph,
  settings,
  setSettings,
  checklist,
  setChecklist,
  selected,
  setSelected,
  tab,
  setTab,
  onClose,
  onEnrich,
  onRemove,
  onShowStep,
  beforeSimulate,
  readOnly,
}: {
  d: Data;
  name: string;
  setName: (n: string) => void;
  graph: WorkflowGraph;
  setGraph: (g: WorkflowGraph) => void;
  settings: WorkflowSettings;
  setSettings: (s: WorkflowSettings) => void;
  checklist: Checklist;
  setChecklist: (c: Checklist) => void;
  selected: Selection;
  setSelected: (s: Selection) => void;
  tab: PanelTab;
  setTab: (t: PanelTab) => void;
  onClose: () => void;
  onEnrich: () => void;
  onRemove: (stepId: string) => void;
  onShowStep: (stepId: string) => void;
  beforeSimulate: () => Promise<void>;
  readOnly?: boolean;
}) {
  const P = W().panel;
  const step = selected && selected !== "trigger" ? graph.steps.find((s) => s.id === selected) : undefined;
  const sendTpl = step?.type === "send" ? d.templates.find((m) => m.id === step.templateId) : undefined;
  const webhook = settings.trigger.source === "webhook";
  const [icon, title] =
    selected === "trigger"
      ? [webhook ? <Webhook key="i" /> : <Zap key="i" />, W().trigger.title]
      : step
        ? [STEP_ICONS[step.type === "wait" && step.wait.mode === "event" ? "waitEvent" : step.type], stepTitle(step)]
        : [<Settings2 key="i" />, P.workflow];
  const heading = React.useRef<HTMLHeadingElement>(null);
  const aside = React.useRef<HTMLElement>(null);
  // Escape in the panel of a card: back to the workflow's settings, the focus back on the card.
  React.useEffect(() => {
    const el = aside.current;
    if (!el || !selected) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      setSelected(null);
      requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-testid="wf-node-${selected}"]`)?.focus());
    };
    el.addEventListener("keydown", onKey);
    return () => el.removeEventListener("keydown", onKey);
  }, [selected, setSelected]);
  // A card opened with the keyboard moves the focus to its panel.
  React.useEffect(() => {
    if (selected && heading.current && document.activeElement?.closest("[data-testid=wf-canvas]")) heading.current.focus();
  }, [selected]);
  return (
    <aside
      className="absolute inset-0 z-20 flex flex-col border-l bg-background md:static md:z-auto md:w-[var(--wf-panel)] md:shrink-0"
      style={{ "--wf-panel": `${AUTOMATION.canvas.panelWidth}px` } as React.CSSProperties}
      aria-label={P.label}
      ref={aside}
      data-testid="wf-panel"
    >
      <div className="flex items-center gap-2 border-b px-4 py-3">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground [&_svg]:size-4">{icon}</span>
        <h2 ref={heading} tabIndex={-1} className="min-w-0 flex-1 truncate text-sm font-semibold outline-none">
          {title}
        </h2>
        {selected && (
          <Tip content={P.workflow}>
            <Button variant="ghost" size="icon" aria-label={P.workflow} onClick={() => setSelected(null)} data-testid="wf-panel-workflow">
              <Settings2 />
            </Button>
          </Tip>
        )}
        <Button variant="ghost" size="icon" aria-label={P.close} onClick={onClose} data-testid="wf-panel-close">
          <PanelRightClose />
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {/* The read-only showcase: every field shown, none changeable (the email of a send step stays viewable). */}
        {selected === "trigger" ? (
          <fieldset disabled={readOnly} className="contents">
            <TriggerPanel workflowId={d.id} settings={settings} setSettings={setSettings} data={d} saved={d.settings} />
          </fieldset>
        ) : step ? (
          <div className="grid grid-cols-[minmax(0,1fr)] gap-6">
            <StepProblems problems={stepProblems(step, graph, checklist, d)} />
            <StepFields
              key={step.id}
              step={step}
              graph={graph}
              data={d}
              setGraph={setGraph}
              readOnly={readOnly}
              triggerEvent={settings.trigger.event}
              preview={sendTpl ? <SendPreview key={sendTpl.id} id={sendTpl.id} groups={sendTpl.groups} /> : undefined}
            />
            {!readOnly && (
              <Button
                variant="outline"
                className="justify-self-start text-destructive hover:text-destructive"
                onClick={() => onRemove(step.id)}
                data-testid="wf-step-remove"
              >
                <Trash2 />
                {W().steps.remove}
              </Button>
            )}
          </div>
        ) : (
          <fieldset disabled={readOnly} className="contents">
            <Tabs value={tab} onValueChange={(v) => setTab(v as PanelTab)}>
              <TabsList className="mb-4 w-full">
                <TabsTrigger value="settings" className="flex-1" data-testid="wf-tab-settings">
                  {W().tabs.settings}
                </TabsTrigger>
                <TabsTrigger value="simulate" className="flex-1" data-testid="wf-tab-simulate">
                  {W().tabs.simulate}
                </TabsTrigger>
              </TabsList>
              <TabsContent value="settings" className="grid grid-cols-[minmax(0,1fr)] gap-6">
                <ChecklistCard checklist={checklist} graph={graph} data={d} onEnrich={onEnrich} onShowStep={onShowStep} />
                <WorkflowSettingsPanel name={name} setName={setName} settings={settings} setSettings={setSettings} data={d} />
              </TabsContent>
              <TabsContent value="simulate">
                <SimulateTab d={d} onDone={setChecklist} beforeRun={beforeSimulate} />
              </TabsContent>
            </Tabs>
          </fieldset>
        )}
      </div>
    </aside>
  );
}

// What is wrong with the selected step, in sentences: why its card has a red (blocking) or amber dot.
function StepProblems({ problems }: { problems: { text: string; blocking: boolean }[] }) {
  if (!problems.length) return null;
  return (
    <ul className="grid gap-1.5 rounded-lg border bg-muted/30 p-3 text-sm" data-testid="wf-step-problems">
      {problems.map((p, i) => (
        <li key={i} className={p.blocking ? "flex items-start gap-2 text-destructive" : "flex items-start gap-2 text-warning"}>
          {p.blocking ? <CircleAlert className="mt-0.5 size-4 shrink-0" /> : <TriangleAlert className="mt-0.5 size-4 shrink-0" />}
          <span>{p.text}</span>
        </li>
      ))}
    </ul>
  );
}
