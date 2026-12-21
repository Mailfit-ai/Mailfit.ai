import { describe, expect, it } from "vitest";
import {
  absorbSmallCohorts,
  assign,
  evalPredicate,
  makeFallback,
  mergeCohorts,
  moveCohort,
  removeCohort,
  ruleText,
  withFallbackLast,
  type Profile,
} from "../server/cohorts/engine.js";
import type { Cohort } from "../shared/types.js";
import { generateExamplePeople } from "../server/data/example.js";
import { EXAMPLE } from "../shared/config.js";
import { mergeSources } from "../server/cohorts/profiles.js";

const NOW = new Date("2026-12-21T09:00:00Z");

function c(id: string, groups: Cohort["rule"]["groups"]): Cohort {
  return { id, name: id, rule: { groups }, angle: "", isFallback: false, skip: false };
}

const COHORTS: Cohort[] = [
  c("resilies", [[{ attr: "subscription_status", op: "eq", values: ["canceled"] }]]),
  c("equipes", [
    [
      { attr: "plan", op: "eq", values: ["Équipe"] },
      { attr: "subscription_status", op: "in", values: ["active", "past_due"] },
    ],
  ]),
  c("actifs-pro", [
    [
      { attr: "plan", op: "eq", values: ["Pro"] },
      { attr: "subscription_status", op: "eq", values: ["active"] },
    ],
  ]),
  c("actifs", [[{ attr: "subscription_status", op: "eq", values: ["active"] }]]),
  c("inactifs", [[{ attr: "last_seen_at", op: "older_than_days", values: ["90"] }]]),
  makeFallback(),
];

function demoProfiles(): Profile[] {
  const people = generateExamplePeople();
  return mergeSources([
    { sourceLabel: "n", records: people.map((p) => ({ email: p.email, attrs: p.newsletter })) },
    { sourceLabel: "c", records: people.filter((p) => p.customer).map((p) => ({ email: p.email, attrs: p.customer! })) },
  ]).profiles;
}

describe("condition evaluation", () => {
  const attrs = { plan: "Grow", total: 120, seen: "2026-12-01T00:00:00Z", flag: true, empty: null };
  it("case-insensitive equality", () => {
    expect(evalPredicate({ attr: "plan", op: "eq", values: ["grow"] }, attrs, NOW)).toBe(true);
    expect(evalPredicate({ attr: "plan", op: "neq", values: ["Grow"] }, attrs, NOW)).toBe(false);
  });
  it("lists", () => {
    expect(evalPredicate({ attr: "plan", op: "in", values: ["Start", "Grow"] }, attrs, NOW)).toBe(true);
    expect(evalPredicate({ attr: "plan", op: "not_in", values: ["Start", "Grow"] }, attrs, NOW)).toBe(false);
  });
  it("numbers", () => {
    expect(evalPredicate({ attr: "total", op: "gt", values: ["100"] }, attrs, NOW)).toBe(true);
    expect(evalPredicate({ attr: "total", op: "lte", values: ["100"] }, attrs, NOW)).toBe(false);
  });
  it("absolute and relative dates", () => {
    expect(evalPredicate({ attr: "seen", op: "before", values: ["2026-12-10"] }, attrs, NOW)).toBe(true);
    expect(evalPredicate({ attr: "seen", op: "within_days", values: ["30"] }, attrs, NOW)).toBe(true);
    expect(evalPredicate({ attr: "seen", op: "older_than_days", values: ["10"] }, attrs, NOW)).toBe(true);
    expect(evalPredicate({ attr: "seen", op: "within_days", values: ["10"] }, attrs, NOW)).toBe(false);
  });
  it('a missing attribute matches only "non renseigné" (not set)', () => {
    expect(evalPredicate({ attr: "empty", op: "neq", values: ["x"] }, attrs, NOW)).toBe(false);
    expect(evalPredicate({ attr: "missing", op: "not_in", values: ["x"] }, attrs, NOW)).toBe(false);
    expect(evalPredicate({ attr: "missing", op: "not_exists", values: [] }, attrs, NOW)).toBe(true);
    expect(evalPredicate({ attr: "plan", op: "exists", values: [] }, attrs, NOW)).toBe(true);
  });
});

