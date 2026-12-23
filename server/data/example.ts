import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { EXAMPLE, TIME } from "../../shared/config.js";
import type { Attributes } from "../../shared/types.js";
import type { PastCampaign, PlatformConnector, SourceConnector, SourceRecord } from "../connectors/types.js";
import { addActivity } from "./example-history.js";
import { seededRandom } from "../lib/random.js";

// Example data: "Société Exemple", a fictional company that sells subscription software.
// @example.com addresses only. The "Exemple" connectors have exactly the same interfaces as the
// real ones; nothing leaves the machine. The statistics are simulated and marked "exemple" (example).

// First names: female, male, unisex (Camille, Dominique...) and a few entries that are not first names
// (an initial, a department name): the inferred gender must be able to say "unknown".
const FIRST = [
  "Léa", "Chloé", "Manon", "Inès", "Sarah", "Jade", "Zoé", "Lina", "Emma", "Alice", "Anna", "Nina", "Julie", "Clara", "Eva", "Louise", "Margaux", "Pauline", "Élise", "Mathilde",
  "Louis", "Hugo", "Nathan", "Jules", "Théo", "Lucas", "Adam", "Noah", "Arthur", "Rayan", "Tom", "Paul", "Yanis", "Maxime", "Mehdi", "Victor", "Antoine", "Julien", "Thomas", "Bastien",
  "Camille", "Dominique", "Claude", "Alex", "Sacha", "Charlie",
  "J.", "Contact", "Service",
];
const LAST = ["martin", "bernard", "dubois", "thomas", "robert", "richard", "petit", "durand", "leroy", "moreau", "simon", "chevalier", "lefebvre", "michel", "garnier", "faure", "rousseau", "blanc", "guerin", "muller", "henry", "perrin", "morin", "mathieu", "clement", "gauthier"];

// Countries: weight, cities, language, and leaning toward each plan (a correlation to discover: teams are
// over-represented in Switzerland and Belgium, the Pro plan in the United Kingdom and Germany).
const GEO = [
  { country: "FR", weight: 64, cities: ["Paris", "Paris", "Lyon", "Marseille", "Bordeaux", "Lille", "Nantes", "Toulouse"], language: "fr", plan: { Essentiel: 64, Pro: 28, "Équipe": 8 } },
  { country: "BE", weight: 9, cities: ["Bruxelles", "Liège"], language: "fr", plan: { Essentiel: 35, Pro: 30, "Équipe": 35 } },
  { country: "CH", weight: 7, cities: ["Genève", "Lausanne"], language: "fr", plan: { Essentiel: 25, Pro: 30, "Équipe": 45 } },
  { country: "CA", weight: 7, cities: ["Montréal", "Québec"], language: "fr", plan: { Essentiel: 55, Pro: 35, "Équipe": 10 } },
  { country: "GB", weight: 7, cities: ["Londres", "Manchester"], language: "en", plan: { Essentiel: 25, Pro: 60, "Équipe": 15 } },
  { country: "DE", weight: 6, cities: ["Berlin", "Munich"], language: "en", plan: { Essentiel: 25, Pro: 58, "Équipe": 17 } },
];

const PLANS = [
  { name: "Essentiel", monthly: 19 },
  { name: "Pro", monthly: 49 },
  { name: "Équipe", monthly: 129 },
];

// Made-up companies (reserved subdomains of example.com): several accounts from the same company.
const COMPANIES = [
  "atelier-des-tilleuls", "ferme-du-grand-pre", "studio-trois-pommes", "maison-quatre-vents", "cabinet-des-deux-rives",
  "imprimerie-du-canal", "agence-cap-horizon", "fromagerie-des-alpages", "librairie-la-boussole", "menuiserie-du-vallon",
  "conseil-pas-de-cote", "brasserie-de-la-halle", "garage-des-platanes", "editions-papier-plume", "clinique-des-lilas",
  "transports-petit-pont", "cuisine-et-terroir", "jardins-de-la-source", "laboratoire-trois-sapins", "ecole-du-moulin",
];




