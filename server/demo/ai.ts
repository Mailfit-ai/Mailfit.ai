import { DemoProvider, type AiProvider, type AiRequest, type ChatRequest, type ChatResult } from "../ai/provider.js";
import type { AiMode } from "../../shared/types.js";
import { ERR } from "../../shared/messages.js";
import { UserError } from "../context.js";
import { DEMO_MISSING } from "../ai/demo/index.js";
import { showcaseContent, showcaseLangOf } from "./showcase.js";

// The AI used to BUILD the demo (never the real AI, never the network).
// The graph traits are written by hand for the demo fields; the findings are written from
// the aggregates received (same figures, so the code approves them like a real answer); the rest is
// served by the repository's recorded answers.

const pred = (attr: string, op: string, ...values: string[]) => ({ attr, op, values });

const DEMO_TRAITS = {
  traits: [
    {
      key: "cycle-de-vie",
      name: "Cycle de vie",
      description: "Vous parlez différemment à qui essaie, à qui paie, à qui a un retard de paiement et à qui est parti.",
      kind: "payment",
      confidence: "high",
      method: "rules",
      field: null,
      bounds: [],
      labels: [],
      rules: [
        { label: "En essai", groups: [[pred("subscription_status", "eq", "trialing")]] },
        { label: "Retard de paiement", groups: [[pred("subscription_status", "eq", "past_due")]] },
        { label: "Résilié", groups: [[pred("subscription_status", "eq", "canceled")]] },
        { label: "Client actif", groups: [[pred("subscription_status", "eq", "active")]] },
      ],
      multi: false,
      otherLabel: "Pas encore client",
    },
    {
      key: "famille-de-metier",
      name: "Famille de métier",
      description: "Vous prenez vos exemples dans le quotidien du métier : bois, fluides, finitions ou extérieur.",
      kind: "role",
      confidence: "high",
      method: "rules",
      field: null,
      bounds: [],
      labels: [],
      rules: [
        { label: "Bois", groups: [[pred("metier", "in", "Menuiserie", "Ébénisterie")]] },
        { label: "Fluides", groups: [[pred("metier", "in", "Plomberie", "Électricité")]] },
        { label: "Finitions", groups: [[pred("metier", "in", "Peinture", "Tapisserie", "Architecture d'intérieur")]] },
        { label: "Extérieur", groups: [[pred("metier", "in", "Paysage", "Couverture", "Maçonnerie", "Ferronnerie")]] },
      ],
      multi: false,
      otherLabel: null,
    },
    {
      key: "niveau-usage",
      name: "Niveau d'usage",
      description: "Vous distinguez qui ouvre le logiciel tous les jours de qui l'a presque oublié.",
      kind: "usage",
      confidence: "medium",
      method: "numberBuckets",
      field: "events_30d",
      bounds: [5, 40, 180],
      labels: ["Presque inactif", "Occasionnel", "Régulier", "Intensif"],
      rules: [],
      multi: false,
      otherLabel: null,
    },
    {
      key: "anciennete-client",
      name: "Ancienneté client",
      description: "Vous accueillez les nouveaux et remerciez les fidèles.",
      kind: "seniority",
      confidence: "high",
      method: "dateBuckets",
      field: "customer_since",
      bounds: [30, 90, 365],
      labels: ["Moins d'un mois", "Un à trois mois", "Trois mois à un an", "Plus d'un an"],
      rules: [],
      multi: false,
      otherLabel: null,
    },
    {
      key: "taille-equipe",
      name: "Taille d'équipe",
      description: "Vous adressez l'artisan seul, la petite équipe ou l'entreprise à plusieurs chefs d'équipe.",
      kind: "other",
      confidence: "high",
      method: "numberBuckets",
      field: "taille_equipe",
      bounds: [2, 9],
      labels: ["Seul", "Deux à huit", "Neuf et plus"],
      rules: [],
      multi: false,
      otherLabel: null,
    },
    {
      key: "recence-visite",
      name: "Dernière visite",
      description: "Vous relancez qui ne vient plus et allez plus loin avec qui vient chaque semaine.",
      kind: "engagement",
      confidence: "high",
      method: "dateBuckets",
      field: "last_seen_at",
      bounds: [7, 30, 90],
      labels: ["Cette semaine", "Ce mois-ci", "Ce trimestre", "Plus ancienne"],
      rules: [],
      multi: false,
      otherLabel: null,
    },
  ],
};

