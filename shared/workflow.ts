// Workflows: shape of a workflow (settings and graph of steps) and CENTRAL catalog of conditions. Shared by the
// server (engine, checks, simulation) and the editor. Labels live in the interface texts
// (web/src/i18n/automation), the tests of each condition in server/automation/conditions.ts. Conditions
// use the same vocabulary as the group axes: same attribute names (company_sector,
// subscription_status, language...), same operators.

import { AUTOMATION, ENRICH, OUR_UNSUBSCRIBE_TAG, UNSUBSCRIBE, UNSUBSCRIBE_TAGS } from "./config.js";

export const WAIT_UNITS = ["minutes", "hours", "days"] as const;
export type WaitUnit = (typeof WAIT_UNITS)[number];

export interface Condition {
  // Identifier in CONDITIONS.
  id: string;
  params: Record<string, unknown>;
  // Block of the condition in its list (0 when absent: a list saved before blocks is one block). Written only from 1.
  block?: number;
}

// How the conditions of a list combine: all of them (AND, the default when absent) or at least one (OR). With
// several blocks, match is the mode inside a block, and the blocks combine with the other mode:
// "all": (A and B) or (C and D); "any": (A or B) and (C or D).
export type MatchMode = "all" | "any";

type WaitSpec =
  | { mode: "duration"; amount: number; unit: WaitUnit }
  // Until a date read on the person (attribute) plus an offset (days, negative: before), at a given hour.
  | { mode: "date"; trait: string; offsetDays: number; hour: number }
  // Until an event, at most amount unit: two exits, "arrived" (next) and "not arrived" (timeoutNext).
  | { mode: "event"; event: string; amount: number; unit: WaitUnit };

export type Step =
  | { id: string; type: "send"; templateId: string; variables?: Record<string, string>; next: string | null; label?: string; brief?: string }
  | { id: string; type: "wait"; wait: WaitSpec; next: string | null; timeoutNext?: string | null; label?: string }
  | {
      id: string;
      type: "condition";
      branches: { label: string; conditions: Condition[]; match?: MatchMode; next: string | null }[];
      defaultNext: string | null;
      label?: string;
    }
  | { id: string; type: "update"; trait: string; value: string; next: string | null; label?: string }
  | { id: string; type: "exit"; label?: string };

export interface WorkflowGraph {
  start: string | null;
  steps: Step[];
}

export const ENTRY_MODES = ["once", "everyDays", "always"] as const;
type EntryMode = (typeof ENTRY_MODES)[number];

// Where the trigger comes from: an event (a connected source, the API, Mailfit itself) or the workflow's own incoming
// address (webhook). A webhook trigger listens to a reserved event name, webhookEventName(id).
export const TRIGGER_SOURCES = ["event", "webhook"] as const;
export type TriggerSource = (typeof TRIGGER_SOURCES)[number];

export const webhookEventName = (workflowId: string) => `${AUTOMATION.webhookTrigger.eventPrefix}${workflowId}`;
export const isWebhookEventName = (name: string) => name.startsWith(AUTOMATION.webhookTrigger.eventPrefix);

export interface WorkflowSettings {
  // source absent (revisions saved before webhooks): "event". Empty event: no trigger chosen yet (draft).
  trigger: { event: string; conditions: Condition[]; match?: MatchMode; source?: TriggerSource };
  entry: { mode: EntryMode; days: number };
  // Exit through the goal: the event happens, the journey stops (whatever the step).
  goal: { event: string } | null;
  // Sending window for marketing emails, in the person's time zone when it is known.
  window: { enabled: boolean; startHour: number; endHour: number; days: number[] };
  maxEntriesPerHour: number;
  // Maximum age of an event that triggers entry (minutes), capped by AUTOMATION.workflowDefaults.maxEventAgeCapMinutes.
  maxEventAgeMinutes: number;
  // "Les personnes qui entrent ont accepté de recevoir vos e-mails marketing" (people who enter agreed to marketing emails): off by default; when on, the
  // person who enters is subscribed (never an unsubscribed person). Every change goes to the audit log.
  consentOnEntry: boolean;
}

export function defaultSettings(): WorkflowSettings {
  const d = AUTOMATION.workflowDefaults;
  return {
    trigger: { event: "", conditions: [] },
    entry: { mode: "once", days: d.entryEveryDays },
    goal: null,
    window: { enabled: true, startHour: d.window.startHour, endHour: d.window.endHour, days: [...d.window.days] },
    maxEntriesPerHour: d.maxEntriesPerHour,
    maxEventAgeMinutes: d.maxEventAgeMinutes,
    consentOnEntry: false,
  };
}

