import crypto from "node:crypto";
import { AUTOMATION, TIME, TRUNCATE } from "../../shared/config.js";
import { eventAgeMinutes, type WorkflowGraph, type WorkflowSettings } from "../../shared/workflow.js";
import { AUTOMATION_TEXT, REASON } from "../../shared/messages.js";
import { grantMarketingConsent, isSubscribed } from "../subscribers/service.js";
import { loadExclusions } from "../sending/engine.js";
import { systemContext } from "../accounts/service.js";
import { BUILDING_SHOWCASES } from "../db/scope.js";
import type { Ctx, Services } from "../context.js";
import { ApiError } from "../api/http.js";
import { sendModel } from "../api/models.js";
import { loadAudience } from "../audience/service.js";
import { featureEnabled } from "../accounts/features.js";
import { resolveTimezone } from "../timing/zones.js";
import { workspaceTimezoneOf } from "../timing/workspace.js";
import { enrichPending } from "../enrich/quick.js";
import { testMatch, type Facts } from "./conditions.js";
import { runSteps, type Exec, type RunState, type Waiting } from "./executor.js";
import { pollSources } from "./sources.js";
import { pruneEvents, runEventProperties, type EventOutcome } from "./events.js";
import { parseVariables, stepVariables, type VariableDef } from "./variables.js";
import { prunePersonalization } from "../personalization/service.js";
import { tokenId } from "../lib/ids.js";

// Workflow engine: ONE single timer for the whole platform. Each pass polls the sources that are due, pauses
// the workflows of organizations that no longer have the feature, processes new events (entries, goals,
// event waits), then the journeys whose time has come. A call during a pass returns the pass in progress.
// A second process is kept out by each journey's lease, and each send carries an internal key (journey,
// step, visit): never the same email twice.

let current: Promise<void> | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
const OWNER = `p${process.pid}-${crypto.randomBytes(4).toString("hex")}`;

export interface WorkflowRow {
  id: string;
  workspace_id: string;
  name: string;
  status: string;
  revision: number;
  active_revision: number | null;
  tested_revision: number | null;
  settings: string;
  graph: string;
  paused_reason: string | null;
  activated_at: string | null;
}

interface RunRow {
  id: string;
  workspace_id: string;
  workflow_id: string;
  revision: number;
  email: string;
  status: string;
  step_id: string | null;
  visits: string;
  wake_at: string | null;
  waiting: string | null;
  traits: string;
  attempts: number;
  sends: number;
  entered_at: string;
  depth: number;
}

// Settings and graph of a revision (cached for the pass).
function revisionOf(ctx: Pick<Ctx, "scope">, workflowId: string, revision: number): { settings: WorkflowSettings; graph: WorkflowGraph } | null {
  const r = ctx.scope
    .prepare("SELECT settings, graph FROM workflow_revisions WHERE workspace_id = @ws AND workflow_id = @wf AND revision = @rev")
    .get<{ settings: string; graph: string }>({ wf: workflowId, rev: revision });
  return r ? { settings: JSON.parse(r.settings), graph: JSON.parse(r.graph) } : null;
}

// Everything we know about the person: audience (contact book, sources), contacts received through the API,
// enriched company, and what the journey wrote.
export function personTraits(ctx: Ctx, email: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const profile = loadAudience(ctx).profiles.find((p) => p.email === email)?.attrs ?? {};
  const api = ctx.scope.prepare("SELECT attrs FROM api_contacts WHERE workspace_id = @ws AND email = @e").get<{ attrs: string }>({ e: email });
  const enriched = ctx.scope.prepare("SELECT attrs FROM enrich_contacts WHERE workspace_id = @ws AND email = @e").get<{ attrs: string }>({ e: email });
  return { ...(enriched ? JSON.parse(enriched.attrs) : {}), ...profile, ...(api ? JSON.parse(api.attrs) : {}), ...extra };
}

function logStep(
  ctx: Pick<Ctx, "scope" | "deps">,
  workflowId: string,
  runId: string,
  stepId: string | null,
  kind: string,
  detail: Record<string, unknown> = {},
) {
  ctx.scope
    .prepare("INSERT INTO workflow_log (workspace_id, workflow_id, run_id, step_id, kind, detail, at) VALUES (@ws, @wf, @run, @step, @kind, @detail, @at)")
    .run({
      wf: workflowId,
      run: runId,
      step: stepId,
      kind,
      detail: JSON.stringify(detail),
      at: ctx.deps.now().toISOString(),
    });
}