function weighted<T extends { weight: number }>(r: () => number, items: T[]): T {
  const total = items.reduce((a, b) => a + b.weight, 0);
  let x = r() * total;
  for (const it of items) {
    x -= it.weight;
    if (x <= 0) return it;
  }
  return items[items.length - 1];
}

function weightedKey(r: () => number, weights: Record<string, number>): string {
  return weighted(r, Object.entries(weights).map(([key, weight]) => ({ key, weight }))).key;
}

const pick = <T>(r: () => number, items: T[]): T => items[Math.floor(r() * items.length)];
const between = (r: () => number, min: number, max: number) => Math.round(min + r() * (max - min));

export interface ExamplePerson {
  email: string;
  unsubscribed: boolean;
  // What the newsletter tool knows.
  newsletter: Attributes;
  // What the example source knows (absent for non-customers).
  customer: Attributes | null;
}

const ascii = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z]/g, "");

export function generateExamplePeople(): ExamplePerson[] {
  const r = seededRandom(EXAMPLE.seed);
  const t0 = Date.parse(EXAMPLE.referenceDate);
  const daysAgo = (min: number, max: number) => new Date(t0 - (min + r() * (max - min)) * TIME.dayMs).toISOString();
  const used = new Set<string>();
  const people: ExamplePerson[] = [];
  for (let i = 0; i < EXAMPLE.contacts; i++) {
    const first = pick(r, FIRST);
    const last = pick(r, LAST);
    const geo = weighted(r, GEO);
    const subscribedAt = daysAgo(10, 1200);
    const newsletter: Attributes = { first_name: first, language: geo.language, subscribed_at: subscribedAt };
    let customer: Attributes | null = null;
    let domain: string = EXAMPLE.domain;
    if (r() < EXAMPLE.customersShare) {
      const planName = weightedKey(r, geo.plan);
      const plan = PLANS.find((p) => p.name === planName)!;
      const months = 1 + Math.floor(r() * 30);
      const roll = r();
      const status = roll < 0.66 ? "active" : roll < 0.73 ? "trialing" : roll < 0.77 ? "past_due" : "canceled";
      const active = status === "active" || status === "trialing" || status === "past_due";
      // Usage: higher in the bigger plans, zero after a cancellation.
      const usageBase = plan.name === "Équipe" ? [20, 80] : plan.name === "Pro" ? [8, 40] : [2, 16];
      const sessions = status === "canceled" ? 0 : status === "past_due" ? between(r, 0, 8) : status === "trialing" ? between(r, 1, 20) : between(r, usageBase[0], usageBase[1]);
      const activeWeeks = Math.min(12, Math.round((sessions / usageBase[1]) * 12 * (0.6 + r() * 0.5)));
      const role = weightedKey(r, {
        Fondateur: plan.name === "Essentiel" ? 40 : 12,
        Marketing: plan.name === "Équipe" ? 30 : 18,
        Produit: 14,
        "Développeur": plan.name === "Pro" ? 30 : 12,
        Ventes: 12,
        Support: 6,
      });
      const signup = weightedKey(r, {
        Recherche: 35,
        Recommandation: 25,
        Partenaire: plan.name === "Équipe" ? 45 : 8,
        "Publicité": status === "canceled" ? 55 : 15,
        Salon: 10,
      });
      // Won back: some of the active customers had cancelled and then came back.
      const winback = status === "active" && r() < 0.07;
      customer = {
        plan: plan.name,
        subscription_status: status,
        total_paid: status === "trialing" ? 0 : plan.monthly * months,
        paid_last_90d: status === "active" ? plan.monthly * 3 : status === "past_due" ? plan.monthly : 0,
        customer_since: daysAgo(winback ? 400 : 30, 1100),
        canceled_at: status === "canceled" ? daysAgo(15, 600) : winback ? daysAgo(120, 380) : null,
        last_payment_at: status === "active" ? daysAgo(1, 30) : status === "past_due" ? daysAgo(35, 70) : null,
        last_seen_at: active ? daysAgo(0, sessions > 10 ? 10 : r() < 0.7 ? 30 : 120) : daysAgo(40, 700),
        sessions_30d: sessions,
        active_weeks_12: activeWeeks,
        country: geo.country,
        city: pick(r, geo.cities),
        seats: plan.name === "Équipe" ? 3 + Math.floor(r() * 20) : 1,
        addon_export: status !== "trialing" && r() < (plan.name === "Essentiel" ? 0.1 : plan.name === "Pro" ? 0.6 : 0.7),
        addon_api: status !== "trialing" && r() < (role === "Développeur" ? 0.55 : 0.07) + (plan.name === "Équipe" ? 0.15 : 0),
        addon_sso: status !== "trialing" && r() < (plan.name === "Équipe" ? 0.45 : plan.name === "Pro" ? 0.03 : 0),
        job_role: role,
        signup_source: signup,
        // Sparse and unbalanced axes, to be discarded: a rarely given rating, a flag that is almost always false.
        nps_score: r() < 0.05 ? between(r, 0, 10) : null,
        beta_tester: r() < 0.015,
      };
      // Accounts on the Pro and Team plans often have a company address (shared domain).
      if (plan.name !== "Essentiel" && r() < 0.65) {
        const span = plan.name === "Équipe" ? COMPANIES.length : Math.ceil(COMPANIES.length / 2);
        domain = `${COMPANIES[Math.floor(r() * r() * span)]}.${EXAMPLE.domain}`;
      }
    }
    let email = `${ascii(first) || "contact"}.${last}@${domain}`;
    let n = 2;
    while (used.has(email)) email = email.replace(/(\d*)@/, `${n++}@`);
    used.add(email);
    people.push({ email, unsubscribed: r() < EXAMPLE.unsubscribedShare, newsletter, customer });
  }
  // Activity in the product, payments and past newsletters (hash per address, draw unchanged).
  addActivity(people);
  return people;
}

