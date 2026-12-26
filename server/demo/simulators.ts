import crypto from "node:crypto";
import { DEMO, TIME } from "../../shared/config.js";
import type { Attributes } from "../../shared/types.js";
import type { ConnectorDeps, PlatformConnector, SourceConnector, SourceEvent, SourceRecord } from "../connectors/types.js";
import { MODULES } from "./data.js";
import { demoPeople, stateAt, type DemoPerson } from "./people.js";
import { seededRandom } from "../lib/random.js";

// Simulated connectors of the demo account. None of them touches the network: they read the
// simulated customer base (people.ts) and answer like the real connector (same fields, same formats).
// They refuse to serve outside a demo organization (deps.demo missing).

export const SIMULATOR_REFUSED = "Simulateur réservé au compte de démonstration";

function demoOf(deps: ConnectorDeps) {
  if (!deps.demo) throw new Error(SIMULATOR_REFUSED);
  return deps.demo;
}

function visible(deps: ConnectorDeps) {
  const d = demoOf(deps);
  const now = deps.now().getTime();
  return { now, people: demoPeople(d.referenceAt, d.contacts), demo: d };
}

const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());

// Renewals over the last 120 days (monthly on the anniversary day, yearly on the anniversary date).
function renewals(p: DemoPerson, now: number): SourceEvent[] {
  if (p.customerSince === null || p.status === "trialing") return [];
  const out: SourceEvent[] = [];
  const end = Math.min(now, p.canceledAt ?? Infinity);
  const step = p.interval === "year" ? 365 : 30;
  const amount = p.interval === "year" ? p.monthly * 10 : p.monthly;
  for (let t = p.customerSince + step * TIME.dayMs; t <= end; t += step * TIME.dayMs) {
    if (t < now - 120 * TIME.dayMs) continue;
    // Late payment: the last due date has not been paid.
    if (p.status === "past_due" && t > now - step * TIME.dayMs) continue;
    out.push({ type: "renewal", at: new Date(t).toISOString(), amount, currency: "EUR", ref: `in_demo_${p.index}_${t}` });
  }
  return out;
}

// One-off module purchases: dated once and for all, before the demo starts.
function modulePurchases(p: DemoPerson, now: number, referenceAt: string): SourceEvent[] {
  if (p.customerSince === null) return [];
  const r = seededRandom(DEMO.seed * 3 + p.index);
  return p.modules
    .map((label, i) => {
      const m = MODULES.find((x) => x.label === label)!;
      const at = p.customerSince! + Math.round(r() * 200 + 5 + i * 30) * TIME.dayMs;
      return { type: "payment" as const, at: new Date(at).toISOString(), amount: m.price, currency: "EUR", ref: `in_demo_mod_${p.index}_${i}` };
    })
    .filter((e) => Date.parse(e.at) <= now && Date.parse(e.at) < Date.parse(referenceAt));
}

export const stripeSimulator: SourceConnector = {
  kind: "source",
  id: "stripe",
  async test(_config, deps) {
    const { now, people } = visible(deps);
    return { account: `${DEMO.companyName} (démonstration)`, records: people.filter((p) => stateAt(p, now).customer).length };
  },
  async pull(_config, deps) {
    const { now, people, demo } = visible(deps);
    const extra = new Map<string, SourceEvent[]>();
    for (const e of demo.payments?.() ?? []) {
      if (Date.parse(e.at) > now) continue;
      extra.set(e.email, [...(extra.get(e.email) ?? []), { type: "payment", at: e.at, amount: e.amount, currency: "EUR", ref: e.ref }]);
    }
    const records: SourceRecord[] = [];
    for (const p of people) {
      const st = stateAt(p, now);
      if (!st.customer) continue;
      const events = [...renewals(p, now), ...modulePurchases(p, now, demo.referenceAt), ...(extra.get(p.email) ?? [])].sort((a, b) =>
        a.at.localeCompare(b.at),
      );
      const paid = events.filter((e) => Date.parse(e.at) >= now - 365 * TIME.dayMs);
      const last = paid.length ? paid[paid.length - 1].at : null;
      const attrs: Attributes = {
        plan: p.plan,
        billing_interval: p.interval,
        subscription_status: st.status === "none" ? "none" : st.status,
        subscription_amount: p.interval === "year" ? p.monthly * 10 : p.monthly,
        canceled_at: st.canceled ? iso(p.canceledAt) : null,
        last_payment_at: last,
        total_paid: Math.round(paid.reduce((a, e) => a + (e.amount ?? 0), 0) * 100) / 100,
        currency: "EUR",
        country: p.country,
        customer_since: iso(p.customerSince),
      };
      records.push({ email: p.email, attrs, events: events.length ? events : undefined });
    }
    return { records };
  },
};

