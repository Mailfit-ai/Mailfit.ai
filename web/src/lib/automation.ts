import { call } from "./api";
import type { PersonalizationReason, TemplateKind, VariableType } from "../../../shared/config";

// Calls of the Transactional emails and Workflows screens ("automation" feature, server/automation/routes.ts).

export interface VariableDef {
  name: string;
  // Readable name, shown instead of the technical one.
  label?: string;
  type: VariableType;
  required: boolean;
  example: string;
  fallback: string;
  currency?: string;
}

export interface UnitTemplate {
  id: string;
  name: string;
  newsletterId: string;
  createdAt: string;
  updatedAt: string;
  archived: boolean;
  from: string;
  kind: TemplateKind;
  categoryId: string | null;
  revision: number;
  variables: VariableDef[];
  allowedDomains: string[];
  personalization: PersonalizationSettings;
  unknownTags: string[];
  versions: { cohortId: string; name: string; rule: string; lang: string; subject: string }[];
}

// Personalization per person at send time (docs/personalization.md).
export interface PersonalizationSettings {
  enabled: boolean;
  subject: boolean;
  blocks: Record<string, number[]>;
  fields: string[];
}

export interface PersonalizationEditor {
  settings: PersonalizationSettings;
  versions: { cohortId: string; name: string; subject: string; blocks: { index: number; type: string; text: string; open: boolean }[] }[];
  fields: string[];
  defaults: string[];
}

export interface Zone {
  id: string;
  text: string;
}

interface KnownField {
  field: string;
  value: string;
}

export interface PersonalizationPreview {
  contacts: {
    email: string;
    version: string;
    personalized: boolean;
    reason: PersonalizationReason | null;
    group: Zone[];
    adapted: Zone[] | null;
    known: KnownField[];
  }[];
}

// The email viewer: the email as it leaves, for a group or one person (server/personalization/viewer.ts).
export interface EmailView {
  version: { cohortId: string; name: string; rule: string; lang: string; reason: string | null };
  subject: string;
  preheader: string;
  html: string;
  // The group's text, when passages were adapted to the person.
  group: { subject: string; preheader: string; html: string } | null;
  person: { email: string; name: string | null; known: KnownField[]; missing: string[]; enough: boolean } | null;
  adaptation: {
    personalized: boolean;
    reason: PersonalizationReason | null;
    subject: boolean;
    zones: { id: string; group: string; adapted: string | null }[];
  } | null;
  blocks: { index: number; openable: boolean; on: boolean }[];
}

export interface ViewPerson {
  email: string;
  name: string | null;
  group: string | null;
  enough: boolean;
}

// A transactional email's page: the text it was written from and the workflows that send it.
export interface UnitTemplateDetail extends UnitTemplate {
  brief: string;
  workflows: { id: string; name: string; status: string }[];
}

export interface PersonalizationCounts {
  personalized: number;
  fallback: number;
  credits: number;
  share?: number | null;
  reasons?: Record<string, number>;
}

export interface PersonalizationMonth extends PersonalizationCounts {
  month: string;
}

export interface PersonalizationTrace {
  personalized: boolean;
  reason: PersonalizationReason | null;
  credits: number;
  at: string;
  email: string;
  group: Zone[] | null;
  adapted: Zone[] | null;
}

export interface AutomationState {
  paused: boolean;
  pausedAt: string | null;
  detail: string | null;
  direct: boolean;
  counts: { month: string; source: string; n: number }[];
  personalization: PersonalizationMonth;
}

export interface SendLogRow {
  id: string;
  email: string;
  status: string;
  cohortName: string | null;
  reason: string | null;
  source: string;
  keyName: string | null;
  ip: string | null;
  revision: number | null;
  error: string | null;
  createdAt: string;
  personalization: { personalized: boolean; reason: PersonalizationReason | null; traced: boolean } | null;
}

export interface TryResult {
  version: { cohortId: string; name: string; subject: string; reason: string };
  subject: string;
  html: string;
}

export interface TemplateResults {
  personalization: PersonalizationCounts;
  totals: Record<string, number>;
  versions: { cohortId: string; name: string; sends: Record<string, number>; events: Record<string, number> }[];
}

// "New email" from a text: created, or the AI's questions and the figures and links to confirm.
export type WriteResult =
  | { status: "created"; template: UnitTemplate }
  | {
      status: "questions";
      draftId: string;
      questions: string[];
      message: string | null;
      blocking: { cohortId: string; name: string; figures: string[]; links: string[] }[];
    };

