import { ENRICH, ROUTES, TIME } from "../../shared/config.js";
import { ENRICH_TEXT } from "../../shared/messages.js";
import { systemContext } from "../accounts/service.js";
import { orgPlan } from "../billing/quota.js";
import type { Services } from "../context.js";
import { EnrichRefusal } from "./provider.js";
import { applyResults, createJob, enrichRuntime, lookupFor, type JobRow } from "./service.js";
import {
  addUsage,
  blockService,
  capReached,
  monthKey,
  newAlerts,
  pace,
  readCache,
  refusalAlertDue,
  setStateValue,
  TOTAL,
  usageOf,
  writeCache,
} from "./store.js";
import { syncStateOf } from "../connections/sync-queue.js";
import { drainQuick } from "./quick.js";

// Runner for enrichment jobs: small and isolated (the queue for heavy syncs may later plug it in:
// runEnrichQueue handles what is ready and yields). Rules:
// - ONE job at a time for the whole platform, in order of arrival; the others wait their turn;
// - in batches (ENRICH.lotDomains), yielding between two batches; can be cancelled between two batches;
// - shared cache first: only missing or stale domains go to the service;
// - progress is in the database: after a restart, a job "in progress" resumes where it was;
// - cap reached (platform or organization) or refusal from the service (402, 403, 429, outage): the job goes
//   on hold and resumes on its own later; the client reads "on hold", never a technical error.

type S = Services;
let current: Promise<number> | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jobOf = (s: S, id: string) => s.db.$client.prepare("SELECT * FROM enrich_jobs WHERE id = ?").get(id) as JobRow | undefined;
const set = (s: S, id: string, fields: Record<string, unknown>) => {
  const keys = Object.keys(fields);
  s.db.$client.prepare(`UPDATE enrich_jobs SET ${keys.map((k) => `${k} = @${k}`).join(", ")} WHERE id = @id`).run({ ...fields, id });
};

// On startup: a job interrupted mid-batch resumes (domains already done are recorded).
export function resumeInterrupted(s: Pick<S, "db">): number {
  return s.db.$client.prepare("UPDATE enrich_jobs SET status = 'queued' WHERE status = 'running'").run().changes;
}

function nextJob(s: S, now: Date): JobRow | undefined {
  return s.db.$client
    .prepare(
      "SELECT * FROM enrich_jobs WHERE status = 'queued' OR (status = 'waiting' AND (wait_until IS NULL OR wait_until <= ?)) ORDER BY created_at, rowid LIMIT 1",
    )
    .get(now.toISOString()) as JobRow | undefined;
}

// Alert thresholds crossed (70 %, 90 % of the cap): an email to the ADMIN_EMAILS addresses.
async function sendAlerts(s: S, now: Date) {
  const rt = enrichRuntime(s);
  const alerts = newAlerts(s.db, rt.limits, now);
  if (!alerts.length || !s.mail || !s.runtime.adminEmails.length) return;
  const month = usageOf(s.db, TOTAL, monthKey(now));
  const p = pace(month.rows, rt.limits.monthlyRows, now);
  for (const a of alerts)
    for (const to of s.runtime.adminEmails)
      await s.mail.send("enrichAlert", {
        to,
        lang: null,
        link: s.mail.link(ROUTES.app),
        vars: {
          share: Math.round(a.threshold * 100),
          what: ENRICH_TEXT.what[a.kind] ?? a.kind,
          period: a.period,
          used: a.used,
          limit: a.limit,
          left: Math.max(0, a.limit - a.used),
          perDay: p.perDay,
          projected: p.projected,
        },
      });
}

async function refusalAlert(s: S, e: EnrichRefusal, now: Date) {
  if ((e.kind !== "quota" && e.kind !== "plan") || !s.mail || !s.runtime.adminEmails.length) return;
  if (!refusalAlertDue(s.db, e.kind, now)) return;
  for (const to of s.runtime.adminEmails)
    await s.mail.send("enrichRefused", {
      to,
      lang: null,
      link: s.mail.link(ROUTES.app),
      vars: { status: e.status, cause: ENRICH_TEXT.causes[e.kind] ?? e.kind, until: e.resumeAt ?? ENRICH_TEXT.unknownDate },
    });
}

