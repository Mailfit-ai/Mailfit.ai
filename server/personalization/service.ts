import { AUTOMATION, PERSONALIZATION, TIME, TRUNCATE, type PersonalizationReason } from "../../shared/config.js";
import type { RenderBlock } from "../../shared/types.js";
import type { Ctx, Services } from "../context.js";
import { editionAllows } from "../env.js";
import { loadPrompt, type AiProvider } from "../ai/provider.js";
import { BudgetedProvider } from "../ai/budget.js";
import { PersonalizeSchema } from "../ai/schemas.js";
import { DATA_RULE, dataBlock } from "../ai/untrusted.js";
import { stripForbiddenChars } from "../render/email.js";
import { varsFor } from "../render/merge.js";
import { monthOf, orgPlan, quotaFor } from "../billing/quota.js";
import { tokenId } from "../lib/ids.js";
import { showcaseContent } from "../demo/showcase.js";
import { checkZone, safeValue } from "./check.js";
import { companyFields, readSettings, zonesOf, type PersonalizationSettings, type Zone } from "./settings.js";

// Personalization per person at send time (docs/personalization.md). For a send of a template that opens zones to the
// AI: enough data about the person? Then the fast model adapts the zones (only whitelisted fields, the zone texts, the
// brand's voice and the language leave), the code checks the output, and the email goes out adapted: one personalization of the
// quota.
// Otherwise, or on any problem (AI down, time budget, cap, check refused), the group's version goes out: zero credit,
// reason logged. One journal row per key (API idempotency key, journey step): a replay reuses the same text, never a
// second call nor a second credit, a restart included.

export interface Outcome {
  personalized: boolean;
  reason: PersonalizationReason | null;
  credits: 0 | 1;
}

export interface Decision extends Outcome {
  // Zones of the group's version, and their adapted text (null: the group's version goes out).
  group: Zone[];
  adapted: Zone[] | null;
}

interface VersionLike {
  cohortId: string;
  lang: string;
  content: string;
}

interface Target {
  modelId: string;
  settings: string;
  version: VersionLike;
  email: string;
  attrs: Record<string, unknown>;
  brand: { tone?: string; writingRules?: string; brandName?: string };
}

const fallback = (reason: PersonalizationReason, group: Zone[]): Decision => ({ personalized: false, reason, credits: 0, group, adapted: null });

// ---------- What we know about the person ----------

// Whitelisted fields that can be sent: short values, no link, address, phone number, HTML or instruction.
export function knownValues(ctx: Ctx, settings: PersonalizationSettings, email: string, attrs: Record<string, unknown>) {
  const enriched = ctx.scope.prepare("SELECT attrs FROM enrich_contacts WHERE workspace_id = @ws AND email = @e").get<{ attrs: string }>({ e: email });
  const company = enriched ? (JSON.parse(enriched.attrs) as Record<string, unknown>) : {};
  const all = { ...company, ...attrs };
  const values: Record<string, string> = {};
  for (const f of settings.fields) {
    if (PERSONALIZATION.neverSent.includes(f)) continue;
    const raw = f === "prenom" ? varsFor(["prenom"], all as never, email).prenom : all[f];
    const v = safeValue(raw);
    if (v) values[f] = v;
  }
  const enrichedCompany = Object.entries(company).some(([k, v]) => companyFields.has(k) && v !== null && v !== undefined && v !== "");
  return { values, enrichedCompany };
}

// Order of the contacts offered without a search (preview, "See as"): see PERSONALIZATION.fallbackShown.
export function previewOrder<T extends { enough: boolean }>(rows: T[]): T[] {
  const yes = rows.filter((r) => r.enough);
  const no = rows.filter((r) => !r.enough);
  const n = PERSONALIZATION.fallbackShown;
  return [...yes.slice(0, 1), ...no.slice(0, n), ...yes.slice(1), ...no.slice(n)];
}

