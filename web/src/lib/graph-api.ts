import type { AttrValue, Rule } from "../../../shared/types";
import { call } from "./api";

// API client for the contacts graph (server/graph/routes.ts). Types aligned with the server.

type TraitOrigin = "system" | "ai" | "client";
type QualityFlag = "sparse" | "unbalanced" | "single";

interface GraphValue {
  index: number;
  label: string;
  count: number;
  share: number;
  rule: Rule | null;
}

export interface GraphAxis {
  id: string;
  key: string;
  traitId: string;
  name: string;
  description: string;
  kind: string;
  origin: TraitOrigin;
  method: string;
  fields: string[];
  confidence: string;
  values: GraphValue[];
  unknown: number;
  unknownLabel: string;
  quality: { coverage: number; values: number; balance: number; topShare: number; reliability: number; score: number; flags: QualityFlag[] };
  levers: { id: string; name: string; enabled: boolean }[];
  blocked: boolean;
}

export interface GraphCrossing {
  id: string;
  axisA: string;
  valueA: number;
  axisB: string;
  valueB: number;
  labelA: string;
  labelB: string;
  countA: number;
  countBoth: number;
  shareInA: number;
  shareAll: number;
  text: string;
}

export interface GraphTrait {
  id: string;
  key: string;
  axisId: string;
  origin: TraitOrigin;
  name: string;
  description: string;
  kind: string;
  method: string;
  confidence: string;
  enabled: boolean;
  edited: boolean;
  clientText: string | null;
  supersededBy: string | null;
  inGraph: boolean;
  available: boolean;
}

export interface Insight {
  text: string;
  axis: string;
  value: string | null;
  crossAxis: string | null;
  crossValue: string | null;
}

export interface AiState {
  status: "none" | "running" | "ok" | "stale" | "error" | "empty";
  generatedAt: string | null;
  error: string | null;
}

export interface GraphState {
  status: "none" | "empty" | "ok";
  contacts: number;
  audience: number;
  syncing: boolean;
  sources: { id: string; kind: string; provider: string; label: string; status: string; records: number; lastSyncAt: string | null }[];
  traitsAi: AiState;
  gender: { enabled: boolean; available: boolean; running: boolean };
  maxPoints: number;
  maxPointsMobile: number;
  refreshDays: number;
  run: { id: string; at: string; trigger: string; durationMs: number } | null;
  nextRunAt: string | null;
  axes: GraphAxis[];
  crossings: GraphCrossing[];
  movements: { axis: string; axisName: string; from: string; to: string; count: number; text: string }[];
  traits: GraphTrait[];
  insights: AiState & { items: Insight[] };
  runs: { id: string; at: string; trigger: string; contacts: number; movements: number }[];
  missing: string[];
}

// Arrival screen of the welcome flow.
export interface Arrival {
  contacts: number;
  sources: number;
  seen: boolean;
  insights: AiState & { items: Insight[] };
  branches: { axis: string; name: string; reason: string; coverage: number; groups: { name: string; count: number; share: number }[] }[];
}

export interface GraphPoints {
  total: number;
  count: number;
  sampled: boolean;
  index: string | null;
  codes: Record<string, string>;
}

interface TableColumns {
  traits: {
    id: string;
    kind: "trait";
    name: string;
    origin: TraitOrigin;
    inGraph: boolean;
    values: { index: number; label: string; provenance: string }[];
    unknownLabel: string;
    sources: string[];
  }[];
  raw: { id: string; kind: "field"; name: string; pii: boolean; type: string; sources: string[] }[];
}

export interface TableRow {
  i: number;
  email: string;
  traits: Record<string, number>;
  attrs: Record<string, AttrValue>;
  // Unsubscribes: from everything, and categories left (ids from TablePage.categories).
  unsubscribed?: { all: boolean; categories: string[] };
}

export interface TablePage {
  total: number;
  contacts: number;
  items: TableRow[];
  categories?: { id: string; name: string }[];
  columns: TableColumns;
  updatedAt: string | null;
}

export interface TableQuery {
  q?: string;
  offset?: number;
  limit?: number;
  sort?: string;
  dir?: "asc" | "desc";
  filters?: Record<string, number[]>;
}