const later = (now: Date, minutes: number) => new Date(now.getTime() + minutes * TIME.minuteMs);

// One job, batch after batch, until the end, a hold or a cancellation.
async function processJob(s: S, row: JobRow): Promise<void> {
  const ctx = systemContext(s, row.workspace_id, "system");
  if (!ctx) {
    set(s, row.id, { status: "cancelled", finished_at: new Date().toISOString() });
    return;
  }
  const lookup = lookupFor(ctx);
  const now0 = s.deps.now();
  if (!lookup) {
    set(s, row.id, { status: "waiting", wait_reason: "unavailable", wait_until: later(now0, ENRICH.waitMinutes.unavailable).toISOString() });
    return;
  }
  set(s, row.id, { status: "running", wait_reason: null, wait_until: null, started_at: row.started_at ?? new Date().toISOString() });
  // The demo counts nothing (simulated provider, no row consumed).
  const metered = !ctx.demo;
  const verifyBudget = { left: ENRICH.verifyCallsPerJob };
  for (;;) {
    // Quick path: a new signup does not wait for a large file to finish.
    await drainQuick(s);
    const cur = jobOf(s, row.id);
    if (!cur || cur.status !== "running") return;
    const todo = (
      s.db.$client.prepare("SELECT domain FROM enrich_job_domains WHERE job_id = ? AND done = 0 ORDER BY rowid LIMIT ?").all(row.id, ENRICH.lotDomains) as {
        domain: string;
      }[]
    ).map((r) => r.domain);
    const now = s.deps.now();
    if (todo.length === 0) {
      const result = applyResults(ctx, now);
      set(s, row.id, { status: "done", finished_at: new Date().toISOString(), result: JSON.stringify(result) });
      return;
    }
    const cached = readCache(s.db, todo, now);
    const missing = todo.filter((d) => !cached.has(d));
    let found = todo.filter((d) => cached.get(d)?.found).length;
    if (missing.length) {
      if (metered) {
        const cap = capReached(s.db, ctx.orgId, orgPlan(s.db, ctx.orgId, now).id, enrichRuntime(s).limits, now);
        if (cap) {
          // What is already read is used right away; the rest resumes on its own at the stated date.
          applyResults(ctx, now);
          set(s, row.id, { status: "waiting", wait_reason: `cap-${cap.reason}`, wait_until: cap.until.toISOString() });
          await sendAlerts(s, now);
          return;
        }
      }
      for (let i = 0; i < missing.length; i += ENRICH.domainsPerCall) {
        const part = missing.slice(i, i + ENRICH.domainsPerCall);
        const results = await lookup.lookupCompanies(part, (u) => metered && addUsage(s.db, ctx.orgId, u, s.deps.now()), { verifyBudget });
        writeCache(s.db, results, now);
        found += [...results.values()].filter(Boolean).length;
      }
      if (metered) await sendAlerts(s, now);
    }
    s.db.$client.transaction(() => {
      const mark = s.db.$client.prepare("UPDATE enrich_job_domains SET done = 1 WHERE job_id = ? AND domain = ?");
      for (const d of todo) mark.run(row.id, d);
      s.db.$client
        .prepare("UPDATE enrich_jobs SET done_domains = done_domains + ?, found_domains = found_domains + ? WHERE id = ?")
        .run(todo.length, found, row.id);
    })();
    // Yields between two batches (interface requests, sends).
    await pause(ENRICH.lotPauseMs);
  }
}

