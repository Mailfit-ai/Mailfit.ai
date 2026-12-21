import { PROVIDERS, SOURCE_LIMITS, TIME } from "../../../shared/config.js";
import { SOURCE_ERRORS } from "../../../shared/messages.js";
import { sourceSpec } from "../../../shared/integrations.js";
import { normalizeEmail } from "../../cohorts/profiles.js";
import { tzFormatter } from "../../timing/zones.js";
import { ConnectorError, httpJson, type Config, type ConnectorDeps, type SourceConnector, type SourceRecord } from "../types.js";

// PostHog (posthog.com/docs/api/queries, read on 21/12/2026): POST /api/projects/{id}/query/ with a
// HogQL query, personal key ("Query Read" permission).
// Documented limits: 240 requests per minute, 3 in parallel, 10 s of execution, at most 50,000 rows with
// an explicit LIMIT, OFFSET refused with a personal key. Therefore:
// 1. Persons: persons table (one row per person, without walking through events), keyset pagination
//    on id, bounded by maxPersons. Time zone and country: GeoIP properties of the person ($geoip_*, otherwise
//    $initial_geoip_*). last_seen_at from the persons table (rounded to the hour by PostHog).
// 2. Activity: events of the last activityDays days only, aggregated by person, UTC hour and
//    weekday or weekend, for one batch of identifiers at a time (at most 48 rows per person).
// Queries are spaced out (paceMs) and redone after a 429 (Retry-After).

const P = PROVIDERS.posthog;
const L = SOURCE_LIMITS.posthog;

export function hogString(v: string): string {
  return `'${v.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

// PostHog person identifier (UUID): the only format accepted in a query.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function buildPersonsQuery(limit: number, after: string | null): string {
  if (after !== null && !UUID.test(after)) throw new ConnectorError("PostHog : curseur invalide");
  return [
    "SELECT id, lower(toString(properties.email)) AS email, last_seen_at,",
    "  coalesce(properties.$geoip_time_zone, properties.$initial_geoip_time_zone) AS timezone,",
    "  coalesce(properties.$geoip_country_code, properties.$initial_geoip_country_code) AS country,",
    "  coalesce(properties.$geoip_city_name, properties.$initial_geoip_city_name) AS city",
    "FROM persons",
    "WHERE properties.email IS NOT NULL AND toString(properties.email) != ''",
    after === null ? "" : `  AND id > toUUID(${hogString(after)})`,
    "ORDER BY id",
    `LIMIT ${limit}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function buildActivityQuery(ids: string[]): string {
  const list = ids
    .filter((id) => UUID.test(id))
    .map(hogString)
    .join(", ");
  return [
    "SELECT person_id, toHour(timestamp) AS hour, toDayOfWeek(timestamp) >= 6 AS weekend, count() AS events",
    "FROM events",
    `WHERE timestamp > now() - INTERVAL ${L.activityDays} DAY`,
    `  AND person_id IN (${list})`,
    "GROUP BY person_id, hour, weekend",
    `LIMIT ${ids.length * 48}`,
  ].join("\n");
}

// Only the hosts offered by the interface (closed choice from shared/integrations.ts): the key never goes elsewhere.
function host(config: Config): string {
  const h = (config.host || P.defaultHost).replace(/\/$/, "");
  const options = sourceSpec("posthog")?.fields.find((f) => f.key === "host")?.options ?? [P.defaultHost];
  if (!options.includes(h)) throw new ConnectorError("PostHog : hôte non proposé");
  return h;
}

export async function posthogQuery(config: Config, deps: ConnectorDeps, hogql: string): Promise<{ cols: string[]; rows: any[][] }> {
  if (!config.apiKey || !config.projectId) throw new ConnectorError("PostHog : clé ou projet manquant");
  // The project's public key (phc_) reads nothing: a clear message rather than a refusal from the service.
  if (/^phc_/.test(String(config.apiKey))) throw new ConnectorError(SOURCE_ERRORS.posthogPersonalKey, "account", undefined, undefined, 401, "credentials");
  const res = await httpJson(
    deps,
    `${host(config)}/api/projects/${encodeURIComponent(config.projectId)}/query/`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query: { kind: "HogQLQuery", query: hogql } }),
    },
    "PostHog",
    // A HogQL query changes nothing: it can be redone after a 429.
    { retry: true, pace: { key: `posthog:${config.projectId}`, ms: L.paceMs } },
  );
  return { cols: res.columns ?? [], rows: res.results ?? [] };
}