// Settings read from a revision saved before a field was added: default values for what is missing, maximum
// age capped by the global cap.
export function eventAgeMinutes(settings: Pick<WorkflowSettings, "maxEventAgeMinutes">): number {
  const d = AUTOMATION.workflowDefaults;
  const v = Number(settings.maxEventAgeMinutes);
  return Number.isFinite(v) && v >= 1 ? Math.min(v, d.maxEventAgeCapMinutes) : d.maxEventAgeMinutes;
}

// ---------- Conditions catalog ----------

export type ParamKind =
  "addressTypes" | "trait" | "companyTrait" | "operator" | "text" | "number" | "event" | "template" | "weekdays" | "percent" | "list" | "hour" | "link";

export interface ConditionSpec {
  group: "address" | "company" | "data" | "place" | "customer" | "product" | "email" | "time" | "solicited" | "consent" | "random";
  params: { key: string; kind: ParamKind; optional?: boolean }[];
  // Company attributes: the editor suggests automatic enrichment when a condition (or a
  // template) depends on them.
  usesCompany?: boolean;
  // Reads the emails of the journey: never offered for the trigger (nobody is in a journey yet), refused there.
  journeyOnly?: boolean;
}

export const ADDRESS_TYPE_VALUES = ["professional", "personal", "disposable", "role"] as const;

// Company attributes offered (enrichment field names).
export const COMPANY_TRAITS = [
  ENRICH.attrs.sector,
  ENRICH.attrs.size,
  ENRICH.attrs.country,
  ENRICH.attrs.age,
  ENRICH.attrs.turnover,
  ENRICH.attrs.tech,
  ENRICH.attrs.type,
  ENRICH.attrs.region,
] as string[];

// Attributes read by the "customer" (Stripe connector) and "place" conditions.
export const CUSTOMER_TRAITS = { status: "subscription_status", plan: "plan", since: "customer_since" } as const;
export const PLACE_TRAITS = { language: "language", country: "country" } as const;
// Stripe subscription statuses considered active.
export const ACTIVE_STATUSES = ["active", "trialing", "past_due"] as const;

export const CONDITIONS: Record<string, ConditionSpec> = {
  addressType: { group: "address", params: [{ key: "types", kind: "addressTypes" }] },
  companyFound: { group: "company", params: [], usesCompany: true },
  companyTrait: {
    group: "company",
    params: [
      { key: "trait", kind: "companyTrait" },
      { key: "op", kind: "operator" },
      { key: "value", kind: "text", optional: true },
    ],
    usesCompany: true,
  },
  traitKnown: { group: "data", params: [{ key: "trait", kind: "trait" }] },
  traitUnknown: { group: "data", params: [{ key: "trait", kind: "trait" }] },
  traitCompare: {
    group: "data",
    params: [
      { key: "trait", kind: "trait" },
      { key: "op", kind: "operator" },
      { key: "value", kind: "text", optional: true },
    ],
  },
  language: { group: "place", params: [{ key: "values", kind: "list" }] },
  country: { group: "place", params: [{ key: "values", kind: "list" }] },
  activeSubscription: { group: "customer", params: [] },
  plan: { group: "customer", params: [{ key: "values", kind: "list" }] },
  trial: { group: "customer", params: [] },
  customerSince: {
    group: "customer",
    params: [
      { key: "op", kind: "operator" },
      { key: "days", kind: "number" },
    ],
  },
  seenWithin: { group: "product", params: [{ key: "days", kind: "number" }] },
  didEvent: {
    group: "product",
    params: [
      { key: "event", kind: "event" },
      { key: "times", kind: "number" },
      { key: "days", kind: "number" },
    ],
  },
  // days absent: never; given: not within the last N days.
  neverDid: {
    group: "product",
    params: [
      { key: "event", kind: "event" },
      { key: "days", kind: "number", optional: true },
    ],
  },
  openedJourney: { group: "email", params: [] },
  clickedJourney: { group: "email", params: [] },
  stoppedOpening: { group: "email", params: [{ key: "emails", kind: "number" }] },
  daysSinceEntry: {
    group: "time",
    params: [
      { key: "op", kind: "operator" },
      { key: "days", kind: "number" },
    ],
  },
  daysSinceDate: {
    group: "time",
    params: [
      { key: "trait", kind: "trait" },
      { key: "op", kind: "operator" },
      { key: "days", kind: "number" },
    ],
  },
  weekday: { group: "time", params: [{ key: "days", kind: "weekdays" }] },
  // Hour of the day in the person's time zone: from (included) to (excluded), across midnight when from > to.
  hourOfDay: {
    group: "time",
    params: [
      { key: "from", kind: "hour" },
      { key: "to", kind: "hour" },
    ],
  },
  inOtherWorkflow: { group: "solicited", params: [] },
  receivedTemplate: {
    group: "solicited",
    params: [
      { key: "templateId", kind: "template", optional: true },
      { key: "days", kind: "number" },
    ],
  },
  marketingConsent: { group: "consent", params: [] },
  randomSplit: { group: "random", params: [{ key: "percent", kind: "percent" }] },
};