async function runJob(s: S, row: JobRow) {
  try {
    await processJob(s, row);
  } catch (e) {
    const now = s.deps.now();
    if (e instanceof EnrichRefusal) {
      const until = e.resumeAt ? new Date(e.resumeAt) : later(now, e.retryAfterSeconds ? Math.ceil(e.retryAfterSeconds / 60) : ENRICH.waitMinutes[e.kind]);
      // Quota exhausted or daily cap announced: the whole platform waits (no useless call).
      if (e.kind === "quota" || (e.kind === "rate" && e.resumeAt)) blockService(s.db, until, e.kind, now);
      if (e.monthlyLimit) setStateValue(s.db, "serviceMonthlyLimit", String(e.monthlyLimit), now);
      set(s, row.id, { status: "waiting", wait_reason: e.kind, wait_until: until.toISOString() });
      await refusalAlert(s, e, now).catch(() => {});
      return;
    }
    // Message only (no error message from this module contains the key).
    console.error("Enrichissement :", (e as Error).message);
    const errors = (jobOf(s, row.id)?.errors ?? 0) + 1;
    if (errors >= ENRICH.maxErrors) set(s, row.id, { status: "failed", errors, finished_at: new Date().toISOString() });
    else set(s, row.id, { status: "waiting", errors, wait_reason: "error", wait_until: later(now, ENRICH.waitMinutes.error).toISOString() });
  }
}

// After each import: for the workspaces that asked for it, a job on the new contacts only.
export function scheduleAutoJobs(s: S): number {
  const rows = s.db.$client
    .prepare(
      `SELECT e.workspace_id AS ws, e.checked_at AS checkedAt,
         (SELECT MAX(last_sync_at) FROM connections c WHERE c.workspace_id = e.workspace_id AND c.status = 'ok') AS syncAt,
         (SELECT MAX(updated_at) FROM api_contacts a WHERE a.workspace_id = e.workspace_id) AS apiAt
       FROM enrich_settings e WHERE e.auto = 1`,
    )
    .all() as { ws: string; checkedAt: string | null; syncAt: string | null; apiAt: string | null }[];
  let n = 0;
  for (const r of rows) {
    const latest = [r.syncAt, r.apiAt].filter(Boolean).sort().pop();
    if (!latest || (r.checkedAt && latest <= r.checkedAt)) continue;
    // An import in progress or pending in the workspace: enrichment starts after the write ends, never
    // during it (it will be picked up on the next pass).
    const ids = s.db.$client.prepare("SELECT id FROM connections WHERE workspace_id = ?").all(r.ws) as { id: string }[];
    if (ids.some((c) => syncStateOf(c.id))) continue;
    const ctx = systemContext(s, r.ws, "system");
    if (!ctx || !lookupFor(ctx)) continue;
    s.db.$client.prepare("UPDATE enrich_settings SET checked_at = ? WHERE workspace_id = ?").run(new Date().toISOString(), r.ws);
    if (createJob(ctx, "auto", { onlyNew: true })) n++;
  }
  return n;
}

// Processes the queue until nothing ready is left. Only one pass at a time: a call during a pass
// returns the current pass.
export function runEnrichQueue(s: S): Promise<number> {
  if (current) return current;
  const pass = (async () => {
    let n = 0;
    try {
      await drainQuick(s);
      scheduleAutoJobs(s);
      for (let next = nextJob(s, s.deps.now()); next; next = nextJob(s, s.deps.now())) {
        await runJob(s, next);
        n++;
      }
      // Arrived during the last job.
      await drainQuick(s);
    } catch (e) {
      console.error("Enrichissement :", (e as Error).message);
    }
    return n;
  })();
  // Released afterwards: a pass that ends without waiting must not stay "in progress".
  current = pass.finally(() => {
    if (current === guarded) current = null;
  });
  const guarded = current;
  return current;
}

// The current pass (tests: wait for the end of a job started by a route).
export const enrichIdle = () => current ?? Promise.resolve(0);

// After a start: the queue runs again right away (without waiting for the scheduler's next pass).
export function kickEnrich(s: S) {
  void runEnrichQueue(s);
}

export function startEnrichRunner(s: S) {
  if (timer) return;
  resumeInterrupted(s);
  kickEnrich(s);
  timer = setInterval(() => kickEnrich(s), ENRICH.pollMs);
  timer.unref?.();
}