// Update of a contact trait ("update" step): written to the record received through the API, without
// subscribing the contact.
function writeTrait(ctx: Ctx, email: string, trait: string, value: string) {
  const row = ctx.scope.prepare("SELECT attrs FROM api_contacts WHERE workspace_id = @ws AND email = @e").get<{ attrs: string }>({ e: email });
  const attrs = { ...(row ? JSON.parse(row.attrs) : {}), [trait]: value };
  ctx.scope
    .prepare(
      "INSERT INTO api_contacts (workspace_id, email, attrs, updated_at) VALUES (@ws, @e, @a, @at) ON CONFLICT(workspace_id, email) DO UPDATE SET attrs = excluded.attrs, updated_at = excluded.updated_at",
    )
    .run({ e: email, a: JSON.stringify(attrs), at: ctx.deps.now().toISOString() });
}

function tzOf(ctx: Ctx, traits: Record<string, unknown>) {
  return resolveTimezone(traits as never, workspaceTimezoneOf(ctx)).tz;
}

// Declared variables of a template (none if it no longer exists: the send says why).
export function templateVariables(ctx: Ctx, id: string): VariableDef[] {
  const r = ctx.scope.prepare("SELECT variables FROM api_models WHERE workspace_id = @ws AND id = @id").get<{ variables: string }>({ id });
  return r ? parseVariables(r.variables) : [];
}

export function templateKindOf(ctx: Ctx, id: string): "marketing" | "transactional" | null {
  const r = ctx.scope.prepare("SELECT kind FROM api_models WHERE workspace_id = @ws AND id = @id").get<{ kind: string }>({ id });
  return r ? (r.kind as "marketing" | "transactional") : null;
}

// Cap on automated marketing emails per person (all workflows): the date when a send becomes possible again.
function marketingCapUntil(ctx: Ctx, email: string, now: Date): Date | null {
  const caps: [number, number][] = [
    [AUTOMATION.marketingCap.perDay, TIME.dayMs],
    [AUTOMATION.marketingCap.perWeek, 7 * TIME.dayMs],
  ];
  let until: Date | null = null;
  for (const [max, ms] of caps) {
    const rows = ctx.scope
      .prepare(
        "SELECT created_at AS at FROM api_model_sends WHERE workspace_id = @ws AND email = @e AND source = 'workflow' AND kind = 'marketing' AND status IN ('sent', 'sending', 'uncertain') AND created_at >= @since ORDER BY created_at",
      )
      .all<{ at: string }>({ e: email, since: new Date(now.getTime() - ms).toISOString() });
    if (rows.length >= max) {
      const free = new Date(Date.parse(rows[rows.length - max].at) + ms);
      if (!until || free > until) until = free;
    }
  }
  return until;
}