export const CONDITION_IDS = Object.keys(CONDITIONS);

// Next steps of a step (with the exit that leads to each).
export function nextsOf(step: Step): { key: string; next: string | null }[] {
  switch (step.type) {
    case "send":
    case "update":
      return [{ key: "next", next: step.next }];
    case "wait":
      return step.wait.mode === "event"
        ? [
            { key: "next", next: step.next },
            { key: "timeoutNext", next: step.timeoutNext ?? null },
          ]
        : [{ key: "next", next: step.next }];
    case "condition":
      return [...step.branches.map((b, i) => ({ key: `branch:${i}`, next: b.next })), { key: "defaultNext", next: step.defaultNext }];
    case "exit":
      return [];
  }
}

// ---------- Graph integrity ----------

// Steps reached from the trigger (start), following every exit.
export function reachableSteps(graph: WorkflowGraph): Set<string> {
  const byId = new Map(graph.steps.map((s) => [s.id, s]));
  const seen = new Set<string>();
  const stack = graph.start ? [graph.start] : [];
  while (stack.length) {
    const id = stack.pop()!;
    const s = byId.get(id);
    if (!s || seen.has(id)) continue;
    seen.add(id);
    for (const n of nextsOf(s)) if (n.next) stack.push(n.next);
  }
  return seen;
}

export interface GraphProblems {
  duplicates: string[];
  // An exit (or the start) that names a step that does not exist.
  dangling: { stepId: string | null; exit: string; next: string }[];
  // Steps that no path from the trigger reaches.
  orphans: string[];
}

export function graphProblems(graph: WorkflowGraph): GraphProblems {
  const ids = new Set<string>();
  const duplicates: string[] = [];
  for (const s of graph.steps) {
    if (ids.has(s.id)) duplicates.push(s.id);
    ids.add(s.id);
  }
  const dangling: GraphProblems["dangling"] = [];
  if (graph.start && !ids.has(graph.start)) dangling.push({ stepId: null, exit: "start", next: graph.start });
  for (const s of graph.steps) for (const n of nextsOf(s)) if (n.next && !ids.has(n.next)) dangling.push({ stepId: s.id, exit: n.key, next: n.next });
  const reached = reachableSteps(graph);
  return { duplicates, dangling, orphans: graph.steps.filter((s) => !reached.has(s.id)).map((s) => s.id) };
}

// What a draft changes compared with the live revision: steps added, removed or changed, settings changed.
export interface GraphDiff {
  added: string[];
  removed: string[];
  changed: string[];
  settings: boolean;
}

export function diffWorkflow(
  live: { graph: WorkflowGraph; settings: WorkflowSettings },
  draft: { graph: WorkflowGraph; settings: WorkflowSettings },
): GraphDiff {
  const before = new Map(live.graph.steps.map((s) => [s.id, JSON.stringify(s)]));
  const after = new Map(draft.graph.steps.map((s) => [s.id, JSON.stringify(s)]));
  return {
    added: [...after.keys()].filter((k) => !before.has(k)),
    removed: [...before.keys()].filter((k) => !after.has(k)),
    changed: [...after.keys()].filter((k) => before.has(k) && before.get(k) !== after.get(k)),
    settings: JSON.stringify(live.settings) !== JSON.stringify(draft.settings) || live.graph.start !== draft.graph.start,
  };
}

export function waitMs(amount: number, unit: WaitUnit): number {
  return Math.max(0, Number(amount) || 0) * (AUTOMATION.waitUnits[unit] ?? AUTOMATION.waitUnits.minutes);
}
