import { AUTOMATION, TIME } from "../../shared/config.js";
import { waitMs, type Step, type WorkflowGraph, type WorkflowSettings } from "../../shared/workflow.js";
import { localParts, nextLocalTime, zonedTime } from "../timing/zones.js";
import { testMatch, type Facts } from "./conditions.js";

// Execution of a journey's steps, shared by the engine (server/automation/engine.ts) and the simulation
// (server/automation/workflows.ts): only the environment changes (real send or render, real or imagined
// clock). The journey moves from step to step until a wait or the end.

type WaitKind = "duration" | "date" | "event" | "window" | "enrich" | "retry";

export interface Waiting {
  stepId: string;
  kind: WaitKind;
  until: string;
  since: string;
  event?: string;
  arrived?: boolean;
}

export interface RunState {
  id: string;
  workflowId: string;
  email: string;
  stepId: string | null;
  // Visits per step: the internal key of a send (journey, step, visit) does not change from one attempt to the next.
  visits: Record<string, number>;
  waiting: Waiting | null;
  enteredAt: Date;
  sends: number;
  attempts: number;
  traits: Record<string, unknown>;
  // Wake-up later than the tolerance (outage, pause): sends are skipped until the next wait.
  late: boolean;
}

type SendResult =
  | { kind: "sent"; detail: Record<string, unknown> }
  | { kind: "later"; at: Date; reason: string; detail?: Record<string, unknown> }
  | { kind: "exit"; reason: string; detail?: Record<string, unknown> }
  | { kind: "skip"; reason: string; detail?: Record<string, unknown> };

export interface Exec {
  now(): Date;
  facts(state: RunState, salt: string): Facts;
  tz(state: RunState): string;
  templateKind(templateId: string): "marketing" | "transactional" | null;
  // Subscribed to marketing emails (contact book): otherwise a step that sends a marketing template is skipped.
  marketingConsent(state: RunState): boolean;
  enrichPending(state: RunState): boolean;
  send(step: Extract<Step, { type: "send" }>, state: RunState, key: string): Promise<SendResult>;
  update(state: RunState, trait: string, value: string): void;
  log(state: RunState, stepId: string | null, kind: string, detail?: Record<string, unknown>): void;
  // Engine: state written after each send (a resume redoes nothing).
  checkpoint?(state: RunState): void;
}

export type Outcome = { kind: "wait"; wakeAt: Date } | { kind: "end"; status: "done" | "exited"; reason: string };

const sendKey = (state: RunState, stepId: string) => `wf:${state.id}:${stepId}:${state.visits[stepId] ?? 0}`;

function dateWaitUntil(raw: unknown, offsetDays: number, hour: number, tz: string): Date | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const t = typeof raw === "number" ? raw : Date.parse(String(raw));
  if (!Number.isFinite(t)) return null;
  const p = localParts(new Date(t + offsetDays * TIME.dayMs), tz);
  return zonedTime(p.year, p.month, p.day, Math.max(0, Math.min(23, hour)), 0, tz);
}

function inWindow(now: Date, tz: string, w: WorkflowSettings["window"]): boolean {
  const p = localParts(now, tz);
  return p.hour >= w.startHour && p.hour < w.endHour && w.days.includes(p.dow);
}

