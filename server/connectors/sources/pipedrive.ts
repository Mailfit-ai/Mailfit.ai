import { PROVIDERS, SOURCE_LIMITS } from "../../../shared/config.js";
import type { Attributes, AttrValue } from "../../../shared/types.js";
import { normalizeEmail } from "../../cohorts/profiles.js";
import { ConnectorError, httpJson, toIso, type Config, type ConnectorDeps, type SourceConnector, type TestCheck } from "../types.js";
import { slugAttr } from "./csv.js";

// Pipedrive as a CRM data source (never as a sending tool).
// Docs (developers.pipedrive.com, read on 21/12/2026): x-api-token header; GET /v1/users/me gives
// company_domain; API v2: /api/v2/persons (cursor, limit ≤ 500), /api/v2/deals, /api/v2/stages,
// /api/v2/personFields.
// - Deals: without a status parameter, the API returns all non-deleted deals (open, won, lost); the
//   "all_not_deleted" value of API v1 is refused in v2.
// - Custom fields: without the custom_fields parameter, each person carries all their custom
//   fields in custom_fields, under their code (hash key); /api/v2/personFields gives their name,
//   their type and the option labels. We read them under their name (at most maxCustomFields fields).
// - Rate: token budget per day and bursts per 2 seconds (x-ratelimit-* headers): calls are spaced out,
//   retry after a 429 by reading x-ratelimit-reset.

const P = PROVIDERS.pipedrive;
const L = SOURCE_LIMITS.pipedrive;

function headers(config: Config) {
  if (!config.apiToken) throw new ConnectorError("Pipedrive : jeton manquant", "account", undefined, undefined, 401, "credentials");
  return { "x-api-token": config.apiToken, accept: "application/json" };
}

interface CustomField {
  code: string;
  name: string;
  type: string;
  options: Map<string, string>;
}

// Custom fields of persons (hash codes → readable name).
async function customFields(config: Config, deps: ConnectorDeps, base: string): Promise<CustomField[]> {
  const rows = await listAll(config, deps, base, "personFields", {}, Number.MAX_SAFE_INTEGER)
    .then((r) => r.rows)
    .catch((e) => {
      // Without access to the field definitions: custom fields are not read, the rest is.
      if (e instanceof ConnectorError && (e.status === 404 || e.status === 403)) return [];
      throw e;
    });
  return rows
    .filter((f: any) => f.is_custom_field === true || /^[0-9a-f]{40}$/.test(String(f.field_code ?? "")))
    .slice(0, L.maxCustomFields)
    .map((f: any) => ({
      code: String(f.field_code),
      name: slugAttr(String(f.field_name ?? f.field_code)),
      type: String(f.field_type ?? ""),
      options: new Map(((f.options ?? []) as any[]).map((o) => [String(o.id), String(o.label ?? "")])),
    }));
}

// Value of a custom field: options translated into labels, amount without currency, dates in ISO.
function customValue(field: CustomField, raw: unknown): AttrValue {
  if (raw === null || raw === undefined || raw === "") return null;
  if (field.type === "enum") return field.options.get(String(raw)) ?? String(raw);
  if (field.type === "set") {
    const ids = Array.isArray(raw) ? raw : String(raw).split(",");
    return ids.map((id) => field.options.get(String(id).trim()) ?? String(id)).join(", ");
  }
  if (typeof raw === "object") {
    const o = raw as any;
    if ("value" in o) return typeof o.value === "number" ? o.value : (o.value ?? null);
    return null;
  }
  if (field.type === "date") return toIso(raw);
  if (typeof raw === "number" || typeof raw === "boolean") return raw;
  return String(raw).slice(0, 500);
}

async function companyBase(config: Config, deps: ConnectorDeps): Promise<{ base: string; company: string }> {
  const me = await httpJson(deps, `${P.defaultHost}/v1/users/me`, { headers: headers(config) }, "Pipedrive compte");
  const domain = String(me.data?.company_domain ?? "");
  if (!/^[a-z0-9-]+$/i.test(domain)) throw new ConnectorError("Pipedrive : domaine de l'entreprise introuvable");
  return { base: `https://${domain}.pipedrive.com`, company: String(me.data?.company_name ?? domain) };
}

