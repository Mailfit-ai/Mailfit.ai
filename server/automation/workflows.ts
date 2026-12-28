import { AUTOMATION, ENRICH, TIME, TRUNCATE } from "../../shared/config.js";
import { ACCOUNT_ERR, AUTOMATION_ERR, AUTOMATION_TEXT } from "../../shared/messages.js";
import { currentLocale } from "../i18n.js";
import {
  conditionBlocks,
  CONDITIONS,
  defaultSettings,
  diffWorkflow,
  ENTRY_MODES,
  graphProblems,
  isWebhookEventName,
  nextsOf,
  TRIGGER_SOURCES,
  WAIT_UNITS,
  webhookEventName,
  withBlocks,
  type TriggerSource,
  waitMs,
  type Condition,
  type GraphProblems,
  type MatchMode,
  type Step,
  type WorkflowGraph,
  type WorkflowSettings,
} from "../../shared/workflow.js";
import { requirePermission } from "../accounts/service.js";
import { UserError, type Ctx } from "../context.js";
import { ApiError } from "../api/http.js";
import { renderModelFor } from "../api/models.js";
import { personalizePreview, workflowPersonalization } from "../personalization/service.js";
import { recordAudit } from "../accounts/audit.js";
import { autoEnabled } from "../enrich/service.js";
import { parseVariables, stepVariables, unknownTagsOf } from "../automation/variables.js";
import type { Facts } from "./conditions.js";
import { runSteps, type Exec, type RunState } from "./executor.js";
import { personTraits, templateKindOf, templateVariables, type WorkflowRow } from "./engine.js";
import { eventPropertyNames, eventView, eventsOf, latestEventProperties } from "./events.js";
import { hookReady, syncHook } from "./webhook-trigger.js";
import { directReady } from "./routes.js";
import { loadExclusions } from "../sending/engine.js";
import { resolveTimezone } from "../timing/zones.js";
import { workspaceTimezoneOf } from "../timing/workspace.js";
import { tokenId } from "../lib/ids.js";
import { clockIso } from "../lib/time.js";
import { sha256Hex } from "../lib/hash.js";
import { loadAudience } from "../audience/service.js";
import { ATTRIBUTE_LABELS } from "../../shared/attributes.js";

// Workflows: saving (each change creates a revision; an active workflow keeps its live revision until the new
// one has passed the checklist again), blocking checklist, activation, pause, simulation (same executor as
// the engine, sends rendered and not sent, imagined clock), results, journeys.

const bad = (msg: string, details?: unknown) => new ApiError(400, "workflowInvalid", AUTOMATION_ERR.workflowInvalid.replace("{detail}", msg), details);
const str = (v: unknown, n: number) =>
  String(v ?? "")
    .trim()
    .slice(0, n);
const int = (v: unknown, min: number, max: number, d: number) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : d;
};
const ID = /^[A-Za-z0-9_-]{1,40}$/;

// where: the trigger refuses the conditions that read the journey's emails (nobody is in a journey yet).
function cleanConditions(raw: unknown, where: "trigger" | "branch"): Condition[] {
  const L = AUTOMATION.workflow.conditionBlocks;
  const list = Array.isArray(raw) ? raw : [];
  if (list.length > L.max * L.conditionsEach) throw bad(`conditions > ${L.max * L.conditionsEach}`);
  const out = list.map((c: any): Condition => {
    const id = String(c?.id ?? "");
    if (!CONDITIONS[id] || (where === "trigger" && CONDITIONS[id].journeyOnly)) throw bad(`condition ${id.slice(0, 40)}`);
    const params: Record<string, unknown> = {};
    for (const p of CONDITIONS[id].params) {
      const v = c?.params?.[p.key];
      if (v === undefined || v === null || v === "") continue;
      const chars = p.kind === "link" ? TRUNCATE.clickUrlChars : 200;
      params[p.key] = Array.isArray(v) ? v.slice(0, 50).map((x) => (typeof x === "number" ? x : str(x, 100))) : typeof v === "number" ? v : str(v, chars);
    }
    const block = Number(c?.block);
    return Number.isInteger(block) && block > 0 ? { id, params, block } : { id, params };
  });
  const blocks = conditionBlocks(out);
  if (blocks.length > L.max) throw bad(`blocks > ${L.max}`);
  if (blocks.some((b) => b.length > L.conditionsEach)) throw bad(`conditions > ${L.conditionsEach}`);
  return withBlocks(blocks);
}

// workflowId: the workflow saved (a webhook trigger listens to its own reserved name); absent before creation.
export function cleanSettings(raw: any, base: WorkflowSettings = defaultSettings(), workflowId?: string): WorkflowSettings {
  const r = raw ?? {};
  const d = base;
  const source: TriggerSource =
    r.trigger?.source !== undefined
      ? (TRIGGER_SOURCES as readonly string[]).includes(r.trigger.source)
        ? r.trigger.source
        : "event"
      : (d.trigger.source ?? "event");
  const event =
    source === "webhook"
      ? workflowId
        ? webhookEventName(workflowId)
        : ""
      : r.trigger?.event !== undefined
        ? str(r.trigger.event, AUTOMATION.events.nameChars)
        : isWebhookEventName(d.trigger.event)
          ? ""
          : d.trigger.event;
  // A reserved name is only ever the workflow's own address.
  if (source === "event" && isWebhookEventName(event)) throw bad("trigger");
  const days = Array.isArray(r.window?.days) ? ([...new Set(r.window.days.map(Number).filter((x: number) => x >= 1 && x <= 7))] as number[]) : d.window.days;
  return {
    trigger: {
      event,
      conditions: r.trigger?.conditions !== undefined ? cleanConditions(r.trigger.conditions, "trigger") : d.trigger.conditions,
      ...matchOf(r.trigger?.match !== undefined ? r.trigger.match : d.trigger.match),
      // Written only for a webhook: the settings of the other workflows stay as they were saved.
      ...(source === "webhook" ? { source } : {}),
    },
    entry: {
      mode: (ENTRY_MODES as readonly string[]).includes(r.entry?.mode) ? r.entry.mode : d.entry.mode,
      days: int(r.entry?.days, 1, 3650, d.entry.days),
    },
    goal: r.goal === null ? null : r.goal?.event ? { event: str(r.goal.event, AUTOMATION.events.nameChars) } : d.goal,
    window: {
      enabled: r.window?.enabled !== undefined ? r.window.enabled === true : d.window.enabled,
      startHour: int(r.window?.startHour, 0, 23, d.window.startHour),
      endHour: int(r.window?.endHour, 1, 24, d.window.endHour),
      days: days.length ? days : d.window.days,
    },
    maxEntriesPerHour: int(r.maxEntriesPerHour, 1, 100_000, d.maxEntriesPerHour),
    maxEventAgeMinutes: int(
      r.maxEventAgeMinutes,
      1,
      AUTOMATION.workflowDefaults.maxEventAgeCapMinutes,
      d.maxEventAgeMinutes ?? AUTOMATION.workflowDefaults.maxEventAgeMinutes,
    ),
    consentOnEntry: r.consentOnEntry !== undefined ? r.consentOnEntry === true : d.consentOnEntry === true,
  };
}