export function enoughData(known: ReturnType<typeof knownValues>): boolean {
  const n = Object.keys(known.values).length;
  if (n >= PERSONALIZATION.enough.minKnownFields) return true;
  return PERSONALIZATION.enough.enrichedCompanyCounts && known.enrichedCompany && Object.keys(known.values).some((f) => companyFields.has(f));
}

// ---------- Writing ----------

// Bounded number of calls at once for the whole server, bounded queue (PERSONALIZATION.concurrency, queueMax).
let active = 0;
const waiters: (() => void)[] = [];
class Busy extends Error {}
class Timeout extends Error {}

function release() {
  active--;
  waiters.shift()?.();
}
async function slot(): Promise<void> {
  if (active < PERSONALIZATION.concurrency) {
    active++;
    return;
  }
  if (waiters.length >= PERSONALIZATION.queueMax) throw new Busy();
  await new Promise<void>((resolve) => waiters.push(resolve));
  active++;
}

// Calls in flight right now (tests: the burst never goes beyond the bound).
export function personalizationInFlight(): number {
  return active;
}

// Demo mode: a deterministic adaptation (tests and screenshots), without any call.
function demoZones(zones: Zone[], values: Record<string, string>): Zone[] {
  const v = values.prenom ?? Object.values(values)[0] ?? "";
  const lower = (s: string) => (/^\p{Lu}\p{Ll}/u.test(s) ? s[0].toLowerCase() + s.slice(1) : s);
  return zones.map((z) => ({ id: z.id, text: v ? `${v}, ${lower(z.text)}` : z.text }));
}

function providerOf(ctx: Ctx): AiProvider {
  return ctx.ai instanceof BudgetedProvider ? ctx.ai.outsideMonthlyCap() : ctx.ai;
}

