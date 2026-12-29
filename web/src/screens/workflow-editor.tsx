import * as React from "react";
import { ArrowLeft, Check, CircleAlert, Loader2, MoreVertical, PanelRightOpen, Pause, Play, Settings2, FlaskConical, Archive, Undo2 } from "lucide-react";
import { toast } from "sonner";
import {
  Alert,
  AlertDescription,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  ErrorState,
  Label,
  RadioGroup,
  RadioGroupItem,
  Skeleton,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tip,
} from "../components/ui";
import { useConfirm } from "../components/confirm";
import { useData, useSession } from "../lib/session";
import { Link, navigate, PATHS } from "../lib/router";
import { enrichApi } from "../lib/enrich-api";
import { duplicateStep, filledExits, insertStep, moveStep, removeStep } from "../lib/workflow-edit";
import { workflowsApi, type Checklist, type EditorData, type Workflow, type WorkflowGraph, type WorkflowSettings } from "../lib/automation";
import { cn } from "../lib/utils";
import { fmt, plural, t } from "../i18n";
import { AUTOMATION } from "../../../shared/config";
import { StatusBadge } from "./workflows";
import { ResultsTab, RevisionsTab, RunsTab } from "./workflow-history";
import { WorkflowCanvas, type Selection, type StepAction } from "./workflow-canvas";
import { WorkflowPanel, type PanelTab } from "./workflow-panel";
import { exitName, stepName, stepTitle } from "./workflow-names";
import { useAutosave, useHistory, type Content, type SaveState } from "./workflow-save";

// Workflow editor: a canvas (trigger on top, steps linked from top to bottom), the panel on the right (the workflow's
// settings, or the selected card), the activation card at the top left; the Results tab gathers results, journeys
// and revisions. Loaded on demand (App.tsx). The condition catalog comes from shared/workflow.ts.
// Every change is saved by itself (workflow-save.ts). An active workflow keeps running its live revision: the
// changes are a draft until "Publish the changes", which needs a simulation of the draft.

const W = () => t.automation.wf;

type Data = Workflow & EditorData & { checklist: Checklist };

// Draft suggested by the AI: what it understood and the templates to create, kept for the session.
function DraftNote({ id }: { id: string }) {
  const [note, setNote] = React.useState<{ reason: string; missing: string[] } | null>(null);
  React.useEffect(() => {
    try {
      setNote(JSON.parse(sessionStorage.getItem(`wf-draft-${id}`) ?? "null"));
    } catch {
      setNote(null);
    }
  }, [id]);
  if (!note) return null;
  return (
    <Alert data-testid="wf-draft-note">
      <AlertDescription className="grid gap-1">
        <span>{note.reason}</span>
        {note.missing.length > 0 && (
          <span>
            <span className="font-medium">{t.automation.wfAi.missing}</span>
            {t.common.colon}
            {note.missing.join(" ")}
          </span>
        )}
      </AlertDescription>
    </Alert>
  );
}

const contentOf = (w: Workflow): Content => ({ graph: w.graph, settings: w.settings, name: w.name });

// Where the saving stands, in a few words, next to the main action.
// The action bar of the canvas stays on one line: when it does not fit, the save state then the main action keep
// only their icon (the text stays read aloud and in the tooltip). Level 0: all the text, 1: no save text, 2: icons.
function FitBar({ deps, children }: { deps: unknown[]; children: (level: number) => React.ReactNode }) {
  const box = React.useRef<HTMLDivElement>(null);
  const bar = React.useRef<HTMLDivElement>(null);
  const [level, setLevel] = React.useState(0);
  const [width, setWidth] = React.useState(0);
  React.useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // Each new width or text starts again from the full bar, then removes text until it fits (before painting).
  const key = JSON.stringify([width, ...deps]);
  React.useLayoutEffect(() => setLevel(0), [key]);
  React.useLayoutEffect(() => {
    if (box.current && bar.current && level < 2 && bar.current.scrollWidth > box.current.clientWidth) setLevel(level + 1);
  }, [level, key]);
  return (
    <div ref={box} className="w-full">
      <div
        ref={bar}
        className="pointer-events-auto flex w-fit max-w-full flex-nowrap items-center gap-1.5 rounded-xl border bg-background p-1.5 shadow-md"
        data-testid="wf-actions"
      >
        {children(level)}
      </div>
    </div>
  );
}

