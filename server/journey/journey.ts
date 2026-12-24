import { HOLDOUT_TEXT, RULE_TEXT } from "../../shared/messages.js";
import { subscriptionsOf } from "../categories/service.js";
import { isUnsubscribed } from "../unsubscribe/service.js";
import { desc, eq } from "drizzle-orm";
import { ACTIVITY_ATTRIBUTES, COHORTS, HOLDOUT, JOURNEY, STAT_KEYS_JOURNEY, TIME } from "../../shared/config.js";
import { ERR } from "../../shared/messages.js";
import { platformSpec } from "../../shared/integrations.js";
import { T } from "../db/scope.js";
import { UserError, type Ctx } from "../context.js";
import { loadAudience } from "../audience/service.js";
import { cohortMembers, getNlRow, listVersions, parsed } from "../newsletters/service.js";
import { cohortLanguage } from "../ai/tasks.js";
import { holdoutState } from "../holdout/state.js";
import { getOptions } from "../sending/options.js";
import { cohortOfKey, computeDues, waveOfKey, type Reason } from "../sending/waves.js";
import { findTags, personalize, varsFor } from "../render/merge.js";
import { finalizeVersion, sendSetup } from "../sending/prepare.js";
import { paidWithin, returnedWithin } from "../holdout/results.js";

// Journey of each email: where each version and each wave stands, a person's timeline, the emails
// received by a contact and why, and the exact email a person will receive before the send.

const nameOf = (cohorts: { id: string; name: string }[], id: string) =>
  id === HOLDOUT.cohortId ? HOLDOUT_TEXT.name : (cohorts.find((c) => c.id === id)?.name ?? (id === COHORTS.fallbackId ? RULE_TEXT.fallbackName : id));

type Counts = Record<(typeof STAT_KEYS_JOURNEY)[number], number | null>;

// ---------- Live tracking ----------