// "any" is written only when chosen: lists saved before it read as "all".
const matchOf = (v: unknown): { match?: MatchMode } => (v === "any" ? { match: "any" } : {});

const nextRef = (v: unknown) => (v === null || v === undefined || v === "" ? null : String(v).slice(0, 40));

export function cleanGraph(raw: any): WorkflowGraph {
  const steps = Array.isArray(raw?.steps) ? raw.steps : [];
  if (steps.length > AUTOMATION.workflow.stepsMax) throw bad(`steps > ${AUTOMATION.workflow.stepsMax}`);
  const seen = new Set<string>();
  const out: Step[] = steps.map((s: any): Step => {
    const id = String(s?.id ?? "");
    if (!ID.test(id) || seen.has(id)) throw bad(`step id ${id.slice(0, 40)}`);
    seen.add(id);
    const label = s.label ? str(s.label, AUTOMATION.workflow.labelChars) : undefined;
    switch (s?.type) {
      case "send": {
        const variables = Object.fromEntries(
          Object.entries((s.variables ?? {}) as Record<string, unknown>)
            .slice(0, AUTOMATION.variables.max)
            .map(([k, v]) => [str(k, 40).toLowerCase(), str(v, AUTOMATION.variables.linkChars)]),
        );
        // brief: what the email must say (proposed by "Describe your workflow"), to write or choose the template.
        const brief = s.brief ? str(s.brief, AUTOMATION.workflow.briefChars) : undefined;
        return { id, type: "send", templateId: str(s.templateId, 60), variables, next: nextRef(s.next), label, ...(brief ? { brief } : {}) };
      }
      case "wait": {
        const w = s.wait ?? {};
        // A negative duration is refused, not silently turned into zero (a date offset may be negative: before).
        if (w.mode !== "date" && Number(w.amount) < 0) throw bad(`step ${id}: wait ${w.amount} < 0`);
        const unit = (WAIT_UNITS as readonly string[]).includes(w.unit) ? w.unit : "days";
        const wait =
          w.mode === "date"
            ? { mode: "date" as const, trait: str(w.trait, 60), offsetDays: int(w.offsetDays, -365, 365, 0), hour: int(w.hour, 0, 23, 9) }
            : w.mode === "event"
              ? { mode: "event" as const, event: str(w.event, AUTOMATION.events.nameChars), amount: int(w.amount, 1, 100_000, 1), unit }
              : { mode: "duration" as const, amount: int(w.amount, 0, 100_000, 1), unit };
        return { id, type: "wait", wait, next: nextRef(s.next), ...(wait.mode === "event" ? { timeoutNext: nextRef(s.timeoutNext) } : {}), label };
      }
      case "condition": {
        const branches = (Array.isArray(s.branches) ? s.branches : []).map((b: any) => ({
          label: str(b?.label, AUTOMATION.workflow.labelChars),
          conditions: cleanConditions(b?.conditions, "branch"),
          ...matchOf(b?.match),
          next: nextRef(b?.next),
        }));
        if (branches.length > AUTOMATION.workflow.branchesMax) throw bad(`branches > ${AUTOMATION.workflow.branchesMax}`);
        return { id, type: "condition", branches, defaultNext: nextRef(s.defaultNext), label };
      }
      case "update":
        return { id, type: "update", trait: str(s.trait, 60), value: str(s.value, 500), next: nextRef(s.next), label };
      case "exit":
        return { id, type: "exit", label };
      default:
        throw bad(`step type ${String(s?.type).slice(0, 20)}`);
    }
  });
  const start = nextRef(raw?.start) ?? out[0]?.id ?? null;
  return { start, steps: out };
}

function row(ctx: Ctx, id: string): WorkflowRow & { created_at: string; updated_at: string; archived_at: string | null; description: string | null } {
  const r = ctx.scope.prepare("SELECT * FROM workflows WHERE workspace_id = @ws AND id = @id").get<any>({ id: String(id) });
  if (!r) throw new UserError(AUTOMATION_ERR.workflowNotFound, 404, "notFound");
  return r;
}

function writeRevision(ctx: Ctx, wfId: string, revision: number, settings: WorkflowSettings, graph: WorkflowGraph, note: string) {
  ctx.scope
    .prepare(
      "INSERT INTO workflow_revisions (workspace_id, workflow_id, revision, settings, graph, note, created_by, created_at) VALUES (@ws, @wf, @rev, @s, @g, @note, @by, @at)",
    )
    .run({ wf: wfId, rev: revision, s: JSON.stringify(settings), g: JSON.stringify(graph), note, by: ctx.userId, at: clockIso(ctx) });
}

// Version of what is saved (name, settings, graph): sent back with each save by the editor, so that a save based on
// an older version (another tab, another person) is refused instead of overwriting it.
const versionOf = (r: { name: string; settings: string; graph: string }) => sha256Hex(`${r.name}\u0000${r.settings}\u0000${r.graph}`).slice(0, 16);

