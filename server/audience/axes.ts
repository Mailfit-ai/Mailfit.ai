import { AXES } from "../../shared/config.js";
import type { Axis, AxisBucket, Dictionary, Predicate } from "../../shared/types.js";
import { evalPredicate, type Profile } from "../cohorts/engine.js";

// Personalization axes found in the data, with nothing hard-coded per industry:
// - category: a text field with few values that cover most people;
// - place, language: same thing, recognized by their name;
// - yes/no: a boolean;
// - recency: a date, split into "less than N days ago";
// - amount: a number, split into three buckets by quantiles.
// Each bucket carries the exact condition of the cohort engine: the AI can reuse it as is.

function nameHas(name: string, words: readonly string[]): boolean {
  const n = name.toLowerCase();
  return words.some((w) => n.includes(w));
}

function quantile(sorted: number[], q: number): number {
  const i = (sorted.length - 1) * q;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

function round(n: number): number {
  const abs = Math.abs(n);
  const step = abs >= 1000 ? 100 : abs >= 100 ? 10 : 1;
  return Math.round(n / step) * step;
}

function count(profiles: Profile[], p: Predicate, now: Date): number {
  let n = 0;
  for (const x of profiles) if (evalPredicate(p, x.attrs, now)) n++;
  return n;
}

export function detectAxes(dict: Dictionary, profiles: Profile[], now: Date): Axis[] {
  const axes: Axis[] = [];
  for (const e of dict.entries) {
    if (e.pii || e.fillRate < AXES.minFillRate || e.filled === 0) continue;
    const base = { attr: e.name, coverage: e.fillRate, filled: e.filled, sources: e.sources };
    if (e.type === "boolean") {
      const buckets: AxisBucket[] = ["true", "false"].map((v) => {
        const predicate: Predicate = { attr: e.name, op: "eq", values: [v] };
        return { label: { type: "value", value: v }, predicate, count: count(profiles, predicate, now) };
      });
      axes.push({ ...base, kind: "flag", buckets });
      continue;
    }
    if (e.type === "string") {
      const covered = e.topValues.reduce((a, b) => a + b.count, 0);
      if (e.topValues.length < 2 || e.distinct > AXES.maxCategories * 6 || covered / e.filled < AXES.minCategoryCoverage) continue;
      const kind = nameHas(e.name, AXES.placeAttributes) ? "place" : nameHas(e.name, AXES.languageAttributes) ? "language" : "category";
      const buckets: AxisBucket[] = e.topValues.slice(0, AXES.maxCategories).map((v) => ({
        label: { type: "value", value: v.value },
        predicate: { attr: e.name, op: "eq", values: [v.value] },
        count: v.count,
      }));
      axes.push({ ...base, kind, buckets });
      continue;
    }
    if (e.type === "date") {
      const [short, long] = AXES.recencyBucketsDays;
      const preds: [AxisBucket["label"], Predicate][] = [
        [
          { type: "withinDays", days: short },
          { attr: e.name, op: "within_days", values: [String(short)] },
        ],
        [
          { type: "betweenDays", from: short, to: long },
          { attr: e.name, op: "within_days", values: [String(long)] },
        ],
        [
          { type: "olderThanDays", days: long },
          { attr: e.name, op: "older_than_days", values: [String(long)] },
        ],
      ];
      const counts = preds.map(([, p]) => count(profiles, p, now));
      // The middle bucket = less than `long` days, minus the first bucket.
      counts[1] = Math.max(0, counts[1] - counts[0]);
      const kind = nameHas(e.name, AXES.activityHints) ? "activity" : nameHas(e.name, AXES.sinceHints) ? "seniority" : "recency";
      axes.push({
        ...base,
        kind,
        buckets: preds.map(([label, predicate], i) => ({ label, predicate, count: counts[i] })),
      });
      continue;
    }
    if (e.type === "number") {
      const nums = profiles
        .map((p) => p.attrs[e.name])
        .filter((v): v is number => typeof v === "number" && Number.isFinite(v))
        .sort((a, b) => a - b);
      if (nums.length < 3 || nums[0] === nums[nums.length - 1]) continue;
      const low = round(quantile(nums, 1 / 3));
      const high = round(quantile(nums, 2 / 3));
      if (low >= high) continue;
      const preds: [AxisBucket["label"], Predicate][] = [
        [
          { type: "below", value: low },
          { attr: e.name, op: "lt", values: [String(low)] },
        ],
        [
          { type: "between", from: low, to: high },
          { attr: e.name, op: "gte", values: [String(low)] },
        ],
        [
          { type: "atLeast", value: high },
          { attr: e.name, op: "gte", values: [String(high)] },
        ],
      ];
      const counts = preds.map(([, p]) => count(profiles, p, now));
      counts[1] = Math.max(0, counts[1] - counts[2]);
      axes.push({ ...base, kind: "amount", buckets: preds.map(([label, predicate], i) => ({ label, predicate, count: counts[i] })) });
    }
  }
  return axes.sort((a, b) => b.coverage - a.coverage || a.attr.localeCompare(b.attr));
}