export const automationApi = {
  state: () => call<AutomationState>("GET", "/automation/state"),
  resume: () => call("POST", "/automation/resume"),
  list: () => call<{ data: UnitTemplate[]; candidates: { id: string; name: string; versions: number }[]; direct: boolean }>("GET", "/unit-emails"),
  cost: (newsletterId: string) =>
    call<{ versions: number; consume: number; ready: boolean }>("GET", `/unit-emails/cost?newsletterId=${encodeURIComponent(newsletterId)}`),
  create: (body: { newsletterId: string; name: string; kind: TemplateKind }) => call<UnitTemplate>("POST", "/unit-emails", body),
  write: (body: { name: string; kind: TemplateKind; brief?: string; draftId?: string; answer?: string; confirm?: boolean }) =>
    call<WriteResult>("POST", "/unit-emails/write", body),
  get: (id: string) => call<UnitTemplateDetail>("GET", `/unit-emails/${id}`),
  view: (id: string, body: { cohortId?: string; email?: string; personalization?: PersonalizationSettings; choosing?: boolean; plain?: boolean }) =>
    call<EmailView>("POST", `/unit-emails/${id}/view`, body),
  people: (id: string, q: string) => call<{ data: ViewPerson[] }>("GET", `/unit-emails/${id}/people${q ? `?q=${encodeURIComponent(q)}` : ""}`),
  personalization: (id: string) => call<PersonalizationEditor>("GET", `/unit-emails/${id}/personalization`),
  previewPersonalization: (id: string, emails: string[] = [], personalization?: PersonalizationSettings, cohortId?: string) =>
    call<PersonalizationPreview>("POST", `/unit-emails/${id}/personalization/preview`, { emails, personalization, cohortId }),
  trace: (sendId: string) => call<PersonalizationTrace>("GET", `/automation/sends/${sendId}/personalization`),
  update: (id: string, body: Partial<Pick<UnitTemplate, "name" | "kind" | "variables" | "allowedDomains" | "categoryId" | "personalization">>) =>
    call<UnitTemplate>("PATCH", `/unit-emails/${id}`, body),
  archive: (id: string) => call<UnitTemplate>("DELETE", `/unit-emails/${id}`),
  tryWith: (id: string, body: { email?: string; traits?: Record<string, string>; variables?: Record<string, string> }) =>
    call<TryResult>("POST", `/unit-emails/${id}/try`, body),
  sendTest: (id: string, body: { email?: string; traits?: Record<string, string>; variables?: Record<string, string> }) =>
    call<{ to: string }>("POST", `/unit-emails/${id}/test`, body),
  results: (id: string) => call<TemplateResults>("GET", `/unit-emails/${id}/results`),
  log: (id: string, q: string) => call<{ data: SendLogRow[] }>("GET", `/unit-emails/${id}/log${q ? `?q=${encodeURIComponent(q)}` : ""}`),
  revisions: (id: string) => call<{ revision: number; note: string | null; createdAt: string }[]>("GET", `/unit-emails/${id}/revisions`),
};

// "name=value" per line (traits for a trial run).
export function parsePairs(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf("=");
    if (i <= 0) continue;
    const k = line.slice(0, i).trim();
    if (k) out[k] = line.slice(i + 1).trim();
  }
  return out;
}

// ---------- Events ----------
export interface EventSourceState {
  id: "stripe" | "posthog" | "internal";
  enabled: boolean;
  events: string[];
  activatedAt: string | null;
  lastPollAt: string | null;
  lastCount: number;
  lastError: string | null;
  connected: boolean;
  simulated: boolean;
}

interface EventOutcome {
  workflowId: string | null;
  workflowName: string | null;
  started: boolean;
  reason: string;
  runId?: string | null;
}

export interface AutomationEvent {
  id: string;
  name: string;
  email: string | null;
  source: string;
  properties: Record<string, unknown>;
  occurredAt: string;
  receivedAt: string;
  status: string;
  outcome: EventOutcome[];
}

export interface EventsState {
  sources: EventSourceState[];
  names: { name: string; count: number; last: string; source: string }[];
  recent: AutomationEvent[];
  stripeTypes: { type: string; name: string }[];
  internalNames: string[];
  devTools: boolean;
  labels: Record<string, string>;
}