export function liveProgress(ctx: Ctx, id: string) {
  const row = getNlRow(ctx, id);
  const cohorts = parsed(row).cohorts;
  const conn = row.platformConnectionId ? ctx.scope.one(T.connections, eq(T.connections.id, row.platformConnectionId)) : undefined;
  const spec = conn ? platformSpec(conn.provider) : undefined;
  const perPerson = spec?.capabilities.delivery.tracking === "webhook";
  const stats = spec?.capabilities.stats ?? [];
  const now = ctx.deps.now().toISOString();
  // What the provider gives, metric by metric (the rest is shown as "non donné par …", i.e. not given by the provider).
  const given: Record<string, boolean> = {
    planned: true,
    sent: true,
    delivered: perPerson || stats.includes("delivered"),
    bounced: perPerson || stats.includes("bounces"),
    opened: perPerson || stats.includes("opens"),
    clicked: perPerson || stats.includes("clicks"),
    unsubscribed: perPerson || stats.includes("unsubscribes"),
  };
  const rows = ctx.scope
    .prepare(
      "SELECT s.cohort_id AS c, COALESCE(p.wave, '') AS w, s.status AS st, COUNT(*) AS n, MIN(p.due_at) AS due FROM sends s LEFT JOIN send_plan p ON p.newsletter_id = s.newsletter_id AND p.email = s.email WHERE s.workspace_id = @ws AND s.newsletter_id = @nl GROUP BY s.cohort_id, p.wave, s.status",
    )
    .all<{ c: string; w: string; st: string; n: number; due: string | null }>({ nl: id });
  const events = perPerson
    ? ctx.scope
        .prepare(
          "SELECT e.cohort_id AS c, COALESCE(p.wave, '') AS w, e.type AS t, COUNT(DISTINCT e.email) AS n FROM send_events e LEFT JOIN send_plan p ON p.newsletter_id = e.newsletter_id AND p.email = e.email WHERE e.workspace_id = @ws AND e.newsletter_id = @nl GROUP BY e.cohort_id, p.wave, e.type",
        )
        .all<{ c: string; w: string; t: string; n: number }>({ nl: id })
    : [];
  const campaigns = ctx.scope.all(T.campaignSends, eq(T.campaignSends.newsletterId, id));
  const campaignStats = new Map(
    ctx.scope.all(T.campaignStats, eq(T.campaignStats.newsletterId, id)).map((s) => [s.cohortId, JSON.parse(s.data) as Record<string, number>]),
  );
  const key = (c: string, w: string) => `${c}|${w}`;
  const cells = new Map<string, { cohortId: string; wave: string | null; counts: Counts }>();
  const cell = (c: string, w: string) => {
    let x = cells.get(key(c, w));
    if (!x) {
      x = {
        cohortId: c,
        wave: w || null,
        counts: {
          planned: 0,
          sent: 0,
          delivered: given.delivered ? 0 : null,
          bounced: given.bounced ? 0 : null,
          opened: given.opened ? 0 : null,
          clicked: given.clicked ? 0 : null,
          unsubscribed: given.unsubscribed ? 0 : null,
        },
      };
      cells.set(key(c, w), x);
    }
    return x;
  };
  for (const r of rows) {
    const x = cell(r.c, r.w);
    if (r.st === "pending" || r.st === "sending") x.counts.planned! += r.n;
    else if (r.st === "sent") x.counts.sent! += r.n;
    else if (r.st === "delegated") {
      // Campaigns: "sent" when the campaign of this version (and of this wave) has gone out.
      const camp = campaigns.find((k) => cohortOfKey(k.cohortId) === r.c && (waveOfKey(k.cohortId) ?? "") === (waveOfKey(k.cohortId) ? r.w : ""));
      if (camp && camp.status === "sent") x.counts.sent! += r.n;
      else x.counts.planned! += r.n;
    }
  }
  const map: Record<string, keyof Counts> = { delivered: "delivered", bounced: "bounced", softBounce: "bounced", opened: "opened", clicked: "clicked" };
  for (const e of events) {
    const k = map[e.t];
    if (k && cells.has(key(e.c, e.w))) cell(e.c, e.w).counts[k] = (cell(e.c, e.w).counts[k] ?? 0) + e.n;
  }
  if (!perPerson) {
    // Statistics per campaign: spread over the version (wave included when the campaign is per wave).
    for (const [k, v] of campaignStats) {
      const c = cohortOfKey(k);
      const w = waveOfKey(k) ?? [...cells.values()].find((x) => x.cohortId === c)?.wave ?? "";
      if (!cells.has(key(c, w ?? ""))) continue;
      const x = cell(c, w ?? "");
      if (given.delivered) x.counts.delivered = (x.counts.delivered ?? 0) + (v.delivered ?? 0);
      if (given.bounced) x.counts.bounced = (x.counts.bounced ?? 0) + (v.bounces ?? 0);
      if (given.opened) x.counts.opened = (x.counts.opened ?? 0) + (v.opens ?? 0);
      if (given.clicked) x.counts.clicked = (x.counts.clicked ?? 0) + (v.clicks ?? 0);
      if (given.unsubscribed) x.counts.unsubscribed = (x.counts.unsubscribed ?? 0) + (v.unsubscribes ?? 0);
    }
  } else {
    const unsub = ctx.scope
      .prepare(
        "SELECT s.cohort_id AS c, COALESCE(p.wave, '') AS w, COUNT(DISTINCT e.email) AS n FROM contact_events e JOIN sends s ON s.workspace_id = e.workspace_id AND s.email = e.email LEFT JOIN send_plan p ON p.newsletter_id = s.newsletter_id AND p.email = s.email WHERE e.workspace_id = @ws AND s.newsletter_id = @nl AND e.to_status = 'unsubscribed' AND e.at >= @since GROUP BY s.cohort_id, p.wave",
      )
      .all<{ c: string; w: string; n: number }>({ nl: id, since: row.sentAt ?? "" });
    for (const u of unsub) if (cells.has(key(u.c, u.w))) cell(u.c, u.w).counts.unsubscribed = u.n;
  }
  const versions = new Map<string, { cohortId: string; name: string; totals: Counts; waves: { wave: string | null; counts: Counts; upcoming: boolean }[] }>();
  for (const x of [...cells.values()].sort((a, b) => (a.wave ?? "").localeCompare(b.wave ?? ""))) {
    const v = versions.get(x.cohortId) ?? {
      cohortId: x.cohortId,
      name: nameOf(cohorts, x.cohortId),
      totals: { planned: 0, sent: 0, delivered: null, bounced: null, opened: null, clicked: null, unsubscribed: null },
      waves: [],
    };
    for (const k of STAT_KEYS_JOURNEY) if (x.counts[k] !== null) v.totals[k] = (v.totals[k] ?? 0) + (x.counts[k] ?? 0);
    v.waves.push({ wave: x.wave, counts: x.counts, upcoming: !!x.wave && x.wave > now });
    versions.set(x.cohortId, v);
  }
  const allWaves = [...new Set([...cells.values()].map((x) => x.wave).filter((w): w is string => !!w))].sort();
  return { provider: conn?.label ?? null, given, versions: [...versions.values()], waves: allWaves, nextWave: allWaves.find((w) => w > now) ?? null };
}

