import type { Attributes } from "../../../shared/types.js";
import { normalizeEmail } from "../../cohorts/profiles.js";
import { toIso, type SourceConnector } from "../types.js";
import { hubspotCall, hubspotContacts } from "../platforms/hubspot.js";

// HubSpot CRM as a data source (read only): lifecycle stage, lead status,
// country, city, job title, deal amount, last visit. Extra properties of your choice (comma-separated).
// Docs: GET /crm/v3/objects/contacts, GET /crm/v3/properties/contacts (read on 21/12/2026).

const BASE_PROPS = [
  "email",
  "lifecyclestage",
  "hs_lead_status",
  "createdate",
  "country",
  "city",
  "jobtitle",
  "num_associated_deals",
  "recent_deal_amount",
  "total_revenue",
  "hs_analytics_last_visit_timestamp",
];

const RENAME: Record<string, string> = {
  lifecyclestage: "lifecycle_stage",
  hs_lead_status: "lead_status",
  createdate: "contact_since",
  jobtitle: "job_title",
  num_associated_deals: "deals_count",
  recent_deal_amount: "last_deal_amount",
  hs_analytics_last_visit_timestamp: "last_visit_at",
};

export const hubspotCrmSource: SourceConnector = {
  kind: "source",
  id: "hubspot_crm",
  async test(config, deps) {
    const res = await hubspotCall(config, deps, "/crm/v3/objects/contacts/search", { method: "POST", body: JSON.stringify({ limit: 1 }) }, "HubSpot contacts");
    const props = await hubspotCall(config, deps, "/crm/v3/properties/contacts", {}, "HubSpot propriétés").catch((e) => {
      if (e?.status === 403) return null;
      throw e;
    });
    return {
      records: Number(res.total ?? 0),
      checks: [
        props
          ? { id: "permissionOk", level: "ok" as const, vars: { permission: "crm.schemas.contacts.read" } }
          : { id: "permissionMissing", level: "warn" as const, vars: { permission: "crm.schemas.contacts.read" } },
      ],
    };
  },
  async pull(config, deps) {
    const extra = String(config.extraProperties ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => /^[a-z0-9_]+$/i.test(s));
    // Property types: to convert numbers, dates and booleans.
    const props = await hubspotCall(config, deps, "/crm/v3/properties/contacts", {}, "HubSpot propriétés");
    const types = new Map<string, string>((props.results ?? []).map((p: any) => [String(p.name), String(p.type)]));
    const rows = await hubspotContacts(config, deps, [...BASE_PROPS, ...extra]);
    const records = [];
    for (const r of rows) {
      const email = normalizeEmail(r.properties.email);
      if (!email) continue;
      const attrs: Attributes = {};
      for (const [k, raw] of Object.entries(r.properties)) {
        if (k === "email" || k === "hs_object_id" || k === "lastmodifieddate") continue;
        const name = RENAME[k] ?? k;
        const type = types.get(k);
        if (raw === null || raw === "") attrs[name] = null;
        else if (type === "number") attrs[name] = Number(raw);
        else if (type === "bool") attrs[name] = String(raw).toLowerCase() === "true";
        else if (type === "date" || type === "datetime") attrs[name] = toIso(/^\d+$/.test(raw) ? Number(raw) : raw);
        else attrs[name] = raw;
      }
      records.push({ email, attrs });
    }
    return { records, truncated: !!rows.truncated };
  },
};