function hours(p: DemoPerson): number[] {
  const out = new Array(24).fill(0);
  if (p.events30 === 0) return out;
  for (let h = 0; h < 24; h++) {
    const d = Math.min(Math.abs(h - p.peakHour), 24 - Math.abs(h - p.peakHour));
    out[h] = Math.round(p.events30 * Math.exp(-(d * d) / 6) * 0.25);
  }
  return out;
}

const posthogSimulator: SourceConnector = {
  kind: "source",
  id: "posthog",
  async test(_config, deps) {
    const { now, people } = visible(deps);
    return { account: `${DEMO.companyName} (démonstration)`, records: people.filter((p) => stateAt(p, now).customer).length };
  },
  async pull(_config, deps) {
    const { now, people } = visible(deps);
    const records: SourceRecord[] = [];
    for (const p of people) {
      const st = stateAt(p, now);
      if (!st.customer) continue;
      const lastSeen = st.canceled ? Math.min(now, p.canceledAt! + 2 * TIME.dayMs) : now - p.recencyDays * TIME.dayMs - (p.index % 9) * TIME.hourMs;
      const active = st.canceled ? 0 : p.events30;
      const h = hours({ ...p, events30: active });
      const total = h.reduce((a, x) => a + x, 0);
      records.push({
        email: p.email,
        attrs: {
          last_seen_at: new Date(Math.max(lastSeen, p.customerSince!)).toISOString(),
          timezone: p.tz,
          country: p.country,
          city: p.city,
          active_hours: total ? h.join(",") : null,
          peak_hour: total ? h.indexOf(Math.max(...h)) : null,
          weekend_share: total ? p.weekendShare : null,
          events_30d: active,
        },
      });
    }
    return { records };
  },
};

// Product database (simulated MongoDB): software accounts, trade, team, modules, usage.
const productDbSimulator: SourceConnector = {
  kind: "source",
  id: "mongodb",
  async test(_config, deps) {
    const { now, people } = visible(deps);
    return { account: "atelier.comptes (démonstration)", records: people.filter((p) => stateAt(p, now).customer).length };
  },
  async discover(_config, deps) {
    demoOf(deps);
    return {
      collections: ["comptes"],
      fields: ["email", "metier", "taille_equipe", "modules", "devis_30_jours", "projets_actifs", "langue"].map((path) => ({
        path,
        type: path === "taille_equipe" || path.endsWith("_30_jours") || path === "projets_actifs" ? "number" : "string",
        share: 1,
      })),
    };
  },
  async pull(_config, deps) {
    const { now, people } = visible(deps);
    return {
      records: people
        .filter((p) => stateAt(p, now).customer)
        .map((p) => ({
          email: p.email,
          attrs: {
            metier: p.trade,
            taille_equipe: p.seats,
            modules: p.modules.length ? p.modules.join(", ") : null,
            devis_30_jours: stateAt(p, now).canceled ? 0 : p.quotes30,
            projets_actifs: stateAt(p, now).canceled ? 0 : p.projects,
            langue: p.language,
          },
        })),
    };
  },
};

// Simulated sending software (Resend, direct send): the audience, the verified sender and a send that does not go out.
export const resendSimulator: PlatformConnector = {
  kind: "platform",
  id: "resend",
  async test(_config, deps) {
    const { now, people } = visible(deps);
    return { account: `${DEMO.companyName} (démonstration)`, contacts: people.filter((p) => p.subscribedAt <= now).length, checks: [] };
  },
  async readAudience(_config, deps) {
    const { now, people } = visible(deps);
    const records: SourceRecord[] = [];
    const unsubscribed: string[] = [];
    for (const p of people) {
      if (p.subscribedAt > now) continue;
      if (p.providerUnsubscribedAt !== null && p.providerUnsubscribedAt <= now) unsubscribed.push(p.email);
      records.push({ email: p.email, attrs: { first_name: p.firstName, subscribed_at: iso(p.subscribedAt) } });
    }
    return { records, unsubscribed };
  },
  async pastCampaigns() {
    return [];
  },
  async senders(_config, deps) {
    demoOf(deps);
    return [{ kind: "domain", value: DEMO.domain, verified: true, dkim: "ok" }];
  },
  direct: {
    idempotent: true,
    async ratePerSecond(_config, deps) {
      demoOf(deps);
      return DEMO.simulatedRatePerSecond;
    },
    // Nothing goes out: a message ID is made from the idempotency key.
    async send(_config, msg, deps) {
      demoOf(deps);
      return { messageId: `demo-${crypto.createHash("sha256").update(msg.idempotencyKey).digest("hex").slice(0, 24)}` };
    },
    async suppressedEmails() {
      return [];
    },
    async account(_config, deps) {
      demoOf(deps);
      return { sandbox: false, sendingEnabled: true };
    },
  },
};

export const DEMO_PLATFORMS: Record<string, PlatformConnector> = { resend: resendSimulator };
export const DEMO_SOURCES: Record<string, SourceConnector> = { stripe: stripeSimulator, posthog: posthogSimulator, mongodb: productDbSimulator };