// ---------- One person ----------

export function searchRecipients(ctx: Ctx, id: string, q: string) {
  getNlRow(ctx, id);
  const term = String(q ?? "")
    .trim()
    .toLowerCase()
    .slice(0, 120);
  return ctx.scope
    .prepare(
      `SELECT email, cohort_id, status FROM sends WHERE workspace_id = @ws AND newsletter_id = @nl AND email LIKE @q ORDER BY email LIMIT ${JOURNEY.searchLimit}`,
    )
    .all<{ email: string; cohort_id: string; status: string }>({ nl: id, q: `%${term.replace(/[%_]/g, "")}%` })
    .map((r) => ({ email: r.email, cohortId: r.cohort_id, status: r.status }));
}

interface TimelineStep {
  kind:
    | "planned"
    | "sent"
    | "delivered"
    | "opened"
    | "clicked"
    | "bounced"
    | "complained"
    | "unsubscribed"
    | "paid"
    | "returned"
    | "failed"
    | "skipped"
    | "uncertain"
    | "waiting";
  at: string | null;
  detail?: string;
}

function personTimeline(ctx: Ctx, newsletterId: string, email: string) {
  const row = getNlRow(ctx, newsletterId);
  const send = ctx.scope
    .prepare("SELECT * FROM sends WHERE workspace_id = @ws AND newsletter_id = @nl AND email = @e")
    .get<any>({ nl: newsletterId, e: email });
  if (!send) return null;
  const plan = ctx.scope
    .prepare("SELECT * FROM send_plan WHERE workspace_id = @ws AND newsletter_id = @nl AND email = @e")
    .get<any>({ nl: newsletterId, e: email });
  const reason = plan ? (JSON.parse(plan.reason) as Reason) : null;
  const steps: TimelineStep[] = [];
  const due = plan?.due_at ?? row.sentAt;
  steps.push({ kind: "planned", at: due });
  const campaign =
    send.status === "delegated"
      ? ctx.scope
          .all(T.campaignSends, eq(T.campaignSends.newsletterId, newsletterId))
          .find((c) => cohortOfKey(c.cohortId) === send.cohort_id && (!waveOfKey(c.cohortId) || waveOfKey(c.cohortId) === plan?.wave))
      : null;
  if (send.status === "sent") steps.push({ kind: "sent", at: send.updated_at });
  else if (send.status === "delegated")
    steps.push(campaign?.status === "sent" ? { kind: "sent", at: campaign.updatedAt, detail: "campaign" } : { kind: "waiting", at: due });
  else if (["failed", "skipped", "uncertain"].includes(send.status)) steps.push({ kind: send.status, at: send.updated_at, detail: send.error ?? undefined });
  else steps.push({ kind: "waiting", at: due });
  const events = ctx.scope
    .prepare("SELECT type, MIN(at) AS at FROM send_events WHERE workspace_id = @ws AND newsletter_id = @nl AND email = @e GROUP BY type ORDER BY at")
    .all<{ type: string; at: string }>({ nl: newsletterId, e: email });
  const kinds: Record<string, TimelineStep["kind"]> = {
    delivered: "delivered",
    opened: "opened",
    clicked: "clicked",
    bounced: "bounced",
    softBounce: "bounced",
    complained: "complained",
  };
  for (const e of events) if (kinds[e.type]) steps.push({ kind: kinds[e.type], at: e.at });
  const unsub = ctx.scope
    .prepare("SELECT MIN(at) AS at FROM contact_events WHERE workspace_id = @ws AND email = @e AND to_status = 'unsubscribed' AND at >= @since")
    .get<{ at: string | null }>({ e: email, since: row.sentAt ?? "" });
  if (unsub?.at) steps.push({ kind: "unsubscribed", at: unsub.at });
  // What they did next in the sources (the newsletter's measurement window).
  const attrs = loadAudience(ctx).profiles.find((p) => p.email === email)?.attrs ?? {};
  const window = getOptions(ctx, newsletterId).holdout.windowDays;
  const from = Date.parse(due ?? "");
  if (Number.isFinite(from) && send.status !== "skipped") {
    const pays = String(attrs[ACTIVITY_ATTRIBUTES.payments] ?? "")
      .split(",")
      .filter(Boolean)
      .map((d) => d.trim())
      .filter((d) => Date.parse(d) >= from && Date.parse(d) <= from + window * TIME.dayMs);
    if (paidWithin(attrs, from, window)) steps.push({ kind: "paid", at: pays[0] ?? null });
    if (returnedWithin(attrs, from, window)) {
      const days = String(attrs[ACTIVITY_ATTRIBUTES.activeDays] ?? "")
        .split(",")
        .map((d) => d.trim())
        .filter((d) => Date.parse(d) >= Math.floor(from / TIME.dayMs) * TIME.dayMs)
        .sort();
      steps.push({ kind: "returned", at: days[0] ?? null });
    }
  }
  steps.sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""));
  return {
    newsletterId,
    newsletterName: row.name,
    sentAt: row.sentAt,
    email,
    status: send.status as string,
    versionCohortId: send.cohort_id as string,
    versionName: nameOf(parsed(row).cohorts, send.cohort_id),
    subject: (() => {
      const v = ctx.scope.one(T.versions, eq(T.versions.id, send.version_id));
      return v ? (JSON.parse(v.content) as { subject: string }).subject : "";
    })(),
    reason,
    steps,
  };
}