describe("split into cohorts", () => {
  const profiles = demoProfiles();

  it("each person is in a single cohort and the sum makes the total", () => {
    const groups = assign(COHORTS, profiles, NOW);
    const seen = new Map<string, number>();
    for (const list of groups.values()) for (const p of list) seen.set(p.email, (seen.get(p.email) ?? 0) + 1);
    expect([...seen.values()].every((n) => n === 1)).toBe(true);
    const sum = [...groups.values()].reduce((a, b) => a + b.length, 0);
    expect(sum).toBe(profiles.length);
    expect(profiles.length).toBe(EXAMPLE.contacts);
  });

  it("the first true rule wins", () => {
    const groups = assign(COHORTS, profiles, NOW);
    // An active Pro matches "actifs-pro" and "actifs": they are in the first one.
    expect(groups.get("actifs")!.some((p) => p.attrs.plan === "Pro")).toBe(false);
    expect(groups.get("actifs-pro")!.length).toBeGreaterThan(0);
  });

  it('"Tous les autres" (Everyone else) always exists, last, even when missing or misplaced', () => {
    const shuffled = [makeFallback(), ...COHORTS.filter((x) => !x.isFallback)];
    const ordered = withFallbackLast(shuffled);
    expect(ordered[ordered.length - 1].isFallback).toBe(true);
    expect(ordered.filter((x) => x.isFallback)).toHaveLength(1);
    const noFallback = assign(
      COHORTS.filter((x) => !x.isFallback),
      profiles,
      NOW,
    );
    expect(noFallback.has("tous-les-autres")).toBe(true);
  });

  it("merging keeps exactly the same people", () => {
    const before = assign(COHORTS, profiles, NOW);
    const merged = mergeCohorts(COHORTS, "actifs", "actifs-pro");
    const after = assign(merged, profiles, NOW);
    expect(after.get("actifs")!.length).toBe(before.get("actifs")!.length + before.get("actifs-pro")!.length);
    expect(ruleText(merged.find((x) => x.id === "actifs")!)).toContain(" ou ");
  });

  it("reordering and deleting keep the sum", () => {
    const moved = moveCohort(COHORTS, "actifs", -1);
    expect(moved.findIndex((x) => x.id === "actifs")).toBe(2);
    const removed = removeCohort(COHORTS, "inactifs");
    const sum = [...assign(removed, profiles, NOW).values()].reduce((a, b) => a + b.length, 0);
    expect(sum).toBe(profiles.length);
    expect(() => removeCohort(COHORTS, "tous-les-autres")).toThrow();
  });

  it('a cohort under the threshold is moved into "Tous les autres"', () => {
    const tiny = [
      c("un-seul", [
        [
          { attr: "city", op: "eq", values: ["Namur"] },
          { attr: "plan", op: "eq", values: ["Équipe"] },
          { attr: "subscription_status", op: "eq", values: ["past_due"] },
        ],
      ]),
      ...COHORTS,
    ];
    const { cohorts, absorbed } = absorbSmallCohorts(tiny, profiles, NOW, 30);
    expect(absorbed).toContain("un-seul");
    expect(cohorts.find((x) => x.id === "un-seul")).toBeUndefined();
    const sum = [...assign(cohorts, profiles, NOW).values()].reduce((a, b) => a + b.length, 0);
    expect(sum).toBe(profiles.length);
  });

  it("the rule reads in French", () => {
    expect(ruleText(COHORTS[1])).toBe("Plan est « Équipe » et statut d'abonnement est « actif » ou « paiement en retard »");
    expect(ruleText(makeFallback())).toMatch(/aucun groupe au-dessus/);
  });
});

// A field whose name has an accent ("métier") is found, whether it is written
// with or without the accent in the rule or in the profile (the contacts import writes "metier").
describe("accented field", () => {
  it('the "métier" rule finds "metier", and the other way round', async () => {
    const { evalPredicate } = await import("../server/cohorts/engine.js");
    const now = new Date("2026-12-22T09:00:00Z");
    const p = (attr: string) => ({ attr, op: "eq" as const, values: ["Plombier"] });
    expect(evalPredicate(p("métier"), { metier: "plombier" }, now)).toBe(true);
    expect(evalPredicate(p("metier"), { métier: "Plombier" }, now)).toBe(true);
    expect(evalPredicate(p("Métier"), { metier: "plombier" }, now)).toBe(true);
    expect(evalPredicate(p("métier"), { metier: "menuisier" }, now)).toBe(false);
    expect(evalPredicate({ attr: "métier", op: "not_exists", values: [] }, { metier: "plombier" }, now)).toBe(false);
  });
});