interface AxisAgg {
  id: string;
  nom: string;
  valeurs: { libelle: string; effectif: number; part: string }[];
}

// Findings written from the graph aggregates: only figures present in the aggregates.
function demoInsights(user: string): {
  items: { text: string; axis: string; value: string | null; crossAxis: string | null; crossValue: string | null }[];
} {
  const data = JSON.parse(user) as { graphe?: { axes?: AxisAgg[] } };
  const axes = data.graphe?.axes ?? [];
  const byName = (n: string) => axes.find((a) => a.nom === n);
  const items: { text: string; axis: string; value: string | null; crossAxis: string | null; crossValue: string | null }[] = [];
  const add = (axisName: string, label: string, text: (n: number) => string) => {
    const a = byName(axisName);
    const v = a?.valeurs.find((x) => x.libelle === label);
    if (a && v && v.effectif > 0) items.push({ text: text(v.effectif), axis: a.id, value: label, crossAxis: null, crossValue: null });
  };
  add(
    "Dernière visite",
    "Plus ancienne",
    (n) =>
      `${n} contacts ne sont pas venus depuis plus de trois mois : un message de retour, court, avec ce qui a changé, leur parle mieux qu'une nouveauté de plus.`,
  );
  add(
    "Cycle de vie",
    "En essai",
    (n) => `${n} contacts sont en essai : une version qui montre les trois réglages utiles tout de suite les aide à se décider avant la fin de l'essai.`,
  );
  add(
    "Cycle de vie",
    "Retard de paiement",
    (n) => `${n} clients ont un retard de paiement : à écarter des offres de modules payants, et à prévenir avec un ton d'aide plutôt que de relance.`,
  );
  add(
    "Famille de métier",
    "Bois",
    (n) =>
      `${n} contacts travaillent le bois : leurs exemples (agencement, placards, escaliers) ne sont pas ceux d'un plombier, une version à part se justifie.`,
  );
  add(
    "Taille d'équipe",
    "Neuf et plus",
    (n) => `${n} contacts dirigent une équipe de neuf personnes ou plus : le planning et le stock les concernent plus que les autres.`,
  );
  return { items: items.slice(0, 5) };
}

export class DemoBuildProvider implements AiProvider {
  mode: AiMode = "demo";
  private fallback = new DemoProvider();
  // dataset: each showcase (server/demo/showcase.ts) has its own traits and findings, in its language.
  constructor(private dataset: string | null = null) {}
  async generate<T>(req: AiRequest<T>): Promise<T> {
    const lang = showcaseLangOf(this.dataset);
    const showcase = lang && showcaseContent();
    if (req.task === "graph-traits") return structuredClone(showcase ? showcase.traits(lang) : DEMO_TRAITS) as T;
    if (req.task === "graph-insights") return (showcase ? showcase.insights(req.user, lang) : demoInsights(req.user)) as T;
    return this.fallback.generate(req);
  }
  chat(req: ChatRequest): Promise<ChatResult> {
    return this.fallback.chat(req);
  }
}

// Demo account, in use (not only while it is built): never the real AI, whatever the
// configured provider. A request without a recorded answer fails with a clear message, in the person's
// language.
export class DemoAccountProvider implements AiProvider {
  mode: AiMode = "demo";
  private inner: DemoBuildProvider;
  constructor(dataset: string | null = null) {
    this.inner = new DemoBuildProvider(dataset);
  }
  private explain(e: unknown): never {
    if (e instanceof Error && e.message.startsWith(DEMO_MISSING)) throw new UserError(ERR.demoNoAnswer, 422, "demoNoAnswer");
    throw e;
  }
  generate<T>(req: AiRequest<T>): Promise<T> {
    return this.inner.generate(req).catch((e) => this.explain(e));
  }
  chat(req: ChatRequest): Promise<ChatResult> {
    return this.inner.chat(req).catch((e) => this.explain(e));
  }
}