// Names the workspace gave to the events received through the API (server/automation/events.ts eventLabels), kept
// from the latest answer that carries them (workflows, events screen): read by eventLabel.
export const namedEvents: Record<string, string> = {};
export function setEventLabels(labels: Record<string, string> | undefined) {
  if (!labels) return;
  for (const k of Object.keys(namedEvents)) delete namedEvents[k];
  Object.assign(namedEvents, labels);
}
const keepLabels = <T extends { eventLabels?: Record<string, string>; labels?: Record<string, string> }>(r: T) => {
  setEventLabels(r.eventLabels ?? r.labels);
  return r;
};

export const eventsApi = {
  state: (q: { name?: string; email?: string } = {}) => {
    const p = new URLSearchParams(Object.entries(q).filter(([, v]) => v) as [string, string][]).toString();
    return call<EventsState>("GET", `/automation/events${p ? `?${p}` : ""}`).then(keepLabels);
  },
  setSource: (id: string, body: { enabled: boolean; events?: string[] }) => call<EventSourceState[]>("PUT", `/automation/sources/${id}`, body),
  poll: (id: string) => call<{ added: number; error: string | null }>("POST", `/automation/sources/${id}/poll`),
  posthogNames: () => call<{ names: string[] }>("GET", "/automation/sources/posthog/names"),
  setLabel: (name: string, label: string) => call<{ labels: Record<string, string> }>("PUT", "/automation/event-labels", { name, label }),
  emit: (body: { source: string; type?: string; name?: string; email: string; properties?: Record<string, unknown> }) =>
    call("POST", "/automation/dev/emit", body),
};

// ---------- Workflows ----------
export type { Condition, Step, WorkflowGraph, WorkflowSettings } from "../../../shared/workflow";
import type { GraphDiff, Step as WfStep, WorkflowGraph as WfGraph, WorkflowSettings as WfSettings } from "../../../shared/workflow";

interface CheckItem {
  id: string;
  ok: boolean;
  blocking: boolean;
  detail?: Record<string, any>;
}
export interface Checklist {
  ready: boolean;
  items: CheckItem[];
  warnings: CheckItem[];
}
interface EditorTemplate {
  id: string;
  name: string;
  kind: "marketing" | "transactional";
  variables: VariableDef[];
  usesCompany: boolean;
  // The first group's subject (canvas card) and the groups, in order (email viewer of a send step).
  subject: string;
  groups: { cohortId: string; name: string }[];
  // Web addresses of its versions (never the unsubscribe link).
  links: string[];
}
// Triggers offered on the canvas, by origin (connected sources, names received through the API).
interface TriggerGroup {
  enabled: boolean;
  connected: boolean;
  names: string[];
}
export interface EditorData {
  templates: EditorTemplate[];
  eventNames: string[];
  // Names given to the events received through the API; properties each event usually carries (lower case).
  eventLabels: Record<string, string>;
  eventProperties: Record<string, string[]>;
  traitNames: string[];
  triggers: { stripe: TriggerGroup; posthog: TriggerGroup; internal: TriggerGroup; api: { names: string[] } };
  enrichAuto: boolean;
  enrichAvailable: boolean;
  direct: boolean;
  provider: string | null;
}
export interface Workflow {
  id: string;
  name: string;
  description: string | null;
  status: "draft" | "active" | "paused";
  pausedReason: string | null;
  revision: number;
  activeRevision: number | null;
  testedRevision: number | null;
  unpublished: boolean;
  // Draft of an active or paused workflow: the live revision and what differs from it.
  live: { settings: WfSettings; graph: WfGraph } | null;
  diff: GraphDiff | null;
  // Version of what is saved: sent back with each save (a save made on an older one is refused).
  version: string;
  settings: WfSettings;
  graph: WfGraph;
  createdAt: string;
  updatedAt: string;
  activatedAt: string | null;
  entered: number;
  running: number;
}
export interface SimEntry {
  at: string;
  stepId: string | null;
  kind: string;
  detail: Record<string, any>;
}
export interface SimResult {
  ok: boolean;
  revision: number;
  email: string;
  timeline: SimEntry[];
  end: { status: string; reason: string };
  durationMs: number;
  checklist: Checklist;
}
export interface WorkflowResults {
  entered: number;
  running: number;
  done: number;
  exited: number;
  goal: number;
  goalRate: number | null;
  exits: Record<string, number>;
  steps: {
    id: string;
    type: WfStep["type"];
    passed: number;
    waiting: number;
    sent: number;
    opened: number;
    clicked: number;
    noConsent: number;
    personalized?: number;
  }[];
  personalization?: PersonalizationCounts;
}
export interface RunRow {
  id: string;
  email: string;
  status: string;
  stepId: string | null;
  revision: number;
  wakeAt: string | null;
  enteredAt: string;
  finishedAt: string | null;
  exitReason: string | null;
  sends: number;
}
export interface RunLog {
  id: string;
  workflowId: string;
  email: string;
  status: string;
  revision: number;
  stepId: string | null;
  enteredAt: string;
  finishedAt: string | null;
  exitReason: string | null;
  log: { stepId: string | null; kind: string; detail: Record<string, any>; at: string }[];
}
export interface ContactAutomation {
  events: AutomationEvent[];
  runs: {
    id: string;
    workflowId: string;
    workflowName: string | null;
    status: string;
    stepId: string | null;
    enteredAt: string;
    finishedAt: string | null;
    exitReason: string | null;
    wakeAt: string | null;
  }[];
  sends: {
    id: string;
    templateId: string;
    templateName: string | null;
    status: string;
    source: string;
    createdAt: string;
    runId: string | null;
    version: string | null;
  }[];
}