function SaveStatus({ state, error, onRetry, compact }: { state: SaveState; error: string | null; onRetry: () => void; compact: boolean }) {
  const S = W().save;
  if (state === "error")
    return (
      <span className="flex items-center gap-1.5 text-xs text-destructive" role="status" data-testid="wf-save-state" data-state={state}>
        <CircleAlert className="size-3.5 shrink-0" />
        <span className="max-w-56 truncate" title={error ?? undefined}>
          {S.failed}
        </span>
        <Button size="sm" variant="outline" className="h-7" onClick={onRetry} data-testid="wf-save-retry">
          {S.retry}
        </Button>
      </span>
    );
  const text = { saved: S.saved, pending: S.pending, saving: S.saving, retrying: S.retrying, conflict: S.conflict }[state];
  const icon =
    state === "saved" ? (
      <Check className="size-3.5 shrink-0" />
    ) : state === "conflict" ? (
      <CircleAlert className="size-3.5 shrink-0" />
    ) : (
      <Loader2 className={cn("size-3.5 shrink-0", state !== "pending" && "animate-spin")} />
    );
  return (
    <Tip content={text}>
      <span
        className={cn("flex shrink-0 items-center gap-1 whitespace-nowrap px-1 text-xs", state === "retrying" ? "text-warning" : "text-muted-foreground")}
        role="status"
        aria-live="polite"
        data-testid="wf-save-state"
        data-state={state}
      >
        {icon}
        <span className={cn(compact && "sr-only")}>{text}</span>
      </span>
    </Tip>
  );
}