function realExec(ctx: Ctx, workflowId: string): Exec {
  return {
    now: () => ctx.deps.now(),
    facts: (state, salt): Facts => {
      const traits = personTraits(ctx, state.email, state.traits);
      return { email: state.email, now: ctx.deps.now(), tz: tzOf(ctx, traits), traits, runId: state.id, workflowId, enteredAt: state.enteredAt, salt, ctx };
    },
    tz: (state) => tzOf(ctx, personTraits(ctx, state.email, state.traits)),
    templateKind: (id) => templateKindOf(ctx, id),
    // An excluded or unsubscribed person is not "skipped": the send refuses them and the journey exits (excluded).
    marketingConsent: (state) => isSubscribed(ctx.scope, state.email) || loadExclusions(ctx.scope, null).reason(state.email) !== null,
    enrichPending: (state) => enrichPending(ctx, state.email),
    update: (state, trait, value) => {
      state.traits[trait] = value;
      writeTrait(ctx, state.email, trait, value);
    },
    log: (state, stepId, kind, detail) => logStep(ctx, workflowId, state.id, stepId, kind, detail),
    send: async (step, state, key) => {
      const now = ctx.deps.now();
      const retry = (reason: string) =>
        new Date(now.getTime() + (AUTOMATION.engine.retryMinutes[reason] ?? AUTOMATION.engine.retryMinutes.error) * TIME.minuteMs);
      if (templateKindOf(ctx, step.templateId) === "marketing") {
        const until = marketingCapUntil(ctx, state.email, now);
        if (until) return { kind: "later", at: until, reason: "marketingCap" };
      }
      try {
        const traits = personTraits(ctx, state.email, state.traits);
        const variables = stepVariables(templateVariables(ctx, step.templateId), step.variables ?? {}, runEventProperties(ctx, state.id));
        const r = (await sendModel(
          ctx,
          step.templateId,
          { email: state.email, traits, variables },
          { source: "workflow", internalKey: key, runId: state.id, stepKey: step.id },
        )) as Record<string, any>;
        return {
          kind: "sent",
          detail: {
            sendId: r.id,
            version: r.version?.name ?? null,
            reason: r.version?.reason ?? null,
            replayed: !!r.replayed,
            personalized: !!r.personalization?.personalized,
            personalizationReason: r.personalization?.reason ?? null,
          },
        };
      } catch (e) {
        if (e instanceof ApiError) {
          if (e.code === "excluded") return { kind: "exit", reason: "excluded", detail: { why: (e.details as any)?.reason ?? null } };
          if (e.code === "automationPaused") return { kind: "later", at: retry("paused"), reason: "automationPaused" };
          if (e.code === "recipientCap" || e.code === "dailyCap") return { kind: "later", at: retry("cap"), reason: e.code };
          if (e.code === "templateNotDirect") return { kind: "later", at: retry("notDirect"), reason: "notDirect" };
          // Timeout at the provider: the email may have gone out. The internal key prevents a second send.
          if (e.code === "sendUncertain") return { kind: "sent", detail: { uncertain: true, sendId: (e.details as any)?.id ?? null } };
          if (e.status < 500) return { kind: "exit", reason: "templateError", detail: { code: e.code, message: e.message } };
        }
        if (state.attempts + 1 >= AUTOMATION.engine.sendAttempts)
          return { kind: "exit", reason: "sendFailed", detail: { message: String((e as Error).message).slice(0, TRUNCATE.shortErrorChars) } };
        return { kind: "later", at: retry("error"), reason: "sendError", detail: { message: String((e as Error).message).slice(0, TRUNCATE.shortErrorChars) } };
      }
    },
  };
}

function stateOf(r: RunRow, now: Date): RunState {
  const tol = AUTOMATION.workflowDefaults.lateSendToleranceMinutes * TIME.minuteMs;
  return {
    id: r.id,
    workflowId: r.workflow_id,
    email: r.email,
    stepId: r.step_id,
    visits: JSON.parse(r.visits),
    waiting: r.waiting ? (JSON.parse(r.waiting) as Waiting) : null,
    enteredAt: new Date(r.entered_at),
    sends: r.sends,
    attempts: r.attempts,
    traits: JSON.parse(r.traits),
    late: !!r.wake_at && now.getTime() - Date.parse(r.wake_at) > tol,
  };
}

function saveRun(ctx: Ctx, state: RunState, extra: { status?: string; wakeAt?: Date | null; reason?: string | null; release?: boolean }) {
  const now = ctx.deps.now().toISOString();
  const done = extra.status && extra.status !== "running";
  ctx.scope
    .prepare(
      `UPDATE workflow_runs SET step_id = @step, visits = @visits, waiting = @waiting, traits = @traits, sends = @sends, attempts = @attempts,
       status = COALESCE(@status, status), wake_at = @wake, exit_reason = COALESCE(@reason, exit_reason), finished_at = CASE WHEN @done = 1 THEN @now ELSE finished_at END
       ${extra.release ? ", lease_until = NULL, lease_owner = NULL" : ""}
       WHERE workspace_id = @ws AND id = @id`,
    )
    .run({
      id: state.id,
      step: state.stepId,
      visits: JSON.stringify(state.visits),
      waiting: state.waiting ? JSON.stringify(state.waiting) : null,
      traits: JSON.stringify(state.traits),
      sends: state.sends,
      attempts: state.attempts,
      status: extra.status ?? null,
      wake: done ? null : (extra.wakeAt?.toISOString() ?? null),
      reason: extra.reason ?? null,
      done: done ? 1 : 0,
      now,
    });
}