// Three past newsletters, fictional, in the style of the example brand (teal accent).
export function examplePastCampaigns(): PastCampaign[] {
  const items = [
    {
      id: "ex-past-1",
      subject: "Trois nouveautés pour gagner du temps",
      title: "Ce mois-ci chez Société Exemple",
      body: [
        "Bonjour {{prenom}},",
        "Ce mois-ci, trois nouveautés arrivent dans votre espace. Elles vous font gagner du temps chaque semaine.",
        "Les modèles partagés : créez un modèle une fois, toute l'équipe s'en sert.",
        "L'export en un clic : vos rapports partent au format tableur.",
        "Le mode sombre, enfin.",
        "Bonne semaine,",
        "L'équipe Société Exemple",
      ],
      cta: "Voir les nouveautés",
      date: "2026-11-18T09:00:00.000Z",
    },
    {
      id: "ex-past-2",
      subject: "Votre bilan de l'année est prêt",
      title: "Votre année en chiffres",
      body: [
        "Bonjour {{prenom}},",
        "Votre bilan de l'année vous attend. Vous y retrouvez vos projets, vos temps forts et vos raccourcis préférés.",
        "Il ne prend que deux minutes à parcourir.",
        "À très vite,",
        "L'équipe Société Exemple",
      ],
      cta: "Voir mon bilan",
      date: "2026-10-21T09:00:00.000Z",
    },
    {
      id: "ex-past-3",
      subject: "Un webinaire pour bien démarrer",
      title: "Bien démarrer en 30 minutes",
      body: [
        "Bonjour {{prenom}},",
        "Jeudi à 11 h, notre équipe vous montre en direct comment bien démarrer. Questions bienvenues.",
        "Le replay est envoyé à tous les inscrits.",
        "À jeudi,",
        "L'équipe Société Exemple",
      ],
      cta: "Je m'inscris",
      date: "2026-09-16T09:00:00.000Z",
    },
  ];
  return items.map((c) => ({
    id: c.id,
    name: c.title,
    subject: c.subject,
    sentAt: c.date,
    text: c.body.join("\n"),
    html: `<!DOCTYPE html><html><body style="margin:0;background:#f3f6f6;font-family:Helvetica,Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f3f6f6;"><tr><td align="center" style="padding:32px 12px;">
<table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;border:1px solid #dfe7e7;">
<tr><td style="padding:28px 32px 8px;font-size:20px;font-weight:700;color:#0f766e;">Société Exemple</td></tr>
<tr><td style="padding:8px 32px 0;font-size:24px;font-weight:700;color:#0b1f1e;">${c.title}</td></tr>
${c.body.map((p) => `<tr><td style="padding:12px 32px 0;font-size:16px;line-height:1.6;color:#334443;">${p}</td></tr>`).join("\n")}
<tr><td style="padding:24px 32px;"><a href="https://${EXAMPLE.domain}/" style="background:#0f766e;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:600;display:inline-block;">${c.cta}</a></td></tr>
</table>
<p style="font-size:12px;color:#6b7b7a;margin:16px 0 0;">Société Exemple, 1 rue de l'Exemple, 75000 Paris. <a href="https://${EXAMPLE.domain}/desinscription" style="color:#6b7b7a;">Se désinscrire</a></p>
</td></tr></table></body></html>`,
  }));
}