async function listAll(config: Config, deps: ConnectorDeps, base: string, path: string, params: Record<string, string> = {}, max: number = L.maxPersons) {
  const out: any[] = [];
  let cursor: string | undefined;
  let truncated = false;
  do {
    const qs = new URLSearchParams({ limit: String(P.pageSize), ...params });
    if (cursor) qs.set("cursor", cursor);
    const page = await httpJson(deps, `${base}/api/v2/${path}?${qs}`, { headers: headers(config) }, `Pipedrive ${path}`, {
      pace: { key: `pipedrive:${String(config.apiToken).slice(-6)}`, ms: L.paceMs },
    });
    out.push(...(page.data ?? []));
    cursor = page.additional_data?.next_cursor ?? undefined;
    if (cursor && out.length >= max) {
      truncated = true;
      break;
    }
  } while (cursor);
  return { rows: out, truncated };
}

export const pipedriveSource: SourceConnector = {
  kind: "source",
  id: "pipedrive",
  async test(config, deps) {
    const { base, company } = await companyBase(config, deps);
    const page = await httpJson(deps, `${base}/api/v2/persons?limit=1`, { headers: headers(config) }, "Pipedrive persons");
    const fields = await customFields(config, deps, base).catch(() => []);
    const checks: TestCheck[] = [
      {
        id: "pipedriveCustomFields",
        level: "ok",
        vars: {
          n: fields.length,
          names: fields
            .slice(0, 5)
            .map((f) => f.name)
            .join(", "),
        },
      },
    ];
    return { account: company, records: (page.data ?? []).length > 0 ? undefined : 0, checks };
  },
  async pull(config, deps) {
    const { base } = await companyBase(config, deps);
    const [pr, d, st, fields] = await Promise.all([
      listAll(config, deps, base, "persons"),
      listAll(config, deps, base, "deals"),
      listAll(config, deps, base, "stages"),
      customFields(config, deps, base),
    ]);
    const persons = pr.rows;
    const deals = d.rows;
    const stages = st.rows;
    const stageName = new Map(stages.map((s: any) => [s.id, String(s.name ?? s.id)]));
    const byPerson = new Map<number, any[]>();
    for (const d of deals) {
      if (!d.person_id) continue;
      if (!byPerson.has(d.person_id)) byPerson.set(d.person_id, []);
      byPerson.get(d.person_id)!.push(d);
    }
    const records = [];
    for (const p of persons) {
      const emails: any[] = p.emails ?? [];
      const primary = emails.find((e) => e.primary) ?? emails[0];
      const email = normalizeEmail(primary?.value);
      if (!email) continue;
      const ds = byPerson.get(p.id) ?? [];
      const won = ds.filter((d) => d.status === "won");
      const open = ds.filter((d) => d.status === "open").sort((a, b) => String(b.update_time).localeCompare(String(a.update_time)));
      const attrs: Attributes = {
        contact_since: toIso(p.add_time),
        has_organization: !!p.org_id,
        open_deals: open.length,
        won_deals: won.length,
        won_value: won.reduce((sum, d) => sum + Number(d.value ?? 0), 0),
        open_deal_stage: open[0] ? (stageName.get(open[0].stage_id) ?? null) : null,
        last_won_at: won.length
          ? toIso(
              won
                .map((d) => d.won_time)
                .filter(Boolean)
                .sort()
                .at(-1),
            )
          : null,
      };
      const custom = p.custom_fields ?? {};
      for (const f of fields) if (!(f.name in attrs) && f.code in custom) attrs[f.name] = customValue(f, custom[f.code]);
      records.push({ email, attrs });
    }
    return { records, truncated: pr.truncated || d.truncated };
  },
};