// Time offset of a time zone at a given date, in (whole) hours: used to go from UTC time to the
// person's local time.
// Formatter kept per time zone (server/timing/zones.ts): never one Intl.DateTimeFormat per person.
export function utcOffsetHours(timeZone: string, at: Date): number | null {
  try {
    const f = tzFormatter(timeZone);
    if (!f) return null;
    const parts = f.formatToParts(at);
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
    const local = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
    return Math.round((local - at.getTime()) / TIME.hourMs);
  } catch {
    return null;
  }
}

// Activity hours: 24 comma-separated numbers, local hour 0 to 23 (active_hours attribute).
export function activeHoursOf(attr: unknown): number[] | null {
  if (typeof attr !== "string") return null;
  const v = attr.split(",").map(Number);
  return v.length === 24 && v.every((n) => Number.isFinite(n) && n >= 0) ? v : null;
}

interface Activity {
  hours: number[];
  weekend: number;
  total: number;
}

export const posthogSource: SourceConnector = {
  kind: "source",
  id: "posthog",
  async test(config, deps) {
    const res = await posthogQuery(config, deps, "SELECT count() FROM persons WHERE properties.email IS NOT NULL AND toString(properties.email) != ''");
    const n = Number(res.rows?.[0]?.[0] ?? 0);
    return { records: n, checks: [{ id: n ? "posthogPersons" : "posthogNoEmail", level: n ? "ok" : "warn", vars: { n } }] };
  },
  async pull(config, deps) {
    const persons: { id: string; email: string; lastSeen: string | null; timezone: string | null; country: string | null; city: string | null }[] = [];
    let after: string | null = null;
    let truncated = false;
    for (;;) {
      const size = Math.min(L.pageSize, L.maxPersons - persons.length);
      const { cols, rows } = await posthogQuery(config, deps, buildPersonsQuery(size, after));
      const idx = (n: string) => cols.indexOf(n);
      for (const r of rows) {
        const email = normalizeEmail(r[idx("email")]);
        const id = String(r[idx("id")] ?? "");
        if (!email || !UUID.test(id)) continue;
        const ls = r[idx("last_seen_at")];
        persons.push({
          id,
          email,
          lastSeen: ls ? new Date(ls).toISOString() : null,
          timezone: r[idx("timezone")] || null,
          country: r[idx("country")] || null,
          city: r[idx("city")] || null,
        });
      }
      const last = rows.length ? String(rows[rows.length - 1][idx("id")] ?? "") : "";
      if (rows.length < size || !UUID.test(last) || last === after) break;
      if (persons.length >= L.maxPersons) {
        truncated = true;
        break;
      }
      after = last;
    }

    // Activity of the last activityDays days, by batches of identifiers.
    const activity = new Map<string, Activity>();
    for (let i = 0; i < persons.length; i += L.activityBatch) {
      const ids = persons.slice(i, i + L.activityBatch).map((p) => p.id);
      const { cols, rows } = await posthogQuery(config, deps, buildActivityQuery(ids));
      const idx = (n: string) => cols.indexOf(n);
      for (const r of rows) {
        const id = String(r[idx("person_id")]);
        const a = activity.get(id) ?? { hours: new Array(24).fill(0), weekend: 0, total: 0 };
        const n = Number(r[idx("events")] ?? 0);
        const h = Number(r[idx("hour")]);
        if (h >= 0 && h < 24) a.hours[h] += n;
        if (r[idx("weekend")] === true || r[idx("weekend")] === 1) a.weekend += n;
        a.total += n;
        activity.set(id, a);
      }
    }

    const now = deps.now();
    const records: SourceRecord[] = persons.map((p) => {
      const a = activity.get(p.id);
      const offset = p.timezone ? utcOffsetHours(p.timezone, now) : null;
      let local: number[] | null = null;
      if (a && a.total > 0) {
        local = new Array(24).fill(0);
        a.hours.forEach((n, h) => (local![(((h + (offset ?? 0)) % 24) + 24) % 24] += n));
      }
      const peak = local ? local.indexOf(Math.max(...local)) : null;
      return {
        email: p.email,
        attrs: {
          last_seen_at: p.lastSeen,
          timezone: p.timezone && offset !== null ? p.timezone : null,
          country: p.country,
          city: p.city,
          // Hours in local time (UTC if the time zone is unknown).
          active_hours: local ? local.join(",") : null,
          peak_hour: peak,
          weekend_share: a && a.total ? Math.round((a.weekend / a.total) * 100) / 100 : null,
          [`events_${L.activityDays}d`]: a?.total ?? 0,
        },
      };
    });
    return { records, truncated };
  },
};
