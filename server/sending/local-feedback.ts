import { LOCAL_SENDING, TIME } from "../../shared/config.js";
import { REASON } from "../../shared/messages.js";
import { systemContext } from "../accounts/service.js";
import { BUILDING_SHOWCASES } from "../db/scope.js";
import type { Ctx, Services } from "../context.js";
import type { TestCheck } from "../connectors/types.js";
import { platformSpec } from "../../shared/integrations.js";
import { readSetting, writeSetting } from "../instance/settings.js";
import { invalidateAudience } from "../audience/service.js";
import { addExclusionRows } from "../exclusions/service.js";
import { syncAddressBook } from "../subscribers/service.js";
import { sendSetup } from "./prepare.js";
import { localCoverage } from "./local-address.js";

// Local edition without a public address: what the provider's notifications would have brought, read back through
// its API (delivery.withoutPublicAddress). The people who unsubscribed on the provider's page become unsubscribed
// everywhere in Mailfit; hard bounces and complaints join the exclusions. Exclusions are only ever added: a later
// read never resubscribes anyone.

type PollState = Record<string, { suppressionsAt: string }>;

function covered(ctx: Ctx) {
  const setup = sendSetup(ctx);
  const direct = setup.connector?.direct;
  if (!setup.row || !direct || platformSpec(setup.row.provider)?.example) return null;
  const coverage = localCoverage(ctx, setup.row.provider);
  if (!coverage?.unsubscribe && coverage?.bounces !== "polled") return null;
  return { setup, direct, coverage };
}

export async function pollLocalFeedback(ctx: Ctx): Promise<{ unsubscribed: number; bounced: number; complained: number } | null> {
  const c = covered(ctx);
  if (!c) return null;
  const { setup, direct, coverage } = c;
  const out = { unsubscribed: 0, bounced: 0, complained: 0 };
  if (coverage.unsubscribe && direct.hostedUnsubscribes)
    out.unsubscribed = addExclusionRows(ctx, "unsubscribed", await direct.hostedUnsubscribes(setup.config, ctx.deps), setup.row!.provider);
  if (coverage.bounces === "polled" && direct.suppressions) {
    const state = readSetting<PollState>(ctx.db, "localFeedback") ?? {};
    const key = setup.row!.id;
    const startedAt = ctx.deps.now();
    // From the last read, minus one interval: an address SES adds late is never skipped (adding twice does nothing).
    const last = state[key]?.suppressionsAt ? new Date(Date.parse(state[key].suppressionsAt) - LOCAL_SENDING.pollMinutes * TIME.minuteMs) : undefined;
    const found = await direct.suppressions(setup.config, ctx.deps, last);
    out.bounced = addExclusionRows(
      ctx,
      "bounced",
      found.filter((f) => f.reason === "bounced").map((f) => f.email),
      REASON.bounce,
    );
    out.complained = addExclusionRows(
      ctx,
      "complained",
      found.filter((f) => f.reason === "complained").map((f) => f.email),
      REASON.complaint,
    );
    writeSetting(ctx.db, "localFeedback", { ...state, [key]: { suppressionsAt: startedAt.toISOString() } }, { masterKey: "", now: startedAt });
  }
  if (out.unsubscribed || out.bounced || out.complained) {
    syncAddressBook(ctx);
    invalidateAudience(ctx.workspace.id);
  }
  return out;
}

// Provider settings that the coverage needs (contact list, Easy DKIM, suppression list), for the sender's domain.
// Kept LOCAL_SENDING.readinessCacheMinutes for transactional emails and workflow steps; a newsletter reads them again.
const readiness = new Map<string, { at: number; checks: TestCheck[] }>();

export async function localReadiness(ctx: Ctx, fromEmail: string, fresh = false): Promise<TestCheck[] | null> {
  const c = covered(ctx);
  if (!c?.direct.localReadiness) return null;
  const key = `${c.setup.row!.id}:${c.setup.row!.configEnc.slice(-24)}:${fromEmail.toLowerCase()}`;
  const kept = readiness.get(key);
  const now = ctx.deps.now().getTime();
  if (!fresh && kept && now - kept.at < LOCAL_SENDING.readinessCacheMinutes * TIME.minuteMs) return kept.checks;
  let checks: TestCheck[];
  try {
    checks = await c.direct.localReadiness(c.setup.config, ctx.deps, { fromEmail });
  } catch {
    checks = [{ id: "localProviderUnreadable", level: "error", vars: { what: c.setup.row!.label } }];
  }
  readiness.set(key, { at: now, checks });
  return checks;
}

// Background loop (local edition): each workspace whose sending tool is covered is read every pollMinutes.
let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

export async function runLocalFeedback(s: Services): Promise<void> {
  if (running) return;
  running = true;
  try {
    const rows = s.db.$client
      .prepare(`SELECT DISTINCT workspace_id AS ws FROM connections WHERE kind = 'platform' AND status = 'ok' AND workspace_id NOT IN ${BUILDING_SHOWCASES}`)
      .all() as {
      ws: string;
    }[];
    for (const r of rows) {
      const ctx = systemContext(s, r.ws, "system");
      if (!ctx) continue;
      await pollLocalFeedback(ctx).catch((e) => console.error("Relevé du logiciel d'envoi :", (e as Error).message));
    }
  } finally {
    running = false;
  }
}

export function startLocalFeedback(s: Services) {
  if (timer) return;
  timer = setInterval(() => void runLocalFeedback(s), LOCAL_SENDING.pollMinutes * TIME.minuteMs);
  timer.unref?.();
}