// Removing a step with several paths filled: which one goes on, what goes with the step.
function RemoveDialog({
  graph,
  stepId,
  data,
  onCancel,
  onConfirm,
}: {
  graph: WorkflowGraph;
  stepId: string;
  data: EditorData;
  onCancel: () => void;
  onConfirm: (keep: string) => void;
}) {
  const R = W().remove;
  const step = graph.steps.find((s) => s.id === stepId);
  const exits = filledExits(graph, stepId);
  const [keep, setKeep] = React.useState(exits[0]?.key ?? "none");
  if (!step) return null;
  const choices = [...exits.map((e) => ({ key: e.key, label: exitName(graph, { stepId, key: e.key }, data) ?? "" })), { key: "none", label: R.none }];
  const gone = removeStep(graph, stepId, keep).removed.slice(1);
  return (
    <Dialog open onOpenChange={(o) => !o && onCancel()}>
      <DialogContent role="alertdialog" data-testid="wf-remove-dialog">
        <DialogHeader>
          <DialogTitle>{fmt(R.title, { step: stepTitle(step) })}</DialogTitle>
          <DialogDescription>{R.description}</DialogDescription>
        </DialogHeader>
        <RadioGroup value={keep} onValueChange={setKeep} aria-label={R.keep}>
          {choices.map((c) => (
            <div key={c.key} className="flex items-center gap-2">
              <RadioGroupItem id={`wf-keep-${c.key}`} value={c.key} data-testid={`wf-keep-${c.key}`} />
              <Label htmlFor={`wf-keep-${c.key}`} className="font-normal">
                {c.key === "none" ? c.label : fmt(R.keepPath, { path: c.label })}
              </Label>
            </div>
          ))}
        </RadioGroup>
        <div className="rounded-md border bg-muted/30 p-3 text-sm" data-testid="wf-remove-also">
          {gone.length ? (
            <>
              <p className="font-medium">{plural(gone.length, R.also)}</p>
              <ul className="mt-1 list-disc pl-5 text-muted-foreground">
                {gone.map((id) => {
                  const s = graph.steps.find((x) => x.id === id);
                  return s ? <li key={id}>{stepName(s, data)}</li> : null;
                })}
              </ul>
            </>
          ) : (
            <p className="text-muted-foreground">{R.nothingElse}</p>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>
            {t.common.cancel}
          </Button>
          <Button variant="destructive" onClick={() => onConfirm(keep)} data-testid="wf-remove-confirm">
            {W().steps.remove}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// Saved elsewhere meanwhile: load the saved version, or keep these changes (saved over it).
function ConflictDialog({ onLoad, onKeep }: { onLoad: () => void; onKeep: () => void }) {
  const C = W().conflict;
  return (
    <Dialog open>
      <DialogContent role="alertdialog" data-testid="wf-conflict" onEscapeKeyDown={(e) => e.preventDefault()} onInteractOutside={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{C.title}</DialogTitle>
          <DialogDescription>{C.description}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={onKeep} data-testid="wf-conflict-keep">
            {C.keep}
          </Button>
          <Button onClick={onLoad} data-testid="wf-conflict-load">
            {C.load}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// What the draft of an active workflow changes, in a line.
function diffLine(d: Data): string {
  const D = W().draft;
  const diff = d.diff;
  if (!diff) return "";
  const parts = [
    diff.added.length ? plural(diff.added.length, D.added) : "",
    diff.removed.length ? plural(diff.removed.length, D.removed) : "",
    diff.changed.length ? plural(diff.changed.length, D.changed) : "",
    diff.settings ? D.settings : "",
  ].filter(Boolean);
  return parts.join(", ");
}

export function WorkflowScreen({ id }: { id: string }) {
  const data = useData(() => workflowsApi.get(id), [id]);
  const { account } = useSession();
  const readOnly = !!account?.showcase;
  // The server's view of the workflow (status, revisions, checklist): updated by each save, without touching the
  // content being edited.
  const [server, setServer] = React.useState<Data | null>(null);
  const [base, setBase] = React.useState<{ content: Content; version: string } | null>(null);
  const history = useHistory(null);
  const content = history.content;
  const [selected, setSelected] = React.useState<Selection>(null);
  const [revealStep, setRevealStep] = React.useState<{ id: string; n: number } | null>(null);
  const [removing, setRemoving] = React.useState<string | null>(null);
  // The panel is open beside the canvas on a computer; on a phone it covers the canvas, opened by a card.
  const [panelOpen, setPanelOpen] = React.useState(() => window.matchMedia(`(min-width: ${AUTOMATION.canvas.panelBeside}px)`).matches);
  const [panelTab, setPanelTab] = React.useState<PanelTab>("settings");
  const [view, setView] = React.useState<"workflow" | "results">("workflow");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const confirm = useConfirm();
  const first = React.useRef(true);

  const save = useAutosave({
    id,
    content,
    base,
    readOnly,
    onSaved: (w) => setServer((s) => (s ? { ...s, ...w } : s)),
  });

  // Loaded (or reloaded with nothing waiting to be saved): the content comes from the server.
  React.useEffect(() => {
    const d = data.data;
    if (!d) return;
    setServer(d);
    if (first.current || save.state === "saved") {
      history.reset(contentOf(d));
      setBase({ content: contentOf(d), version: d.version });
    }
    // A new workflow opens on its trigger card.
    if (first.current && !d.settings.trigger.event && d.settings.trigger.source !== "webhook") {
      setSelected("trigger");
      setPanelOpen(true);
    }
    first.current = false;
    // Only a new load counts, not the save state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.data]);

  // Undo and redo with the keyboard, outside a text field (a field keeps its own undo).
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (readOnly || !(e.metaKey || e.ctrlKey) || e.altKey) return;
      const el = e.target as HTMLElement;
      if (el.closest("input,textarea,[contenteditable=true],[role=dialog]")) return;
      const k = e.key.toLowerCase();
      if (k === "z" && !e.shiftKey ? history.undo() : (k === "z" && e.shiftKey) || k === "y" ? history.redo() : false) e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [history, readOnly]);

  // Bottom of what lies over the top of the canvas (action bar, notes), so the flow stays below it.
  const [overlay, setOverlay] = React.useState<HTMLDivElement | null>(null);
  const [overlayBottom, setOverlayBottom] = React.useState(0);
  React.useEffect(() => {
    if (!overlay) return;
    const ro = new ResizeObserver(() => setOverlayBottom(overlay.offsetTop + overlay.offsetHeight));
    ro.observe(overlay);
    return () => ro.disconnect();
  }, [overlay]);

  if (data.error) return <ErrorState message={data.error} onRetry={() => void data.reload()} retryLabel={t.common.retry} />;
  if (!server || !content) return <Skeleton className="m-8 h-96" />;
  const d = server;
  const { graph, settings, name } = content;
  const checklist = d.checklist;
  const A = W().actions;

  const setGraph = (g: WorkflowGraph, tag = "graph") => history.change({ ...history.current.current!, graph: g }, tag);
  const setSettings = (s: WorkflowSettings) => history.change({ ...history.current.current!, settings: s }, "settings");
  const setName = (n: string) => history.change({ ...history.current.current!, name: n }, "name");
  const setChecklist = (c: Checklist) => setServer((s) => (s ? { ...s, checklist: c } : s));

  // Fetches the server's view again (after an action): the content being edited stays.
  const refresh = async () => setServer(await workflowsApi.get(id));
  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    setBusy(true);
    setError(null);
    try {
      await save.flush();
      await fn();
      if (ok) toast.success(ok);
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const select = (s: Selection) => {
    setSelected(s);
    if (s) setPanelOpen(true);
  };
  const showStep = (stepId: string) => {
    select(stepId);
    setRevealStep((r) => ({ id: stepId, n: (r?.n ?? 0) + 1 }));
  };
  const showChecklist = () => {
    setSelected(null);
    setPanelTab("settings");
    setPanelOpen(true);
  };

  // Applies a removal; a notification offers to undo it.
  const applyRemove = (stepId: string, keep?: string) => {
    const before = history.current.current!;
    const step = before.graph.steps.find((s) => s.id === stepId);
    const r = removeStep(before.graph, stepId, keep === "none" ? "__none" : keep);
    history.change({ ...before, graph: r.graph });
    setRemoving(null);
    if (selected && r.removed.includes(selected)) setSelected(null);
    toast.success(r.removed.length > 1 ? plural(r.removed.length, W().remove.doneMany) : fmt(W().remove.done, { step: step ? stepTitle(step) : "" }), {
      action: { label: W().remove.undo, onClick: () => history.change(before) },
      duration: AUTOMATION.workflow.undoToastMs,
    });
  };
  const onStepAction = (stepId: string, a: StepAction) => {
    if (readOnly) return;
    if (a === "remove") {
      if (filledExits(graph, stepId).length > 1) setRemoving(stepId);
      else applyRemove(stepId);
      return;
    }
    if (a === "duplicate") {
      const r = duplicateStep(graph, stepId);
      if (r) {
        setGraph(r.graph, "");
        showStep(r.id);
      }
      return;
    }
    const moved = moveStep(graph, stepId, a);
    if (moved) {
      setGraph(moved, "");
      setRevealStep((r) => ({ id: stepId, n: (r?.n ?? 0) + 1 }));
    }
  };

  // The main action of the activation card: activate a draft, publish the changes, pause, resume.
  const primary = (() => {
    const go = () => (checklist.ready ? void act(() => workflowsApi.activate(d.id), A.activated) : showChecklist());
    if (d.status === "draft") return { label: A.activate, icon: <Play />, run: go, testid: "wf-activate" };
    if (d.status === "active" && d.unpublished) return { label: A.publish, icon: <Play />, run: go, testid: "wf-publish" };
    if (d.status === "active")
      return { label: A.pause, icon: <Pause />, run: () => void act(() => workflowsApi.pause(d.id), A.paused), testid: "wf-pause", outline: true };
    if (d.pausedReason !== "archived")
      return { label: A.resume, icon: <Play />, run: () => void act(() => workflowsApi.resume(d.id), A.activated), testid: "wf-resume" };
    return null;
  })();
  // Back to what runs: the draft takes the live revision's content (undo brings the draft back).
  const discard = () => {
    if (!d.live) return;
    const before = history.current.current!;
    history.change({ ...before, graph: d.live.graph, settings: d.live.settings });
    toast.success(W().draft.discarded, {
      action: { label: W().remove.undo, onClick: () => history.change(before) },
      duration: AUTOMATION.workflow.undoToastMs,
    });
  };

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="workflow">
      <Tabs value={view} onValueChange={(v) => setView(v as never)} className="flex min-h-0 flex-1 flex-col gap-0">
        <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b px-4 py-2.5 sm:px-6">
          <Link
            to={PATHS.workflows}
            className="flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            aria-label={W().back}
          >
            <ArrowLeft className="size-4" />
          </Link>
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <h1 className="truncate text-base font-semibold">{name.trim() || d.name}</h1>
            <StatusBadge wf={d} />
          </div>
          <TabsList className="order-last w-full sm:order-none sm:w-auto">
            <TabsTrigger value="workflow" className="flex-1 sm:flex-none" data-testid="wf-view-workflow">
              {W().tabs.workflow}
            </TabsTrigger>
            <TabsTrigger value="results" className="flex-1 sm:flex-none" data-testid="wf-view-results">
              {W().tabs.results}
            </TabsTrigger>
          </TabsList>
        </header>
        <TabsContent value="workflow" className="relative mt-0 flex min-h-0 flex-1">
          <div className="relative min-w-0 flex-1">
            <WorkflowCanvas
              inset={overlayBottom + AUTOMATION.canvas.overlayGap}
              graph={graph}
              settings={settings}
              data={d}
              checklist={checklist}
              selected={selected}
              onSelect={select}
              readOnly={readOnly}
              reveal={revealStep}
              onAdd={(exit, kind) => {
                const r = insertStep(graph, exit, kind);
                if (!r.id) return;
                setGraph(r.graph, "");
                showStep(r.id);
              }}
              onStepAction={onStepAction}
            />
            <div ref={setOverlay} className="pointer-events-none absolute left-4 right-16 top-4 flex flex-col items-start gap-2">
              <FitBar deps={[primary?.label, save.state, W().save.saved]}>
                {(level) => (
                  <>
                    {primary && !readOnly && (
                      <Tip content={primary.label}>
                        <Button
                          size="sm"
                          variant={primary.outline ? "outline" : "default"}
                          className="shrink-0"
                          loading={busy}
                          disabled={save.state === "conflict"}
                          onClick={primary.run}
                          data-testid={primary.testid}
                        >
                          {primary.icon}
                          <span className={cn(level >= 2 && "sr-only")}>{primary.label}</span>
                        </Button>
                      </Tip>
                    )}
                    {readOnly ? (
                      <span className="px-1 text-xs text-muted-foreground" data-testid="wf-read-only">
                        {W().save.readOnly}
                      </span>
                    ) : (
                      <SaveStatus state={save.state} error={save.error} onRetry={() => void save.retry()} compact={level >= 1} />
                    )}
                    {!readOnly && (
                      <Button
                        size="icon"
                        variant="ghost"
                        className="size-8"
                        aria-label={W().save.undo}
                        title={W().save.undo}
                        disabled={!history.canUndo}
                        onClick={() => history.undo()}
                        data-testid="wf-undo"
                      >
                        <Undo2 />
                      </Button>
                    )}
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button size="icon" variant="ghost" className="size-8" aria-label={W().panel.more} data-testid="wf-menu">
                          <MoreVertical />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="start">
                        <DropdownMenuItem onSelect={showChecklist}>
                          <Settings2 />
                          {W().panel.workflow}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onSelect={() => {
                            setSelected(null);
                            setPanelTab("simulate");
                            setPanelOpen(true);
                          }}
                        >
                          <FlaskConical />
                          {W().tabs.simulate}
                        </DropdownMenuItem>
                        {d.pausedReason !== "archived" && !readOnly && (
                          <>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              className="text-destructive focus:text-destructive"
                              onSelect={() =>
                                void confirm
                                  .ask({
                                    title: A.archiveTitle,
                                    description: A.archiveConfirm,
                                    confirmLabel: A.archive,
                                    destructive: true,
                                    action: () => workflowsApi.archive(d.id),
                                  })
                                  .then((ok) => ok !== null && navigate(PATHS.workflows))
                              }
                              data-testid="wf-archive"
                            >
                              <Archive />
                              {A.archive}
                            </DropdownMenuItem>
                          </>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </>
                )}
              </FitBar>
              {(d.unpublished || error || d.pausedReason) && (
                <div className="pointer-events-auto grid max-w-md gap-2">
                  {d.pausedReason && d.status === "paused" && (
                    <Alert>
                      <AlertDescription>{W().pausedReasons[d.pausedReason] ?? ""}</AlertDescription>
                    </Alert>
                  )}
                  {d.unpublished && (
                    <Alert data-testid="wf-unpublished">
                      <AlertDescription className="grid gap-2">
                        <span>
                          {W().draft.notLive}
                          {diffLine(d) && <span className="block text-xs text-muted-foreground">{diffLine(d)}</span>}
                        </span>
                        {!readOnly && (
                          <span className="flex flex-wrap gap-2">
                            {!checklist.ready && (
                              <Button size="sm" variant="outline" onClick={showChecklist}>
                                {W().draft.beforePublish}
                              </Button>
                            )}
                            <Button size="sm" variant="ghost" onClick={discard} data-testid="wf-discard">
                              {W().draft.discard}
                            </Button>
                          </span>
                        )}
                      </AlertDescription>
                    </Alert>
                  )}
                  {error && (
                    <Alert variant="destructive">
                      <AlertDescription>{error}</AlertDescription>
                    </Alert>
                  )}
                </div>
              )}
              <div className="pointer-events-auto max-w-md">
                <DraftNote id={d.id} />
              </div>
            </div>
            {!panelOpen && (
              <Button
                variant="outline"
                size="icon"
                className="absolute right-4 top-4 bg-background shadow-md"
                aria-label={W().panel.open}
                onClick={() => setPanelOpen(true)}
                data-testid="wf-panel-open"
              >
                <PanelRightOpen />
              </Button>
            )}
          </div>
          {panelOpen && (
            <WorkflowPanel
              d={d}
              name={name}
              setName={setName}
              graph={graph}
              setGraph={setGraph}
              settings={settings}
              setSettings={setSettings}
              checklist={checklist}
              setChecklist={setChecklist}
              selected={selected}
              setSelected={setSelected}
              tab={panelTab}
              setTab={setPanelTab}
              onClose={() => setPanelOpen(false)}
              onEnrich={() => void act(() => enrichApi.setAuto(true))}
              onRemove={(stepId) => onStepAction(stepId, "remove")}
              onShowStep={showStep}
              beforeSimulate={() => save.flush()}
              readOnly={readOnly}
            />
          )}
        </TabsContent>
        <TabsContent value="results" className="mt-0 min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto grid max-w-6xl grid-cols-[minmax(0,1fr)] gap-6 px-4 py-6 sm:px-8">
            <Tabs defaultValue="results">
              <TabsList className="max-w-full justify-start overflow-x-auto">
                {(["results", "runs", "revisions"] as const).map((k) => (
                  <TabsTrigger key={k} value={k}>
                    {W().tabs[k]}
                  </TabsTrigger>
                ))}
              </TabsList>
              <TabsContent value="results">
                <ResultsTab d={d} />
              </TabsContent>
              <TabsContent value="runs">
                <RunsTab d={d} />
              </TabsContent>
              <TabsContent value="revisions">
                <RevisionsTab d={d} />
              </TabsContent>
            </Tabs>
          </div>
        </TabsContent>
      </Tabs>
      {removing && <RemoveDialog graph={graph} stepId={removing} data={d} onCancel={() => setRemoving(null)} onConfirm={(k) => applyRemove(removing, k)} />}
      {save.state === "conflict" && (
        <ConflictDialog
          onLoad={() =>
            void workflowsApi.get(id).then((fresh) => {
              setServer(fresh);
              history.reset(contentOf(fresh));
              setBase({ content: contentOf(fresh), version: fresh.version });
            })
          }
          onKeep={() =>
            void workflowsApi.get(id).then((fresh) => {
              setServer(fresh);
              // Based on the saved version, these changes are then saved over it.
              setBase({ content: contentOf(fresh), version: fresh.version });
            })
          }
        />
      )}
      {confirm.element}
    </div>
  );
}
