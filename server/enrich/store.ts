import { ENRICH, planOf, TIME } from "../../shared/config.js";
import type { Db } from "../db/index.js";
import type { CompanyRecord } from "./match.js";
import { orgPlan } from "../billing/quota.js";
import { isoDate } from "../lib/time.js";

// Shared cache of records (all clients) and consumption counters.

export const TOTAL = "*";

export interface CacheEntry {
  domain: string;
  found: boolean;
  record: CompanyRecord | null;
  fetchedAt: string;
  expiresAt: string;
}

export function readCache(db: Db, domains: string[], now: Date): Map<string, CacheEntry> {
  const out = new Map<string, CacheEntry>();
  const stmt = db.$client.prepare("SELECT domain, found, data, fetched_at AS fetchedAt, expires_at AS expiresAt FROM company_cache WHERE domain = ?");
  const nowIso = now.toISOString();
  for (const d of domains) {
    const r = stmt.get(d) as { domain: string; found: number; data: string | null; fetchedAt: string; expiresAt: string } | undefined;
    if (!r || r.expiresAt <= nowIso) continue;
    out.set(d, {
      domain: d,
      found: !!r.found,
      record: r.found && r.data ? (JSON.parse(r.data) as CompanyRecord) : null,
      fetchedAt: r.fetchedAt,
      expiresAt: r.expiresAt,
    });
  }
  return out;
}

export function writeCache(db: Db, results: Map<string, CompanyRecord | null>, now: Date) {
  const stmt = db.$client.prepare(
    "INSERT INTO company_cache (domain, found, data, fetched_at, expires_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(domain) DO UPDATE SET found = excluded.found, data = excluded.data, fetched_at = excluded.fetched_at, expires_at = excluded.expires_at",
  );
  db.$client.transaction(() => {
    for (const [d, r] of results) {
      const ttl = (r ? ENRICH.foundTtlDays : ENRICH.notFoundTtlDays) * TIME.dayMs;
      stmt.run(d, r ? 1 : 0, r ? JSON.stringify(r) : null, now.toISOString(), new Date(now.getTime() + ttl).toISOString());
    }
  })();
}

// ---------- Counters ----------
const dayKey = (now: Date) => `d:${isoDate(now)}`;
export const monthKey = (now: Date) => `m:${now.toISOString().slice(0, 7)}`;

export function addUsage(db: Db, orgId: string, u: { requests: number; rows: number }, now: Date) {
  const stmt = db.$client.prepare(
    "INSERT INTO enrich_usage (org_id, period, requests, rows_used) VALUES (?, ?, ?, ?) ON CONFLICT(org_id, period) DO UPDATE SET requests = requests + excluded.requests, rows_used = rows_used + excluded.rows_used",
  );
  db.$client.transaction(() => {
    for (const who of [orgId, TOTAL]) for (const p of [dayKey(now), monthKey(now)]) stmt.run(who, p, u.requests, u.rows);
  })();
}

export function usageOf(db: Db, orgId: string, period: string): { requests: number; rows: number } {
  const r = db.$client.prepare("SELECT requests, rows_used AS rows FROM enrich_usage WHERE org_id = ? AND period = ?").get(orgId, period) as
    { requests: number; rows: number } | undefined;
  return r ?? { requests: 0, rows: 0 };
}

export interface Limits {
  monthlyRows: number;
  dailyRequests: number;
}

// Monthly row cap of an organization, according to its plan (PLANS, provisional values).
export function orgMonthlyRows(planId: string | null | undefined): number {
  return planOf(planId).enrichRowsPerMonth ?? 0;
}

// Start of the next period (midnight UTC the next day, first of the next month).
const nextDay = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
const nextMonth = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));

// What the platform and the organization have left. null: we can call; otherwise the cause and the resume time.
export function capReached(
  db: Db,
  orgId: string,
  planId: string | null,
  limits: Limits,
  now: Date,
): { reason: "platform" | "org" | "service"; until: Date } | null {
  const blocked = blockedUntil(db, now);
  if (blocked) return { reason: "service", until: blocked };
  if (usageOf(db, TOTAL, dayKey(now)).requests >= limits.dailyRequests) return { reason: "platform", until: nextDay(now) };
  if (usageOf(db, TOTAL, monthKey(now)).rows >= limits.monthlyRows) return { reason: "platform", until: nextMonth(now) };
  if (usageOf(db, orgId, monthKey(now)).rows >= orgMonthlyRows(planId)) return { reason: "org", until: nextMonth(now) };
  return null;
}

// Rows still allowed this month (cap of the platform and of the organization): a pass never asks for
// more.
export function rowsLeft(db: Db, orgId: string, planId: string | null, limits: Limits, now: Date): number {
  const month = monthKey(now);
  return Math.max(0, Math.min(limits.monthlyRows - usageOf(db, TOTAL, month).rows, orgMonthlyRows(planId) - usageOf(db, orgId, month).rows));
}