// Fabricated identifiers: the list size is written into them, to simulate statistics without state.
export function newId(prefix: string, size: number): string {
  return `${prefix}-${crypto.randomBytes(4).toString("hex")}-${size}`;
}

function sizeOf(id: string): number {
  return Number(id.split("-").at(-1)) || 0;
}

function hashRatio(id: string, salt: string): number {
  const h = crypto.createHash("sha256").update(id + salt).digest();
  return h.readUInt32BE(0) / 0xffffffff;
}

function writeOutbox(dir: string | undefined, name: string, html: string) {
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.html`), html);
}

export const examplePlatform: PlatformConnector = {
  kind: "platform",
  id: "example",
  async test() {
    const people = generateExamplePeople();
    return { account: EXAMPLE.companyName, contacts: people.length, lists: 1, campaigns: examplePastCampaigns().length };
  },
  async readAudience() {
    const people = generateExamplePeople();
    return {
      records: people.map((p) => ({ email: p.email, attrs: p.newsletter })),
      unsubscribed: people.filter((p) => p.unsubscribed).map((p) => p.email),
    };
  },
  async pastCampaigns() {
    return examplePastCampaigns();
  },
  campaigns: {
    async createList(_config, _deps, { size }) {
      return { listId: newId("ex-list", size) };
    },
    async addContacts() {
      return { missing: 0 };
    },
    async createCampaign(_config, deps, content, listId) {
      const id = newId("ex-camp", listId ? sizeOf(listId) : 0);
      writeOutbox(deps.outboxDir, `campagne-${id}`, content.html);
      return { campaignId: id };
    },
    async updateCampaign(_config, deps, campaignId, content) {
      writeOutbox(deps.outboxDir, `campagne-${campaignId}`, content.html);
    },
    async sendCampaign() {
      // No email is sent: this is an example platform.
    },
    async sendTest(_config, deps, campaignId, to) {
      const file = path.join(deps.outboxDir ?? "", `campagne-${campaignId}.html`);
      const html = deps.outboxDir && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
      writeOutbox(deps.outboxDir, `test-${campaignId}-${to.replace(/[^a-z0-9]/gi, "_")}`, html);
    },
  },
  async stats(_config, _deps, ref) {
    if (!ref.campaignId) return {};
    const sent = sizeOf(ref.campaignId);
    const delivered = Math.round(sent * (0.97 + 0.02 * hashRatio(ref.campaignId, "d")));
    const opens = Math.round(delivered * (0.32 + 0.25 * hashRatio(ref.campaignId, "o")));
    const clicks = Math.round(opens * (0.08 + 0.2 * hashRatio(ref.campaignId, "c")));
    const unsubscribes = Math.round(delivered * 0.004 * hashRatio(ref.campaignId, "u"));
    return { sent, delivered, opens, clicks, unsubscribes, bounces: sent - delivered };
  },
};

export const exampleSource: SourceConnector = {
  kind: "source",
  id: "example_source",
  async test() {
    return { records: generateExamplePeople().filter((p) => p.customer).length };
  },
  async pull() {
    const out: SourceRecord[] = [];
    for (const p of generateExamplePeople()) if (p.customer) out.push({ email: p.email, attrs: p.customer });
    return out;
  },
};