export interface HookView {
  url: string | null;
  // Local edition without a public address: reachable from this computer only.
  local: boolean;
  emailPath: string;
  signing: { required: boolean; secret: string | null };
  headers: { signature: string; timestamp: string; id: string };
  calls: { receivedAt: string; status: number; outcome: string; email: string | null; eventId: string | null }[];
}

export const workflowsApi = {
  list: () => call<EditorData & { data: Workflow[] }>("GET", "/workflows").then(keepLabels),
  create: (body: { name?: string; settings?: Partial<WfSettings>; graph?: WfGraph; description?: string }) => call<Workflow>("POST", "/workflows", body),
  get: (id: string) => call<Workflow & EditorData & { checklist: Checklist }>("GET", `/workflows/${id}`).then(keepLabels),
  update: (
    id: string,
    body: { name?: string; settings?: WfSettings; graph?: WfGraph; description?: string; baseVersion?: string },
    opts?: { keepalive?: boolean },
  ) => call<Workflow & { checklist: Checklist }>("PATCH", `/workflows/${id}`, body, opts),
  archive: (id: string) => call<{ ok: true }>("DELETE", `/workflows/${id}`),
  activate: (id: string) => call<Workflow>("POST", `/workflows/${id}/activate`, {}),
  pause: (id: string) => call<Workflow>("POST", `/workflows/${id}/pause`, {}),
  resume: (id: string) => call<Workflow>("POST", `/workflows/${id}/resume`, {}),
  simulate: (id: string, body: Record<string, unknown>) => call<SimResult>("POST", `/workflows/${id}/simulate`, body),
  results: (id: string) => call<WorkflowResults>("GET", `/workflows/${id}/results`),
  runs: (id: string, q: { email?: string } = {}) =>
    call<{ data: RunRow[] }>("GET", `/workflows/${id}/runs${q.email ? `?email=${encodeURIComponent(q.email)}` : ""}`),
  run: (runId: string) => call<RunLog>("GET", `/workflows/runs/${runId}`),
  revisions: (id: string) => call<{ revision: number; note: string; createdAt: string; live: boolean }[]>("GET", `/workflows/${id}/revisions`),
  draft: (text: string) => call<{ workflow: Workflow; reason: string; missingTemplates: string[] }>("POST", "/workflows/draft", { text }),
  contact: (email: string) => call<ContactAutomation>("GET", `/automation/contact?email=${encodeURIComponent(email)}`),
  // Incoming address of a workflow triggered by webhook.
  hook: (id: string) => call<HookView>("GET", `/workflows/${id}/hook`),
  hookRotate: (id: string) => call<HookView>("POST", `/workflows/${id}/hook/rotate`, {}),
  hookRevoke: (id: string) => call<HookView>("POST", `/workflows/${id}/hook/revoke`, {}),
  hookOptions: (id: string, body: { emailPath?: string; signing?: boolean }) => call<HookView>("PATCH", `/workflows/${id}/hook`, body),
};