function revisionRow(ctx: Ctx, wfId: string, revision: number) {
  return ctx.scope
    .prepare(
      "SELECT settings, graph, created_by AS createdBy, created_at AS createdAt FROM workflow_revisions WHERE workspace_id = @ws AND workflow_id = @wf AND revision = @rev",
    )
    .get<{ settings: string; graph: string; createdBy: string | null; createdAt: string }>({ wf: wfId, rev: revision });
}

function workflowView(ctx: Ctx, r: ReturnType<typeof row>) {
  const settings = JSON.parse(r.settings) as WorkflowSettings;
  const graph = JSON.parse(r.graph) as WorkflowGraph;
  // A draft of an active (or paused) workflow: what differs from the live revision, which the people in a journey
  // keep following until the changes are published.
  const liveRow = r.active_revision !== null && r.revision !== r.active_revision ? revisionRow(ctx, r.id, r.active_revision) : undefined;
  const live = liveRow ? { settings: JSON.parse(liveRow.settings) as WorkflowSettings, graph: JSON.parse(liveRow.graph) as WorkflowGraph } : null;
  const diff = live ? diffWorkflow(live, { settings, graph }) : null;
  const unpublished = !!diff && (diff.settings || diff.added.length + diff.removed.length + diff.changed.length > 0);
  const counts = ctx.scope
    .prepare("SELECT status, COUNT(*) AS n FROM workflow_runs WHERE workspace_id = @ws AND workflow_id = @wf GROUP BY status")
    .all<{ status: string; n: number }>({ wf: r.id });
  const c = Object.fromEntries(counts.map((x) => [x.status, x.n]));
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    status: r.status,
    pausedReason: r.paused_reason,
    revision: r.revision,
    activeRevision: r.active_revision,
    testedRevision: r.tested_revision,
    // Changes not live yet (the active workflow keeps its revision until the checklist is passed again).
    unpublished,
    live: unpublished ? live : null,
    diff: unpublished ? diff : null,
    version: versionOf(r),
    settings,
    graph,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    activatedAt: r.activated_at,
    entered: Object.values(c).reduce((a, b) => a + b, 0),
    running: c.running ?? 0,
  };
}

export function listWorkflows(ctx: Ctx) {
  return ctx.scope
    .prepare("SELECT * FROM workflows WHERE workspace_id = @ws AND archived_at IS NULL ORDER BY updated_at DESC")
    .all<any>()
    .map((r) => workflowView(ctx, r));
}

export function getWorkflow(ctx: Ctx, id: string) {
  return workflowView(ctx, row(ctx, id));
}

export function createWorkflow(ctx: Ctx, input: { name?: unknown; description?: unknown; settings?: unknown; graph?: unknown }) {
  requirePermission(ctx.role, "editNewsletters");
  // Without a name: a dated default name, to change on the canvas.
  const name = str(input.name, AUTOMATION.workflow.nameChars) || defaultWorkflowName(ctx);
  const id = tokenId("wf");
  const settings = cleanSettings(input.settings, defaultSettings(), id);
  const graph = cleanGraph(input.graph ?? { steps: [] });
  const at = clockIso(ctx);
  ctx.scope.transaction(() => {
    ctx.scope
      .prepare(
        "INSERT INTO workflows (id, workspace_id, name, description, status, revision, settings, graph, created_at, updated_at) VALUES (@id, @ws, @name, @d, 'draft', 1, @s, @g, @at, @at)",
      )
      .run({ id, name, d: input.description ? str(input.description, 2000) : null, s: JSON.stringify(settings), g: JSON.stringify(graph), at });
    writeRevision(ctx, id, 1, settings, graph, "created");
    syncHook(ctx, id, settings);
  });
  recordAudit(ctx, "workflow.create", `${name} ${id}`);
  if (settings.consentOnEntry) recordAudit(ctx, "workflow.consentOnEntry", `${name} : on`);
  return getWorkflow(ctx, id);
}