// One journey: lease taken (otherwise another pass handles it), steps until a wait or the end, state written.
export async function advanceRun(ctx: Ctx, row: RunRow): Promise<boolean> {
  const now = ctx.deps.now();
  const took = ctx.scope
    .prepare(
      "UPDATE workflow_runs SET lease_until = @until, lease_owner = @owner WHERE workspace_id = @ws AND id = @id AND status = 'running' AND (lease_until IS NULL OR lease_until < @now)",
    )
    .run({ id: row.id, until: new Date(now.getTime() + AUTOMATION.engine.leaseMs).toISOString(), owner: OWNER, now: now.toISOString() });
  if (took.changes !== 1) return false;
  // State re-read AFTER taking the lease: the row read before may have been advanced meanwhile by another pass
  // (which released its lease). Starting from it would redo steps. No longer due: nothing to do.
  const fresh = ctx.scope.prepare("SELECT * FROM workflow_runs WHERE workspace_id = @ws AND id = @id").get<RunRow>({ id: row.id });
  if (!fresh || fresh.status !== "running" || !fresh.wake_at || fresh.wake_at > now.toISOString()) {
    ctx.scope
      .prepare("UPDATE workflow_runs SET lease_until = NULL, lease_owner = NULL WHERE workspace_id = @ws AND id = @id AND lease_owner = @owner")
      .run({ id: row.id, owner: OWNER });
    return false;
  }
  row = fresh;
  const rev = revisionOf(ctx, row.workflow_id, row.revision);
  const state = stateOf(row, now);
  if (!rev) {
    logStep(ctx, row.workflow_id, row.id, row.step_id, "missingRevision");
    saveRun(ctx, state, { status: "exited", reason: "missingRevision", release: true });
    return true;
  }
  const exec = realExec(ctx, row.workflow_id);
  exec.checkpoint = (s) => saveRun(ctx, s, { wakeAt: ctx.deps.now() });
  try {
    const out = await runSteps(rev.graph, rev.settings, state, exec);
    if (out.kind === "wait") saveRun(ctx, state, { wakeAt: out.wakeAt, release: true });
    else saveRun(ctx, state, { status: out.status, reason: out.reason, release: true });
  } catch (e) {
    console.error("Workflow, parcours :", (e as Error).message);
    logStep(ctx, row.workflow_id, row.id, state.stepId, "error", { message: String((e as Error).message).slice(0, TRUNCATE.shortErrorChars) });
    saveRun(ctx, state, { wakeAt: new Date(now.getTime() + AUTOMATION.engine.retryMinutes.error * TIME.minuteMs), release: true });
  }
  return true;
}

// ---------- Events: entries, goals, waits ----------

const reasonOut = (wf: WorkflowRow, reason: string): EventOutcome => ({ workflowId: wf.id, workflowName: wf.name, started: false, reason, runId: null });

interface EventRow {
  id: string;
  workspace_id: string;
  name: string;
  email: string | null;
  properties: string;
  occurred_at: string;
  depth?: number;
}

function activeWorkflows(ctx: Pick<Ctx, "scope">): WorkflowRow[] {
  return ctx.scope.prepare("SELECT * FROM workflows WHERE workspace_id = @ws AND status = 'active' AND archived_at IS NULL").all<WorkflowRow>();
}

