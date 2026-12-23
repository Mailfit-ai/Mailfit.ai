import { fmt, t } from "../i18n";
import type { NewsletterOptions } from "./versions-api";

// Text under the single version switch. "Does not count in your versions of the month" only where versions have a
// monthly cap (EDITION_CAPABILITIES.personalizationLimits): the self-hosted edition has none.
export function holdoutHint(info: NewsletterOptions["holdoutInfo"], drawn: number | undefined, capped: boolean): string {
  const H = t.versions.holdout;
  if (!info.available) return fmt(H.unavailable, { n: info.minAudience });
  const hint = fmt(H.hint, { n: drawn ?? info.count });
  return capped && !info.countsInQuota ? `${hint} ${H.notCounted}` : hint;
}
