import crypto from "node:crypto";
import { ENRICH, type AutomationOperator, TIME } from "../../shared/config.js";
import {
  ACTIVE_STATUSES,
  CONDITIONS,
  conditionBlocks,
  CUSTOMER_TRAITS,
  linkMatches,
  PLACE_TRAITS,
  type Condition,
  type MatchMode,
} from "../../shared/workflow.js";
import type { Ctx } from "../context.js";
import { addressType } from "../enrich/domains.js";
import { loadExclusions } from "../sending/engine.js";
import { isSubscribed } from "../subscribers/service.js";
import { localParts } from "../timing/zones.js";

// Tests for the catalog conditions (shared/workflow.ts): one function per condition. Facts come from the
// person (known traits, enriched company, events, emails received). Database reads happen only if a
// condition needs them. The simulation passes imagined facts instead (sim).

export interface Facts {
  email: string;
  now: Date;
  tz: string;
  traits: Record<string, unknown>;
  runId: string;
  workflowId: string;
  enteredAt: Date;
  // Salt for the random draw (step), so the same person always lands on the same side at the same step.
  salt: string;
  ctx: Ctx | null;
  // Simulation: imagined answers (events done, emails opened...).
  sim?: {
    events?: Record<string, number>;
    opened?: boolean;
    clicked?: boolean;
    // Links the person clicked in the journey's emails.
    clickedLinks?: string[];
    otherWorkflow?: boolean;
    received?: boolean;
    consent?: boolean;
    stoppedOpening?: boolean;
  };
}

const empty = (v: unknown) => v === undefined || v === null || (typeof v === "string" && v.trim() === "") || (Array.isArray(v) && v.length === 0);
const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v)) ? Number(v) : null);
const list = (v: unknown): string[] => (Array.isArray(v) ? v : String(v ?? "").split(",")).map((x) => String(x).trim().toLowerCase()).filter(Boolean);

// A calendar date written as a date (2026-03-01, with or without the time): its timestamp. Anything else: null.
const DATE = /^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;
const dateOf = (v: unknown): number | null => {
  if (typeof v !== "string" || !DATE.test(v.trim())) return null;
  const t = Date.parse(v.trim());
  return Number.isFinite(t) ? t : null;
};

// Shared comparison (same operators as the filters): numbers if both sides are numbers, dates if both sides are
// dates (before: lt, after: gt), otherwise case-insensitive text.
function compare(value: unknown, op: AutomationOperator | string, target: unknown): boolean {
  if (op === "exists") return !empty(value);
  if (op === "notExists") return empty(value);
  if (op === "notContains") return !compare(value, "contains", target);
  if (empty(value)) return op === "neq";
  if (op === "contains")
    return (Array.isArray(value) ? value.map(String) : [String(value)]).some((x) => x.toLowerCase().includes(String(target ?? "").toLowerCase()));
  const da = dateOf(value);
  const db = dateOf(target);
  const a = da !== null && db !== null ? da : num(value);
  const b = da !== null && db !== null ? db : num(target);
  if (a !== null && b !== null) {
    if (op === "eq") return a === b;
    if (op === "neq") return a !== b;
    if (op === "gt") return a > b;
    if (op === "gte") return a >= b;
    if (op === "lt") return a < b;
    if (op === "lte") return a <= b;
    return false;
  }
  const x = String(value).toLowerCase();
  const y = String(target ?? "").toLowerCase();
  if (op === "eq") return x === y;
  if (op === "neq") return x !== y;
  if (op === "gt") return x > y;
  if (op === "gte") return x >= y;
  if (op === "lt") return x < y;
  if (op === "lte") return x <= y;
  return false;
}

const daysSince = (raw: unknown, now: Date): number | null => {
  if (empty(raw)) return null;
  const t = typeof raw === "number" ? raw : Date.parse(String(raw));
  return Number.isFinite(t) ? Math.floor((now.getTime() - t) / TIME.dayMs) : null;
};

function eventCount(f: Facts, name: string, days: number | null): number {
  // The simulation says how many times the person did it, without a date: the same count for any period.
  if (f.sim?.events) return f.sim.events[name] ?? 0;
  if (!f.ctx) return 0;
  const since = days ? new Date(f.now.getTime() - days * TIME.dayMs).toISOString() : "";
  return f.ctx.scope
    .prepare("SELECT COUNT(*) AS n FROM automation_events WHERE workspace_id = @ws AND email = @e AND name = @name AND occurred_at >= @since")
    .get<{ n: number }>({ e: f.email, name, since })!.n;
}

