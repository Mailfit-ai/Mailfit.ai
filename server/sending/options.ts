import { FIELD_NAMES } from "../../shared/messages.js";
import { eq } from "drizzle-orm";
import { HOLDOUT, TIMING, type TimingMode } from "../../shared/config.js";
import { ERR } from "../../shared/messages.js";
import { T } from "../db/scope.js";
import { UserError, type Ctx } from "../context.js";
import { withoutVersionCount } from "../versions/count-text.js";
import { nowIso } from "../lib/time.js";

// Send settings of a newsletter: wanted number of versions, single version, each recipient's own send time.
// One row per newsletter, created on first read with the configuration's default values.

export interface AxisChoice {
  ids: string[];
  reason: string;
  by: "ai" | "client";
  // Other axes seen by the AI for this message: its reason, and why it discards some of them.
  alternatives: { id: string; reason: string; discarded: boolean }[];
}

export interface NewsletterOptions {
  axis: AxisChoice | null;
  countReason: string | null;
  versionTarget: number | null;
  holdout: { enabled: boolean; share: number; seed: string; windowDays: number };
  timing: { mode: TimingMode; localTime: string; localDay: string | null; bestStart: string | null; bestWindowDays: number };
}

type Row = typeof T.newsletterOptions.$inferSelect;

function view(r: Row): NewsletterOptions {
  return {
    axis: r.axis ? (JSON.parse(r.axis) as AxisChoice) : null,
    countReason: r.countReason,
    versionTarget: r.versionTarget,
    holdout: { enabled: !!r.holdoutEnabled, share: r.holdoutShare / 1000, seed: r.holdoutSeed, windowDays: r.windowDays },
    timing: {
      mode: (TIMING.modes as readonly string[]).includes(r.timingMode) ? (r.timingMode as TimingMode) : "same",
      localTime: r.localTime,
      localDay: r.localDay,
      bestStart: r.bestStart,
      bestWindowDays: r.bestWindowDays,
    },
  };
}

export function getOptions(ctx: Ctx, newsletterId: string): NewsletterOptions {
  let row = ctx.scope.one(T.newsletterOptions, eq(T.newsletterOptions.newsletterId, newsletterId));
  if (!row) {
    // Never settings for a newsletter of another workspace (or one that does not exist): refused, nothing is written.
    if (!ctx.scope.one(T.newsletters, eq(T.newsletters.id, newsletterId))) throw new UserError(ERR.newsletterNotFound, 404);
    ctx.scope.insert(
      T.newsletterOptions,
      {
        newsletterId,
        countReason: null,
        versionTarget: null,
        holdoutEnabled: HOLDOUT.defaultEnabled ? 1 : 0,
        holdoutShare: Math.round(HOLDOUT.defaultShare * 1000),
        holdoutSeed: newsletterId,
        windowDays: HOLDOUT.windowDays,
        timingMode: TIMING.defaultMode,
        localTime: TIMING.defaultLocalTime,
        localDay: null,
        bestStart: null,
        bestWindowDays: TIMING.windowDays,
        axis: null,
        updatedAt: nowIso(),
      },
      { ignoreConflict: true },
    );
    row = ctx.scope.one(T.newsletterOptions, eq(T.newsletterOptions.newsletterId, newsletterId))!;
  }
  return view(row);
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export interface OptionsInput {
  axis?: AxisChoice | null;
  versionTarget?: number | null;
  countReason?: string | null;
  holdout?: { enabled?: boolean; share?: number; windowDays?: number };
  timing?: { mode?: string; localTime?: string; localDay?: string | null; bestStart?: string | null; bestWindowDays?: number };
}

export function setOptions(ctx: Ctx, newsletterId: string, input: OptionsInput): NewsletterOptions {
  const cur = getOptions(ctx, newsletterId);
  const patch: Partial<Row> = { updatedAt: nowIso() };
  // AI reasons without a number of versions: the screen shows the computed one (withoutVersionCount).
  if (input.axis !== undefined)
    patch.axis = input.axis
      ? JSON.stringify({
          ...input.axis,
          reason: withoutVersionCount(input.axis.reason),
          alternatives: (input.axis.alternatives ?? []).map((a) => ({ ...a, reason: withoutVersionCount(a.reason) })),
        })
      : null;
  if (input.versionTarget !== undefined) patch.versionTarget = input.versionTarget === null ? null : Math.round(Number(input.versionTarget));
  if (input.countReason !== undefined) patch.countReason = input.countReason ? withoutVersionCount(String(input.countReason)).slice(0, 400) || null : null;
  const h = input.holdout;
  if (h) {
    if (h.enabled !== undefined) patch.holdoutEnabled = h.enabled ? 1 : 0;
    if (h.share !== undefined) {
      const share = Number(h.share);
      if (!(share >= HOLDOUT.minShare && share <= HOLDOUT.maxShare)) throw new UserError(`${ERR.invalidOption}${FIELD_NAMES.holdoutShare}`);
      patch.holdoutShare = Math.round(share * 1000);
    }
    if (h.windowDays !== undefined) {
      const d = Math.round(Number(h.windowDays));
      if (!(d >= HOLDOUT.windowDaysMin && d <= HOLDOUT.windowDaysMax)) throw new UserError(`${ERR.invalidOption}${FIELD_NAMES.holdoutWindow}`);
      patch.windowDays = d;
    }
  }
  const t = input.timing;
  if (t) {
    if (t.mode !== undefined) {
      if (!(TIMING.modes as readonly string[]).includes(t.mode)) throw new UserError(`${ERR.invalidOption}${FIELD_NAMES.timingMode}`);
      patch.timingMode = t.mode;
    }
    if (t.localTime !== undefined) {
      if (!HHMM.test(t.localTime)) throw new UserError(`${ERR.invalidOption}${FIELD_NAMES.localTime}`);
      patch.localTime = t.localTime;
    }
    if (t.localDay !== undefined) {
      if (t.localDay !== null && !DAY.test(t.localDay)) throw new UserError(`${ERR.invalidOption}${FIELD_NAMES.day}`);
      patch.localDay = t.localDay;
    }
    if (t.bestStart !== undefined) {
      if (t.bestStart !== null && Number.isNaN(Date.parse(t.bestStart))) throw new UserError(`${ERR.invalidOption}${FIELD_NAMES.windowStart}`);
      patch.bestStart = t.bestStart;
    }
    if (t.bestWindowDays !== undefined) {
      const d = Math.round(Number(t.bestWindowDays));
      if (!(d >= TIMING.windowDaysMin && d <= TIMING.windowDaysMax)) throw new UserError(`${ERR.invalidOption}${FIELD_NAMES.sendWindow}`);
      patch.bestWindowDays = d;
    }
  }
  ctx.scope.update(T.newsletterOptions, patch, eq(T.newsletterOptions.newsletterId, newsletterId));
  void cur;
  return getOptions(ctx, newsletterId);
}
