import { SEND, TIMING, type TimingMode, type TzSource, TIME } from "../../shared/config.js";
import { localParts, nextLocalTime, zonedTime } from "./zones.js";

// Departure time of each recipient, according to the chosen mode:
// - same: everyone at the same instant;
// - local: at hh:mm at each recipient's location, on the chosen day (a departure already past slides to the next day);
// - best: at each person's usage slot within the window; without enough activity, their group's slot,
//   then hh:mm at their location.

export interface TimingPerson {
  email: string;
  cohortId: string;
  tz: string;
  tzSource: TzSource;
  bestHour: number | null;
  bestDays: number[] | null;
}

export interface TimingSettings {
  mode: TimingMode;
  localTime: string;
  localDay: string | null;
  bestStart: string | null;
  bestWindowDays: number;
}

type DueKind = "same" | "local" | "usage" | "group" | "fallback";

export interface Due {
  dueAt: Date;
  kind: DueKind;
  tz: string;
  tzSource: TzSource;
  // Local departure time at the person's location (hh:mm) and day of the week (1 = Monday).
  local: string;
  dow: number;
}

const pad = (n: number) => String(n).padStart(2, "0");

function hhmm(s: string): [number, number] {
  const [h, m] = s.split(":").map(Number);
  return [h || 0, m || 0];
}

// Slot of a group: the most frequent hour among its members who have one (if there are enough of them).
function groupSlots(people: TimingPerson[]): Map<string, { hour: number; days: number[] | null }> {
  const by = new Map<string, TimingPerson[]>();
  for (const p of people) if (p.bestHour !== null) by.set(p.cohortId, [...(by.get(p.cohortId) ?? []), p]);
  const out = new Map<string, { hour: number; days: number[] | null }>();
  for (const [cohort, list] of by) {
    if (list.length < TIMING.minGroupMembers) continue;
    const counts = new Array(24).fill(0);
    for (const p of list) counts[p.bestHour!]++;
    const hour = counts.indexOf(Math.max(...counts));
    const weekend = list.filter((p) => p.bestDays?.[0] === 6).length;
    out.set(cohort, { hour, days: weekend / list.length >= TIMING.weekendShare ? [6, 7] : null });
  }
  return out;
}

export function planTimes(people: TimingPerson[], s: TimingSettings, now: Date, workspaceTz: string, sameAt?: Date): Map<string, Due> {
  const out = new Map<string, Due>();
  const lead = new Date(now.getTime() + SEND.scheduleMinLeadMinutes * TIME.minuteMs);
  const describe = (p: TimingPerson, at: Date, kind: DueKind): Due => {
    const l = localParts(at, p.tz);
    return { dueAt: at, kind, tz: p.tz, tzSource: p.tzSource, local: `${pad(l.hour)}:${pad(l.minute)}`, dow: l.dow };
  };
  const [lh, lm] = hhmm(s.localTime);
  if (s.mode === "same") {
    const at = sameAt ?? now;
    for (const p of people) out.set(p.email, describe(p, at, "same"));
    return out;
  }
  if (s.mode === "local") {
    const day =
      s.localDay ??
      (() => {
        const w = localParts(now, workspaceTz);
        return `${w.year}-${pad(w.month)}-${pad(w.day)}`;
      })();
    const [y, mo, d] = day.split("-").map(Number);
    for (const p of people) {
      let at = zonedTime(y, mo, d, lh, lm, p.tz);
      // Already past at their location: the next day at the same time.
      if (at.getTime() < lead.getTime()) at = nextLocalTime(lead, p.tz, lh, lm, null);
      out.set(p.email, describe(p, at, "local"));
    }
    return out;
  }
  const start = s.bestStart && Date.parse(s.bestStart) > lead.getTime() ? new Date(s.bestStart) : lead;
  const end = new Date(start.getTime() + s.bestWindowDays * TIME.dayMs);
  const groups = groupSlots(people);
  for (const p of people) {
    const g = groups.get(p.cohortId);
    const [hour, days, kind] =
      p.bestHour !== null ? [p.bestHour, p.bestDays, "usage" as const] : g ? [g.hour, g.days, "group" as const] : [lh, null, "fallback" as const];
    let at = nextLocalTime(start, p.tz, hour, kind === "fallback" ? lm : 0, days);
    // The preferred day is not in the window: the right time, on the first possible day.
    if (at.getTime() > end.getTime()) at = nextLocalTime(start, p.tz, hour, kind === "fallback" ? lm : 0, null);
    out.set(p.email, describe(p, at, kind));
  }
  return out;
}

// Wave: departures grouped by steps of TIMING.waveStepMinutes (rounded down to the step).
export function waveOf(at: Date): string {
  const step = TIMING.waveStepMinutes * TIME.minuteMs;
  return new Date(Math.floor(at.getTime() / step) * step).toISOString();
}

export interface Distribution {
  total: number;
  first: string | null;
  last: string | null;
  // "342 partent à 9 h, heure de Paris" ("342 go out at 9 am, Paris time"): rows per time zone and local time (same and local modes, and fallback),
  // plus one row per origin in "best" mode (usage, group).
  lines: { kind: DueKind; tz: string | null; local: string | null; count: number }[];
  waves: { at: string; count: number }[];
  // Confidence in the time zones: how many people per source.
  sources: Record<string, number>;
}

export function distribution(dues: Iterable<Due>): Distribution {
  const lines = new Map<string, Distribution["lines"][number]>();
  const waves = new Map<string, number>();
  const sources: Record<string, number> = {};
  let first: number | null = null;
  let last: number | null = null;
  let total = 0;
  for (const d of dues) {
    total++;
    const t = d.dueAt.getTime();
    first = first === null ? t : Math.min(first, t);
    last = last === null ? t : Math.max(last, t);
    const byTz = d.kind === "same" || d.kind === "local" || d.kind === "fallback";
    const key = byTz ? `${d.kind}|${d.tz}|${d.local}` : d.kind;
    const line = lines.get(key) ?? { kind: d.kind, tz: byTz ? d.tz : null, local: byTz ? d.local : null, count: 0 };
    line.count++;
    lines.set(key, line);
    const w = waveOf(d.dueAt);
    waves.set(w, (waves.get(w) ?? 0) + 1);
    sources[d.tzSource] = (sources[d.tzSource] ?? 0) + 1;
  }
  return {
    total,
    first: first === null ? null : new Date(first).toISOString(),
    last: last === null ? null : new Date(last).toISOString(),
    lines: [...lines.values()].sort((a, b) => b.count - a.count),
    waves: [...waves.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([at, count]) => ({ at, count })),
    sources,
  };
}
