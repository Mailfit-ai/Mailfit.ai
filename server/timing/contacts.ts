import { ACTIVITY_ATTRIBUTES, INTEGRATIONS, type TzSource } from "../../shared/config.js";
import { T } from "../db/scope.js";
import type { Ctx } from "../context.js";
import { loadAudience } from "../audience/service.js";
import { workspaceTimezoneOf } from "./workspace.js";
import { bestSlot, bestSlotFromLocalHours, parseHistogram, resolveTimezone } from "./zones.js";
import { activeHoursOf } from "../connectors/sources/posthog.js";

// Time zone and slot of each person, stored and recomputed at sync (one pass over the audience
// already in memory, from bounded aggregates): never at each send.

export interface ContactTiming {
  email: string;
  timezone: string;
  tzSource: TzSource;
  bestHour: number | null;
  bestDays: number[] | null;
  events: number;
}

// In batches (INTEGRATIONS.writeChunkRows), each in a short transaction: each row is replaced
// entirely (old or new value, always a valid time), then the people who left the audience
// are removed. The steps yield between two batches (refreshTimingInSteps, after a sync).
function* timingSteps(ctx: Ctx): Generator<void> {
  const wsTz = workspaceTimezoneOf(ctx);
  const now = ctx.deps.now();
  const at = now.toISOString();
  const profiles = loadAudience(ctx).profiles;
  const old = new Set(
    ctx.scope
      .prepare("SELECT email FROM contact_timing WHERE workspace_id = @ws")
      .all<{ email: string }>()
      .map((r) => r.email),
  );
  const insert = ctx.scope.prepare(
    "INSERT OR REPLACE INTO contact_timing (workspace_id, email, timezone, tz_source, best_hour, best_days, events, computed_at) VALUES (@ws, @email, @tz, @source, @hour, @days, @events, @at)",
  );
  const step = INTEGRATIONS.writeChunkRows;
  for (let i = 0; i < profiles.length; i += step) {
    if (i > 0) yield;
    ctx.scope.transaction(() => {
      for (const p of profiles.slice(i, i + step)) {
        old.delete(p.email);
        const { tz, source } = resolveTimezone(p.attrs, wsTz);
        // Histogram (example data, imported field); otherwise the real activity hours read through PostHog.
        const buckets = parseHistogram(p.attrs[ACTIVITY_ATTRIBUTES.histogram]);
        const rawShare = p.attrs[ACTIVITY_ATTRIBUTES.weekendShare];
        const share = typeof rawShare === "number" ? rawShare : null;
        const hours = buckets.length ? null : activeHoursOf(p.attrs[ACTIVITY_ATTRIBUTES.activeHours]);
        const slot = hours ? bestSlotFromLocalHours(hours, share) : bestSlot(buckets, tz, now);
        const events = hours ? hours.reduce((a, b) => a + b, 0) : buckets.reduce((a, b) => a + b.n, 0);
        insert.run({ email: p.email, tz, source, hour: slot?.hour ?? null, days: slot?.days ? JSON.stringify(slot.days) : null, events, at });
      }
    });
  }
  const del = ctx.scope.prepare("DELETE FROM contact_timing WHERE workspace_id = @ws AND email = @email");
  const gone = [...old];
  for (let i = 0; i < gone.length; i += step) {
    if (i > 0 || profiles.length > step) yield;
    ctx.scope.transaction(() => {
      for (const email of gone.slice(i, i + step)) del.run({ email });
    });
  }
}

export function refreshTiming(ctx: Ctx) {
  for (const _ of timingSteps(ctx));
}

export async function refreshTimingInSteps(ctx: Ctx, between: () => Promise<void>) {
  for (const _ of timingSteps(ctx)) await between();
}

// Recompute if nothing is stored, if a sync is more recent, or if the workspace's time zone changed.
export function ensureTiming(ctx: Ctx) {
  const last = ctx.scope
    .prepare("SELECT MAX(computed_at) AS at, COUNT(*) AS n FROM contact_timing WHERE workspace_id = @ws")
    .get<{ at: string | null; n: number }>();
  const sync = ctx.scope.prepare("SELECT MAX(last_sync_at) AS at FROM connections WHERE workspace_id = @ws AND status = 'ok'").get<{ at: string | null }>();
  const wsTz = workspaceTimezoneOf(ctx);
  const staleTz = ctx.scope
    .prepare("SELECT COUNT(*) AS n FROM contact_timing WHERE workspace_id = @ws AND tz_source = 'workspace' AND timezone != @tz")
    .get<{ n: number }>({ tz: wsTz });
  if (!last?.n || (sync?.at && (!last.at || sync.at > last.at)) || (staleTz?.n ?? 0) > 0) refreshTiming(ctx);
}

export function timingByEmail(ctx: Ctx): Map<string, ContactTiming> {
  ensureTiming(ctx);
  const rows = ctx.scope.all(T.contactTiming);
  return new Map(
    rows.map((r) => [
      r.email,
      {
        email: r.email,
        timezone: r.timezone,
        tzSource: r.tzSource as TzSource,
        bestHour: r.bestHour,
        bestDays: r.bestDays ? (JSON.parse(r.bestDays) as number[]) : null,
        events: r.events,
      },
    ]),
  );
}

export function timingOf(ctx: Ctx, email: string): ContactTiming | null {
  ensureTiming(ctx);
  const r = ctx.scope.prepare("SELECT * FROM contact_timing WHERE workspace_id = @ws AND email = @email").get<any>({ email: email.toLowerCase() });
  return r
    ? {
        email: r.email,
        timezone: r.timezone,
        tzSource: r.tz_source,
        bestHour: r.best_hour,
        bestDays: r.best_days ? JSON.parse(r.best_days) : null,
        events: r.events,
      }
    : null;
}
