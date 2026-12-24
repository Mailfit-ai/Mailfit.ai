import { call } from "./api";
import type { HoldoutOutcome, TimingMode, VersionAspect } from "../../../shared/config";
import type { Rule } from "../../../shared/types";

// Choice of versions per axis, cost, single version, per-person send time, journey of each email.

export interface AxisCandidate {
  id: string;
  leverId: string | null;
  name: string;
  kind: string;
  reason: string;
  groups: { name: string; rule: Rule; ruleText: string; count: number }[];
  versions: number;
  coverage: number;
  rank: number;
  discarded: boolean;
  discardReason: string | null;
  chosen: boolean;
}

export interface AxesView {
  chosen: { ids: string[]; reason: string; by: "ai" | "client" } | null;
  candidates: AxisCandidate[];
}

export interface VersionCost {
  versions: number;
  holdout: boolean;
  holdoutCounted: boolean;
  consume: number;
  remaining: number;
  after: number;
  enough: boolean;
  plan: string;
  nextPlan: string | null;
  reduceTo: number | null;
}

export interface MembersPage {
  cohort: { id: string; name: string; ruleText: string; count: number };
  fields: string[];
  total: number;
  page: number;
  pages: number;
  items: { email: string; values: Record<string, unknown>; holdout: boolean }[];
}

export interface ChangeView {
  reference: { cohortId: string; name: string } | null;
  items: {
    cohortId: string;
    name: string;
    count: number;
    differences: { aspect: VersionAspect; text: string }[];
    subject: { text: string; changed: boolean };
    preheader: { text: string; changed: boolean };
    blocks: { text: string; changed: boolean }[];
    changedShare: number;
  }[];
}

export interface NewsletterOptions {
  countReason: string | null;
  versionTarget: number | null;
  holdout: { enabled: boolean; share: number; windowDays: number };
  timing: { mode: TimingMode; localTime: string; localDay: string | null; bestStart: string | null; bestWindowDays: number };
  holdoutInfo: { available: boolean; active: boolean; audience: number; count: number; minAudience: number; countsInQuota: boolean };
}

type DueKind = "same" | "local" | "usage" | "group" | "fallback";

export interface TimingPreview {
  mode: TimingMode;
  support: Record<TimingMode, { ok: boolean; reason: string | null }>;
  distribution: {
    total: number;
    first: string | null;
    last: string | null;
    lines: { kind: DueKind; tz: string | null; local: string | null; count: number }[];
    waves: { at: string; count: number }[];
    sources: Record<string, number>;
  };
}

export interface Comparison {
  verdict: "insufficient" | "better" | "worse" | "noDifference";
  personalized: { n: number; conversions: number; rate: number };
  holdout: { n: number; conversions: number; rate: number };
  gapPoints: number | null;
  ratio: number | null;
  missing: { holdoutPeople?: number; personalizedPeople?: number; conversions?: number } | null;
}

export interface HoldoutReport {
  newsletterId: string;
  name: string;
  sentAt: string | null;
  hasHoldout: boolean;
  windowDays: number;
  windowEndsAt: string | null;
  final: boolean;
  primary: { outcome: HoldoutOutcome; available: boolean; missing: string | null; comparison: Comparison | null } | null;
  outcomes: { outcome: HoldoutOutcome; available: boolean; missing: string | null; comparison: Comparison | null }[];
  perVersion: { cohortId: string; name: string; n: number; conversions: number; rate: number }[];
}

// One measure over the last measured newsletters, decided together (server/holdout/measure.ts comparePooled).
export interface PooledOutcome {
  outcome: HoldoutOutcome;
  comparison: Comparison & { newsletters: number };
}

export interface HoldoutSummary {
  measured: number;
  // The measure that counts, and the clicks (the measure of the statistics curve).
  primary: PooledOutcome | null;
  clicks: PooledOutcome | null;
  items: { newsletterId: string; name: string; sentAt: string | null; outcome: HoldoutOutcome; comparison: Comparison }[];
}

type JourneyKey = "planned" | "sent" | "delivered" | "bounced" | "opened" | "clicked" | "unsubscribed";
type JourneyCounts = Record<JourneyKey, number | null>;

export interface Progress {
  provider: string | null;
  given: Record<JourneyKey, boolean>;
  versions: { cohortId: string; name: string; totals: JourneyCounts; waves: { wave: string | null; counts: JourneyCounts; upcoming: boolean }[] }[];
  waves: string[];
  nextWave: string | null;
}