// Default name of a new workflow: today's date, in the interface language, never the name of another workflow.
function defaultWorkflowName(ctx: Ctx, locale: string = currentLocale()): string {
  const date = ctx.deps.now().toLocaleDateString(locale, { day: "numeric", month: "long" });
  const base = AUTOMATION_TEXT.workflowDefaultName.replace("{date}", date);
  const taken = new Set(
    ctx.scope
      .prepare("SELECT name FROM workflows WHERE workspace_id = @ws")
      .all<{ name: string }>()
      .map((w) => w.name.trim().toLowerCase()),
  );
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; ; n++) {
    const candidate = ACCOUNT_ERR.numbered.replace("{name}", base).replace("{n}", String(n));
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

// A draft revision is rewritten in place while it is being edited: not live, followed by nobody, written by the same
// person a short while ago. Otherwise a save opens a new revision (the history keeps one per editing session).
function rewritable(ctx: Ctx, r: ReturnType<typeof row>): boolean {
  if (r.revision === r.active_revision) return false;
  const rev = revisionRow(ctx, r.id, r.revision);
  if (!rev || rev.createdBy !== ctx.userId) return false;
  if (ctx.deps.now().getTime() - Date.parse(rev.createdAt) > AUTOMATION.workflow.revisionSessionMinutes * TIME.minuteMs) return false;
  return !ctx.scope
    .prepare("SELECT 1 AS x FROM workflow_runs WHERE workspace_id = @ws AND workflow_id = @wf AND revision = @rev LIMIT 1")
    .get({ wf: r.id, rev: r.revision });
}

// A save never breaks the graph: no new exit (nor the start) leading to a step that does not exist, no new step
// that no path reaches. What was already so in the saved graph (an AI draft, an older save) stays accepted, to be
// linked or removed.
function checkGraph(graph: WorkflowGraph, before: WorkflowGraph) {
  const p = graphProblems(graph);
  const was = graphProblems(before);
  const key = (d: GraphProblems["dangling"][number]) => `${d.stepId}:${d.exit}:${d.next}`;
  const known = new Set(was.dangling.map(key));
  const dangling = p.dangling.filter((d) => !known.has(key(d)));
  if (dangling.length) throw bad(`next ${dangling[0].next}`, { dangling });
  if (graph.steps.length && !graph.start) throw bad("start");
  const already = new Set(was.orphans);
  const orphans = p.orphans.filter((id) => !already.has(id));
  if (orphans.length) throw bad(`unreached step ${orphans[0]}`, { orphans });
}

export function updateWorkflow(
  ctx: Ctx,
  id: string,
  input: { name?: unknown; description?: unknown; settings?: unknown; graph?: unknown; baseVersion?: unknown },
) {
  requirePermission(ctx.role, "editNewsletters");
  const r = row(ctx, id);
  // The editor sends the version it started from: a save made on an older version is refused (409) and the
  // editor reloads the saved one, never written over it.
  if (input.baseVersion !== undefined && String(input.baseVersion) !== versionOf(r))
    throw new UserError(AUTOMATION_ERR.workflowConflict, 409, "workflowConflict");
  const name = input.name !== undefined ? str(input.name, AUTOMATION.workflow.nameChars) || r.name : r.name;
  const settings = input.settings !== undefined ? cleanSettings(input.settings, JSON.parse(r.settings), r.id) : (JSON.parse(r.settings) as WorkflowSettings);
  const before = JSON.parse(r.graph) as WorkflowGraph;
  const graph = input.graph !== undefined ? cleanGraph(input.graph) : before;
  if (input.graph !== undefined) checkGraph(graph, before);
  const changed = JSON.stringify(settings) !== r.settings || JSON.stringify(graph) !== r.graph;
  const inPlace = changed && rewritable(ctx, r);
  const revision = changed && !inPlace ? r.revision + 1 : r.revision;
  ctx.scope.transaction(() => {
    ctx.scope
      .prepare(
        "UPDATE workflows SET name = @name, description = @d, settings = @s, graph = @g, revision = @rev, updated_at = @at WHERE workspace_id = @ws AND id = @id",
      )
      .run({
        id: r.id,
        name,
        d: input.description !== undefined ? str(input.description, 2000) || null : r.description,
        s: JSON.stringify(settings),
        g: JSON.stringify(graph),
        rev: revision,
        at: clockIso(ctx),
      });
    if (inPlace) {
      ctx.scope
        .prepare("UPDATE workflow_revisions SET settings = @s, graph = @g WHERE workspace_id = @ws AND workflow_id = @wf AND revision = @rev")
        .run({ wf: r.id, rev: revision, s: JSON.stringify(settings), g: JSON.stringify(graph) });
      // The simulation was made on what the revision said before: to be made again.
      ctx.scope
        .prepare("UPDATE workflows SET tested_revision = NULL WHERE workspace_id = @ws AND id = @id AND tested_revision = @rev")
        .run({ id: r.id, rev: revision });
    } else if (changed) writeRevision(ctx, r.id, revision, settings, graph, "updated");
    syncHook(ctx, r.id, settings);
  });
  if (changed && !inPlace) recordAudit(ctx, "workflow.update", `${name} (r${revision})`);
  if (settings.consentOnEntry !== ((JSON.parse(r.settings) as Partial<WorkflowSettings>).consentOnEntry === true))
    recordAudit(ctx, "workflow.consentOnEntry", `${name} : ${settings.consentOnEntry ? "on" : "off"}`);
  return getWorkflow(ctx, r.id);
}

export function archiveWorkflow(ctx: Ctx, id: string) {
  requirePermission(ctx.role, "editNewsletters");
  const r = row(ctx, id);
  ctx.scope
    .prepare("UPDATE workflows SET archived_at = @at, status = 'paused', paused_reason = 'archived', updated_at = @at WHERE workspace_id = @ws AND id = @id")
    .run({ id: r.id, at: clockIso(ctx) });
  recordAudit(ctx, "workflow.status", `${r.name} : archived`);
  return { ok: true };
}

// ---------- Checklist ----------

export interface CheckItem {
  id: string;
  ok: boolean;
  blocking: boolean;
  detail?: Record<string, unknown>;
}

// Loop without a wait: a cycle that goes through no step that really waits. A zero wait, or a wait until
// a date (already past: we continue right away), does not stop a loop.
const realWait = (s: Step) => s.type === "wait" && (s.wait.mode === "event" || (s.wait.mode === "duration" && waitMs(s.wait.amount, s.wait.unit) > 0));
function loopWithoutWait(graph: WorkflowGraph): string[] {
  const byId = new Map(graph.steps.map((s) => [s.id, s]));
  const color = new Map<string, number>();
  const bad: string[] = [];
  const visit = (id: string, stack: string[]) => {
    const s = byId.get(id);
    if (!s || realWait(s)) return;
    if (color.get(id) === 1) {
      bad.push(...stack.slice(stack.indexOf(id)));
      return;
    }
    if (color.get(id) === 2) return;
    color.set(id, 1);
    for (const n of nextsOf(s)) if (n.next) visit(n.next, [...stack, id]);
    color.set(id, 2);
  };
  for (const s of graph.steps) visit(s.id, []);
  return [...new Set(bad)];
}

function templatesUsingCompany(ctx: Ctx, ids: string[]): string[] {
  if (!ids.length) return [];
  const rows = ctx.scope.prepare(`SELECT id, cohorts FROM api_models WHERE workspace_id = @ws`).all<{ id: string; cohorts: string }>();
  const attrs = Object.values(ENRICH.attrs) as string[];
  return rows.filter((r) => ids.includes(r.id) && attrs.some((a) => r.cohorts.includes(`"${a}"`))).map((r) => r.id);
}

export function checklist(ctx: Ctx, id: string): { ready: boolean; items: CheckItem[]; warnings: CheckItem[] } {
  const r = row(ctx, id);
  const settings = JSON.parse(r.settings) as WorkflowSettings;
  const graph = JSON.parse(r.graph) as WorkflowGraph;
  const byId = new Map(graph.steps.map((s) => [s.id, s]));
  const items: CheckItem[] = [];
  const warnings: CheckItem[] = [];
  items.push({ id: "direct", ok: directReady(ctx), blocking: true });
  // A webhook trigger needs its address (not revoked).
  items.push({ id: "trigger", ok: !!settings.trigger.event && (settings.trigger.source !== "webhook" || hookReady(ctx, r.id)), blocking: true });
  items.push({ id: "steps", ok: !!graph.start && byId.has(graph.start), blocking: true });
  // Templates: present, not archived, with no unknown tag.
  const sends = graph.steps.filter((s): s is Extract<Step, { type: "send" }> => s.type === "send");
  const badTemplates: { stepId: string; templateId: string; why: string; tags?: string[] }[] = [];
  const missingVars: { stepId: string; variables: string[] }[] = [];
  // A variable the entry event carries, or a contact field of the same name, is filled at send time: no warning.
  const fromEvent = new Set(eventPropertyNames(ctx, settings.trigger.event));
  let fields: Set<string> | null = null;
  const fromContact = (name: string) => (fields ??= new Set(contactFieldNames(ctx))).has(name);
  for (const s of sends) {
    const m = ctx.scope.prepare("SELECT * FROM api_models WHERE workspace_id = @ws AND id = @id").get<any>({ id: s.templateId });
    if (!m) {
      badTemplates.push({ stepId: s.id, templateId: s.templateId, why: "missing" });
      continue;
    }
    if (m.archived_at) badTemplates.push({ stepId: s.id, templateId: s.templateId, why: "archived" });
    const versions = ctx.scope.prepare("SELECT * FROM api_model_versions WHERE workspace_id = @ws AND model_id = @id").all<any>({ id: s.templateId });
    const defs = parseVariables(m.variables);
    const unknown = unknownTagsOf(versions.map((v) => ({ ...v, content: v.content })) as never, defs);
    if (unknown.length) badTemplates.push({ stepId: s.id, templateId: s.templateId, why: "tags", tags: unknown });
    const need = defs
      .filter((d) => d.required && !d.fallback && !(s.variables ?? {})[d.name] && !fromEvent.has(d.name) && !fromContact(d.name))
      .map((d) => d.name);
    if (need.length) missingVars.push({ stepId: s.id, variables: need });
  }
  items.push({ id: "templates", ok: sends.length > 0 && badTemplates.length === 0, blocking: true, detail: { problems: badTemplates, sends: sends.length } });
  // Each exit leads to an existing step (the end is marked by an "exit" step).
  const dangling = graph.steps.flatMap((s) =>
    nextsOf(s)
      .filter((n) => !n.next || !byId.has(n.next))
      .map((n) => ({ stepId: s.id, exit: n.key })),
  );
  items.push({ id: "paths", ok: dangling.length === 0, blocking: true, detail: { dangling } });
  const loops = loopWithoutWait(graph);
  items.push({ id: "loops", ok: loops.length === 0, blocking: true, detail: { steps: loops } });
  // "A cliqué sur le lien" with no link: never true. Listed only when the workflow has one.
  const linkSteps = graph.steps.filter(
    (s) => s.type === "condition" && s.branches.some((b) => b.conditions.some((c) => CONDITIONS[c.id]?.params.some((p) => p.kind === "link"))),
  );
  if (linkSteps.length) {
    const empty = linkSteps
      .filter(
        (s) =>
          s.type === "condition" &&
          s.branches.some((b) => b.conditions.some((c) => CONDITIONS[c.id]?.params.some((p) => p.kind === "link" && !String(c.params[p.key] ?? "").trim()))),
      )
      .map((s) => s.id);
    items.push({ id: "links", ok: empty.length === 0, blocking: true, detail: { steps: empty } });
  }
  items.push({ id: "simulated", ok: r.tested_revision === r.revision, blocking: true });
  // Warnings (non-blocking).
  if (missingVars.length) warnings.push({ id: "variables", ok: false, blocking: false, detail: { steps: missingVars } });
  const reachable = new Set<string>();
  const walk = (sid: string | null) => {
    if (!sid || reachable.has(sid) || !byId.has(sid)) return;
    reachable.add(sid);
    for (const n of nextsOf(byId.get(sid)!)) walk(n.next);
  };
  walk(graph.start);
  const unreachable = graph.steps.filter((s) => !reachable.has(s.id)).map((s) => s.id);
  if (unreachable.length) warnings.push({ id: "unreachable", ok: false, blocking: false, detail: { steps: unreachable } });
  // A condition that only changes the text (each branch sends a template then joins the same step): a single
  // template, with one version per group, does better.
  for (const s of graph.steps) {
    if (s.type !== "condition") continue;
    const outs = [...s.branches.map((b) => b.next), s.defaultNext].map((n) => (n ? byId.get(n) : undefined));
    if (outs.length > 1 && outs.every((o) => o?.type === "send") && new Set(outs.map((o) => (o as Extract<Step, { type: "send" }>).next)).size === 1)
      warnings.push({ id: "textOnlyCondition", ok: false, blocking: false, detail: { stepId: s.id } });
  }
  // Company traits used (conditions or groups of a template) without automatic enrichment.
  const conds = [...settings.trigger.conditions, ...graph.steps.flatMap((s) => (s.type === "condition" ? s.branches.flatMap((b) => b.conditions) : []))];
  const usesCompany =
    conds.some((c) => CONDITIONS[c.id]?.usesCompany) ||
    templatesUsingCompany(
      ctx,
      sends.map((s) => s.templateId),
    ).length > 0;
  if (usesCompany && !autoEnabled(ctx)) warnings.push({ id: "suggestEnrich", ok: false, blocking: false });
  // Steps that send a marketing template while the workflow does not grant consent on entry: only people who are
  // already subscribed receive them (the others skip the step). Warns, does not block.
  const marketingSteps = sends.filter((s) => templateKindOf(ctx, s.templateId) === "marketing").map((s) => s.id);
  if (marketingSteps.length && settings.consentOnEntry !== true)
    warnings.push({ id: "marketingConsent", ok: false, blocking: false, detail: { steps: marketingSteps } });
  return { ready: items.every((i) => i.ok || !i.blocking), items, warnings };
}

export function activateWorkflow(ctx: Ctx, id: string) {
  requirePermission(ctx.role, "sendNewsletters");
  const r = row(ctx, id);
  const check = checklist(ctx, id);
  if (!check.ready) throw new UserError(AUTOMATION_ERR.workflowNotReady, 409, "workflowNotReady");
  const at = clockIso(ctx);
  ctx.scope
    .prepare(
      "UPDATE workflows SET status = 'active', active_revision = revision, paused_reason = NULL, activated_at = COALESCE(activated_at, @at), updated_at = @at WHERE workspace_id = @ws AND id = @id",
    )
    .run({ id: r.id, at });
  recordAudit(ctx, "workflow.status", `${r.name} : active (r${r.revision})`);
  return getWorkflow(ctx, r.id);
}

export function pauseWorkflow(ctx: Ctx, id: string) {
  requirePermission(ctx.role, "sendNewsletters");
  const r = row(ctx, id);
  if (r.status !== "active" && r.status !== "paused") throw new ApiError(409, "workflowNotActive", AUTOMATION_ERR.pauseNotActive);
  ctx.scope
    .prepare("UPDATE workflows SET status = 'paused', paused_reason = 'manual', updated_at = @at WHERE workspace_id = @ws AND id = @id AND status = 'active'")
    .run({ id: r.id, at: clockIso(ctx) });
  recordAudit(ctx, "workflow.status", `${r.name} : paused`);
  return getWorkflow(ctx, r.id);
}

// Resume: the live revision resumes. Sends later than the tolerance are skipped by the engine.
export function resumeWorkflow(ctx: Ctx, id: string) {
  requirePermission(ctx.role, "sendNewsletters");
  const r = row(ctx, id);
  if (r.active_revision === null) return activateWorkflow(ctx, id);
  if (!directReady(ctx)) throw new UserError(AUTOMATION_ERR.notDirect, 409, "templateNotDirect");
  ctx.scope
    .prepare("UPDATE workflows SET status = 'active', paused_reason = NULL, updated_at = @at WHERE workspace_id = @ws AND id = @id")
    .run({ id: r.id, at: clockIso(ctx) });
  recordAudit(ctx, "workflow.status", `${r.name} : resumed`);
  return getWorkflow(ctx, r.id);
}

// ---------- Simulation ----------

export interface SimInput {
  email?: string;
  traits?: Record<string, unknown>;
  // Event waits: arrived (true) or not, per step.
  eventArrives?: Record<string, boolean>;
  // Enrichment in progress for the person: done within one minute, or not done within the time limit.
  enrichment?: "none" | "pending" | "timeout";
  events?: Record<string, number>;
  opened?: boolean;
  clicked?: boolean;
  // Links clicked in the journey's emails ("A cliqué sur le lien").
  clickedLinks?: string[];
  // Subscribed to marketing emails. Absent: their state in the contact book (or the consent granted on entry by the setting).
  subscribed?: boolean;
  // Properties of the entry event. Absent: those of the latest event of the trigger's name.
  properties?: Record<string, unknown>;
}

export async function simulateWorkflow(ctx: Ctx, id: string, input: SimInput) {
  // The simulation marks the revision as tested (checklist): same permissions as editing.
  requirePermission(ctx.role, "editNewsletters");
  const r = row(ctx, id);
  const settings = JSON.parse(r.settings) as WorkflowSettings;
  const graph = JSON.parse(r.graph) as WorkflowGraph;
  const email = str(input.email, 254).toLowerCase() || AUTOMATION.codeSample.email;
  const start = ctx.deps.now();
  let clock = start.getTime();
  const known = personTraits(ctx, email);
  const entryProps =
    input.properties && typeof input.properties === "object"
      ? (input.properties as Record<string, unknown>)
      : latestEventProperties(ctx, settings.trigger.event);
  const given = Object.fromEntries(Object.entries(input.traits ?? {}).map(([k, v]) => [str(k, 60), v]));
  const timeline: { at: string; stepId: string | null; kind: string; detail: Record<string, unknown> }[] = [];
  const traitsOf = (s: RunState) => ({ ...known, ...given, ...s.traits });
  const tz = (s: RunState) => resolveTimezone(traitsOf(s) as never, workspaceTimezoneOf(ctx)).tz;
  const errors: string[] = [];
  // Subscribed? What the call says, otherwise the contact book. The "have accepted" setting subscribes on entry
  // anyone not subscribed yet (never an unsubscribed or excluded person).
  const inBook = ctx.scope.prepare("SELECT status FROM contacts WHERE workspace_id = @ws AND email = @e").get<{ status: string }>({ e: email })?.status ?? null;
  const subscribed =
    typeof input.subscribed === "boolean"
      ? input.subscribed
      : inBook === "subscribed" || (settings.consentOnEntry === true && inBook === null && loadExclusions(ctx.scope, null).reason(email) === null);
  const clickedLinks = (Array.isArray(input.clickedLinks) ? input.clickedLinks : []).slice(0, 50).map((u) => str(u, TRUNCATE.clickUrlChars));
  const exec: Exec = {
    now: () => new Date(clock),
    facts: (s, salt): Facts => ({
      email,
      now: new Date(clock),
      tz: tz(s),
      traits: traitsOf(s),
      runId: `sim:${r.id}:${email}`,
      workflowId: r.id,
      enteredAt: start,
      salt,
      ctx,
      sim: { events: input.events ?? {}, opened: !!input.opened, clicked: !!input.clicked, clickedLinks, consent: subscribed },
    }),
    tz,
    templateKind: (tid) => ctx.scope.prepare("SELECT kind FROM api_models WHERE workspace_id = @ws AND id = @id").get<{ kind: any }>({ id: tid })?.kind ?? null,
    marketingConsent: () => subscribed,
    enrichPending: () => (input.enrichment === "timeout" ? true : input.enrichment === "pending" ? clock < start.getTime() + TIME.minuteMs : false),
    update: (s, trait, value) => {
      s.traits[trait] = value;
    },
    log: (_s, stepId, kind, detail = {}) => {
      timeline.push({ at: new Date(clock).toISOString(), stepId, kind, detail });
    },
    send: async (step, s) => {
      try {
        const variables = stepVariables(templateVariables(ctx, step.templateId), step.variables ?? {}, entryProps);
        const out = renderModelFor(ctx, step.templateId, { email, traits: traitsOf(s), variables });
        // What the person would get: the group's zones next to the adapted ones, or the reason (no credit).
        const pz = await personalizePreview(ctx, {
          modelId: out.row.id,
          settings: out.row.personalization,
          version: out.version,
          email,
          attrs: out.attrs,
          brand: out.setup.brand,
        });
        return {
          kind: "sent",
          detail: {
            templateId: step.templateId,
            variables,
            template: out.row.name,
            version: out.choice.name,
            reason: out.choice.reason,
            subject: out.subject,
            personalization: { personalized: pz.personalized, reason: pz.reason, group: pz.group, adapted: pz.adapted },
          },
        };
      } catch (e) {
        errors.push(step.id);
        return { kind: "exit", reason: "templateError", detail: { message: (e as Error).message } };
      }
    },
  };
  const state: RunState = {
    id: `sim_${r.id}`,
    workflowId: r.id,
    email,
    stepId: graph.start,
    visits: {},
    waiting: null,
    enteredAt: start,
    sends: 0,
    attempts: 0,
    traits: {},
    late: false,
  };
  exec.log(state, null, "entered", { event: settings.trigger.event });
  let end: { status: string; reason: string } | null = null;
  for (let i = 0; i < AUTOMATION.engine.stepsPerRun && !end; i++) {
    const out = await runSteps(graph, settings, state, exec);
    if (out.kind === "end") {
      end = { status: out.status, reason: out.reason };
      break;
    }
    const w = state.waiting;
    if (w?.kind === "event" && input.eventArrives?.[w.stepId]) {
      // The event arrives in the middle of the delay (at most one hour after the wait starts).
      clock = Math.min(Date.parse(w.until), Date.parse(w.since) + TIME.hourMs);
      w.arrived = true;
      timeline.push({ at: new Date(clock).toISOString(), stepId: w.stepId, kind: "eventSimulated", detail: { event: w.event } });
    } else clock = Math.max(clock + 1, out.wakeAt.getTime());
    // The goal can be reached before the end.
    if (settings.goal && input.events?.[settings.goal.event] && state.sends > 0) {
      timeline.push({ at: new Date(clock).toISOString(), stepId: state.stepId, kind: "goal", detail: { event: settings.goal.event } });
      end = { status: "goal", reason: "goal" };
    }
  }
  if (!end) end = { status: "exited", reason: "loop" };
  const ok = errors.length === 0 && !["missingStep", "loop", "templateError"].includes(end.reason);
  if (ok) ctx.scope.prepare("UPDATE workflows SET tested_revision = revision WHERE workspace_id = @ws AND id = @id").run({ id: r.id });
  return { ok, revision: r.revision, email, subscribed, timeline, end, durationMs: clock - start.getTime() };
}

// ---------- Results, journeys ----------

export function workflowResults(ctx: Ctx, id: string) {
  const r = row(ctx, id);
  const graph = JSON.parse(r.graph) as WorkflowGraph;
  const runs = ctx.scope
    .prepare("SELECT status, COUNT(*) AS n FROM workflow_runs WHERE workspace_id = @ws AND workflow_id = @wf GROUP BY status")
    .all<{ status: string; n: number }>({ wf: r.id });
  const c = Object.fromEntries(runs.map((x) => [x.status, x.n])) as Record<string, number>;
  const entered = Object.values(c).reduce((a, b) => a + b, 0);
  const sends = ctx.scope
    .prepare(
      `SELECT s.step_key AS step, COUNT(*) AS sent,
         COUNT(DISTINCT CASE WHEN EXISTS (SELECT 1 FROM send_events e WHERE e.workspace_id = s.workspace_id AND e.newsletter_id = s.model_id AND e.email = s.email AND e.type = 'opened' AND e.at >= s.created_at) THEN s.id END) AS opened,
         COUNT(DISTINCT CASE WHEN EXISTS (SELECT 1 FROM send_events e WHERE e.workspace_id = s.workspace_id AND e.newsletter_id = s.model_id AND e.email = s.email AND e.type = 'clicked' AND e.at >= s.created_at) THEN s.id END) AS clicked
       FROM api_model_sends s WHERE s.workspace_id = @ws AND s.source = 'workflow' AND s.status IN ('sent', 'uncertain') AND s.run_id IN (SELECT id FROM workflow_runs WHERE workspace_id = @ws AND workflow_id = @wf) GROUP BY s.step_key`,
    )
    .all<{ step: string; sent: number; opened: number; clicked: number }>({ wf: r.id });
  const waiting = ctx.scope
    .prepare("SELECT step_id AS step, COUNT(*) AS n FROM workflow_runs WHERE workspace_id = @ws AND workflow_id = @wf AND status = 'running' GROUP BY step_id")
    .all<{ step: string; n: number }>({ wf: r.id });
  const passed = ctx.scope
    .prepare(
      "SELECT step_id AS step, COUNT(DISTINCT run_id) AS n FROM workflow_log WHERE workspace_id = @ws AND workflow_id = @wf AND step_id IS NOT NULL GROUP BY step_id",
    )
    .all<{ step: string; n: number }>({ wf: r.id });
  // Sends skipped for lack of a marketing email subscription (once per journey and per step).
  const noConsent = ctx.scope
    .prepare(
      "SELECT step_id AS step, COUNT(DISTINCT run_id) AS n FROM workflow_log WHERE workspace_id = @ws AND workflow_id = @wf AND kind = 'skip' AND json_extract(detail, '$.reason') = 'noMarketingConsent' GROUP BY step_id",
    )
    .all<{ step: string; n: number }>({ wf: r.id });
  const exits = ctx.scope
    .prepare(
      "SELECT exit_reason AS reason, COUNT(*) AS n FROM workflow_runs WHERE workspace_id = @ws AND workflow_id = @wf AND status IN ('exited', 'done') GROUP BY exit_reason",
    )
    .all<{ reason: string; n: number }>({ wf: r.id });
  const pz = workflowPersonalization(ctx, r.id);
  return {
    personalization: { personalized: pz.personalized, fallback: pz.fallback, share: pz.share, credits: pz.credits, reasons: pz.reasons },
    entered,
    running: c.running ?? 0,
    done: c.done ?? 0,
    exited: c.exited ?? 0,
    goal: c.goal ?? 0,
    goalRate: entered ? (c.goal ?? 0) / entered : null,
    exits: Object.fromEntries(exits.map((e) => [e.reason ?? "end", e.n])),
    steps: graph.steps.map((s) => {
      const x = sends.find((y) => y.step === s.id);
      return {
        id: s.id,
        type: s.type,
        passed: passed.find((y) => y.step === s.id)?.n ?? 0,
        waiting: waiting.find((y) => y.step === s.id)?.n ?? 0,
        sent: x?.sent ?? 0,
        opened: x?.opened ?? 0,
        clicked: x?.clicked ?? 0,
        noConsent: noConsent.find((y) => y.step === s.id)?.n ?? 0,
        personalized: pz.steps[s.id] ?? 0,
      };
    }),
  };
}

export function workflowRuns(ctx: Ctx, id: string, q: { email?: string; status?: string } = {}) {
  const r = row(ctx, id);
  const where = ["workspace_id = @ws", "workflow_id = @wf"];
  if (q.email) where.push("email LIKE @email");
  if (q.status) where.push("status = @status");
  return ctx.scope
    .prepare(
      `SELECT id, email, status, step_id AS stepId, revision, wake_at AS wakeAt, entered_at AS enteredAt, finished_at AS finishedAt, exit_reason AS exitReason, sends FROM workflow_runs WHERE ${where.join(" AND ")} ORDER BY entered_at DESC LIMIT 100`,
    )
    .all<Record<string, unknown>>({
      wf: r.id,
      ...(q.email ? { email: `%${q.email.toLowerCase().replace(/[%_]/g, "")}%` } : {}),
      ...(q.status ? { status: q.status } : {}),
    });
}

export function runLog(ctx: Ctx, runId: string) {
  const run = ctx.scope.prepare("SELECT * FROM workflow_runs WHERE workspace_id = @ws AND id = @id").get<any>({ id: runId });
  if (!run) throw new UserError(AUTOMATION_ERR.workflowNotFound, 404, "notFound");
  const log = ctx.scope
    .prepare(
      `SELECT step_id AS stepId, kind, detail, at FROM workflow_log WHERE workspace_id = @ws AND run_id = @id ORDER BY id LIMIT ${AUTOMATION.engine.logShown}`,
    )
    .all<{ stepId: string | null; kind: string; detail: string; at: string }>({ id: runId })
    .map((l) => ({ ...l, detail: JSON.parse(l.detail) }));
  return {
    id: run.id,
    workflowId: run.workflow_id,
    email: run.email,
    status: run.status,
    revision: run.revision,
    stepId: run.step_id,
    enteredAt: run.entered_at,
    finishedAt: run.finished_at,
    exitReason: run.exit_reason,
    log,
  };
}

export function workflowRevisions(ctx: Ctx, id: string) {
  const r = row(ctx, id);
  return ctx.scope
    .prepare(
      `SELECT revision, note, created_by AS createdBy, created_at AS createdAt FROM workflow_revisions WHERE workspace_id = @ws AND workflow_id = @wf ORDER BY revision DESC LIMIT ${AUTOMATION.revisionsShown}`,
    )
    .all<Record<string, unknown>>({ wf: r.id })
    .map((x) => ({ ...x, live: x.revision === r.active_revision }));
}

// Contact card: their events, their journeys, the automated emails received.
export function contactAutomation(ctx: Ctx, emailRaw: string) {
  const email = String(emailRaw ?? "")
    .trim()
    .toLowerCase();
  const runs = ctx.scope
    .prepare(
      `SELECT r.id, r.workflow_id AS workflowId, w.name AS workflowName, r.status, r.step_id AS stepId, r.entered_at AS enteredAt, r.finished_at AS finishedAt, r.exit_reason AS exitReason, r.wake_at AS wakeAt
       FROM workflow_runs r LEFT JOIN workflows w ON w.id = r.workflow_id WHERE r.workspace_id = @ws AND r.email = @e ORDER BY r.entered_at DESC LIMIT ${AUTOMATION.engine.runsShown}`,
    )
    .all<Record<string, unknown>>({ e: email });
  const sends = ctx.scope
    .prepare(
      `SELECT s.id, s.model_id AS templateId, m.name AS templateName, s.status, s.source, s.created_at AS createdAt, s.run_id AS runId, v.cohort_name AS version
       FROM api_model_sends s LEFT JOIN api_models m ON m.id = s.model_id LEFT JOIN api_model_versions v ON v.workspace_id = s.workspace_id AND v.model_id = s.model_id AND v.cohort_id = s.cohort_id
       WHERE s.workspace_id = @ws AND s.email = @e AND s.source != 'test' ORDER BY s.created_at DESC LIMIT ${AUTOMATION.engine.runsShown}`,
    )
    .all<Record<string, unknown>>({ e: email });
  return { events: eventsOf(ctx, { email, limit: AUTOMATION.engine.runsShown }).map(eventView), runs, sends };
}

// Fields known on the workspace's contacts (the audience's and the API's, on a sample): a send fills a variable
// of the same name from the person's field, so the editor offers them and the checklist does not ask for them.
export function contactFieldNames(ctx: Ctx): string[] {
  const out = new Set(Object.keys(ATTRIBUTE_LABELS));
  for (const p of loadAudience(ctx).profiles.slice(0, AUTOMATION.workflow.traitSample)) for (const k of Object.keys(p.attrs ?? {})) out.add(k);
  for (const row of ctx.scope
    .prepare("SELECT attrs FROM api_contacts WHERE workspace_id = @ws LIMIT @n")
    .all<{ attrs: string }>({ n: AUTOMATION.workflow.traitSample }))
    for (const k of Object.keys(JSON.parse(row.attrs) as Record<string, unknown>)) out.add(k);
  return [...out].sort();
}
