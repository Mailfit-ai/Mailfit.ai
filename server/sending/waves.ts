import { COHORTS, HOLDOUT, PRODUCT, TIMING, type TimingMode } from "../../shared/config.js";
import { TIMING_REASONS } from "../../shared/messages.js";
import type { Attributes, Cohort } from "../../shared/types.js";
import { evalRule, ruleText } from "../cohorts/engine.js";
import type { Scope } from "../db/scope.js";
import type { Ctx } from "../context.js";
import type { SendSetup } from "./prepare.js";
import { timingByEmail } from "../timing/contacts.js";
import { distribution, planTimes, waveOf, type Due, type TimingPerson } from "../timing/plan.js";
import { workspaceTimezoneOf } from "../timing/workspace.js";
import type { NewsletterOptions } from "./options.js";

// Each recipient's own send time: plan of each recipient (time, wave, reasons), campaigns per wave,
// and what the sending software allows.

// ---------- What the sending software allows ----------

export interface ModeSupport {
  ok: boolean;
  reason: string | null;
}

function reasonText(code: string, vars: Record<string, string | number>): string {
  let t = TIMING_REASONS[code] ?? code;
  for (const [k, v] of Object.entries({ product: PRODUCT.name, ...vars })) t = t.split(`{${k}}`).join(String(v));
  return t;
}

// Direct sending: all modes. Campaigns: "same time", and local time with one campaign per version and
// per wave (if their number stays reasonable). Drafts sent by hand (HubSpot): "same time" only.
export function timingSupport(setup: SendSetup, campaignsForLocal: number): Record<TimingMode, ModeSupport> {
  const ok = { ok: true, reason: null };
  if (!setup.row || !setup.connector) {
    const no = { ok: false, reason: reasonText("noPlatform", {}) };
    return { same: ok, local: no, best: no };
  }
  if (setup.connector.direct) return { same: ok, local: ok, best: ok };
  const name = setup.row.label;
  if (!setup.connector.campaigns?.sendCampaign) {
    const no = { ok: false, reason: reasonText("manual", { name }) };
    return { same: ok, local: no, best: no };
  }
  return {
    same: ok,
    local:
      campaignsForLocal > TIMING.maxCampaigns
        ? { ok: false, reason: reasonText("tooManyCampaigns", { name, n: campaignsForLocal, max: TIMING.maxCampaigns }) }
        : ok,
    best: { ok: false, reason: reasonText("campaignsBest", { name }) },
  };
}

// ---------- Campaigns per wave ----------

const SEP = "~";
export const campaignKey = (cohortId: string, wave: string | null) => (wave ? `${cohortId}${SEP}${wave}` : cohortId);
export const cohortOfKey = (key: string) => key.split(SEP)[0];
export const waveOfKey = (key: string): string | null => key.split(SEP)[1] ?? null;

// ---------- Recipients' plan ----------

export interface PlannedRecipient {
  email: string;
  cohortId: string;
  originCohortId: string;
}

export interface Reason {
  // Original group, its rule, and the values that decided it.
  cohortId: string;
  cohortName: string;
  rule: string;
  values: Record<string, string | number | boolean | null>;
  // Refused group the person comes from (its readers were sent to the closest group).
  routedFrom: { id: string; name: string } | null;
  holdout: boolean;
  timing: { kind: Due["kind"]; tz: string; tzSource: string; local: string; dow: number; events: number };
}

// First cohort whose rule is true, refused ones included (to say where a moved person comes from).
function matchedCohort(cohorts: Cohort[], attrs: Attributes, now: Date, email: string): Cohort | null {
  for (const c of cohorts) if (!c.isFallback && c.refused?.to !== "fallback" && evalRule(c.rule, attrs, now, email)) return c;
  return null;
}

function timingPeople(ctx: Ctx, recipients: PlannedRecipient[]): TimingPerson[] {
  const timing = timingByEmail(ctx);
  const wsTz = workspaceTimezoneOf(ctx);
  return recipients.map((r) => {
    const t = timing.get(r.email);
    return {
      email: r.email,
      cohortId: r.originCohortId,
      tz: t?.timezone ?? wsTz,
      tzSource: t?.tzSource ?? "workspace",
      bestHour: t?.bestHour ?? null,
      bestDays: t?.bestDays ?? null,
    };
  });
}