export interface Reason {
  cohortId: string;
  cohortName: string;
  rule: string;
  values: Record<string, string | number | boolean | null>;
  routedFrom: { id: string; name: string } | null;
  holdout: boolean;
  timing: { kind: DueKind; tz: string; tzSource: string; local: string; dow: number; events: number };
}

interface TimelineStep {
  kind:
    | "planned"
    | "sent"
    | "delivered"
    | "opened"
    | "clicked"
    | "bounced"
    | "complained"
    | "unsubscribed"
    | "paid"
    | "returned"
    | "failed"
    | "skipped"
    | "uncertain"
    | "waiting";
  at: string | null;
  detail?: string;
}

export interface Timeline {
  newsletterId: string;
  newsletterName: string;
  sentAt: string | null;
  email: string;
  status: string;
  versionCohortId: string;
  versionName: string;
  subject: string;
  reason: Reason | null;
  steps: TimelineStep[];
}

export interface ContactDetail {
  email: string;
  attributes: { name: string; value: unknown }[];
  timing: { timezone: string; tzSource: string; bestHour: number | null; bestDays: number[] | null; events: number } | null;
  emails: Timeline[];
  // Unsubscribes: from everything, and per active category of the workspace.
  subscriptions: { unsubscribedAll: boolean; categories: { id: string; name: string; subscribed: boolean; unsubscribedAt: string | null }[] };
}

export interface PreviewFor {
  email: string;
  originCohortId: string;
  originName: string;
  versionCohortId: string;
  versionName: string;
  holdout: boolean;
  skipped: boolean;
  due: { dueAt: string; kind: DueKind; tz: string; tzSource: string; local: string; dow: number } | null;
  subject: string;
  previewHtml: string;
  ruleText: string;
}

const enc = encodeURIComponent;

export const versionsApi = {
  axes: (id: string) => call<AxesView>("GET", `/newsletters/${id}/axes`),
  chooseAxis: (id: string, ids: string[]) => call<AxesView>("POST", `/newsletters/${id}/axes`, { ids }),
  // Audience chosen in the graph.
  fromGraph: (id: string, body: { axis: string; value: string | null; axis2?: string; value2?: string }) =>
    call<AxesView>("POST", `/newsletters/${id}/from-graph`, body),
  cost: (id: string) => call<VersionCost>("GET", `/newsletters/${id}/cost`),
  setVersionCount: (id: string, count: number) =>
    call<{ count: number; by: "ai" | "code" | "none"; note: string }>("POST", `/newsletters/${id}/version-count`, { count }),
  members: (id: string, cohortId: string, page: number, q: string) =>
    call<MembersPage>("GET", `/newsletters/${id}/cohorts/${enc(cohortId)}/members?page=${page}&q=${enc(q)}`),
  changes: (id: string, ref: string | null) => call<ChangeView>("GET", `/newsletters/${id}/changes${ref ? `?ref=${enc(ref)}` : ""}`),
  options: (id: string) => call<NewsletterOptions>("GET", `/newsletters/${id}/options`),
  setOptions: (id: string, body: { holdout?: Partial<NewsletterOptions["holdout"]>; timing?: Partial<NewsletterOptions["timing"]> }) =>
    call<NewsletterOptions>("PATCH", `/newsletters/${id}/options`, body),
  holdout: (id: string) => call<HoldoutReport | null>("GET", `/newsletters/${id}/holdout`),
  holdoutSummary: () => call<HoldoutSummary>("GET", "/holdout/summary"),
  progress: (id: string) => call<Progress>("GET", `/newsletters/${id}/progress`),
  recipients: (id: string, q: string) => call<{ email: string; cohortId: string; status: string }[]>("GET", `/newsletters/${id}/recipients?q=${enc(q)}`),
  timeline: (id: string, email: string) => call<Timeline>("GET", `/newsletters/${id}/recipients/timeline?email=${enc(email)}`),
  audienceSearch: (id: string, q: string) => call<{ email: string; cohortId: string }[]>("GET", `/newsletters/${id}/audience/search?q=${enc(q)}`),
  previewFor: (id: string, email: string) => call<PreviewFor>("GET", `/newsletters/${id}/preview-for?email=${enc(email)}`),
  contact: (email: string) => call<ContactDetail>("GET", `/contacts/detail?email=${enc(email)}`),
};
