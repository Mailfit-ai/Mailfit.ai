import { describe, expect, it } from "vitest";
import { EDITION_CAPABILITIES } from "../shared/config.js";
import { t } from "../web/src/i18n/index.js";
import { holdoutHint } from "../web/src/lib/holdout-hint.js";

// Texts about the monthly version cap only appear in an edition that has one (EDITION_CAPABILITIES.personalizationLimits).
// The self-hosted edition has no cap: the send window must not say "does not count in your versions of the month".

const info = { available: true, active: true, audience: 2000, count: 100, minAudience: 200, countsInQuota: false };

describe("single version hint and the version cap", () => {
  it("the self-hosted edition has no version cap, the hosted one has", () => {
    expect(EDITION_CAPABILITIES.personalizationLimits).toEqual({ self: false, cloud: true });
  });

  it("without a cap, the hint does not mention the versions of the month", () => {
    const text = holdoutHint(info, 120, false);
    expect(text).toContain("120");
    expect(text).not.toContain(t.versions.holdout.notCounted);
  });

  it("with a cap, the hint says the single version does not count", () => {
    expect(holdoutHint(info, 120, true)).toContain(t.versions.holdout.notCounted);
  });

  it("with a cap, a single version that counts in the quota is not said to be free", () => {
    expect(holdoutHint({ ...info, countsInQuota: true }, 120, true)).not.toContain(t.versions.holdout.notCounted);
  });

  it("an audience too small gives the minimum, in both editions", () => {
    for (const capped of [false, true]) {
      const text = holdoutHint({ ...info, available: false }, undefined, capped);
      expect(text).toContain("200");
      expect(text).not.toContain(t.versions.holdout.notCounted);
    }
  });
});
