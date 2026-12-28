import { ENRICH, TIME } from "../../shared/config.js";
import { systemContext } from "../accounts/service.js";
import { orgPlan } from "../billing/quota.js";
import type { Ctx, Services } from "../context.js";
import { invalidateAudience } from "../audience/service.js";
import { invalidateGraph } from "../graph/service.js";
import { addressType, bareDomain, hasCompany } from "./domains.js";
import { companyAttrs, notFoundAttrs } from "./normalize.js";
import { EnrichRefusal } from "./provider.js";
import { autoEnabled, enrichRuntime, lookupFor } from "./service.js";
import { addUsage, blockService, capReached, readCache, rowsLeft, writeCache, type CacheEntry } from "./store.js";
import { clockIso } from "../lib/time.js";

// Quick path of enrichment: ONE contact (new signup, event, a contact's record). Shared cache
// first: the answer is immediate if it knows the domain; otherwise a queued row (enrich_quick) that
// the runner handles BEFORE file jobs, and between two batches of a running job. Same caps, same
// pace (the provider spaces its own calls), same refusals. Only the domain is sent, never the address; a
// personal, disposable or unreadable address is never sent.

export type QuickStatus = "done" | "queued" | "waiting" | "personal" | "unavailable";

function applyOne(ctx: Pick<Ctx, "scope" | "workspace">, email: string, entry: CacheEntry, now: Date) {
  const attrs = entry.record ? companyAttrs(entry.record, now) : notFoundAttrs();
  ctx.scope
    .prepare(
      "INSERT INTO enrich_contacts (workspace_id, email, attrs, updated_at) VALUES (@ws, @email, @attrs, @at) ON CONFLICT(workspace_id, email) DO UPDATE SET attrs = excluded.attrs, updated_at = excluded.updated_at",
    )
    .run({ email, attrs: JSON.stringify(attrs), at: now.toISOString() });
}

function invalidate(ctx: Pick<Ctx, "workspace">) {
  invalidateAudience(ctx.workspace.id);
  invalidateGraph(ctx.workspace.id);
}

// Enriches a contact right away if the cache allows it, otherwise queues it. Does not start the runner (kick).
export function enrichContactNow(ctx: Ctx, emailRaw: string): QuickStatus {
  const email = String(emailRaw ?? "")
    .trim()
    .toLowerCase();
  if (!hasCompany(addressType(email))) return "personal";
  if (!lookupFor(ctx)) return "unavailable";
  const domain = bareDomain(email)!;
  const now = ctx.deps.now();
  const hit = readCache(ctx.db, [domain], now).get(domain);
  if (hit) {
    applyOne(ctx, email, hit, now);
    // Row kept ("done"): a file enrichment keeps the records from the quick path (applyResults), even
    // those of a person outside the audience (came in through an event, not subscribed).
    ctx.scope
      .prepare(
        `INSERT INTO enrich_quick (workspace_id, org_id, email, domain, status, created_at, done_at) VALUES (@ws, @org, @email, @domain, 'done', @now, @now)
         ON CONFLICT(workspace_id, email) DO UPDATE SET status = 'done', reason = NULL, wait_until = NULL, done_at = excluded.done_at`,
      )
      .run({ org: ctx.orgId, email, domain, now: now.toISOString() });
    invalidate(ctx);
    return "done";
  }
  ctx.scope
    .prepare(
      `INSERT INTO enrich_quick (workspace_id, org_id, email, domain, status, created_at) VALUES (@ws, @org, @email, @domain, 'queued', @now)
       ON CONFLICT(workspace_id, email) DO UPDATE SET status = CASE WHEN enrich_quick.status = 'done' THEN 'queued' ELSE enrich_quick.status END, done_at = NULL`,
    )
    .run({ org: ctx.orgId, email, domain, now: clockIso(ctx) });
  return "queued";
}

// New contacts (API route, event): enriched by the quick path if the workspace asked for it. A large batch
// at once is left to the background job (scheduleAutoJobs), which reads the new contacts after the write.
export function autoEnrichNew(ctx: Ctx, emails: string[]): number {
  if (!emails.length || emails.length > ENRICH.quick.batchMax || !autoEnabled(ctx) || !lookupFor(ctx)) return 0;
  let n = 0;
  for (const e of emails) if (enrichContactNow(ctx, e) !== "personal") n++;
  return n;
}

// Enrichment in progress for a person (the workflow engine waits for it to finish before a first send).
export function enrichPending(ctx: Pick<Ctx, "scope">, email: string): boolean {
  return !!ctx.scope
    .prepare("SELECT 1 AS x FROM enrich_quick WHERE workspace_id = @ws AND email = @email AND status IN ('queued', 'waiting')")
    .get({ email: email.toLowerCase() });
}