// Can the person enter? Code of the refusal reason, or null.
function entryRefusal(
  ctx: Ctx,
  wf: WorkflowRow,
  settings: WorkflowSettings,
  e: { email: string | null; occurredAt: string; properties: Record<string, unknown>; depth?: number },
  now: Date,
): string | null {
  if (!e.email) return "noPerson";
  const at = Date.parse(e.occurredAt);
  if (wf.activated_at && at < Date.parse(wf.activated_at)) return "beforeActivation";
  if (now.getTime() - at > eventAgeMinutes(settings) * TIME.minuteMs) return "tooOld";
  // Workflow chain too long (internal event produced by a journey produced by an internal event...): stopped.
  if ((e.depth ?? 0) > AUTOMATION.events.maxChainDepth) return "chainTooDeep";
  if (settings.trigger.conditions.length) {
    const traits = { ...personTraits(ctx, e.email), ...Object.fromEntries(Object.entries(e.properties).map(([k, v]) => [`event.${k}`, v])) };
    const facts: Facts = {
      email: e.email,
      now,
      tz: tzOf(ctx, traits),
      traits,
      runId: `entry:${e.email}`,
      workflowId: wf.id,
      enteredAt: now,
      salt: "trigger",
      ctx,
    };
    if (!testMatch(settings.trigger.conditions, settings.trigger.match, facts)) return "conditions";
  }
  const running = ctx.scope
    .prepare("SELECT 1 AS x FROM workflow_runs WHERE workspace_id = @ws AND workflow_id = @wf AND email = @e AND status = 'running'")
    .get({ wf: wf.id, e: e.email });
  if (running) return "alreadyRunning";
  const last = ctx.scope
    .prepare("SELECT MAX(entered_at) AS at FROM workflow_runs WHERE workspace_id = @ws AND workflow_id = @wf AND email = @e")
    .get<{ at: string | null }>({ wf: wf.id, e: e.email })!.at;
  if (last && settings.entry.mode === "once") return "alreadyEntered";
  if (last && settings.entry.mode === "everyDays" && now.getTime() - Date.parse(last) < settings.entry.days * TIME.dayMs) return "enteredRecently";
  const hour = ctx.scope
    .prepare("SELECT COUNT(*) AS n FROM workflow_runs WHERE workspace_id = @ws AND workflow_id = @wf AND entered_at >= @since")
    .get<{ n: number }>({ wf: wf.id, since: new Date(now.getTime() - 60 * TIME.minuteMs).toISOString() })!.n;
  if (hour >= settings.maxEntriesPerHour) return "hourlyCap";
  return null;
}

function startRun(ctx: Ctx, wf: WorkflowRow, graph: WorkflowGraph, email: string, eventId: string | null, now: Date, depth = 0): string | null {
  const id = tokenId("run");
  const r = ctx.scope
    .prepare(
      "INSERT OR IGNORE INTO workflow_runs (id, workspace_id, workflow_id, revision, email, status, step_id, wake_at, event_id, entered_at, depth) VALUES (@id, @ws, @wf, @rev, @e, 'running', @step, @now, @event, @now, @depth)",
    )
    .run({ id, wf: wf.id, rev: wf.active_revision ?? wf.revision, e: email, step: graph.start, now: now.toISOString(), event: eventId, depth });
  if (r.changes !== 1) return null;
  logStep(ctx, wf.id, id, null, "entered", { event: eventId });
  return id;
}