export async function runSteps(graph: WorkflowGraph, settings: WorkflowSettings, state: RunState, exec: Exec): Promise<Outcome> {
  const byId = new Map(graph.steps.map((s) => [s.id, s]));
  const go = (next: string | null | undefined, from: string) => {
    state.visits[from] = (state.visits[from] ?? 0) + 1;
    state.waiting = null;
    state.attempts = 0;
    state.stepId = next ?? null;
  };
  const wait = (step: Step, kind: WaitKind, until: Date, extra: Partial<Waiting> = {}): Outcome => {
    state.waiting = {
      stepId: step.id,
      kind,
      until: until.toISOString(),
      since: state.waiting?.stepId === step.id ? state.waiting.since : exec.now().toISOString(),
      ...extra,
    };
    if (kind !== "enrich" && kind !== "retry") state.late = false;
    return { kind: "wait", wakeAt: until };
  };
  // Steps visited in THIS pass: coming back to one without having waited is a loop (zero wait, date already
  // past). We stop before sending an email again.
  const seen = new Set<string>();
  for (let i = 0; i < AUTOMATION.engine.stepsPerRun; i++) {
    const now = exec.now();
    if (!state.stepId) {
      exec.log(state, null, "end");
      return { kind: "end", status: "done", reason: "end" };
    }
    if (seen.has(state.stepId)) break;
    seen.add(state.stepId);
    const step = byId.get(state.stepId);
    if (!step) {
      exec.log(state, state.stepId, "missingStep");
      return { kind: "end", status: "exited", reason: "missingStep" };
    }
    const mine = state.waiting?.stepId === step.id ? state.waiting : null;
    switch (step.type) {
      case "exit":
        exec.log(state, step.id, "exit");
        state.visits[step.id] = (state.visits[step.id] ?? 0) + 1;
        return { kind: "end", status: "done", reason: "exit" };
      case "update": {
        exec.update(state, step.trait, step.value);
        exec.log(state, step.id, "update", { trait: step.trait, value: step.value });
        go(step.next, step.id);
        break;
      }
      case "condition": {
        const facts = exec.facts(state, step.id);
        const idx = step.branches.findIndex((b) => testMatch(b.conditions, b.match, facts));
        exec.log(state, step.id, "branch", { branch: idx, label: idx >= 0 ? step.branches[idx].label : null });
        go(idx >= 0 ? step.branches[idx].next : step.defaultNext, step.id);
        break;
      }
      case "wait": {
        const w = step.wait;
        if (mine) {
          if (w.mode === "event" && mine.arrived) {
            exec.log(state, step.id, "eventArrived", { event: w.event });
            go(step.next, step.id);
            break;
          }
          if (now.getTime() < Date.parse(mine.until)) return { kind: "wait", wakeAt: new Date(mine.until) };
          if (w.mode === "event") {
            exec.log(state, step.id, "eventTimeout", { event: w.event });
            go(step.timeoutNext ?? null, step.id);
          } else {
            exec.log(state, step.id, "waited");
            go(step.next, step.id);
          }
          break;
        }
        if (w.mode === "date") {
          const until = dateWaitUntil(exec.facts(state, step.id).traits[w.trait], w.offsetDays, w.hour, exec.tz(state));
          if (!until || until.getTime() <= now.getTime()) {
            exec.log(state, step.id, until ? "datePassed" : "noDate", { trait: w.trait });
            go(step.next, step.id);
            break;
          }
          exec.log(state, step.id, "wait", { until: until.toISOString() });
          return wait(step, "date", until);
        }
        const ms = Math.min(waitMs(w.amount, w.unit), AUTOMATION.workflow.waitMaxDays * TIME.dayMs);
        const until = new Date(now.getTime() + ms);
        exec.log(state, step.id, "wait", { until: until.toISOString(), ...(w.mode === "event" ? { event: w.event } : {}) });
        if (w.mode === "event") return wait(step, "event", until, { event: w.event });
        if (ms === 0) {
          go(step.next, step.id);
          break;
        }
        return wait(step, "duration", until);
      }
      case "send": {
        // Send later than the tolerance (resume after an outage or a pause): skipped, the journey continues.
        if (state.late) {
          exec.log(state, step.id, "lateSkip");
          go(step.next, step.id);
          break;
        }
        // Marketing template: only to a subscribed person. Otherwise the step is skipped (reason in the log) and the
        // journey continues. A transactional template goes to any person who is not excluded.
        const kind = exec.templateKind(step.templateId);
        if (kind === "marketing" && !exec.marketingConsent(state)) {
          exec.log(state, step.id, "skip", { reason: "noMarketingConsent", templateId: step.templateId });
          go(step.next, step.id);
          break;
        }
        // Before the first send: wait for an enrichment in progress, at most AUTOMATION.enrichWaitSeconds.
        if (state.sends === 0 && (!mine || mine.kind === "enrich")) {
          const pending = exec.enrichPending(state);
          const since = mine?.kind === "enrich" ? Date.parse(mine.since) : now.getTime();
          const limit = since + AUTOMATION.enrichWaitSeconds * 1000;
          if (pending && now.getTime() < limit) {
            if (!mine) exec.log(state, step.id, "enrichWait", { seconds: AUTOMATION.enrichWaitSeconds });
            return wait(step, "enrich", new Date(Math.min(limit, now.getTime() + AUTOMATION.engine.enrichPollMs)), { since: new Date(since).toISOString() });
          }
          if (mine?.kind === "enrich") exec.log(state, step.id, pending ? "enrichTimeout" : "enrichDone");
        }
        // Send window for marketing emails, in the person's local time.
        const tz = exec.tz(state);
        if (kind === "marketing" && settings.window.enabled && mine?.kind !== "window" && !inWindow(now, tz, settings.window)) {
          const until = nextLocalTime(now, tz, settings.window.startHour, 0, settings.window.days);
          exec.log(state, step.id, "window", { until: until.toISOString(), tz });
          return wait(step, "window", until);
        }
        const res = await exec.send(step, state, sendKey(state, step.id));
        if (res.kind === "later") {
          state.attempts++;
          exec.log(state, step.id, "later", { reason: res.reason, until: res.at.toISOString(), ...res.detail });
          return wait(step, "retry", res.at);
        }
        if (res.kind === "exit") {
          exec.log(state, step.id, "sendExit", { reason: res.reason, ...res.detail });
          return { kind: "end", status: "exited", reason: res.reason };
        }
        if (res.kind === "skip") exec.log(state, step.id, "skip", { reason: res.reason, ...res.detail });
        else {
          state.sends++;
          exec.log(state, step.id, "sent", res.detail);
        }
        go(step.next, step.id);
        exec.checkpoint?.(state);
        break;
      }
    }
  }
  exec.log(state, state.stepId, "loop");
  return { kind: "end", status: "exited", reason: "loop" };
}