export function computeDues(ctx: Ctx, recipients: PlannedRecipient[], o: NewsletterOptions, sameAt?: Date): Map<string, Due> {
  return planTimes(timingPeople(ctx, recipients), o.timing, ctx.deps.now(), workspaceTimezoneOf(ctx), sameAt);
}

// Number of campaigns local time would need: one per version and per wave.
export function campaignsNeeded(recipients: PlannedRecipient[], dues: Map<string, Due>): number {
  const keys = new Set<string>();
  for (const r of recipients) {
    const d = dues.get(r.email);
    keys.add(campaignKey(r.cohortId, d ? waveOf(d.dueAt) : null));
  }
  return keys.size;
}

export function previewDistribution(dues: Map<string, Due>) {
  return distribution(dues.values());
}

export function writePlan(
  scope: Scope,
  newsletterId: string,
  recipients: PlannedRecipient[],
  dues: Map<string, Due>,
  cohorts: Cohort[],
  attrsOf: (email: string) => Attributes,
  eventsOf: (email: string) => number,
  now: Date,
  piiFields: Set<string>,
) {
  const byId = new Map(cohorts.map((c) => [c.id, c]));
  const insert = scope.prepare(
    "INSERT OR REPLACE INTO send_plan (workspace_id, newsletter_id, email, due_at, wave, holdout, origin_cohort_id, reason) VALUES (@ws, @nl, @email, @due, @wave, @holdout, @origin, @reason)",
  );
  scope.transaction(() => {
    for (const r of recipients) {
      const d = dues.get(r.email);
      if (!d) continue;
      const origin = byId.get(r.originCohortId);
      const attrs = attrsOf(r.email);
      const matched = matchedCohort(cohorts, attrs, now, r.email);
      const rule = origin ? (origin.isFallback ? ruleText(origin) : ruleText(origin)) : "";
      const fields = [...new Set((matched ?? origin)?.rule.groups.flat().map((p) => p.attr) ?? [])].filter(
        (f) => !piiFields.has(f) && f !== COHORTS.memberAttr,
      );
      const reason: Reason = {
        cohortId: r.originCohortId,
        cohortName: origin?.name ?? r.originCohortId,
        rule,
        values: Object.fromEntries(fields.map((f) => [f, (attrs[f] ?? null) as Reason["values"][string]])),
        routedFrom: matched && matched.id !== r.originCohortId && matched.refused ? { id: matched.id, name: matched.name } : null,
        holdout: r.cohortId === HOLDOUT.cohortId,
        timing: { kind: d.kind, tz: d.tz, tzSource: d.tzSource, local: d.local, dow: d.dow, events: eventsOf(r.email) },
      };
      insert.run({
        nl: newsletterId,
        email: r.email,
        due: d.dueAt.toISOString(),
        wave: waveOf(d.dueAt),
        holdout: r.cohortId === HOLDOUT.cohortId ? 1 : 0,
        origin: r.originCohortId,
        reason: JSON.stringify(reason),
      });
    }
  });
}

// Work whose time has come: pending recipients whose time has passed (direct), or campaigns of a wave
// that is due and still pending.
export function hasDueWork(scope: Scope, newsletterId: string, now: Date): boolean {
  const at = now.toISOString();
  const direct = scope
    .prepare(
      "SELECT 1 AS x FROM sends s JOIN send_plan p ON p.newsletter_id = s.newsletter_id AND p.email = s.email WHERE s.workspace_id = @ws AND s.newsletter_id = @nl AND s.status = 'pending' AND p.due_at <= @at LIMIT 1",
    )
    .get({ nl: newsletterId, at });
  if (direct) return true;
  const camps = scope
    .prepare("SELECT cohort_id FROM campaign_sends WHERE workspace_id = @ws AND newsletter_id = @nl AND status = 'pending'")
    .all<{ cohort_id: string }>({ nl: newsletterId });
  return camps.some((c) => {
    const w = waveOfKey(c.cohort_id);
    return !w || w <= at;
  });
}

// Next wave to go out (for the send screen).
export function nextWave(scope: Scope, newsletterId: string, now: Date): string | null {
  const r = scope
    .prepare(
      "SELECT MIN(p.due_at) AS at FROM sends s JOIN send_plan p ON p.newsletter_id = s.newsletter_id AND p.email = s.email WHERE s.workspace_id = @ws AND s.newsletter_id = @nl AND s.status IN ('pending', 'delegated') AND p.due_at > @at",
    )
    .get<{ at: string | null }>({ nl: newsletterId, at: now.toISOString() });
  return r?.at ?? null;
}