export function processEvent(ctx: Ctx, e: EventRow, now: Date): EventOutcome[] {
  const props = JSON.parse(e.properties) as Record<string, unknown>;
  const workflows = activeWorkflows(ctx);
  const settingsOf = new Map<string, { settings: WorkflowSettings; graph: WorkflowGraph } | null>();
  const rev = (wfId: string, r: number) => {
    const k = `${wfId}:${r}`;
    if (!settingsOf.has(k)) settingsOf.set(k, revisionOf(ctx, wfId, r));
    return settingsOf.get(k)!;
  };
  if (e.email) {
    // Goal reached and event waits, for the person's journeys in progress.
    const runs = ctx.scope.prepare("SELECT * FROM workflow_runs WHERE workspace_id = @ws AND email = @e AND status = 'running'").all<RunRow>({ e: e.email });
    for (const r of runs) {
      const rv = rev(r.workflow_id, r.revision);
      if (!rv) continue;
      if (rv.settings.goal?.event === e.name && e.occurred_at >= r.entered_at) {
        ctx.scope
          .prepare(
            "UPDATE workflow_runs SET status = 'goal', exit_reason = 'goal', finished_at = @now, wake_at = NULL WHERE workspace_id = @ws AND id = @id AND status = 'running'",
          )
          .run({ id: r.id, now: now.toISOString() });
        logStep(ctx, r.workflow_id, r.id, r.step_id, "goal", { event: e.name, eventId: e.id });
        continue;
      }
      const w = r.waiting ? (JSON.parse(r.waiting) as Waiting) : null;
      if (w?.kind === "event" && w.event === e.name && e.occurred_at >= w.since && !w.arrived) {
        ctx.scope
          .prepare("UPDATE workflow_runs SET waiting = @w, wake_at = @now WHERE workspace_id = @ws AND id = @id")
          .run({ id: r.id, w: JSON.stringify({ ...w, arrived: true }), now: now.toISOString() });
      }
    }
  }
  const out: EventOutcome[] = [];
  for (const wf of workflows) {
    const rv = rev(wf.id, wf.active_revision ?? wf.revision);
    if (!rv || rv.settings.trigger.event !== e.name) continue;
    const refusal = entryRefusal(ctx, wf, rv.settings, { email: e.email, occurredAt: e.occurred_at, properties: props, depth: e.depth ?? 0 }, now);
    if (refusal) {
      out.push(reasonOut(wf, refusal));
      continue;
    }
    const runId = startRun(ctx, wf, rv.graph, e.email!, e.id, now, e.depth ?? 0);
    // Workflow set to "people who enter have accepted your marketing emails": subscribed on entry (source
    // and date in the contact book), never an unsubscribed person.
    if (runId && rv.settings.consentOnEntry === true) {
      const granted = grantMarketingConsent(
        ctx.scope,
        e.email!,
        REASON.consent(`${AUTOMATION_TEXT.sourceWorkflow} ${wf.name}`),
        AUTOMATION_TEXT.sourceWorkflow,
      );
      if (granted) logStep(ctx, wf.id, runId, null, "consentGranted");
    }
    out.push(runId ? { workflowId: wf.id, workflowName: wf.name, started: true, reason: "started", runId } : reasonOut(wf, "alreadyRunning"));
  }
  return out;
}

async function processEvents(s: Services, allowed: (orgId: string) => Promise<boolean>) {
  const rows = s.db.$client
    .prepare(
      `SELECT id, workspace_id, name, email, properties, occurred_at, depth FROM automation_events WHERE status = 'new' AND workspace_id NOT IN ${BUILDING_SHOWCASES} ORDER BY received_at LIMIT ?`,
    )
    .all(AUTOMATION.engine.eventsPerTick) as EventRow[];
  const now = s.deps.now();
  for (const e of rows) {
    // Two overlapping passes: only one takes the event.
    const took = s.db.$client.prepare("UPDATE automation_events SET status = 'processing' WHERE id = ? AND status = 'new'").run(e.id);
    if (took.changes !== 1) continue;
    const ctx = systemContext(s, e.workspace_id, "system");
    let outcome: EventOutcome[] = [];
    try {
      if (ctx && (await allowed(ctx.orgId))) outcome = processEvent(ctx, e, now);
    } catch (err) {
      console.error("Workflow, événement :", (err as Error).message);
    }
    s.db.$client
      .prepare("UPDATE automation_events SET status = 'done', outcome = ?, processed_at = ? WHERE id = ?")
      .run(JSON.stringify(outcome), now.toISOString(), e.id);
  }
}

// An organization that loses the feature: its active workflows are paused (nothing is deleted).
async function pauseWithoutFeature(s: Services, allowed: (orgId: string) => Promise<boolean>) {
  const rows = s.db.$client
    .prepare(`SELECT DISTINCT w.workspace_id AS ws FROM workflows w WHERE w.status = 'active' AND w.workspace_id NOT IN ${BUILDING_SHOWCASES}`)
    .all() as { ws: string }[];
  for (const r of rows) {
    const ctx = systemContext(s, r.ws, "system");
    if (ctx && (await allowed(ctx.orgId))) continue;
    s.db.$client
      .prepare("UPDATE workflows SET status = 'paused', paused_reason = 'feature', updated_at = ? WHERE workspace_id = ? AND status = 'active'")
      .run(s.deps.now().toISOString(), r.ws);
  }
}