export function recipientTimeline(ctx: Ctx, newsletterId: string, email: string) {
  const t = personTimeline(
    ctx,
    newsletterId,
    String(email ?? "")
      .trim()
      .toLowerCase(),
  );
  if (!t) throw new UserError(ERR.contactNotFound, 404);
  return t;
}

// A contact's page: what we know about them (time zone, slot) and all the emails received, with why.
export function contactDetail(ctx: Ctx, rawEmail: string) {
  const email = String(rawEmail ?? "")
    .trim()
    .toLowerCase();
  const aud = loadAudience(ctx);
  const profile = aud.profiles.find((p) => p.email === email);
  const sends = ctx.scope.prepare("SELECT newsletter_id FROM sends WHERE workspace_id = @ws AND email = @e").all<{ newsletter_id: string }>({ e: email });
  if (!profile && !sends.length) throw new UserError(ERR.contactNotFound, 404);
  const timing = ctx.scope.prepare("SELECT * FROM contact_timing WHERE workspace_id = @ws AND email = @e").get<any>({ e: email });
  const pii = new Set(aud.dictionary.entries.filter((e) => e.pii).map((e) => e.name));
  const hidden = new Set<string>([ACTIVITY_ATTRIBUTES.histogram, ACTIVITY_ATTRIBUTES.activeDays, ACTIVITY_ATTRIBUTES.payments]);
  const newsletters = new Map(ctx.scope.all(T.newsletters, undefined, [desc(T.newsletters.sentAt)]).map((n) => [n.id, n]));
  const emails = sends
    .map((s) => personTimeline(ctx, s.newsletter_id, email))
    .filter((x): x is NonNullable<typeof x> => !!x)
    .sort((a, b) => (newsletters.get(b.newsletterId)?.sentAt ?? "").localeCompare(newsletters.get(a.newsletterId)?.sentAt ?? ""));
  return {
    email,
    attributes: profile
      ? Object.entries(profile.attrs)
          .filter(([k, v]) => !hidden.has(k) && !pii.has(k) && v !== null && v !== "")
          .map(([name, value]) => ({ name, value }))
      : [],
    // Subscription: unsubscribed from everything, and state per active category (direct sending).
    subscriptions: { unsubscribedAll: isUnsubscribed(ctx.scope, email), categories: subscriptionsOf(ctx.scope, email) },
    timing: timing
      ? {
          timezone: timing.timezone,
          tzSource: timing.tz_source,
          bestHour: timing.best_hour,
          bestDays: timing.best_days ? JSON.parse(timing.best_days) : null,
          events: timing.events,
        }
      : null,
    emails,
  };
}