// Consumption for the admin route: total and per organization, current day and month.
export function usageReport(db: Db, limits: Limits, now: Date) {
  const day = dayKey(now);
  const month = monthKey(now);
  const total = { day: usageOf(db, TOTAL, day), month: usageOf(db, TOTAL, month) };
  const orgs = db.$client
    .prepare(
      `SELECT u.org_id AS orgId, o.name AS name, u.requests, u.rows_used AS rows
       FROM enrich_usage u LEFT JOIN "organization" o ON o.id = u.org_id
       WHERE u.period = ? AND u.org_id <> ? ORDER BY u.rows_used DESC LIMIT 200`,
    )
    .all(month, TOTAL) as { orgId: string; name: string | null; requests: number; rows: number }[];
  const cache = db.$client.prepare("SELECT COUNT(*) AS n, SUM(found) AS found FROM company_cache").get() as { n: number; found: number | null };
  const jobs = db.$client.prepare("SELECT status, COUNT(*) AS n FROM enrich_jobs GROUP BY status").all() as { status: string; n: number }[];
  return {
    day: day.slice(2),
    month: month.slice(2),
    limits,
    total: {
      ...total,
      rowsLeft: Math.max(0, limits.monthlyRows - total.month.rows),
      requestsLeftToday: Math.max(0, limits.dailyRequests - total.day.requests),
      pace: pace(total.month.rows, limits.monthlyRows, now),
    },
    orgs: orgs.map((o) => {
      const planId = orgPlan(db, o.orgId, now).id;
      return { ...o, planId, limit: orgMonthlyRows(planId), day: usageOf(db, o.orgId, day) };
    }),
    cache: { domains: cache.n, found: cache.found ?? 0 },
    service: {
      blockedUntil: blockedUntil(db, now)?.toISOString() ?? null,
      blockedReason: stateValue(db, "blockedReason"),
      monthlyLimit: Number(stateValue(db, "serviceMonthlyLimit")) || null,
    },
    jobs: Object.fromEntries(jobs.map((j) => [j.status, j.n])),
  };
}

// Pace of the month: rows per elapsed day, projection to the end of the month.
export function pace(rows: number, limit: number, now: Date) {
  const day = now.getUTCDate() - 1 + now.getUTCHours() / 24;
  const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  const perDay = day > 0 ? rows / Math.max(day, 1 / 24) : rows;
  const projected = Math.round(perDay * daysInMonth);
  return { perDay: Math.round(perDay), projected, projectedShare: limit ? projected / limit : 0 };
}

// Thresholds crossed and not yet reported: each threshold only once per period.
export function newAlerts(db: Db, limits: Limits, now: Date): { kind: "rows" | "requests"; threshold: number; period: string; used: number; limit: number }[] {
  const out: { kind: "rows" | "requests"; threshold: number; period: string; used: number; limit: number }[] = [];
  const checks = [
    { kind: "rows" as const, period: monthKey(now), used: usageOf(db, TOTAL, monthKey(now)).rows, limit: limits.monthlyRows },
    { kind: "requests" as const, period: dayKey(now), used: usageOf(db, TOTAL, dayKey(now)).requests, limit: limits.dailyRequests },
  ];
  const mark = db.$client.prepare("INSERT OR IGNORE INTO enrich_alerts (kind, period, threshold, sent_at) VALUES (?, ?, ?, ?)");
  for (const c of checks) {
    // Only the highest threshold crossed (a jump from 60 % to 95 % gives a single alert, the 90 % one).
    const crossed = ENRICH.alertThresholds.filter((t) => c.limit > 0 && c.used >= t * c.limit);
    if (!crossed.length) continue;
    const top = crossed[crossed.length - 1];
    // Recorded before sending: never two alerts for the same threshold, even after a restart.
    let fresh = false;
    for (const t of crossed) if (mark.run(c.kind, c.period, String(t), now.toISOString()).changes && t === top) fresh = true;
    if (fresh) out.push({ kind: c.kind, threshold: top, period: c.period.slice(2), used: c.used, limit: c.limit });
  }
  return out;
}

// Refusal from the service (402, 403): one alert per cause and per day.
export function refusalAlertDue(db: Db, kind: string, now: Date): boolean {
  return (
    db.$client
      .prepare("INSERT OR IGNORE INTO enrich_alerts (kind, period, threshold, sent_at) VALUES (?, ?, ?, ?)")
      .run(`refusal-${kind}`, dayKey(now), "1", now.toISOString()).changes > 0
  );
}

// ---------- Service status for the whole platform ----------
// A refusal that announces its resume date (402 quota exhausted, 429 daily cap) blocks ALL jobs
// until then: no other job repeats the call for nothing.
function stateValue(db: Db, key: string): string | null {
  return (db.$client.prepare("SELECT value FROM enrich_state WHERE key = ?").get(key) as { value: string } | undefined)?.value ?? null;
}
export function setStateValue(db: Db, key: string, value: string, now: Date) {
  db.$client
    .prepare(
      "INSERT INTO enrich_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    )
    .run(key, value, now.toISOString());
}
export function blockService(db: Db, until: Date, reason: string, now: Date) {
  setStateValue(db, "blockedUntil", until.toISOString(), now);
  setStateValue(db, "blockedReason", reason, now);
}
function blockedUntil(db: Db, now: Date): Date | null {
  const v = stateValue(db, "blockedUntil");
  return v && v > now.toISOString() ? new Date(v) : null;
}
