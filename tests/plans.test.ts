import { describe, expect, it } from "vitest";
import { aiCallsPerMonth, DEFAULT_PLAN, nextPlanOf, PLAN_ALIASES, planOf, PLANS } from "../shared/config.js";

describe("plan grid", () => {
  // Only test that pins the price grid validated on 27/12/2026: the others read the table.
  it("current grid: volumes and monthly prices excluding tax", () => {
    expect(PLANS.map((p) => [p.id, p.personalizationsPerMonth, p.priceMonthlyEurHT])).toEqual([
      ["free", 10, 0],
      ["v20", 500, 39],
      ["v50", 1500, 79],
      ["v100", 3000, 129],
      ["v400", 10000, 299],
      ["v800", 20000, 490],
      ["v2000", 50000, 990],
    ]);
  });

  it("a single free plan, assigned by default; the others are paid", () => {
    expect(PLANS.filter((p) => p.free).map((p) => p.id)).toEqual([DEFAULT_PLAN]);
    for (const p of PLANS) expect(p.free ? p.priceMonthlyEurHT === 0 : p.priceMonthlyEurHT > 0).toBe(true);
  });

  it("the price of one personalization goes down from one paid plan to the next", () => {
    const unit = PLANS.filter((p) => !p.free).map((p) => p.priceMonthlyEurHT / p.personalizationsPerMonth);
    for (let i = 1; i < unit.length; i++) expect(unit[i]).toBeLessThan(unit[i - 1]);
  });

  it("adaptations per day: a safety cap per plan, never lower on a larger plan", () => {
    expect(PLANS.filter((p) => !p.free).map((p) => [p.personalizationsPerMonth, p.adaptationCallsPerDay])).toEqual([
      [500, 500],
      [1500, 1000],
      [3000, 1000],
      [10000, 1000],
      [20000, 2000],
      [50000, 5000],
    ]);
  });

  it("volumes and AI call cap grow with the plan; the cap comes from the table", () => {
    for (let i = 1; i < PLANS.length; i++) {
      expect(PLANS[i].personalizationsPerMonth).toBeGreaterThan(PLANS[i - 1].personalizationsPerMonth);
      expect(aiCallsPerMonth(PLANS[i])).toBeGreaterThan(aiCallsPerMonth(PLANS[i - 1]));
    }
    for (const p of PLANS) expect(aiCallsPerMonth(p)).toBe(p.aiCallsPerMonth);
  });

  it("higher plan: the next one, none after the largest", () => {
    for (let i = 0; i < PLANS.length - 1; i++) expect(nextPlanOf(PLANS, PLANS[i].id)?.id).toBe(PLANS[i + 1].id);
    expect(nextPlanOf(PLANS, PLANS[PLANS.length - 1].id)).toBeNull();
    expect(nextPlanOf(PLANS, "inconnue")).toBeNull();
  });

  it("an account left on a withdrawn plan is read as an existing plan at the same price or better", () => {
    for (const [old, now] of Object.entries(PLAN_ALIASES)) {
      expect(PLANS.some((p) => p.id === old)).toBe(false);
      expect(planOf(old).id).toBe(now);
    }
    expect(planOf("inconnue").id).toBe(DEFAULT_PLAN);
    expect(planOf(null).id).toBe(DEFAULT_PLAN);
  });
});
