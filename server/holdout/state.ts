import { HOLDOUT_TEXT } from "../../shared/messages.js";
import { languageOf } from "../../shared/locales.js";
import { COHORTS, HOLDOUT } from "../../shared/config.js";
import type { Cohort } from "../../shared/types.js";
import type { Ctx } from "../context.js";
import { cohortLanguage } from "../ai/tasks.js";
import { cohortMembers, getNlRow, parsed } from "../newsletters/service.js";
import { getOptions } from "../sending/options.js";
import { holdoutAvailable, inHoldout } from "./draw.js";

// Who gets the single version in a newsletter. Only readers whose version is in the newsletter's main
// language are drawn: the single version is written in that language, and we do not measure
// personalization by sending someone an email in a language that is not theirs.

export function holdoutCohort(angle?: string): Cohort {
  return {
    id: HOLDOUT.cohortId,
    name: HOLDOUT_TEXT.name,
    rule: { groups: [] },
    angle: angle ?? HOLDOUT_TEXT.angle,
    isFallback: false,
    skip: false,
  };
}

// Languages: read on each use (language of the request).
export const holdoutRuleText = () => HOLDOUT_TEXT.rule;

export interface HoldoutState {
  available: boolean;
  enabled: boolean;
  active: boolean;
  share: number;
  windowDays: number;
  seed: string;
  audience: number;
  count: number;
  emails: Set<string>;
  // Per source group: how many of its readers get the single version.
  byCohort: Record<string, number>;
  mainLanguage: string;
}

export function holdoutState(ctx: Ctx, newsletterId: string, members?: Map<string, { email: string }[]>): HoldoutState {
  const row = getNlRow(ctx, newsletterId);
  const p = parsed(row);
  const o = getOptions(ctx, newsletterId);
  const mainLanguage = p.brief.languages[0] ?? languageOf(ctx.workspace.language);
  const groups = members ?? (p.cohorts.length ? cohortMembers(ctx, p.cohorts, row.categoryId) : new Map());
  const sending = p.cohorts.filter((c) => !c.skip && !c.refused);
  let audience = 0;
  for (const c of sending) audience += groups.get(c.id)?.length ?? 0;
  const available = p.cohorts.length > 0 && holdoutAvailable(audience);
  const active = available && o.holdout.enabled;
  const emails = new Set<string>();
  const byCohort: Record<string, number> = {};
  if (active) {
    for (const c of sending) {
      if (cohortLanguage(c, p.brief) !== mainLanguage) continue;
      for (const m of groups.get(c.id) ?? []) {
        if (inHoldout(o.holdout.seed, m.email, o.holdout.share)) {
          emails.add(m.email);
          byCohort[c.id] = (byCohort[c.id] ?? 0) + 1;
        }
      }
    }
  }
  return {
    available,
    enabled: o.holdout.enabled,
    active,
    share: o.holdout.share,
    windowDays: o.holdout.windowDays,
    seed: o.holdout.seed,
    audience,
    count: emails.size,
    emails,
    byCohort,
    mainLanguage,
  };
}
void COHORTS;