// ---------- Before the send: a person's exact email ----------

export function searchAudience(ctx: Ctx, id: string, q: string) {
  const p = parsed(getNlRow(ctx, id));
  const term = String(q ?? "")
    .trim()
    .toLowerCase();
  const out: { email: string; cohortId: string }[] = [];
  for (const [cohortId, list] of cohortMembers(ctx, p.cohorts, getNlRow(ctx, id).categoryId)) {
    for (const m of list) if (!term || m.email.includes(term)) out.push({ email: m.email, cohortId });
  }
  return out.sort((a, b) => a.email.localeCompare(b.email)).slice(0, JOURNEY.searchLimit);
}

export function previewFor(ctx: Ctx, id: string, rawEmail: string) {
  const email = String(rawEmail ?? "")
    .trim()
    .toLowerCase();
  const row = getNlRow(ctx, id);
  const p = parsed(row);
  const groups = cohortMembers(ctx, p.cohorts, row.categoryId);
  let origin: string | null = null;
  let attrs: Record<string, unknown> = {};
  for (const [cohortId, list] of groups) {
    const m = list.find((x) => x.email === email);
    if (m) {
      origin = cohortId;
      attrs = m.attrs;
      break;
    }
  }
  if (!origin) throw new UserError(ERR.contactNotFound, 404);
  const cohort = p.cohorts.find((c) => c.id === origin)!;
  const h = holdoutState(ctx, id, groups);
  const holdout = h.emails.has(email);
  const versionCohortId = holdout ? HOLDOUT.cohortId : origin;
  const item = listVersions(ctx, id).find((x) => x.cohort.id === versionCohortId);
  const dues = computeDues(ctx, [{ email, cohortId: versionCohortId, originCohortId: origin }], getOptions(ctx, id));
  const due = dues.get(email) ?? null;
  const skipped = !!cohort.skip || !!cohort.refused;
  if (!item?.version || skipped) {
    return {
      email,
      originCohortId: origin,
      originName: cohort.name,
      versionCohortId,
      versionName: nameOf(p.cohorts, versionCohortId),
      holdout,
      skipped,
      due,
      subject: "",
      previewHtml: "",
      ruleText: item?.cohort.ruleText ?? "",
    };
  }
  const setup = sendSetup(ctx);
  const content = item.version.content;
  const vars = varsFor(
    findTags(JSON.stringify(content)).map((t) => t.name),
    attrs as any,
    email,
  );
  const fin = finalizeVersion(setup, item.version.render, cohortLanguage(item.cohort, p.brief), vars);
  return {
    email,
    originCohortId: origin,
    originName: cohort.name,
    versionCohortId,
    versionName: nameOf(p.cohorts, versionCohortId),
    holdout,
    skipped,
    due,
    subject: personalize(content.subject, vars, false),
    previewHtml: fin.previewHtml,
    ruleText: holdout ? item.cohort.ruleText : p.cohorts.length ? (groups.size ? item.cohort.ruleText : "") : "",
  };
}