export interface ContactCard {
  email: string;
  index: number;
  updatedAt: string;
  sources: string[];
  // The tool of each source (logo).
  sourceProviders?: { label: string; provider: string | null }[];
  traits: {
    key: string;
    axisId: string;
    name: string;
    origin: TraitOrigin;
    method: string;
    kind: string;
    value: string;
    valueIndex: number | null;
    inGraph: boolean;
    fields: { name: string; label: string; value: AttrValue | null; sources: string[] }[];
    provenance: string;
    ruleText: string;
    confidence: number | string;
    deduced: boolean;
    override: { value: string; by: string | null; at: string } | null;
    editable: boolean;
    options: string[];
  }[];
  raw: { name: string; label: string; value: AttrValue; pii: boolean; sources: string[] }[];
}

interface BranchOption {
  id: string;
  axes: string[];
  name: string;
  reason: string;
  score: number;
  coverage: number;
  groups: { name: string; count: number; share: number; rule: Rule | null; values: { axis: string; index: number; label: string }[] }[];
  others: number;
}

export interface BranchRanking {
  brief: string;
  runId: string | null;
  generatedAt: string;
  mode: "ai" | "rules";
  aiError: string | null;
  contacts: number;
  recommended: BranchOption[];
  rejected: { axis: string; name: string; reason: string }[];
}

function tableParams(q: TableQuery & { columns?: string[] }): string {
  const p = new URLSearchParams();
  if (q.q) p.set("q", q.q);
  if (q.offset) p.set("offset", String(q.offset));
  if (q.limit) p.set("limit", String(q.limit));
  if (q.sort) p.set("sort", q.sort);
  if (q.dir) p.set("dir", q.dir);
  const f = Object.fromEntries(Object.entries(q.filters ?? {}).filter(([, v]) => v.length > 0));
  if (Object.keys(f).length) p.set("f", JSON.stringify(f));
  if (q.columns?.length) p.set("columns", q.columns.join(","));
  return p.toString();
}

export const graphApi = {
  state: () => call<GraphState>("GET", "/graph"),
  rebuild: () => call<GraphState>("POST", "/graph/rebuild", {}),
  points: (axes: string[], max: number) => call<GraphPoints>("GET", `/graph/points?axes=${encodeURIComponent(axes.join(","))}&max=${max}`),
  table: (q: TableQuery) => call<TablePage>("GET", `/graph/contacts?${tableParams(q)}`),
  csvUrl: (q: TableQuery & { columns?: string[] }) => `/api/graph/contacts.csv?${tableParams(q)}`,
  contact: (ref: { email?: string; i?: number }) =>
    call<ContactCard>("GET", `/graph/contact?${ref.email !== undefined ? `email=${encodeURIComponent(ref.email)}` : `i=${ref.i}`}`),
  proposeTraits: (force = false) => call<AiState>("POST", "/graph/traits/propose", { force }),
  addTrait: (text: string) => call<{ id: string; key: string; reason: string }>("POST", "/graph/traits", { text }),
  updateTrait: (id: string, patch: { enabled?: boolean; name?: string; description?: string }) => call<{ ok: true }>("PATCH", `/graph/traits/${id}`, patch),
  deleteTrait: (id: string) => call<{ ok: true }>("DELETE", `/graph/traits/${id}`),
  arrival: () => call<Arrival>("GET", "/graph/arrival"),
  arrivalSeen: () => call<{ ok: boolean }>("POST", "/graph/arrival/seen", {}),
  insights: () => call<GraphState["insights"]>("GET", "/graph/insights"),
  refreshInsights: (force = false) => call<GraphState["insights"]>("POST", "/graph/insights/refresh", { force }),
  enableGender: () => call<{ names: number }>("POST", "/graph/gender", {}),
  disableGender: () => call<{ ok: true }>("DELETE", "/graph/gender"),
  setOverride: (email: string, trait: string, value: string | null) => call<{ ok: true }>("PUT", "/graph/overrides", { email, trait, value }),
  branches: (brief: string) => call<BranchRanking>("POST", "/graph/branches", { brief }),
};
