import { DEMO, TIME } from "../../shared/config.js";
import { COUNTRIES, FIRST_NAMES, LAST_NAMES, MODULES, OFFERS, STATUS_WEIGHTS, TRADES, USAGE_LEVELS } from "./data.js";
import { seededRandom } from "../lib/random.js";

// The simulated customer base of Atelier Nordaline, the same on each call (fixed seed), dated relative
// to the demo's reference date. Each simulator (Resend, Stripe, PostHog, product database) reads this
// list and shows, at the instant "now", only what already existed: the customer base grows, subscriptions
// end, so successive graph snapshots see movements.

function pick<T extends { weight: number }>(r: () => number, list: readonly T[]): T {
  const total = list.reduce((a, x) => a + x.weight, 0);
  let x = r() * total;
  for (const it of list) {
    x -= it.weight;
    if (x <= 0) return it;
  }
  return list[list.length - 1];
}

const between = (r: () => number, [lo, hi]: readonly [number, number]) => lo + Math.floor(r() * (hi - lo + 1));
const ascii = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

export interface DemoPerson {
  index: number;
  email: string;
  firstName: string;
  lastName: string;
  country: string;
  tz: string;
  city: string;
  trade: string;
  seats: number;
  language: string;
  // Absolute dates (ms).
  subscribedAt: number;
  customerSince: number | null;
  canceledAt: number | null;
  // Signup removed at the sending provider before the demo starts (already unsubscribed).
  providerUnsubscribedAt: number | null;
  status: "active" | "trialing" | "past_due" | "canceled" | "prospect";
  plan: string | null;
  interval: "month" | "year" | null;
  monthly: number;
  modules: string[];
  usage: (typeof USAGE_LEVELS)[number]["level"];
  events30: number;
  recencyDays: number;
  peakHour: number;
  weekendShare: number;
  quotes30: number;
  projects: number;
}

let cache: { key: string; people: DemoPerson[] } | null = null;

export function demoPeople(referenceAt: string, count: number = DEMO.contacts): DemoPerson[] {
  const key = `${referenceAt}|${count}`;
  if (cache?.key === key) return cache.people;
  const ref = Date.parse(referenceAt);
  const people: DemoPerson[] = [];
  const used = new Set<string>();
  for (let i = 0; i < count; i++) {
    const r = seededRandom(DEMO.seed + i * 7919);
    const firstName = FIRST_NAMES[Math.floor(r() * FIRST_NAMES.length)];
    const lastName = LAST_NAMES[Math.floor(r() * LAST_NAMES.length)];
    const trade = pick(r, TRADES);
    const country = pick(r, COUNTRIES);
    const city = country.cities[Math.floor(r() * country.cities.length)];
    // Address: personal (@example.com) or workshop (reserved subdomain of example.org).
    let email: string;
    if (r() < 0.55) email = `${ascii(firstName)}.${ascii(lastName)}@${DEMO.personalDomain}`;
    else email = `${ascii(firstName)}@${trade.slug}-${ascii(lastName)}.${DEMO.companyDomainSuffix}`;
    for (let n = 2; used.has(email); n++) email = email.replace(/(\d*)@/, `${n}@`);
    used.add(email);
    const status = pick(r, STATUS_WEIGHTS).status;
    const usage = pick(r, USAGE_LEVELS);
    // Seniority: many recent customers, a long tail up to four years.
    const ageRoll = Math.round(Math.pow(r(), 1.6) * 1400) + 3;
    // A trial lasts fourteen days at most.
    const ageDays = status === "trialing" ? 1 + (ageRoll % (TRIAL_DAYS - 1)) : ageRoll;
    const customerSince = status === "prospect" ? null : ref - ageDays * TIME.dayMs;
    // Newsletter signup: when the account is opened, or earlier for a prospect.
    const subscribedAt = customerSince !== null ? customerSince - between(r, [0, 20]) * TIME.dayMs : ref - (Math.round(r() * 700) + 2) * TIME.dayMs;
    const seatsBand = trade.label === "Architecture d'intérieur" || r() < 0.35 ? 0 : r() < 0.82 ? 1 : 2;
    const offer = OFFERS[seatsBand];
    const seats = between(r, offer.seats);
    const interval = status === "prospect" ? null : r() < 0.3 ? "year" : "month";
    // Cancellation: within the last four months for some, older for the rest.
    let canceledAt: number | null = null;
    if (status === "canceled" && customerSince !== null) {
      const span = Math.max(4, Math.min(ageDays - 2, r() < 0.45 ? 120 : 900));
      canceledAt = ref - between(r, [1, span]) * TIME.dayMs;
      if (canceledAt <= customerSince) canceledAt = customerSince + 2 * TIME.dayMs;
    }
    const modules = status === "prospect" ? [] : MODULES.filter((m) => r() < m.share * (seatsBand === 0 ? 0.6 : seatsBand === 2 ? 1.7 : 1)).map((m) => m.label);
    const usageLevel = status === "canceled" ? USAGE_LEVELS[3] : status === "prospect" ? (r() < 0.5 ? USAGE_LEVELS[3] : USAGE_LEVELS[2]) : usage;
    const peakHour = country.code === "CA" ? between(r, [7, 18]) : r() < 0.6 ? between(r, [7, 9]) : r() < 0.6 ? between(r, [12, 14]) : between(r, [17, 21]);
    const language = country.code === "CA" ? (r() < 0.2 ? "en" : "fr") : country.code === "CH" && r() < 0.1 ? "de" : "fr";
    people.push({
      index: i,
      email,
      firstName,
      lastName,
      country: country.code,
      tz: country.tz,
      city,
      trade: trade.label,
      seats,
      language,
      subscribedAt,
      customerSince,
      canceledAt,
      providerUnsubscribedAt: r() < 0.025 ? Math.max(subscribedAt + TIME.dayMs, ref - between(r, [120, 600]) * TIME.dayMs) : null,
      status,
      plan: status === "prospect" ? null : offer.plan,
      interval,
      monthly: offer.monthly,
      modules,
      usage: usageLevel.level,
      events30: between(r, usageLevel.events),
      recencyDays: between(r, usageLevel.recency),
      peakHour,
      weekendShare: Math.round((trade.label === "Paysage" || trade.label === "Peinture" ? 0.12 + r() * 0.2 : r() * 0.14) * 100) / 100,
      quotes30: usageLevel.level === "dormant" ? 0 : Math.round(r() * (seatsBand + 1) * 14),
      projects: usageLevel.level === "dormant" ? 0 : between(r, [1, 4 + seatsBand * 10]),
    });
  }
  cache = { key, people };
  return people;
}

// State of a person at instant `now`: subscribed or not yet, customer or not yet, canceled or not yet.
const TRIAL_DAYS = 14;

export function stateAt(p: DemoPerson, now: number) {
  const subscribed = p.subscribedAt <= now;
  const customer = p.customerSince !== null && p.customerSince <= now;
  const canceled = p.canceledAt !== null && p.canceledAt <= now;
  // Before canceling, a canceled person was active; a late-paying person has been late only for a short time.
  // Every customer starts with fourteen days of trial: a customer today was "in trial" at the start
  // (weekly snapshots then show moves from "En essai" (in trial) to "Actif" (active)).
  const inTrial = customer && !canceled && now - p.customerSince! < TRIAL_DAYS * TIME.dayMs;
  const status = !customer
    ? "none"
    : canceled
      ? "canceled"
      : inTrial
        ? "trialing"
        : p.status === "canceled"
          ? "active"
          : p.status === "prospect"
            ? "none"
            : p.status;
  return { subscribed, customer, canceled, status };
}