function journeyEvent(f: Facts, type: "opened" | "clicked"): boolean {
  if (f.sim) return !!(type === "opened" ? f.sim.opened : f.sim.clicked);
  if (!f.ctx) return false;
  return !!f.ctx.scope
    .prepare(
      `SELECT 1 AS x FROM send_events e JOIN api_model_sends s ON s.workspace_id = e.workspace_id AND s.model_id = e.newsletter_id AND s.email = e.email
       WHERE e.workspace_id = @ws AND s.run_id = @run AND e.type = @t AND e.at >= s.created_at LIMIT 1`,
    )
    .get({ run: f.runId, t: type });
}

// A click, in an email of this journey, on an address that contains the link typed (shared/workflow.ts, linkMatches).
function clickedLink(f: Facts, typed: unknown): boolean {
  if (f.sim) return (f.sim.clickedLinks ?? []).some((u) => linkMatches(u, typed));
  if (!f.ctx) return false;
  return f.ctx.scope
    .prepare(
      `SELECT e.detail AS url FROM send_events e JOIN api_model_sends s ON s.workspace_id = e.workspace_id AND s.model_id = e.newsletter_id AND s.email = e.email
       WHERE e.workspace_id = @ws AND s.run_id = @run AND e.type = 'clicked' AND e.detail IS NOT NULL AND e.at >= s.created_at`,
    )
    .all<{ url: string }>({ run: f.runId })
    .some((r) => linkMatches(r.url, typed));
}

function stoppedOpening(f: Facts, n: number): boolean {
  if (f.sim) return !!f.sim.stoppedOpening;
  if (!f.ctx || n < 1) return false;
  const last = f.ctx.scope
    .prepare(
      "SELECT model_id AS m, created_at AS at FROM api_model_sends WHERE workspace_id = @ws AND email = @e AND source != 'test' AND status = 'sent' ORDER BY created_at DESC LIMIT @n",
    )
    .all<{ m: string; at: string }>({ e: f.email, n });
  if (last.length < n) return false;
  const opened = f.ctx.scope.prepare(
    "SELECT 1 AS x FROM send_events WHERE workspace_id = @ws AND email = @e AND newsletter_id = @m AND type = 'opened' AND at >= @at LIMIT 1",
  );
  return last.every((s) => !opened.get({ e: f.email, m: s.m, at: s.at }));
}

