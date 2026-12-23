import crypto from "node:crypto";
import { EXAMPLE, TIME } from "../../shared/config.js";
import type { Attributes, Predicate } from "../../shared/types.js";
import { isoDate } from "../lib/time.js";

// Example data: activity in the product (as PostHog would give it, in bounded aggregates), the
// payments (as Stripe would), and three past newsletters with a single version. Everything is deterministic: a
// hash per address, never the main draw of the contacts (which stays identical).


export function ratio(key: string, salt: string): number {
  return crypto.createHash("sha256").update(`${key}|${salt}`).digest().readUInt32BE(0) / 0x1_0000_0000;
}

// Time zone of each example country and city, to place the activity at plausible local hours.
const ZONE_OFFSET: Record<string, number> = { FR: 1, BE: 1, CH: 1, DE: 1, GB: 0, CA: -5 };

interface PastGroup {
  id: string;
  name: string;
  rule: Predicate[];
  subject: string;
}

export interface PastNewsletter {
  key: string;
  name: string;
  sentAt: string;
  // Share of the single version (per thousand) and measurement window.
  sharePm: number;
  windowDays: number;
  // Who receives it (subscribed customers, filtered by country if needed).
  countries: string[] | null;
  groups: PastGroup[];
  holdoutSubject: string;
  // Payment rates targeted in the window: personalized versions, single version.
  rates: { personalized: number; holdout: number };
  brief: string;
}

const ref = Date.parse(EXAMPLE.referenceDate);
const at = (daysAgo: number, hourUtc: number) => new Date(Math.floor((ref - daysAgo * TIME.dayMs) / TIME.dayMs) * TIME.dayMs + hourUtc * TIME.hourMs).toISOString();

export const PAST_NEWSLETTERS: PastNewsletter[] = [
  {
    key: "past-offre",
    name: "Novembre : l'offre Équipe",
    sentAt: at(27, 8),
    sharePm: 150,
    windowDays: 7,
    countries: null,
    groups: [
      { id: "essentiel", name: "Offre Essentiel", rule: [{ attr: "plan", op: "eq", values: ["Essentiel"] }], subject: "Passez à l'offre Équipe, vos modèles suivent" },
      { id: "pro", name: "Offre Pro", rule: [{ attr: "plan", op: "eq", values: ["Pro"] }], subject: "Vos modèles Pro, partagés avec toute l'équipe" },
      { id: "equipe", name: "Offre Équipe", rule: [{ attr: "plan", op: "eq", values: ["Équipe"] }], subject: "Trois sièges de plus, sans changer d'offre" },
    ],
    holdoutSubject: "Découvrez l'offre Équipe",
    rates: { personalized: 0.09, holdout: 0.03 },
    brief: "Présenter l'offre Équipe : modèles partagés, rôles, facture unique.",
  },
  {
    key: "past-bilan",
    name: "Décembre : votre année avec nous",
    sentAt: at(13, 9),
    sharePm: 150,
    windowDays: 7,
    countries: null,
    groups: [
      { id: "nouveaux", name: "Clients depuis moins d'un an", rule: [{ attr: "customer_since", op: "within_days", values: ["365"] }], subject: "Votre première année, en chiffres" },
      { id: "fideles", name: "Clients depuis plus d'un an", rule: [{ attr: "customer_since", op: "older_than_days", values: ["365"] }], subject: "Merci pour ces années, voici la suite" },
    ],
    holdoutSubject: "Notre année 2026",
    rates: { personalized: 0.072, holdout: 0.029 },
    brief: "Bilan de l'année et offre annuelle à -20 % jusqu'au 31 décembre.",
  },
  {
    key: "past-webinaire",
    name: "Webinaire francophone",
    sentAt: at(20, 14),
    sharePm: 50,
    windowDays: 7,
    countries: ["BE", "CH", "CA"],
    groups: [
      { id: "belgique", name: "Belgique", rule: [{ attr: "country", op: "eq", values: ["BE"] }], subject: "Webinaire jeudi, à l'heure de Bruxelles" },
      { id: "suisse", name: "Suisse", rule: [{ attr: "country", op: "eq", values: ["CH"] }], subject: "Webinaire jeudi, à l'heure de Genève" },
      { id: "canada", name: "Canada", rule: [{ attr: "country", op: "eq", values: ["CA"] }], subject: "Webinaire jeudi, à l'heure de Montréal" },
    ],
    holdoutSubject: "Webinaire jeudi",
    rates: { personalized: 0.05, holdout: 0.04 },
    brief: "Inviter les clients hors de France au webinaire de jeudi.",
  },
];