export function quickState(ctx: Pick<Ctx, "scope">, email: string): { status: string; reason: string | null; waitUntil: string | null } | null {
  return (
    ctx.scope
      .prepare("SELECT status, reason, wait_until AS waitUntil FROM enrich_quick WHERE workspace_id = @ws AND email = @email")
      .get<{ status: string; reason: string | null; waitUntil: string | null }>({ email: email.toLowerCase() }) ?? null
  );
}

interface QuickRow {
  workspace_id: string;
  org_id: string;
  email: string;
  domain: string;
  status: string;
}

// Processes the quick queue: returns the number of contacts served. Called by the runner before each job and between
// two batches.
export async function drainQuick(s: Services): Promise<number> {
  const now = s.deps.now();
  const rows = s.db.$client
    .prepare(
      "SELECT workspace_id, org_id, email, domain, status FROM enrich_quick WHERE status = 'queued' OR (status = 'waiting' AND (wait_until IS NULL OR wait_until <= ?)) ORDER BY created_at LIMIT ?",
    )
    .all(now.toISOString(), ENRICH.quick.perPass) as QuickRow[];
  if (!rows.length) return 0;
  const byWs = new Map<string, QuickRow[]>();
  for (const r of rows) byWs.set(r.workspace_id, [...(byWs.get(r.workspace_id) ?? []), r]);
  const wait = (r: QuickRow, reason: string, until: Date) =>
    s.db.$client
      .prepare("UPDATE enrich_quick SET status = 'waiting', reason = ?, wait_until = ? WHERE workspace_id = ? AND email = ?")
      .run(reason, until.toISOString(), r.workspace_id, r.email);
  let served = 0;
  for (const [ws, list] of byWs) {
    const ctx = systemContext(s, ws, "system");
    if (!ctx) {
      s.db.$client.prepare("DELETE FROM enrich_quick WHERE workspace_id = ?").run(ws);
      continue;
    }
    const lookup = lookupFor(ctx);
    if (!lookup) {
      for (const r of list) wait(r, "unavailable", new Date(now.getTime() + ENRICH.waitMinutes.unavailable * TIME.minuteMs));
      continue;
    }
    const metered = !ctx.demo;
    const domains = [...new Set(list.map((r) => r.domain))];
    const cached = readCache(s.db, domains, now);
    const missing = domains.filter((d) => !cached.has(d));
    const planId = metered ? orgPlan(s.db, ctx.orgId, now).id : null;
    const limits = enrichRuntime(s).limits;
    const cap = missing.length && metered ? capReached(s.db, ctx.orgId, planId, limits, now) : null;
    if (cap) for (const r of list) if (!cached.has(r.domain)) wait(r, `cap-${cap.reason}`, cap.until);
    if (missing.length && !cap) {
      try {
        // Caps re-read before each call, and never more domains requested than rows left: the quick
        // queue never goes over the cap. The rest waits (reason: cap reached).
        for (let i = 0; i < missing.length;) {
          const again = metered ? capReached(s.db, ctx.orgId, planId, limits, s.deps.now()) : null;
          const left = metered ? rowsLeft(s.db, ctx.orgId, planId, limits, s.deps.now()) : Infinity;
          if (again || left <= 0) {
            const stop = again ?? { reason: "org", until: new Date(now.getTime() + ENRICH.waitMinutes.error * TIME.minuteMs) };
            const rest = new Set(missing.slice(i));
            for (const r of list) if (rest.has(r.domain)) wait(r, `cap-${stop.reason}`, stop.until);
            break;
          }
          const part = missing.slice(i, i + Math.min(ENRICH.domainsPerCall, left));
          i += part.length;
          const results = await lookup.lookupCompanies(part, (u) => metered && addUsage(s.db, ctx.orgId, u, s.deps.now()), {
            verifyBudget: { left: part.length },
          });
          writeCache(s.db, results, now);
        }
      } catch (e) {
        const reason = e instanceof EnrichRefusal ? e.kind : "error";
        const until =
          e instanceof EnrichRefusal && e.resumeAt
            ? new Date(e.resumeAt)
            : new Date(now.getTime() + (ENRICH.waitMinutes[reason] ?? ENRICH.waitMinutes.error) * TIME.minuteMs);
        if (e instanceof EnrichRefusal && (e.kind === "quota" || (e.kind === "rate" && e.resumeAt))) blockService(s.db, until, e.kind, now);
        if (!(e instanceof EnrichRefusal)) console.error("Enrichissement (contact) :", (e as Error).message);
        for (const r of list) if (!cached.has(r.domain)) wait(r, reason, until);
      }
    }
    const fresh = readCache(s.db, domains, now);
    const done = s.db.$client.prepare(
      "UPDATE enrich_quick SET status = 'done', reason = NULL, wait_until = NULL, done_at = ? WHERE workspace_id = ? AND email = ?",
    );
    for (const r of list) {
      const entry = fresh.get(r.domain);
      if (!entry) continue;
      applyOne(ctx, r.email, entry, now);
      done.run(now.toISOString(), ws, r.email);
      served++;
    }
    invalidate(ctx);
  }
  return served;
}