const TESTS: Record<string, (f: Facts, p: Record<string, any>) => boolean> = {
  addressType: (f, p) => list(p.types).includes(addressType(f.email)),
  companyFound: (f) =>
    f.traits[ENRICH.attrs.identified] === true || String(f.traits[ENRICH.attrs.identified]).toLowerCase() === "true" || !empty(f.traits[ENRICH.attrs.company]),
  companyTrait: (f, p) => compare(f.traits[String(p.trait)], p.op ?? "eq", p.value),
  traitKnown: (f, p) => !empty(f.traits[String(p.trait)]),
  traitUnknown: (f, p) => empty(f.traits[String(p.trait)]),
  traitCompare: (f, p) => compare(f.traits[String(p.trait)], p.op ?? "eq", p.value),
  language: (f, p) =>
    list(p.values).some((v) =>
      String(f.traits[PLACE_TRAITS.language] ?? "")
        .toLowerCase()
        .startsWith(v),
    ),
  country: (f, p) => list(p.values).includes(String(f.traits[PLACE_TRAITS.country] ?? f.traits[ENRICH.attrs.country] ?? "").toLowerCase()),
  activeSubscription: (f) => (ACTIVE_STATUSES as readonly string[]).includes(String(f.traits[CUSTOMER_TRAITS.status] ?? "").toLowerCase()),
  plan: (f, p) => list(p.values).includes(String(f.traits[CUSTOMER_TRAITS.plan] ?? "").toLowerCase()),
  trial: (f) => String(f.traits[CUSTOMER_TRAITS.status] ?? "").toLowerCase() === "trialing",
  customerSince: (f, p) => {
    const d = daysSince(f.traits[CUSTOMER_TRAITS.since], f.now);
    return d !== null && compare(d, p.op ?? "gte", p.days);
  },
  seenWithin: (f, p) => {
    const days = Number(p.days) || 0;
    if (f.sim?.events) return Object.entries(f.sim.events).some(([k, n]) => k.startsWith("posthog.") && n > 0);
    if (!f.ctx) return false;
    const since = new Date(f.now.getTime() - days * TIME.dayMs).toISOString();
    return !!f.ctx.scope
      .prepare("SELECT 1 AS x FROM automation_events WHERE workspace_id = @ws AND email = @e AND source = 'posthog' AND occurred_at >= @since LIMIT 1")
      .get({ e: f.email, since });
  },
  didEvent: (f, p) => eventCount(f, String(p.event), Number(p.days) || null) >= Math.max(1, Number(p.times) || 1),
  neverDid: (f, p) => eventCount(f, String(p.event), Number(p.days) > 0 ? Number(p.days) : null) === 0,
  openedJourney: (f) => journeyEvent(f, "opened"),
  clickedJourney: (f) => journeyEvent(f, "clicked"),
  clickedLink: (f, p) => clickedLink(f, p.url),
  stoppedOpening: (f, p) => stoppedOpening(f, Number(p.emails) || 3),
  daysSinceEntry: (f, p) => compare(Math.floor((f.now.getTime() - f.enteredAt.getTime()) / TIME.dayMs), p.op ?? "gte", p.days),
  daysSinceDate: (f, p) => {
    const d = daysSince(f.traits[String(p.trait)], f.now);
    return d !== null && compare(d, p.op ?? "gte", p.days);
  },
  weekday: (f, p) => (Array.isArray(p.days) ? p.days.map(Number) : []).includes(localParts(f.now, f.tz).dow),
  hourOfDay: (f, p) => {
    const from = Number(p.from);
    const to = Number(p.to);
    if (!Number.isInteger(from) || !Number.isInteger(to) || from === to) return false;
    const h = localParts(f.now, f.tz).hour;
    return from < to ? h >= from && h < to : h >= from || h < to;
  },
  inOtherWorkflow: (f) => {
    if (f.sim) return !!f.sim.otherWorkflow;
    if (!f.ctx) return false;
    return !!f.ctx.scope
      .prepare("SELECT 1 AS x FROM workflow_runs WHERE workspace_id = @ws AND email = @e AND status = 'running' AND workflow_id != @wf LIMIT 1")
      .get({ e: f.email, wf: f.workflowId });
  },
  receivedTemplate: (f, p) => {
    if (f.sim) return !!f.sim.received;
    if (!f.ctx) return false;
    const since = new Date(f.now.getTime() - (Number(p.days) || 0) * TIME.dayMs).toISOString();
    const tpl = p.templateId ? String(p.templateId) : null;
    return !!f.ctx.scope
      .prepare(
        `SELECT 1 AS x FROM api_model_sends WHERE workspace_id = @ws AND email = @e AND source != 'test' AND status IN ('sent', 'uncertain') AND created_at >= @since ${tpl ? "AND model_id = @m" : ""} LIMIT 1`,
      )
      .get({ e: f.email, since, ...(tpl ? { m: tpl } : {}) });
  },
  // Subscribed to marketing emails (contact book), with no exclusion: the same rule as sending a marketing
  // template from a workflow.
  marketingConsent: (f) => {
    const flag = f.traits.marketing_consent ?? f.traits.consent;
    if (flag === false || String(flag).toLowerCase() === "false") return false;
    if (f.sim) return f.sim.consent !== false;
    return f.ctx ? isSubscribed(f.ctx.scope, f.email) && loadExclusions(f.ctx.scope, null).reason(f.email) === null : true;
  },
  randomSplit: (f, p) => {
    const h = crypto.createHash("sha256").update(`${f.runId}:${f.salt}`).digest().readUInt32BE(0) % 100;
    return h < Math.max(0, Math.min(100, Number(p.percent) || 0));
  },
};

export function testCondition(c: Condition, f: Facts): boolean {
  const fn = TESTS[c.id];
  if (!fn || !CONDITIONS[c.id]) return false;
  return fn(f, c.params ?? {});
}

// The only function that decides whether a list of conditions holds (engine, branches, simulation). One block: all
// true (match "all", the default) or at least one (match "any"). Several blocks: match inside each block, the other
// mode between blocks. An empty list is true either way.
export function testMatch(conds: Condition[], match: MatchMode | undefined, f: Facts): boolean {
  const inside = (block: Condition[]) => (match === "any" ? block.some((c) => testCondition(c, f)) : block.every((c) => testCondition(c, f)));
  const blocks = conditionBlocks(conds);
  if (!blocks.length) return true;
  return match === "any" ? blocks.every(inside) : blocks.length > 1 ? blocks.some(inside) : inside(blocks[0]);
}
