import { ACTIVITY_ATTRIBUTES, CITY_TIMEZONES, COUNTRY_TIMEZONES, TIMING, type TzSource, TIME } from "../../shared/config.js";
import type { Attributes } from "../../shared/types.js";

// Time zone and usage slot of a person, from what the sources know about them. Nothing is guessed
// without data: without a recognized time zone, city or country, it is the workspace's time zone (confidence "none").

// One formatter per time zone, cached (null: unknown time zone). Creating an Intl.DateTimeFormat per person cost
// more than a gigabyte of off-heap memory for 50,000 contacts (import benchmark).
const formatters = new Map<string, Intl.DateTimeFormat | null>();
export function tzFormatter(tz: string): Intl.DateTimeFormat | null {
  if (formatters.has(tz)) return formatters.get(tz)!;
  if (formatters.size >= TIMING.cachedZones) formatters.clear();
  let f: Intl.DateTimeFormat | null = null;
  try {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
    });
  } catch {
    f = null;
  }
  formatters.set(tz, f);
  return f;
}

export function validTimezone(tz: string): boolean {
  return tzFormatter(tz) !== null && (/\//.test(tz) || tz === "UTC");
}

const plain = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();

function firstValue(attrs: Attributes, names: readonly string[]): string | null {
  for (const n of names) {
    const v = attrs[n];
    if (v !== undefined && v !== null && String(v).trim() !== "") return String(v).trim();
  }
  return null;
}

export function resolveTimezone(attrs: Attributes, workspaceTz: string): { tz: string; source: TzSource } {
  const tz = firstValue(attrs, ACTIVITY_ATTRIBUTES.timezone);
  if (tz && validTimezone(tz)) return { tz, source: "timezone" };
  const city = firstValue(attrs, ACTIVITY_ATTRIBUTES.city);
  if (city && CITY_TIMEZONES[plain(city)]) return { tz: CITY_TIMEZONES[plain(city)], source: "city" };
  const country = firstValue(attrs, ACTIVITY_ATTRIBUTES.country)?.toUpperCase();
  const c = country ? COUNTRY_TIMEZONES[country] : undefined;
  if (c) return { tz: c.tz, source: c.multi ? "countryMulti" : "country" };
  return { tz: workspaceTz, source: "workspace" };
}

// ---------- Local time ----------

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  // 1 = Monday ... 7 = Sunday
  dow: number;
}

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

// Invalid time zone: same error as before (RangeError from Intl), never an invented value.
function formatter(tz: string): Intl.DateTimeFormat {
  const f = tzFormatter(tz);
  if (!f) throw new RangeError(`Invalid time zone specified: ${tz}`);
  return f;
}

export function localParts(at: Date, tz: string): LocalParts {
  const parts = Object.fromEntries(
    formatter(tz)
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    dow: WEEKDAYS[parts.weekday] ?? 1,
  };
}

// Offset (minutes) of a time zone from UTC at a given instant.
function offsetMinutes(at: Date, tz: string): number {
  const p = localParts(at, tz);
  return Math.round((Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(at.getTime() / TIME.minuteMs) * TIME.minuteMs) / TIME.minuteMs);
}

// Local date and time in a time zone → UTC instant.
export function zonedTime(year: number, month: number, day: number, hour: number, minute: number, tz: string): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const first = guess - offsetMinutes(new Date(guess), tz) * TIME.minuteMs;
  return new Date(guess - offsetMinutes(new Date(first), tz) * TIME.minuteMs);
}

// First instant ≥ after when it is hh:mm at the person's location, on one of the wanted days (null: every day).
export function nextLocalTime(after: Date, tz: string, hour: number, minute: number, days: number[] | null): Date {
  const start = localParts(after, tz);
  for (let i = 0; i < 9; i++) {
    const d = new Date(Date.UTC(start.year, start.month - 1, start.day + i));
    const at = zonedTime(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), hour, minute, tz);
    if (at.getTime() < after.getTime()) continue;
    if (days && !days.includes(localParts(at, tz).dow)) continue;
    return at;
  }
  return zonedTime(start.year, start.month, start.day + 1, hour, minute, tz);
}

// ---------- Usage slot ----------

export interface Bucket {
  dow: number;
  hour: number;
  n: number;
}

// "day:hour:count" separated by commas (day 1 = Monday, UTC hour). Out-of-range values are ignored.
export function parseHistogram(v: unknown): Bucket[] {
  if (typeof v !== "string" || !v.trim()) return [];
  const out: Bucket[] = [];
  for (const part of v.split(",")) {
    const [d, h, n] = part.split(":").map(Number);
    if (d >= 1 && d <= 7 && h >= 0 && h <= 23 && n > 0 && Number.isFinite(n)) out.push({ dow: d, hour: h, n });
  }
  return out;
}

export interface Slot {
  hour: number;
  days: number[] | null;
  events: number;
}

// Real data from the PostHog connector: 24 event counts already in local time, and the weekend
// share. Same rule as bestSlot (neighboring hour smoothed, days according to the weekend share).
export function bestSlotFromLocalHours(hours: number[] | null, weekendShare: number | null, minEvents: number = TIMING.minEvents): Slot | null {
  if (!hours || hours.length !== 24) return null;
  const events = hours.reduce((a, b) => a + b, 0);
  if (events < minEvents) return null;
  let best = 0;
  let bestScore = -1;
  for (let h = 0; h < 24; h++) {
    const score = hours[h] + 0.5 * (hours[(h + 23) % 24] + hours[(h + 1) % 24]);
    if (score > bestScore) {
      bestScore = score;
      best = h;
    }
  }
  const share = weekendShare ?? 0.5;
  const days = share >= TIMING.weekendShare ? [6, 7] : share <= 1 - TIMING.weekendShare - 0.25 ? [1, 2, 3, 4, 5] : null;
  return { hour: best, days, events };
}

// Most frequent local hour (smoothed over the neighboring hour), and days: the weekend for someone who comes almost
// only on weekends, weekdays for someone who almost never comes on weekends, otherwise every day.
export function bestSlot(buckets: Bucket[], tz: string, at: Date, minEvents: number = TIMING.minEvents): Slot | null {
  const events = buckets.reduce((a, b) => a + b.n, 0);
  if (events < minEvents) return null;
  const off = offsetMinutes(at, tz);
  const byHour = new Array(24).fill(0);
  let weekend = 0;
  for (const b of buckets) {
    const minutes = (b.dow - 1) * 1440 + b.hour * 60 + off;
    const wrapped = ((minutes % 10080) + 10080) % 10080;
    const dow = Math.floor(wrapped / 1440) + 1;
    const hour = Math.floor((wrapped % 1440) / 60);
    byHour[hour] += b.n;
    if (dow >= 6) weekend += b.n;
  }
  let best = 0;
  let bestScore = -1;
  for (let h = 0; h < 24; h++) {
    const score = byHour[h] + 0.5 * (byHour[(h + 23) % 24] + byHour[(h + 1) % 24]);
    if (score > bestScore) {
      bestScore = score;
      best = h;
    }
  }
  const share = weekend / events;
  const days = share >= TIMING.weekendShare ? [6, 7] : share <= 1 - TIMING.weekendShare - 0.25 ? [1, 2, 3, 4, 5] : null;
  return { hour: best, days, events };
}
