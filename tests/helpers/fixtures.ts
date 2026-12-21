// Hand-written AI answers for the journeys (same schemas as the real model).

export const BRAND = {
  brandName: "Société Exemple",
  colors: {
    accent: "#0f766e",
    background: "#f3f6f6",
    card: "#ffffff",
    footer: "#f3f6f6",
    text: "#334443",
    textMuted: "#6b7b7a",
    heading: "#0b1f1e",
    border: "#dfe7e7",
    calloutBg: "#eef5f4",
  },
  fontFamily: "Helvetica,Arial,sans-serif",
  structure: { header: "Nom de la marque", card: "Carte blanche", button: "Bouton plein", footer: "Adresse et désinscription" },
  tone: "Direct et chaleureux.",
  greeting: "Bonjour {{prenom}},",
  signOff: "Bonne semaine,\nL'équipe Société Exemple",
  formulas: ["Ce mois-ci"],
  writingRules: "Phrases courtes.",
  footerText: "Société Exemple, 1 rue de l'Exemple, 75000 Paris.",
};

const version = (subject: string, text: string) => ({
  subject,
  preheader: "Nouveautés de décembre.",
  blocks: [
    { type: "paragraph", text, title: "", url: "", items: [] },
    { type: "button", text: "Découvrir", title: "", url: "https://example.com/nouveautes", items: [] },
  ],
});

const PROPOSAL = {
  cohorts: [
    { id: "resilies", name: "Anciens clients", angle: "Revenir.", groups: [[{ attr: "subscription_status", op: "eq", values: ["canceled"] }]] },
    { id: "equipes", name: "Offre Équipe", angle: "Le partage.", groups: [[{ attr: "plan", op: "eq", values: ["Équipe"] }]] },
    { id: "actifs", name: "Clients actifs", angle: "Les nouveautés.", groups: [[{ attr: "subscription_status", op: "eq", values: ["active"] }]] },
  ],
  fallbackAngle: "Découvrir le produit.",
  questions: [
    {
      id: "q-equipes",
      cohortIds: ["equipes"],
      question: "Les modèles partagés sont-ils inclus dans l'offre Équipe ?",
      why: "Sinon on promet une fonction absente.",
    },
  ],
};

export function fixtures() {
  return {
    "brand-profile": { example: BRAND },
    chat: {
      turn1: {
        reply: "Voici un découpage en trois cohortes. Une question avant d'écrire.",
        actions: [
          {
            tool: "set_brief",
            input: { text: "Annonce des nouveautés de décembre : modèles partagés et export.", mainLink: "https://example.com/nouveautes", languages: ["fr"] },
          },
          { tool: "set_category", input: { category: "Nouveautés du produit" } },
          { tool: "propose_cohorts", input: PROPOSAL },
        ],
      },
      turn2: {
        reply: "Merci. J'écris les versions.",
        actions: [
          { tool: "answer_questions", input: { answers: [{ questionId: "q-equipes", answer: "Oui, inclus." }] } },
          { tool: "write_versions", input: { cohortIds: [] } },
        ],
      },
      // The AI tries to validate a figure the user did not write: refused.
      turn3: { reply: "Je valide.", actions: [{ tool: "validate_figures", input: { cohortId: "actifs", figures: ["30 %"] } }] },
      turn4: { reply: "Chiffre validé.", actions: [{ tool: "validate_figures", input: { cohortId: "actifs", figures: ["30 %"] } }] },
      // A wrong schema is never executed.
      turn5: {
        reply: "Je renomme.",
        actions: [
          { tool: "edit_cohorts", input: { edits: [{ op: "rename", id: "actifs" }] } },
          { tool: "edit_cohorts", input: { edits: [{ op: "rename", id: "actifs", name: "Clients fidèles" }] } },
        ],
      },
    },
    "write-version": {
      resilies: version("On vous a gardé une place", "Bonjour {{prenom}}, beaucoup a changé depuis votre départ."),
      equipes: version("Vos modèles, partagés", "Bonjour {{prenom}}, vos modèles se partagent avec toute l'équipe."),
      // "30 %" is neither in the brief nor in the answers: figure to validate.
      actifs: version("Gagnez 30 % de temps", "Bonjour {{prenom}}, l'export vous fait gagner 30 % de temps."),
      "tous-les-autres": version("Ce qui change en décembre", "Bonjour {{prenom}}, voici les nouveautés."),
      // Single version (holdout group), written from the same brief.
      "version-unique": version("Les nouveautés de décembre", "Bonjour {{prenom}}, deux nouveautés arrivent ce mois-ci."),
    },
  };
}
