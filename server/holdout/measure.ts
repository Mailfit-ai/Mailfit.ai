import { HOLDOUT } from "../../shared/config.js";

// Decision rule: personalized versions against the single version, on a given measure.
// Never a flattering number on noise:
// - without enough people on each side and enough responses, no conclusion (we say what is missing);
// - the difference is only declared if it is clear (two-proportion test, two-sided);
// - the multiplier is only given if the single version has enough responses for a ratio to make sense.

export interface Arm {
  n: number;
  conversions: number;
}

type Verdict = "insufficient" | "better" | "worse" | "noDifference";

export interface Comparison {
  verdict: Verdict;
  personalized: { n: number; conversions: number; rate: number };
  holdout: { n: number; conversions: number; rate: number };
  // Difference in points (personalized minus single version), only when not "insufficient".
  gapPoints: number | null;
  ratio: number | null;
  z: number | null;
  // What is missing to conclude ("insufficient" verdict).
  missing: { holdoutPeople?: number; personalizedPeople?: number; conversions?: number } | null;
}

export function compare(personalized: Arm, holdout: Arm, rule = HOLDOUT): Comparison {
  const rate = (a: Arm) => (a.n > 0 ? a.conversions / a.n : 0);
  const p = { ...personalized, rate: rate(personalized) };
  const h = { ...holdout, rate: rate(holdout) };
  const missing: NonNullable<Comparison["missing"]> = {};
  if (h.n < rule.minPerArm) missing.holdoutPeople = rule.minPerArm - h.n;
  if (p.n < rule.minPerArm) missing.personalizedPeople = rule.minPerArm - p.n;
  const total = p.conversions + h.conversions;
  if (total < rule.minConversions) missing.conversions = rule.minConversions - total;
  if (Object.keys(missing).length) return { verdict: "insufficient", personalized: p, holdout: h, gapPoints: null, ratio: null, z: null, missing };
  const pooled = total / (p.n + h.n);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / p.n + 1 / h.n));
  const z = se > 0 ? (p.rate - h.rate) / se : 0;
  const verdict: Verdict = Math.abs(z) < rule.zCritical ? "noDifference" : z > 0 ? "better" : "worse";
  const ratio = verdict === "better" && h.conversions >= rule.minHoldoutConversionsForRatio && h.rate > 0 ? Math.round((p.rate / h.rate) * 10) / 10 : null;
  return { verdict, personalized: p, holdout: h, gapPoints: Math.round((p.rate - h.rate) * 1000) / 10, ratio, z: Math.round(z * 100) / 100, missing: null };
}

// The same decision over several newsletters, each one a stratum (Cochran-Mantel-Haenszel): readers and responses of
// both sides are added up for the thresholds (same HOLDOUT rule, on the totals), and the test compares each newsletter's
// versions with its own single version, so that a send with a different base rate does not bias the result.
// Rates are standardized with the Mantel-Haenszel weights (w = n1·n2 / N per newsletter): their difference is the
// Mantel-Haenszel risk difference and their quotient the Mantel-Haenszel risk ratio, so the rates, the gap in points
// and the multiplier shown always agree. A newsletter without readers on one side does not count.
export function comparePooled(strata: { personalized: Arm; holdout: Arm }[], rule = HOLDOUT): Comparison & { newsletters: number } {
  const used = strata.filter((s) => s.personalized.n > 0 && s.holdout.n > 0);
  const sum = (f: (s: (typeof used)[number]) => number) => used.reduce((a, s) => a + f(s), 0);
  const tp = { n: sum((s) => s.personalized.n), conversions: sum((s) => s.personalized.conversions) };
  const th = { n: sum((s) => s.holdout.n), conversions: sum((s) => s.holdout.conversions) };
  const crude = compare(tp, th, rule);
  if (crude.verdict === "insufficient") return { ...crude, newsletters: used.length };
  let wSum = 0;
  let wP = 0;
  let wH = 0;
  let observedMinusExpected = 0;
  let variance = 0;
  for (const { personalized: a, holdout: c } of used) {
    const n = a.n + c.n;
    const m = a.conversions + c.conversions;
    const w = (a.n * c.n) / n;
    wSum += w;
    wP += (w * a.conversions) / a.n;
    wH += (w * c.conversions) / c.n;
    observedMinusExpected += a.conversions - (a.n * m) / n;
    if (n > 1) variance += (a.n * c.n * m * (n - m)) / (n * n * (n - 1));
  }
  const pRate = wP / wSum;
  const hRate = wH / wSum;
  const z = variance > 0 ? observedMinusExpected / Math.sqrt(variance) : 0;
  const verdict: Comparison["verdict"] = Math.abs(z) < rule.zCritical ? "noDifference" : z > 0 ? "better" : "worse";
  const ratio = verdict === "better" && th.conversions >= rule.minHoldoutConversionsForRatio && hRate > 0 ? Math.round((pRate / hRate) * 10) / 10 : null;
  return {
    verdict,
    personalized: { ...tp, rate: pRate },
    holdout: { ...th, rate: hRate },
    // "|| 0": no "-0" when the newsletters cancel out.
    gapPoints: Math.round((pRate - hRate) * 1000) / 10 || 0,
    ratio,
    z: Math.round(z * 100) / 100 || 0,
    missing: null,
    newsletters: used.length,
  };
}