async function writeZones(ctx: Ctx, t: Target, zones: Zone[], values: Record<string, string>): Promise<Zone[]> {
  const provider = providerOf(ctx);
  // Demo: the showcase's recorded adaptations, else the deterministic one.
  if (provider.mode === "demo") return showcaseContent()?.adapt(ctx.deps.demo?.dataset, zones, values) ?? demoZones(zones, values);
  let expired = false;
  let timer: NodeJS.Timeout | undefined;
  const call = async () => {
    await slot();
    try {
      if (expired) throw new Timeout();
      const out = await provider.generate({
        task: "personalize",
        system: `${loadPrompt("personalize")}\n\n${DATA_RULE}`,
        // The person's values are third-party data: in the delimited block, never instructions.
        user: JSON.stringify({
          langue: t.version.lang,
          marque: { nom: t.brand.brandName ?? "", ton: t.brand.tone ?? "", regles: (t.brand.writingRules ?? "").slice(0, TRUNCATE.errorChars) },
          passages: zones,
          personne: dataBlock(values),
        }),
        schema: PersonalizeSchema,
        fast: true,
        language: t.version.lang,
        content: true,
      });
      const parsed = PersonalizeSchema.safeParse(out);
      if (!parsed.success) throw new Error("shape");
      return parsed.data.zones;
    } finally {
      release();
    }
  };
  try {
    return await Promise.race([
      call(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(new Timeout());
        }, PERSONALIZATION.timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Output checked zone by zone; null when refused.
function checked(group: Zone[], out: Zone[], values: Record<string, string>, lang: string): Zone[] | null {
  const byId = new Map(out.map((z) => [z.id, z.text]));
  if (out.length !== group.length || group.some((z) => !byId.has(z.id))) return null;
  const adapted = group.map((z) => ({ id: z.id, text: stripForbiddenChars(String(byId.get(z.id)).trim()) }));
  for (let i = 0; i < group.length; i++) {
    if (checkZone(group[i].text, adapted[i].text, { values: Object.values(values), lang, subject: group[i].id === "subject" })) return null;
  }
  return adapted;
}

// ---------- Caps (hosted edition only) ----------

function capReason(ctx: Ctx): PersonalizationReason | null {
  if (!editionAllows("personalizationLimits")) return null;
  const now = ctx.deps.now();
  const day = `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
  const calls = (
    ctx.db.$client.prepare("SELECT COUNT(*) AS n FROM personalization_log WHERE org_id = ? AND ai_called = 1 AND created_at >= ?").get(ctx.orgId, day) as {
      n: number;
    }
  ).n;
  if (calls >= orgPlan(ctx.db, ctx.orgId, now).adaptationCallsPerDay) return "dailyCap";
  // The quota of the plan, shared with the newsletters and the created emails. Calls still being written are reserved, so
  // a burst cannot go over it (beyond the time budget, a pending row is a pass a restart cut short).
  const since = new Date(now.getTime() - PERSONALIZATION.timeoutMs).toISOString();
  const writing = (
    ctx.db.$client
      .prepare(
        "SELECT COUNT(*) AS n FROM personalization_log WHERE org_id = ? AND status = 'pending' AND ai_called = 1 AND source <> 'test' AND updated_at >= ?",
      )
      .get(ctx.orgId, since) as { n: number }
  ).n;
  return quotaFor(ctx).remaining - writing < 1 ? "noCredit" : null;
}

// ---------- The decision ----------

async function decide(ctx: Ctx, t: Target, opts: { onCall?: () => void; off?: boolean }): Promise<Decision> {
  const settings = readSettings(t.settings);
  const content = JSON.parse(t.version.content) as { subject: string; blocks: RenderBlock[] };
  const group = zonesOf(settings, t.version.cohortId, content);
  if (!settings.enabled) return fallback("off", group);
  if (opts.off) return fallback("disabled", group);
  if (!group.length) return fallback("noZone", group);
  const known = knownValues(ctx, settings, t.email, t.attrs);
  if (!enoughData(known)) return fallback("notEnoughData", group);
  const cap = capReason(ctx);
  if (cap) return fallback(cap, group);
  opts.onCall?.();
  let out: Zone[];
  try {
    out = await writeZones(ctx, t, group, known.values);
  } catch (e) {
    return fallback(e instanceof Timeout ? "timeout" : e instanceof Busy ? "busy" : "aiError", group);
  }
  const adapted = checked(group, out, known.values, t.version.lang);
  if (!adapted) return fallback("checkFailed", group);
  if (adapted.every((z, i) => z.text === group[i].text)) return fallback("unchanged", group);
  return { personalized: true, reason: null, credits: 1, group, adapted };
}

interface LogRow {
  id: string;
  status: string;
  reason: string | null;
  credits: number;
  adapted: string | null;
}

const outcomeOf = (r: LogRow): Outcome => ({
  personalized: r.status === "personalized",
  reason: (r.reason as PersonalizationReason | null) ?? null,
  credits: r.credits ? 1 : 0,
});

// Send of a template (API, MCP, workflow, test): decision written under its key, reused as is on a replay.
export async function personalizeSend(
  ctx: Ctx,
  t: Target,
  opts: { key: string; source: string; sendId: string; runId?: string | null; stepKey?: string | null; off?: boolean },
): Promise<Decision> {
  if (!readSettings(t.settings).enabled) return fallback("off", []);
  const at = () => ctx.deps.now().toISOString();
  const existing = () =>
    ctx.scope
      .prepare("SELECT id, status, reason, credits, adapted FROM personalization_log WHERE workspace_id = @ws AND idem_key = @k")
      .get<LogRow>({ k: opts.key });
  const reuse = (r: LogRow): Decision => {
    ctx.scope
      .prepare("UPDATE personalization_log SET send_id = @s, updated_at = @at WHERE workspace_id = @ws AND id = @id")
      .run({ s: opts.sendId, at: at(), id: r.id });
    const adapted = r.status === "personalized" && r.adapted ? (JSON.parse(r.adapted) as { zones: Zone[] }).zones : null;
    return { ...outcomeOf(r), group: [], adapted };
  };
  const before = existing();
  if (before && before.status !== "pending") return reuse(before);
  if (before) {
    // A pass stopped in the middle (restart during the call): no second call, the group's version.
    ctx.scope
      .prepare(
        "UPDATE personalization_log SET status = 'fallback', reason = 'interrupted', credits = 0, updated_at = @at WHERE workspace_id = @ws AND id = @id",
      )
      .run({ at: at(), id: before.id });
    return reuse({ ...before, status: "fallback", reason: "interrupted", credits: 0 });
  }
  const id = tokenId("pzl");
  const inserted = ctx.scope
    .prepare(
      `INSERT OR IGNORE INTO personalization_log (id, workspace_id, org_id, idem_key, send_id, model_id, cohort_id, email, source, run_id, step_key, status, created_at, updated_at)
       VALUES (@id, @ws, @org, @k, @s, @m, @c, @e, @src, @run, @step, 'pending', @at, @at)`,
    )
    .run({
      id,
      org: ctx.orgId,
      k: opts.key,
      s: opts.sendId,
      m: t.modelId,
      c: t.version.cohortId,
      e: t.email,
      src: opts.source,
      run: opts.runId ?? null,
      step: opts.stepKey ?? null,
      at: at(),
    });
  if (inserted.changes !== 1) {
    const other = existing();
    if (other) return reuse(other);
  }
  const d = await decide(ctx, t, {
    off: opts.off,
    onCall: () =>
      ctx.scope.prepare("UPDATE personalization_log SET ai_called = 1, updated_at = @at WHERE workspace_id = @ws AND id = @id").run({ id, at: at() }),
  });
  // A test send ("send me this try") is never counted.
  const credits = d.personalized && opts.source !== "test" ? 1 : 0;
  ctx.scope
    .prepare("UPDATE personalization_log SET status = @st, reason = @r, credits = @cr, adapted = @a, updated_at = @at WHERE workspace_id = @ws AND id = @id")
    .run({
      id,
      st: d.personalized ? "personalized" : "fallback",
      r: d.reason,
      cr: credits,
      a: d.adapted ? JSON.stringify({ group: d.group, zones: d.adapted }) : null,
      at: at(),
    });
  return { ...d, credits };
}

// Preview (template screen, workflow simulation): same decision, never a credit. The call counts in the daily safety cap.
export async function personalizePreview(ctx: Ctx, t: Target): Promise<Decision> {
  let id: string | null = null;
  const d = await decide(ctx, t, {
    // The shared showcase is read-only and its AI replays recorded answers: nothing to count.
    onCall: () => {
      if (ctx.showcase) return;
      id = tokenId("pzl");
      const at = ctx.deps.now().toISOString();
      ctx.scope
        .prepare(
          `INSERT INTO personalization_log (id, workspace_id, org_id, idem_key, model_id, cohort_id, email, source, status, ai_called, created_at, updated_at)
           VALUES (@id, @ws, @org, @k, @m, @c, @e, 'preview', 'preview', 1, @at, @at)`,
        )
        .run({ id, org: ctx.orgId, k: `preview:${id}`, m: t.modelId, c: t.version.cohortId, e: t.email, at });
    },
  });
  return { ...d, credits: 0 };
}

// ---------- Counters, results, trace ----------

const COUNTED = "source NOT IN ('preview', 'test') AND status IN ('personalized', 'fallback')";

// This month in the workspace: emails personalized, sent as the group's version, credits.
export function monthCounter(ctx: Ctx) {
  const start = `${monthOf(ctx.deps.now())}-01T00:00:00.000Z`;
  const r = ctx.scope
    .prepare(
      `SELECT COALESCE(SUM(status = 'personalized'), 0) AS personalized, COALESCE(SUM(status = 'fallback'), 0) AS fallback, COALESCE(SUM(credits), 0) AS credits
       FROM personalization_log WHERE workspace_id = @ws AND created_at >= @since AND ${COUNTED}`,
    )
    .get<{ personalized: number; fallback: number; credits: number }>({ since: start })!;
  return { month: monthOf(ctx.deps.now()), ...r };
}

function totals(ctx: Ctx, where: string, p: Record<string, unknown>) {
  const rows = ctx.scope
    .prepare(
      `SELECT status, reason, COUNT(*) AS n, COALESCE(SUM(credits), 0) AS credits FROM personalization_log WHERE workspace_id = @ws AND ${where} AND ${COUNTED} GROUP BY status, reason`,
    )
    .all<{ status: string; reason: string | null; n: number; credits: number }>(p);
  const personalized = rows.filter((r) => r.status === "personalized").reduce((a, r) => a + r.n, 0);
  const fallbackN = rows.filter((r) => r.status === "fallback").reduce((a, r) => a + r.n, 0);
  return {
    personalized,
    fallback: fallbackN,
    share: personalized + fallbackN ? personalized / (personalized + fallbackN) : null,
    credits: rows.reduce((a, r) => a + r.credits, 0),
    reasons: Object.fromEntries(rows.filter((r) => r.status === "fallback").map((r) => [r.reason ?? "off", r.n])),
  };
}

export const templatePersonalization = (ctx: Ctx, modelId: string) => totals(ctx, "model_id = @m", { m: modelId });

export function workflowPersonalization(ctx: Ctx, workflowId: string) {
  const sub = "run_id IN (SELECT id FROM workflow_runs WHERE workspace_id = @ws AND workflow_id = @wf)";
  const steps = ctx.scope
    .prepare(
      `SELECT step_key AS step, COALESCE(SUM(status = 'personalized'), 0) AS n FROM personalization_log WHERE workspace_id = @ws AND ${sub} AND ${COUNTED} GROUP BY step_key`,
    )
    .all<{ step: string; n: number }>({ wf: workflowId });
  return { ...totals(ctx, sub, { wf: workflowId }), steps: Object.fromEntries(steps.map((s) => [s.step, s.n])) };
}

// Decision of each send of a list (send log of a template).
export function outcomesOf(ctx: Ctx, sendIds: string[]): Map<string, Outcome & { traced: boolean }> {
  const out = new Map<string, Outcome & { traced: boolean }>();
  if (!sendIds.length) return out;
  const rows = ctx.scope
    .prepare(
      `SELECT send_id AS sendId, id, status, reason, credits, adapted FROM personalization_log WHERE workspace_id = @ws AND send_id IN (SELECT value FROM json_each(@ids))`,
    )
    .all<LogRow & { sendId: string }>({ ids: JSON.stringify(sendIds) });
  for (const r of rows) out.set(r.sendId, { ...outcomeOf(r), traced: !!r.adapted });
  return out;
}

// What was sent to one person: the adapted zones next to the group's, while the events are kept.
export function traceOf(ctx: Ctx, sendId: string) {
  const r = ctx.scope
    .prepare("SELECT status, reason, credits, adapted, created_at AS at, email FROM personalization_log WHERE workspace_id = @ws AND send_id = @s")
    .get<LogRow & { at: string; email: string }>({ s: sendId });
  if (!r) return null;
  const kept = r.adapted ? (JSON.parse(r.adapted) as { group: Zone[]; zones: Zone[] }) : null;
  return { ...outcomeOf(r), at: r.at, email: r.email, group: kept?.group ?? [], adapted: kept?.zones ?? null };
}

// Retention: the text sent to each person is kept as long as the events (the counts stay).
export function prunePersonalization(s: Pick<Services, "db" | "deps">): number {
  const before = new Date(s.deps.now().getTime() - AUTOMATION.events.keepDays * TIME.dayMs).toISOString();
  return s.db.$client
    .prepare(
      `UPDATE personalization_log SET adapted = NULL WHERE rowid IN (SELECT rowid FROM personalization_log WHERE adapted IS NOT NULL AND created_at < ? LIMIT ?)`,
    )
    .run(before, AUTOMATION.events.pruneBatch).changes;
}