// Event retention: at most every pruneEveryMs per platform, sooner while batches come back full (backlog).
const nextPrune = new WeakMap<Services, number>();
function pruneDue(s: Services) {
  const now = s.deps.now().getTime();
  if (now < (nextPrune.get(s) ?? 0)) return;
  const full = Math.max(pruneEvents(s), prunePersonalization(s)) >= AUTOMATION.events.pruneBatch;
  nextPrune.set(s, full ? now : now + AUTOMATION.events.pruneEveryMs);
}

async function processRuns(s: Services, allowed: (orgId: string) => Promise<boolean>) {
  const now = s.deps.now().toISOString();
  const rows = s.db.$client
    .prepare(
      `SELECT r.* FROM workflow_runs r JOIN workflows w ON w.id = r.workflow_id AND w.workspace_id = r.workspace_id
       WHERE r.status = 'running' AND w.status = 'active' AND r.wake_at <= ? AND (r.lease_until IS NULL OR r.lease_until < ?)
       AND r.workspace_id NOT IN ${BUILDING_SHOWCASES} ORDER BY r.wake_at LIMIT ?`,
    )
    .all(now, now, AUTOMATION.engine.runsPerTick) as RunRow[];
  const ctxs = new Map<string, Ctx | null>();
  for (const r of rows) {
    if (!ctxs.has(r.workspace_id)) {
      const c = systemContext(s, r.workspace_id, "system");
      ctxs.set(r.workspace_id, c && (await allowed(c.orgId)) ? c : null);
    }
    const ctx = ctxs.get(r.workspace_id);
    if (ctx) await advanceRun(ctx, r);
  }
}

export async function tickAutomation(s: Services, opts: { force?: boolean } = {}): Promise<void> {
  const cache = new Map<string, Promise<boolean>>();
  const allowed = (orgId: string) => {
    if (!cache.has(orgId))
      cache.set(
        orgId,
        featureEnabled(s, orgId, "automation").catch(() => false),
      );
    return cache.get(orgId)!;
  };
  for (const [name, step] of [
    ["sources", () => pollSources(s, { force: opts.force })],
    ["pause", () => pauseWithoutFeature(s, allowed)],
    ["events", () => processEvents(s, allowed)],
    ["runs", () => processRuns(s, allowed)],
    ["prune", async () => pruneDue(s)],
  ] as const) {
    try {
      await step();
    } catch (e) {
      console.error(`Workflows (${name}) :`, (e as Error).message);
    }
  }
}

// One workspace only, every engine check skipped: the showcase build, under its simulated clock, in its own process.
// Its events, then its journeys due; no other workspace is read or touched.
/** @public Used by the showcase of the hosted edition (server/demo/showcase.ts). */
export async function tickWorkspace(s: Services, workspaceId: string): Promise<void> {
  const ctx = systemContext(s, workspaceId, "system");
  if (!ctx) return;
  const now = s.deps.now();
  const events = s.db.$client
    .prepare(
      "SELECT id, workspace_id, name, email, properties, occurred_at, depth FROM automation_events WHERE workspace_id = ? AND status = 'new' ORDER BY received_at",
    )
    .all(workspaceId) as EventRow[];
  for (const e of events) {
    const outcome = processEvent(ctx, e, now);
    s.db.$client
      .prepare("UPDATE automation_events SET status = 'done', outcome = ?, processed_at = ? WHERE id = ?")
      .run(JSON.stringify(outcome), now.toISOString(), e.id);
  }
  const runs = s.db.$client
    .prepare(
      `SELECT r.* FROM workflow_runs r JOIN workflows w ON w.id = r.workflow_id AND w.workspace_id = r.workspace_id
       WHERE r.workspace_id = ? AND r.status = 'running' AND w.status = 'active' AND r.wake_at <= ? ORDER BY r.wake_at`,
    )
    .all(workspaceId, now.toISOString()) as RunRow[];
  for (const r of runs) await advanceRun(ctx, r);
}

export function kickAutomation(s: Services): Promise<void> {
  if (current) return current;
  const pass = tickAutomation(s).finally(() => {
    if (current === pass) current = null;
  });
  current = pass;
  return pass;
}

export const automationIdle = () => current ?? Promise.resolve();

export function startAutomation(s: Services) {
  if (timer) return;
  timer = setInterval(() => void kickAutomation(s), AUTOMATION.engine.tickMs);
  timer.unref?.();
}