export interface PastRecipient {
  email: string;
  groupId: string;
  holdout: boolean;
  converted: boolean;
}

interface Person {
  email: string;
  unsubscribed: boolean;
  customer: Attributes | null;
}

function matches(rule: Predicate[], a: Attributes): boolean {
  return rule.every((p) => {
    const v = a[p.attr];
    if (p.op === "eq") return p.values.includes(String(v));
    const t = Date.parse(String(v ?? ""));
    if (!Number.isFinite(t)) return false;
    const days = (ref - t) / TIME.dayMs;
    return p.op === "within_days" ? days <= Number(p.values[0]) : days > Number(p.values[0]);
  });
}

// Recipients of a past newsletter: subscribed customers, each in the first group whose rule is true.
// The single version is drawn by hash; payments go to the first ones of each side (by hash),
// to get exactly the targeted rates.
export function pastRecipients(nl: PastNewsletter, people: Person[]): PastRecipient[] {
  const out: PastRecipient[] = [];
  for (const p of people) {
    if (p.unsubscribed || !p.customer) continue;
    if (nl.countries && !nl.countries.includes(String(p.customer.country))) continue;
    if (Date.parse(String(p.customer.customer_since)) > Date.parse(nl.sentAt)) continue;
    const g = nl.groups.find((x) => matches(x.rule, p.customer!));
    if (!g) continue;
    out.push({ email: p.email, groupId: g.id, holdout: ratio(p.email, nl.key) < nl.sharePm / 1000, converted: false });
  }
  for (const arm of [true, false]) {
    const list = out.filter((r) => r.holdout === arm).sort((a, b) => ratio(a.email, `${nl.key}:pay`) - ratio(b.email, `${nl.key}:pay`));
    const n = Math.round(list.length * (arm ? nl.rates.holdout : nl.rates.personalized));
    for (const r of list.slice(0, n)) r.converted = true;
  }
  return out;
}

// Adds to the example customers: activity (day:hour:count histogram in UTC), recent active days,
// payments outside renewals (those that follow the past newsletters).
export function addActivity(people: Person[]) {
  const paid = new Map<string, string[]>();
  for (const nl of PAST_NEWSLETTERS) {
    for (const r of pastRecipients(nl, people)) {
      if (!r.converted) continue;
      const when = new Date(Date.parse(nl.sentAt) + (0.2 + ratio(r.email, `${nl.key}:when`) * (nl.windowDays - 0.5)) * TIME.dayMs).toISOString();
      paid.set(r.email, [...(paid.get(r.email) ?? []), when]);
    }
  }
  for (const p of people) {
    const c = p.customer;
    if (!c) continue;
    const off = ZONE_OFFSET[String(c.country)] ?? 1;
    const seen = Date.parse(String(c.last_seen_at ?? ""));
    const recent = Number.isFinite(seen) && ref - seen < 60 * TIME.dayMs;
    // Customers without recent activity do not have enough events: they take their group's slot.
    if (recent) {
      const u = ratio(p.email, "slot");
      const weekend = u < 0.08;
      const localHour = weekend ? 10 + Math.floor(ratio(p.email, "h") * 3) : u < 0.45 ? 8 + Math.floor(ratio(p.email, "h") * 2) : u < 0.8 ? 13 + Math.floor(ratio(p.email, "h") * 2) : 20 + Math.floor(ratio(p.email, "h") * 2);
      const hourUtc = (((localHour - off) % 24) + 24) % 24;
      const days = weekend ? [6, 7] : [1, 2, 3, 4, 5];
      const total = 6 + Math.floor(ratio(p.email, "n") * 30);
      const parts = days.map((d, i) => `${d}:${hourUtc}:${Math.max(1, Math.round(total / days.length) + (i % 2))}`);
      parts.push(`${days[0]}:${(hourUtc + 1) % 24}:${Math.max(1, Math.round(total / 6))}`);
      c.activity = parts.join(",");
      const active: string[] = [];
      for (let d = 0; d < 45; d++) if (ratio(p.email, `d${d}`) < 0.35) active.push(isoDate(new Date(ref - d * TIME.dayMs)));
      c.active_days = active.sort().join(",");
    }
    const pays = paid.get(p.email);
    if (pays) c.payments = pays.sort().join(",");
  }
}
