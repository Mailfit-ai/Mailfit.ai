import { COHORTS, DEMO, HOLDOUT } from "../../shared/config.js";
import type { Block, BrandProfile, Cohort, Predicate, VersionContent } from "../../shared/types.js";

// The brand, the memory and the newsletters of Atelier Nordaline, written by hand.
// Fictional company (publisher of management software for craftspeople): products, prices and figures made up for the
// demo, never presented as real (the interface marks the workspace as demo data).

const SITE = `https://${DEMO.domain}`;

export const DEMO_BRAND: BrandProfile = {
  brandName: DEMO.companyName,
  logoUrl: "",
  logoAlt: DEMO.companyName,
  colors: {
    accent: "#1f6f5c",
    background: "#f3f1ec",
    card: "#ffffff",
    footer: "#ebe7df",
    text: "#2b2f2e",
    textMuted: "#5d6461",
    heading: "#16302a",
    border: "#e2ddd3",
    calloutBg: "#eef5f2",
  },
  fontFamily: "Georgia, 'Times New Roman', serif",
  structure: {
    header: "Logo à gauche sur fond clair, sans bandeau.",
    card: "Carte blanche aux coins arrondis, marges généreuses.",
    button: "Bouton vert sapin, texte blanc, coins arrondis.",
    footer: "Adresse de l'atelier, lien de désinscription, texte gris.",
  },
  tone: "Direct, chaleureux, concret. On parle métier et chantier, jamais jargon informatique. Vouvoiement.",
  greeting: "Bonjour {{prenom}},",
  signOff: "Bon chantier,\nCamille, pour toute l'équipe d'Atelier Nordaline",
  formulas: ["Bon chantier", "On s'occupe de la paperasse, vous vous occupez du métier"],
  unsubscribeUrl: "",
  unsubscribeLabel: "Se désinscrire",
  footerText: "Atelier Nordaline, 14 quai des Tanneurs, 44000 Nantes. Vous recevez cet email parce que vous êtes inscrit à nos nouvelles.",
  writingRules:
    "Phrases courtes. Un seul bouton par email. Toujours un exemple de chantier concret. Jamais de majuscules pour crier, jamais de point d'exclamation dans l'objet. On écrit « devis », « chantier », « atelier », jamais « solution » ni « digital ».",
};

export const DEMO_MEMORY: { kind: "fact" | "answer" | "vocabulary" | "rule"; text: string }[] = [
  {
    kind: "fact",
    text: "Atelier Nordaline édite un logiciel de devis, factures et planning de chantier pour les artisans et les petites entreprises du bâtiment.",
  },
  {
    kind: "fact",
    text: "Trois offres : Solo à 24 € HT par mois (une personne), Atelier à 59 € HT (jusqu'à 8 personnes), Manufacture à 149 € HT (au-delà). L'annuel vaut dix mois.",
  },
  { kind: "fact", text: "Quatre modules en option : Planning d'équipe, Stock et achats, Signature électronique, Paiement en ligne." },
  { kind: "fact", text: "Le support répond du lundi au vendredi, de 8 h à 18 h, heure de Paris, par chat et par téléphone." },
  { kind: "answer", text: "L'application mobile fonctionne hors connexion sur le chantier : les devis se synchronisent au retour du réseau." },
  { kind: "vocabulary", text: "On dit « devis » et « chantier », jamais « proposition commerciale » ni « projet client »." },
  { kind: "vocabulary", text: "Les clients sont des « artisans » ou des « ateliers », jamais des « utilisateurs »." },
  { kind: "rule", text: "Ne jamais promettre de date de sortie pour une fonction : écrire « bientôt » et renvoyer vers la feuille de route." },
  { kind: "rule", text: "Les clients au Canada paient en euros comme les autres : ne jamais parler de dollars." },
];

// ---------- Writing helpers ----------

const P = (text: string): Block => ({ type: "paragraph", text, title: "", url: "", items: [] });
const H = (text: string): Block => ({ type: "heading", text, title: "", url: "", items: [] });
const L = (...items: string[]): Block => ({ type: "list", text: "", title: "", url: "", items });
const B = (text: string, path: string): Block => ({ type: "button", text, title: "", url: `${SITE}${path}`, items: [] });
const C = (title: string, text: string): Block => ({ type: "callout", text, title, url: "", items: [] });
const V = (subject: string, preheader: string, ...blocks: Block[]): VersionContent => ({ subject, preheader, blocks });

const pred = (attr: string, op: Predicate["op"], ...values: string[]): Predicate => ({ attr, op, values });
const cohort = (id: string, name: string, angle: string, groups: Predicate[][], differences: Cohort["differences"] = []): Cohort => ({
  id,
  name,
  rule: { groups },
  angle,
  isFallback: false,
  skip: false,
  differences,
  status: "accepted",
});
const fallback = (angle: string): Cohort => ({
  id: COHORTS.fallbackId,
  name: COHORTS.fallbackName,
  rule: { groups: [] },
  angle,
  isFallback: true,
  skip: false,
  status: "accepted",
});

export interface DemoRates {
  open: number;
  click: number;
  unsub: number;
  bounce: number;
  // Module purchases in the measurement window (simulated Stripe).
  pay: number;
}

export interface DemoNewsletter {
  key: string;
  name: string;
  // Send day relative to the reference date (negative: past; positive: scheduled).
  day: number;
  hour: number;
  status: "sent" | "scheduled" | "draft";
  brief: string;
  mainLink: string;
  timing: "same" | "local" | "best";
  holdout: boolean;
  // Graph axis the newsletter is split by, recorded as the AI thread does it (null: a single
  // version). IDs of the demo graph's traits (t:<key>), checked at build time.
  axis: { ids: string[]; reason: string } | null;
  cohorts: Cohort[];
  // Written versions (cohort -> content). A missing cohort: version not written yet (draft).
  versions: Record<string, VersionContent>;
  // Simulated rates: split versions, single version (holdout group).
  rates: { versions: DemoRates; single: DemoRates };
  // Unsubscribe category (key in the data set's categories).
  category: string;
}

// Demo unsubscribe categories (the three examples offered on the empty Settings screen).
export type DemoCategoryKey = "promotions" | "product" | "practical";
export const DEMO_CATEGORIES: { key: DemoCategoryKey; name: string; description: string }[] = [
  { key: "product", name: "Nouveautés du produit", description: "Ce qui arrive dans l'application : nouvelles fonctions, améliorations." },
  { key: "promotions", name: "Promotions", description: "Modules en option, essais offerts et offres ponctuelles." },
  { key: "practical", name: "Informations pratiques", description: "Prise en main, fermetures de fin d'année, bilan annuel." },
];
// Share of simulated unsubscribes that only target the email's category (the rest: everything).
export const DEMO_CATEGORY_UNSUB_SHARE = 0.6;

// Split versions against the single version: opened more, clicked more, more module purchases within the
// week. Clear but reasonable differences (the holdout group still buys), varied from one newsletter to the next.
const GOOD: DemoRates = { open: 0.49, click: 0.086, unsub: 0.0018, bounce: 0.0012, pay: 0.056 };
const SINGLE: DemoRates = { open: 0.41, click: 0.046, unsub: 0.0034, bounce: 0.0012, pay: 0.019 };
const tune = (r: DemoRates, k: number): DemoRates => ({
  ...r,
  open: r.open * (0.94 + k * 0.1),
  click: r.click * (0.88 + k * 0.22),
  pay: r.pay * (0.9 + k * 0.2),
});

const BOIS = ["Menuiserie", "Ébénisterie"];
const FLUIDES = ["Plomberie", "Électricité"];
const FINITIONS = ["Peinture", "Tapisserie", "Architecture d'intérieur"];
const DEHORS = ["Paysage", "Couverture", "Maçonnerie"];

// ---------- The newsletters, from oldest to most recent ----------

export const DEMO_NEWSLETTERS: DemoNewsletter[] = [
  {
    key: "planning",
    category: "product",
    name: "Le planning d'équipe se partage",
    day: -88,
    hour: 9,
    status: "sent",
    brief:
      "Nouveauté : le planning d'équipe se partage par un simple lien, sans compte. Le client voit le créneau de son chantier, l'équipe voit sa semaine sur téléphone. Inclus dans Atelier et Manufacture, en option à 9 € par mois pour Solo.",
    mainLink: `${SITE}/planning`,
    timing: "same",
    holdout: true,
    axis: { ids: ["t:f-plan"], reason: "Le planning est inclus dans Atelier et Manufacture, en option pour Solo : l'offre change ce qu'on propose à chacun." },
    cohorts: [
      cohort(
        "solo",
        "Artisans seuls",
        "Vous travaillez seul : le planning sert surtout à rassurer vos clients sur la date du chantier.",
        [[pred("plan", "eq", "Solo")]],
        [
          { aspect: "angle", text: "Le planning vu côté client : moins d'appels pour demander quand vous passez." },
          { aspect: "offer", text: "L'option à 9 € par mois, puisque Solo ne l'inclut pas." },
        ],
      ),
      cohort(
        "atelier",
        "Petites équipes",
        "De deux à huit personnes : qui va où demain, sans le tableau blanc de l'atelier.",
        [[pred("plan", "eq", "Atelier")]],
        [{ aspect: "angle", text: "La semaine de l'équipe sur téléphone, sans photo du tableau blanc." }],
      ),
      cohort(
        "manufacture",
        "Grandes équipes",
        "Au-delà de huit personnes : plusieurs chantiers par jour, des chefs d'équipe à coordonner.",
        [[pred("plan", "eq", "Manufacture")]],
        [{ aspect: "angle", text: "Coordonner plusieurs chefs d'équipe et plusieurs chantiers le même jour." }],
      ),
      fallback("Pas encore client : le planning comme raison d'essayer."),
    ],
    versions: {
      solo: V(
        "Vos clients savent enfin quand vous passez",
        "Un lien, et le créneau de leur chantier s'affiche sur leur téléphone.",
        P("Combien d'appels par semaine pour vous demander « vous passez quand, finalement ? » Quand on travaille seul, chaque appel coupe un chantier."),
        P(
          "Depuis ce matin, votre planning se partage par un simple lien. Votre client l'ouvre sur son téléphone, sans créer de compte, et voit le créneau prévu pour son chantier. Si vous décalez, il le voit aussi.",
        ),
        C("Pour l'offre Solo", "Le planning partagé est en option à 9 € par mois. Il s'active en un clic, et s'arrête aussi simplement."),
        B("Activer le planning partagé", "/planning"),
      ),
      atelier: V(
        "Le tableau blanc de l'atelier tient dans un téléphone",
        "Qui va où demain : votre équipe le voit sans vous appeler.",
        P("Le soir, la photo du tableau blanc part sur le groupe de messagerie, et le lendemain matin quelqu'un l'a ratée. On connaît."),
        P(
          "Le planning d'équipe se partage désormais par lien. Chacun voit sa semaine sur son téléphone, avec l'adresse du chantier et le nom du client. Vos clients, eux, reçoivent un lien qui ne montre que leur créneau.",
        ),
        L(
          "Un chantier déplacé : l'équipe concernée le voit tout de suite",
          "Rien à installer pour vos clients",
          "Inclus dans votre offre Atelier, sans supplément",
        ),
        B("Ouvrir mon planning", "/planning"),
      ),
      manufacture: V(
        "Plusieurs chantiers le même jour, un seul planning",
        "Vos chefs d'équipe partagent leur semaine, vos clients suivent leur créneau.",
        P("Quand trois équipes partent le même matin sur trois chantiers, le planning est le premier document qu'on consulte et le dernier qu'on met à jour."),
        P(
          "Le planning d'équipe se partage maintenant par lien. Chaque chef d'équipe voit la semaine de ses compagnons, chaque client voit uniquement son chantier, et vous gardez la vue d'ensemble au bureau.",
        ),
        C("Inclus dans Manufacture", "Aucun supplément : les liens se créent depuis la fiche de chaque chantier."),
        B("Partager mon planning", "/planning"),
      ),
      [COHORTS.fallbackId]: V(
        "Un planning que vos clients peuvent consulter",
        "Le créneau du chantier sur leur téléphone, sans appel.",
        P("Vos clients veulent savoir quand vous passez, votre équipe veut savoir où aller demain. Le planning d'Atelier Nordaline répond aux deux."),
        P("Il se partage par un simple lien, sans compte à créer. Inclus dans les offres Atelier et Manufacture, en option à 9 € par mois avec Solo."),
        B("Découvrir le planning", "/planning"),
      ),
      [HOLDOUT.cohortId]: V(
        "Nouveau : le planning d'équipe se partage",
        "Un lien pour votre équipe, un lien pour vos clients.",
        P(
          "Le planning d'équipe se partage désormais par un simple lien, sans compte. Le client voit le créneau de son chantier, l'équipe voit sa semaine sur téléphone.",
        ),
        P("Inclus dans Atelier et Manufacture, en option à 9 € par mois pour Solo."),
        B("Découvrir le planning", "/planning"),
      ),
    },
    rates: { versions: tune(GOOD, 0.4), single: SINGLE },
  },
  {
    key: "devis-chantier",
    category: "product",
    name: "Le devis depuis le chantier",
    day: -79,
    hour: 8,
    status: "sent",
    brief:
      "Le devis se fait maintenant depuis le chantier, sur téléphone, même sans réseau : bibliothèque d'ouvrages par métier, photos jointes, signature du client sur l'écran. En moyenne 3 minutes pour un devis simple d'après nos essais avec 40 ateliers.",
    mainLink: `${SITE}/devis-mobile`,
    timing: "same",
    holdout: true,
    axis: {
      ids: ["t:ia-famille-de-metier"],
      reason: "Un devis de menuisier ne ressemble pas à celui d'un plombier : chaque famille de métier reçoit ses propres exemples de chantier.",
    },
    cohorts: [
      cohort(
        "bois",
        "Menuiserie et ébénisterie",
        "Des devis sur mesure, avec cotes et essences : la photo du croquis compte.",
        [[pred("metier", "in", ...BOIS)]],
        [{ aspect: "argument", text: "Exemple d'un placard sur mesure, cotes et essence de bois." }],
      ),
      cohort(
        "fluides",
        "Plomberie et électricité",
        "Des dépannages où le devis doit être signé avant de commencer.",
        [[pred("metier", "in", ...FLUIDES)]],
        [{ aspect: "argument", text: "Exemple d'un remplacement de chauffe-eau signé sur place." }],
      ),
      cohort(
        "finitions",
        "Peinture, tapisserie et intérieur",
        "Des métrés pièce par pièce, et des clients qui veulent voir avant de choisir.",
        [[pred("metier", "in", ...FINITIONS)]],
        [{ aspect: "argument", text: "Exemple d'un métré de séjour avec photos avant travaux." }],
      ),
      fallback("Le gain de temps en général, sans exemple de métier."),
    ],
    versions: {
      bois: V(
        "Le devis du placard, cotes comprises, avant de repartir",
        "Croquis en photo, essence choisie, signature sur l'écran.",
        P(
          "Vous prenez les cotes, vous faites un croquis sur un coin de carton, et le devis attend le soir. Le client, lui, a eu le temps d'appeler un autre menuisier.",
        ),
        P(
          "Avec l'application, vous partez de la bibliothèque de menuiserie (placards, escaliers, agencements), vous joignez la photo du croquis, et vous ajustez l'essence et la finition. Le client signe sur votre téléphone avant que vous ayez rangé le mètre.",
        ),
        C("Même sans réseau", "Le devis se prépare hors connexion et part dès que le téléphone retrouve du réseau."),
        B("Essayer le devis sur téléphone", "/devis-mobile"),
      ),
      fluides: V(
        "Le devis signé avant d'ouvrir la boîte à outils",
        "Pour les dépannages : un devis clair en quelques minutes, signé sur place.",
        P("Un chauffe-eau qui fuit, un tableau qui disjoncte : le client veut que vous commenciez tout de suite, et vous voulez un devis signé avant."),
        P(
          "Depuis l'application, vous choisissez l'ouvrage dans la bibliothèque plomberie ou électricité, le prix se calcule avec vos tarifs, et le client signe sur l'écran. En moyenne 3 minutes pour un devis simple, d'après nos essais avec 40 ateliers.",
        ),
        L("Vos tarifs et vos marges déjà dedans", "Photo de l'installation jointe au devis", "Fonctionne dans une cave sans réseau"),
        B("Faire mon prochain devis sur place", "/devis-mobile"),
      ),
      finitions: V(
        "Le métré pièce par pièce, photos à l'appui",
        "Votre client voit le devis du séjour avant que vous ayez quitté la pièce.",
        P("En peinture comme en tapisserie, le devis dépend du métré, et le client veut comprendre ce qu'il paie."),
        P(
          "L'application calcule les surfaces pièce par pièce pendant que vous mesurez. Vous ajoutez les photos avant travaux, le client choisit sa finition sur l'écran et signe sur place.",
        ),
        C("Astuce", "Gardez les photos avant travaux : elles se retrouvent dans le dossier du chantier, utiles à la réception."),
        B("Essayer le métré sur téléphone", "/devis-mobile"),
      ),
      [COHORTS.fallbackId]: V(
        "Un devis en 3 minutes, depuis le chantier",
        "Bibliothèque d'ouvrages, photos, signature sur l'écran.",
        P(
          "Le devis se fait maintenant sur téléphone, sur le chantier, même sans réseau. Vous choisissez les ouvrages dans la bibliothèque de votre métier, vous joignez une photo, et le client signe sur l'écran.",
        ),
        P("En moyenne 3 minutes pour un devis simple, d'après nos essais avec 40 ateliers."),
        B("Découvrir le devis mobile", "/devis-mobile"),
      ),
      [HOLDOUT.cohortId]: V(
        "Nouveau : le devis depuis le chantier",
        "Sur téléphone, même sans réseau.",
        P(
          "Le devis se fait maintenant depuis le chantier, sur téléphone, même sans réseau : bibliothèque d'ouvrages par métier, photos jointes, signature du client sur l'écran.",
        ),
        B("Découvrir le devis mobile", "/devis-mobile"),
      ),
    },
    rates: { versions: tune(GOOD, 0.7), single: SINGLE },
  },
  {
    key: "octobre",
    category: "product",
    name: "Les nouveautés d'octobre",
    day: -70,
    hour: 10,
    status: "sent",
    brief:
      "Récapitulatif d'octobre, une seule version pour tout le monde : export comptable en un clic, relances de factures automatiques à 7 et 15 jours, mode sombre dans l'application mobile.",
    mainLink: `${SITE}/nouveautes`,
    timing: "same",
    holdout: false,
    axis: null,
    cohorts: [fallback("Une seule version, pour comparer avec les envois déclinés.")],
    versions: {
      [COHORTS.fallbackId]: V(
        "Trois nouveautés pour finir octobre",
        "Export comptable, relances automatiques, mode sombre.",
        P("Trois améliorations sont arrivées ce mois-ci, toutes demandées par vous."),
        L(
          "L'export comptable en un clic : un fichier prêt pour votre expert-comptable, au format qu'il attend.",
          "Les relances de factures automatiques, à 7 et 15 jours après l'échéance, avec un ton que vous choisissez.",
          "Le mode sombre dans l'application mobile, pour les devis du soir.",
        ),
        B("Voir les nouveautés", "/nouveautes"),
      ),
    },
    rates: { versions: { ...SINGLE, open: 0.4, click: 0.043 }, single: SINGLE },
  },
  {
    key: "signature",
    category: "promotions",
    name: "La signature électronique",
    day: -61,
    hour: 9,
    status: "sent",
    brief:
      "Module Signature électronique : le client signe le devis à distance, depuis un lien reçu par email ou SMS, avec valeur légale. Activation ponctuelle à 60 € HT, puis illimité. Essai offert sur 5 signatures.",
    mainLink: `${SITE}/signature`,
    timing: "same",
    holdout: true,
    axis: {
      ids: ["t:ia-anciennete-client"],
      reason: "Un client récent et un client installé n'ont pas les mêmes habitudes de signature : l'ancienneté change l'argument.",
    },
    cohorts: [
      cohort(
        "nouveaux",
        "Clients depuis moins de trois mois",
        "Ils ont pris leurs habitudes : un module qui raccourcit l'attente des signatures.",
        [[pred("customer_since", "within_days", "90")]],
        [{ aspect: "angle", text: "Moins d'allers-retours pour faire signer les premiers devis." }],
      ),
      cohort(
        "installes",
        "Clients installés",
        "Des devis signés depuis longtemps sur papier : le temps gagné sur les relances.",
        [[pred("customer_since", "older_than_days", "90")]],
        [{ aspect: "angle", text: "Le délai moyen entre l'envoi du devis et sa signature." }],
      ),
      fallback("Pas encore client : la signature comme démonstration du logiciel."),
    ],
    versions: {
      nouveaux: V(
        "Vos devis signés sans repasser chez le client",
        "La signature à distance, avec valeur légale, en un lien.",
        P("Vous avez fait vos premiers devis avec Atelier Nordaline. Reste souvent l'étape la plus lente : obtenir la signature."),
        P(
          "Avec le module Signature électronique, votre client signe depuis un lien reçu par email ou SMS. La signature a valeur légale, le devis signé se range tout seul dans le dossier du chantier.",
        ),
        L("Activation unique à 60 € HT, puis signatures illimitées", "5 signatures d'essai pour commencer"),
        B("Activer la signature", "/signature"),
      ),
      installes: V(
        "Combien de jours entre le devis et la signature ?",
        "La signature à distance raccourcit l'attente, sans relance.",
        P(
          "Vous envoyez des devis depuis longtemps avec Atelier Nordaline. Le temps perdu, il est souvent après : le devis attend sur un coin de table, chez le client.",
        ),
        P(
          "Le module Signature électronique envoie un lien que votre client signe sur son téléphone, avec valeur légale. Vous voyez quand il l'a ouvert, et vous savez quand relancer.",
        ),
        C("Pour l'essayer", "5 signatures offertes, puis une activation unique à 60 € HT et des signatures illimitées."),
        B("Activer la signature", "/signature"),
      ),
      [COHORTS.fallbackId]: V(
        "Des devis signés à distance, avec valeur légale",
        "Votre client signe depuis son téléphone.",
        P("Avec Atelier Nordaline, vos clients signent vos devis depuis un lien reçu par email ou SMS. La signature a valeur légale."),
        P("Essai offert sur 5 signatures."),
        B("Découvrir la signature", "/signature"),
      ),
      [HOLDOUT.cohortId]: V(
        "Nouveau module : la signature électronique",
        "Vos clients signent vos devis à distance.",
        P("Le module Signature électronique permet à vos clients de signer vos devis à distance, depuis un lien reçu par email ou SMS, avec valeur légale."),
        P("Activation ponctuelle à 60 € HT, puis illimité. Essai offert sur 5 signatures."),
        B("Découvrir la signature", "/signature"),
      ),
    },
    rates: { versions: tune(GOOD, 0.5), single: SINGLE },
  },
  {
    key: "retour",
    category: "product",
    name: "Revenez voir ce qui a changé",
    day: -43,
    hour: 9,
    status: "sent",
    brief:
      "Pour celles et ceux qui ne sont pas venus depuis un moment : trois choses ont changé (devis mobile, planning partagé, relances automatiques). Pour les habitués : raccourcis clavier et modèles de devis partagés entre collègues.",
    mainLink: `${SITE}/connexion`,
    timing: "local",
    holdout: true,
    axis: {
      ids: ["t:ia-recence-visite", "t:ia-niveau-usage"],
      reason:
        "Ceux qui ne viennent plus et ceux qui viennent tous les jours n'attendent pas le même rappel : la dernière visite, croisée avec l'usage, les sépare.",
    },
    cohorts: [
      cohort(
        "a-distance",
        "Pas venus depuis un mois",
        "On les a un peu perdus : trois raisons concrètes de revenir, sans reproche.",
        [[pred("last_seen_at", "older_than_days", "30")]],
        [
          { aspect: "angle", text: "Ce qui a changé depuis leur dernière visite." },
          { aspect: "tone", text: "Pas de reproche, une invitation." },
        ],
      ),
      cohort(
        "habitues",
        "Habitués",
        "Ils ouvrent l'application tous les jours : des raccourcis pour aller plus vite.",
        [[pred("events_30d", "gte", "40")]],
        [{ aspect: "angle", text: "Aller plus vite : raccourcis et modèles partagés." }],
      ),
      fallback("Un rappel des nouveautés, sans hypothèse d'usage."),
    ],
    versions: {
      "a-distance": V(
        "Trois choses ont changé depuis votre dernière visite",
        "Le devis sur téléphone, le planning partagé, les relances automatiques.",
        P("Cela fait un moment que vous n'êtes pas passé sur Atelier Nordaline. Pas de souci : voici ce qui a changé, en trois lignes."),
        L(
          "Le devis se fait maintenant sur téléphone, sur le chantier, même sans réseau.",
          "Le planning se partage par un lien : vos clients voient leur créneau.",
          "Les factures en retard se relancent toutes seules, à 7 et 15 jours.",
        ),
        P("Vos devis, vos clients et vos tarifs sont toujours là, tels que vous les avez laissés."),
        B("Retrouver mon atelier", "/connexion"),
      ),
      habitues: V(
        "Pour aller encore plus vite",
        "Raccourcis clavier et modèles de devis partagés entre collègues.",
        P("Vous ouvrez Atelier Nordaline presque tous les jours, alors voici deux nouveautés faites pour vous."),
        H("Les raccourcis clavier"),
        P("N pour un nouveau devis, D pour dupliquer, F pour transformer en facture. La liste complète s'ouvre avec la touche point d'interrogation."),
        H("Les modèles partagés"),
        P("Un devis type bien réglé se partage maintenant avec vos collègues : tout le monde part de la même base, avec les mêmes prix."),
        B("Voir les raccourcis", "/connexion"),
      ),
      [COHORTS.fallbackId]: V(
        "Ce qui a changé dans Atelier Nordaline",
        "Devis mobile, planning partagé, relances automatiques.",
        P("Trois nouveautés à connaître : le devis sur téléphone même sans réseau, le planning partagé par lien, et les relances automatiques des factures."),
        B("Ouvrir Atelier Nordaline", "/connexion"),
      ),
      [HOLDOUT.cohortId]: V(
        "Les nouveautés d'Atelier Nordaline",
        "Devis mobile, planning partagé, relances automatiques.",
        P(
          "Trois choses ont changé : devis mobile, planning partagé, relances automatiques. Et pour les habitués : raccourcis clavier et modèles de devis partagés entre collègues.",
        ),
        B("Ouvrir Atelier Nordaline", "/connexion"),
      ),
    },
    rates: { versions: tune(GOOD, 0.9), single: SINGLE },
  },
  {
    key: "stock",
    category: "promotions",
    name: "Le stock avant l'hiver",
    day: -34,
    hour: 9,
    status: "sent",
    brief:
      "Module Stock et achats : les fournitures sortent du stock au fil des chantiers, une alerte prévient quand un article passe sous le seuil, et le bon de commande au fournisseur se prépare tout seul. Activation unique à 120 € HT.",
    mainLink: `${SITE}/stock`,
    timing: "same",
    holdout: true,
    axis: {
      ids: ["t:ia-taille-equipe"],
      reason: "Le stock pèse plus lourd quand plusieurs camionnettes partent du même dépôt : la taille d'équipe change l'exemple.",
    },
    cohorts: [
      cohort(
        "grandes-equipes",
        "Équipes de neuf personnes et plus",
        "Plusieurs camionnettes, un dépôt : savoir ce qui reste sans compter.",
        [[pred("taille_equipe", "gte", "9")]],
        [{ aspect: "angle", text: "Le dépôt et les camionnettes, vus depuis le bureau." }],
      ),
      cohort(
        "petites-equipes",
        "Équipes de deux à huit",
        "Un atelier, une camionnette : ne plus partir sans la pièce qui manque.",
        [[pred("taille_equipe", "gte", "2"), pred("taille_equipe", "lte", "8")]],
        [{ aspect: "angle", text: "La pièce qui manque le matin du chantier." }],
      ),
      fallback("Le stock en général, pour les artisans seuls et les prospects."),
    ],
    versions: {
      "grandes-equipes": V(
        "Le dépôt et les camionnettes, vus depuis le bureau",
        "Le stock se met à jour au fil des chantiers, la commande se prépare seule.",
        P("Avec plusieurs équipes, personne ne sait vraiment ce qui reste au dépôt, et encore moins dans chaque camionnette."),
        P(
          "Le module Stock et achats suit chaque fourniture : elle sort du stock quand elle part sur un chantier, une alerte vous prévient sous le seuil, et le bon de commande au fournisseur se prépare tout seul.",
        ),
        C("Avant l'hiver", "Le bon moment pour faire l'inventaire une fois, puis ne plus jamais le refaire à la main."),
        B("Activer le stock", "/stock"),
      ),
      "petites-equipes": V(
        "Ne plus partir sans la pièce qui manque",
        "Une alerte avant la rupture, un bon de commande prêt à envoyer.",
        P("Le matin du chantier, il manque toujours une pièce, et c'est toujours celle qu'on croyait avoir."),
        P(
          "Le module Stock et achats suit vos fournitures au fil des chantiers. Quand un article passe sous le seuil que vous avez fixé, vous recevez une alerte, et le bon de commande au fournisseur est déjà prêt.",
        ),
        L("Activation unique à 120 € HT", "Vos fournisseurs habituels déjà dans la liste"),
        B("Activer le stock", "/stock"),
      ),
      [COHORTS.fallbackId]: V(
        "Le stock suit vos chantiers",
        "Alertes avant rupture et bons de commande prêts.",
        P("Le module Stock et achats suit vos fournitures au fil des chantiers, vous prévient sous le seuil et prépare le bon de commande."),
        P("Activation unique à 120 € HT."),
        B("Découvrir le stock", "/stock"),
      ),
      [HOLDOUT.cohortId]: V(
        "Nouveau module : Stock et achats",
        "Le stock suit vos chantiers.",
        P(
          "Les fournitures sortent du stock au fil des chantiers, une alerte prévient quand un article passe sous le seuil, et le bon de commande au fournisseur se prépare tout seul. Activation unique à 120 € HT.",
        ),
        B("Découvrir le stock", "/stock"),
      ),
    },
    rates: { versions: tune(GOOD, 0.3), single: SINGLE },
  },
  {
    key: "paiement",
    category: "promotions",
    name: "Être payé plus vite",
    day: -25,
    hour: 9,
    status: "sent",
    brief:
      "Module Paiement en ligne : un bouton « Payer » sur chaque facture, carte bancaire ou virement instantané, l'argent arrive sur votre compte sous 2 jours ouvrés. Activation unique à 80 € HT, puis 1,4 % par paiement par carte.",
    mainLink: `${SITE}/paiement`,
    timing: "best",
    holdout: true,
    axis: {
      ids: ["t:f-country"],
      reason:
        "Le moyen de paiement qui parle le plus dépend du pays : carte au Canada, lien qui fonctionne partout hors de France, virement instantané en France.",
    },
    cohorts: [
      cohort(
        "canada",
        "Canada",
        "Des clients au Canada : le paiement par carte en euros, sans parler de change.",
        [[pred("country", "eq", "CA")]],
        [{ aspect: "angle", text: "La carte avant tout, le virement instantané en second." }],
      ),
      cohort(
        "belgique-suisse",
        "Belgique, Suisse et Luxembourg",
        "Des factures envoyées hors de France : un lien qui fonctionne partout.",
        [[pred("country", "in", "BE", "CH", "LU")]],
        [{ aspect: "angle", text: "Une facture payable depuis n'importe quelle banque." }],
      ),
      cohort(
        "france",
        "France",
        "Le virement instantané pour être payé le jour même de la réception.",
        [[pred("country", "eq", "FR")]],
        [{ aspect: "angle", text: "Le virement instantané le jour de la réception du chantier." }],
      ),
      fallback("Le paiement en ligne en général."),
    ],
    versions: {
      canada: V(
        "Vos clients paient la facture par carte, en un clic",
        "Un bouton « Payer » sur chaque facture, l'argent sous 2 jours ouvrés.",
        P("Envoyer une facture, c'est facile. Être payé, c'est une autre histoire."),
        P(
          "Avec le module Paiement en ligne, chaque facture porte un bouton « Payer ». Votre client règle par carte bancaire depuis son téléphone, et l'argent arrive sur votre compte sous 2 jours ouvrés.",
        ),
        C("Le coût", "Activation unique à 80 € HT, puis 1,4 % par paiement par carte. Rien d'autre."),
        B("Activer le paiement en ligne", "/paiement"),
      ),
      "belgique-suisse": V(
        "Une facture que votre client paie depuis sa banque",
        "Carte ou virement instantané, l'argent sous 2 jours ouvrés.",
        P("Quand vos clients sont de l'autre côté de la frontière, le paiement traîne souvent pour une simple histoire de coordonnées bancaires."),
        P(
          "Le module Paiement en ligne ajoute un bouton « Payer » sur chaque facture : carte bancaire ou virement instantané, depuis n'importe quelle banque. L'argent arrive sur votre compte sous 2 jours ouvrés.",
        ),
        L("Activation unique à 80 € HT", "1,4 % par paiement par carte, rien sur les virements"),
        B("Activer le paiement en ligne", "/paiement"),
      ),
      france: V(
        "Payé le jour de la réception du chantier",
        "Le virement instantané depuis la facture, sans chèque à déposer.",
        P("Le chantier est terminé, le client est content, et le chèque arrivera « la semaine prochaine »."),
        P(
          "Avec le module Paiement en ligne, votre facture porte un bouton « Payer ». Votre client règle par virement instantané ou par carte avant même que vous ayez rangé le camion. L'argent arrive sous 2 jours ouvrés.",
        ),
        C("Le coût", "Activation unique à 80 € HT, puis 1,4 % par paiement par carte. Les virements sont sans frais."),
        B("Activer le paiement en ligne", "/paiement"),
      ),
      [COHORTS.fallbackId]: V(
        "Être payé plus vite, sans relancer",
        "Un bouton « Payer » sur chaque facture.",
        P(
          "Le module Paiement en ligne ajoute un bouton « Payer » sur chaque facture. Carte bancaire ou virement instantané, l'argent arrive sous 2 jours ouvrés.",
        ),
        B("Découvrir le paiement en ligne", "/paiement"),
      ),
      [HOLDOUT.cohortId]: V(
        "Nouveau module : le paiement en ligne",
        "Un bouton « Payer » sur chaque facture.",
        P(
          "Un bouton « Payer » sur chaque facture, carte bancaire ou virement instantané, l'argent arrive sur votre compte sous 2 jours ouvrés. Activation unique à 80 € HT, puis 1,4 % par paiement par carte.",
        ),
        B("Découvrir le paiement en ligne", "/paiement"),
      ),
    },
    rates: { versions: tune(GOOD, 0.6), single: SINGLE },
  },
  {
    key: "demarrer",
    category: "practical",
    name: "Bien démarrer",
    day: -16,
    hour: 9,
    status: "sent",
    brief:
      "Pour les nouveaux : les trois réglages qui font gagner le plus de temps la première semaine (importer ses tarifs, choisir son modèle de devis, connecter sa banque). Un appel de 20 minutes est offert avec l'équipe support.",
    mainLink: `${SITE}/demarrer`,
    timing: "same",
    holdout: true,
    axis: {
      ids: ["t:ia-cycle-de-vie", "t:ia-anciennete-client"],
      reason: "Un essai qui se termine et un client qui vient de payer n'ont pas besoin du même premier pas : le cycle de vie, croisé avec l'ancienneté.",
    },
    cohorts: [
      cohort(
        "en-essai",
        "En essai",
        "Quelques jours pour se décider : les trois réglages qui montrent la valeur tout de suite.",
        [[pred("subscription_status", "eq", "trialing")]],
        [{ aspect: "angle", text: "Voir la valeur avant la fin de l'essai." }],
      ),
      cohort(
        "recents",
        "Clients depuis moins de deux mois",
        "Ils ont payé, il faut qu'ils s'installent : l'appel de 20 minutes.",
        [[pred("customer_since", "within_days", "60"), pred("subscription_status", "eq", "active")]],
        [{ aspect: "offer", text: "L'appel de 20 minutes avec le support." }],
      ),
      fallback("Un rappel des bons réglages pour tous."),
    ],
    versions: {
      "en-essai": V(
        "Trois réglages pour juger sur pièce",
        "Vos tarifs, votre modèle de devis, votre banque : 15 minutes en tout.",
        P("Votre essai est en cours. Pour savoir si Atelier Nordaline vous fait vraiment gagner du temps, le mieux est de l'utiliser avec vos vrais chiffres."),
        L(
          "Importez vos tarifs depuis votre ancien fichier",
          "Choisissez un modèle de devis à vos couleurs",
          "Connectez votre banque pour voir les paiements arriver",
        ),
        P("Si vous préférez qu'on le fasse avec vous, un appel de 20 minutes est offert avec l'équipe support."),
        B("Faire les trois réglages", "/demarrer"),
      ),
      recents: V(
        "20 minutes avec nous pour bien vous installer",
        "Un appel offert avec l'équipe support, quand vous voulez.",
        P("Merci de nous avoir rejoints. Les premières semaines décident souvent de tout : si les réglages sont bons, le logiciel se fait oublier."),
        P(
          "Nous vous proposons un appel de 20 minutes avec l'équipe support. On importe vos tarifs ensemble, on règle votre modèle de devis, et vous repartez avec un atelier prêt.",
        ),
        C("Quand ?", "Du lundi au vendredi, de 8 h à 18 h, heure de Paris. Vous choisissez le créneau."),
        B("Réserver mon appel", "/demarrer"),
      ),
      [COHORTS.fallbackId]: V(
        "Les trois réglages qui font gagner du temps",
        "Tarifs, modèle de devis, banque.",
        P(
          "Importer ses tarifs, choisir son modèle de devis, connecter sa banque : les trois réglages qui font gagner le plus de temps. Un appel de 20 minutes est offert si vous voulez les faire avec nous.",
        ),
        B("Voir les réglages", "/demarrer"),
      ),
      [HOLDOUT.cohortId]: V(
        "Bien démarrer avec Atelier Nordaline",
        "Trois réglages et un appel offert.",
        P(
          "Les trois réglages qui font gagner le plus de temps la première semaine : importer ses tarifs, choisir son modèle de devis, connecter sa banque. Un appel de 20 minutes est offert avec l'équipe support.",
        ),
        B("Voir les réglages", "/demarrer"),
      ),
    },
    rates: { versions: tune(GOOD, 0.5), single: SINGLE },
  },
  {
    key: "janvier",
    category: "practical",
    name: "Fin d'année : préparer janvier",
    day: -8,
    hour: 8,
    status: "sent",
    brief:
      "Fin d'année : clôturer les factures de décembre, préparer les devis de janvier pendant les jours calmes. L'atelier ferme le 25 décembre et le 1er janvier ; le support reste joignable les autres jours.",
    mainLink: `${SITE}/fin-annee`,
    timing: "local",
    // No holdout group: its measurement window reaches today, where PostHog's "last visit" cannot tell
    // a return caused by the newsletter from an ordinary visit (see JOURNAL, defects read by the demo).
    holdout: false,
    axis: {
      ids: ["t:ia-famille-de-metier"],
      reason: "L'hiver ne pèse pas pareil selon le métier : saison creuse dehors, dépannages pour la plomberie et l'électricité, agencement pour le bois.",
    },
    cohorts: [
      cohort(
        "bois-hiver",
        "Menuiserie et ébénisterie",
        "L'hiver est la saison de l'agencement intérieur : les devis de janvier se préparent maintenant.",
        [[pred("metier", "in", ...BOIS)]],
        [{ aspect: "argument", text: "Les devis d'agencement intérieur pour janvier." }],
      ),
      cohort(
        "dehors",
        "Métiers d'extérieur",
        "Paysage, couverture, maçonnerie : la saison creuse, le bon moment pour la paperasse.",
        [[pred("metier", "in", ...DEHORS)]],
        [{ aspect: "angle", text: "Profiter de la saison creuse pour clôturer l'année." }],
      ),
      cohort(
        "fluides-hiver",
        "Plomberie et électricité",
        "L'hiver, c'est la saison des dépannages : clôturer vite pour rester disponible.",
        [[pred("metier", "in", ...FLUIDES)]],
        [{ aspect: "angle", text: "Clôturer décembre en dix minutes entre deux dépannages." }],
      ),
      fallback("La clôture de l'année, pour tous les métiers."),
    ],
    versions: {
      "bois-hiver": V(
        "Les devis d'agencement de janvier, c'est maintenant",
        "Pendant les jours calmes, préparez les chantiers d'intérieur.",
        P(
          "L'hiver, les chantiers passent à l'intérieur : dressings, bibliothèques, cuisines. Les clients y pensent pendant les fêtes et appellent en janvier.",
        ),
        P(
          "Profitez des jours calmes pour dupliquer vos devis d'agencement de l'an dernier et mettre vos tarifs à jour. En janvier, il ne restera qu'à ajuster les cotes.",
        ),
        C("Les dates", "L'atelier ferme le 25 décembre et le 1er janvier. Le support reste joignable les autres jours."),
        B("Préparer mes devis de janvier", "/fin-annee"),
      ),
      dehors: V(
        "La saison creuse, le bon moment pour clôturer l'année",
        "Factures de décembre, relances, devis du printemps.",
        P("Quand le gel arrête les chantiers d'extérieur, la paperasse a enfin sa place dans la semaine."),
        L(
          "Clôturez les factures de décembre et lancez les relances",
          "Exportez l'année pour votre expert-comptable",
          "Préparez les devis du printemps pendant que les clients y pensent",
        ),
        C("Les dates", "L'atelier ferme le 25 décembre et le 1er janvier. Le support reste joignable les autres jours."),
        B("Clôturer mon année", "/fin-annee"),
      ),
      "fluides-hiver": V(
        "Clôturer décembre entre deux dépannages",
        "Dix minutes pour finir l'année, et rester disponible.",
        P("L'hiver, les chaudières tombent en panne et le téléphone ne s'arrête pas. Pas le moment de passer une journée sur les factures."),
        P(
          "Depuis l'application, vous voyez en un écran les factures de décembre encore ouvertes, vous lancez les relances d'un geste, et l'export pour votre expert-comptable part tout seul.",
        ),
        C("Les dates", "L'atelier ferme le 25 décembre et le 1er janvier. Le support reste joignable les autres jours."),
        B("Voir mes factures ouvertes", "/fin-annee"),
      ),
      [COHORTS.fallbackId]: V(
        "Finir l'année tranquillement",
        "Clôturer décembre, préparer janvier.",
        P("Les jours calmes de fin d'année sont le bon moment pour clôturer les factures de décembre et préparer les devis de janvier."),
        P("L'atelier ferme le 25 décembre et le 1er janvier ; le support reste joignable les autres jours."),
        B("Préparer janvier", "/fin-annee"),
      ),
      [HOLDOUT.cohortId]: V(
        "Fin d'année : préparer janvier",
        "Clôturer décembre, préparer les devis.",
        P(
          "Clôturez les factures de décembre et préparez les devis de janvier pendant les jours calmes. L'atelier ferme le 25 décembre et le 1er janvier ; le support reste joignable les autres jours.",
        ),
        B("Préparer janvier", "/fin-annee"),
      ),
    },
    rates: { versions: tune(GOOD, 0.8), single: SINGLE },
  },
  {
    key: "bilan",
    category: "practical",
    name: "Votre année avec Atelier Nordaline",
    day: 2,
    hour: 9,
    status: "scheduled",
    brief:
      "Le bilan de l'année de chaque atelier : nombre de devis, factures envoyées, délai moyen de paiement, disponible dans l'application à partir du 23 décembre. Merci pour cette année.",
    mainLink: `${SITE}/bilan`,
    timing: "same",
    holdout: true,
    axis: { ids: ["t:ia-anciennete-client"], reason: "Une année complète ou une première année : le bilan ne se raconte pas de la même façon." },
    cohorts: [
      cohort(
        "anciens",
        "Avec nous depuis plus d'un an",
        "Une vraie année complète : le bilan comme remerciement.",
        [[pred("customer_since", "older_than_days", "365")]],
        [{ aspect: "tone", text: "Remerciement pour la fidélité." }],
      ),
      cohort(
        "premiere-annee",
        "Première année",
        "Une première année, même incomplète : ce qu'ils ont déjà fait.",
        [[pred("customer_since", "within_days", "365")]],
        [{ aspect: "angle", text: "Ce qu'ils ont déjà accompli en quelques mois." }],
      ),
      fallback("Un mot de fin d'année pour les prospects."),
    ],
    versions: {
      anciens: V(
        "Votre année en chiffres, et un grand merci",
        "Devis, factures, délai de paiement : votre bilan est prêt.",
        P("Une année de plus ensemble. Merci de votre confiance."),
        P(
          "À partir du 23 décembre, votre bilan de l'année vous attend dans l'application : le nombre de devis, les factures envoyées, et le délai moyen de paiement de vos clients, comparé à l'an dernier.",
        ),
        B("Voir mon bilan", "/bilan"),
      ),
      "premiere-annee": V(
        "Votre première année avec nous, en chiffres",
        "Ce que vous avez déjà fait, en un écran.",
        P("Vous nous avez rejoints cette année. Même en quelques mois, le chemin parcouru se voit."),
        P("À partir du 23 décembre, votre bilan vous attend dans l'application : vos devis, vos factures, et le délai moyen de paiement de vos clients."),
        B("Voir mon bilan", "/bilan"),
      ),
      [COHORTS.fallbackId]: V(
        "Merci pour cette année",
        "Et rendez-vous en janvier.",
        P("Merci d'avoir suivi nos nouvelles cette année. En janvier, nous vous montrerons ce qui arrive dans Atelier Nordaline."),
        B("Voir le site", "/bilan"),
      ),
      [HOLDOUT.cohortId]: V(
        "Votre bilan de l'année est prêt",
        "Devis, factures, délai de paiement.",
        P(
          "Le bilan de l'année de votre atelier est disponible dans l'application à partir du 23 décembre : nombre de devis, factures envoyées, délai moyen de paiement. Merci pour cette année.",
        ),
        B("Voir mon bilan", "/bilan"),
      ),
    },
    rates: { versions: GOOD, single: SINGLE },
  },
  {
    key: "tablette",
    category: "product",
    name: "Janvier : le planning sur tablette",
    day: 0,
    hour: 9,
    status: "draft",
    brief:
      "En janvier, le planning arrive sur tablette, en grand format pour le bureau ou le mur de l'atelier : glisser un chantier d'un jour à l'autre, voir toute l'équipe sur deux semaines.",
    mainLink: `${SITE}/tablette`,
    timing: "same",
    holdout: true,
    axis: {
      ids: ["t:ia-taille-equipe"],
      reason: "Seul, la tablette sert d'agenda ; en équipe, elle affiche le planning de tous : la taille d'équipe change l'usage.",
    },
    cohorts: [
      cohort(
        "avec-planning",
        "Équipes de deux personnes et plus",
        "Ils gèrent une équipe : le planning au mur de l'atelier.",
        [[pred("taille_equipe", "gte", "2")]],
        [{ aspect: "angle", text: "Le planning au mur de l'atelier." }],
      ),
      cohort(
        "seuls",
        "Artisans seuls",
        "Ils travaillent seuls : la tablette comme agenda de chantier.",
        [[pred("taille_equipe", "eq", "1")]],
        [{ aspect: "angle", text: "La tablette comme agenda de chantier." }],
      ),
      fallback("La nouveauté en général."),
    ],
    versions: {
      "avec-planning": V(
        "Le planning de l'équipe, au mur de l'atelier",
        "Deux semaines d'un coup d'œil, sur tablette.",
        P(
          "En janvier, le planning arrive sur tablette, en grand format. Posée au mur de l'atelier ou sur le bureau, elle montre toute l'équipe sur deux semaines.",
        ),
        P("Un chantier qui glisse ? Vous le déplacez du doigt, et chacun le voit sur son téléphone."),
        B("Être prévenu de la sortie", "/tablette"),
      ),
      seuls: V(
        "Votre agenda de chantier, en grand",
        "Le planning sur tablette arrive en janvier.",
        P(
          "En janvier, le planning arrive sur tablette. Pour vous qui travaillez seul, c'est un agenda de chantier lisible d'un coup d'œil, posé sur le bureau.",
        ),
        B("Être prévenu de la sortie", "/tablette"),
      ),
    },
    rates: { versions: GOOD, single: SINGLE },
  },
];

// ---------- The editor thread (what the person asked, what the assistant answered) ----------
// Text only, with no replayable action: the thread of a demo newsletter tells how it was made.
export function demoChat(nl: DemoNewsletter): { role: "user" | "assistant"; text: string }[] {
  const groups = nl.cohorts.filter((c) => c.id !== COHORTS.fallbackId);
  const names = groups.map((c) => `« ${c.name} »`);
  const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} et ${names[names.length - 1]}` : (names[0] ?? "");
  const share = Math.round(DEMO.holdoutShare * 100);
  const timing =
    nl.timing === "local" ? ` Envoi à ${nl.hour} h dans le fuseau de chacun.` : nl.timing === "best" ? " Envoi à l'heure où chacun ouvre le plus souvent." : "";
  const written = Object.keys(nl.versions).filter((k) => k !== HOLDOUT.cohortId).length;
  const out: { role: "user" | "assistant"; text: string }[] = [{ role: "user", text: `${nl.brief}\nLien : ${nl.mainLink}` }];
  if (groups.length === 0) {
    out.push({
      role: "assistant",
      text: `Une seule version pour tout le monde, comme demandé. Je l'ai écrite à partir de votre texte et de votre marque.${timing}`,
    });
    return out;
  }
  out.push({
    role: "assistant",
    text: `Je propose ${groups.length} groupes : ${list}, plus « Tous les autres ».${nl.holdout ? ` ${share} % des contacts, tirés au hasard, recevront la version unique : c'est elle qui mesure ce que les versions rapportent.` : ""}${timing}`,
  });
  out.push({ role: "user", text: "Ça me va, écris les versions." });
  out.push({
    role: "assistant",
    text:
      written >= groups.length + 1
        ? "Les versions sont écrites. Les chiffres et les liens viennent de votre texte ; relisez-les avant l'envoi."
        : `${written} versions sont écrites sur ${groups.length + 1}. Il reste la version de « Tous les autres ».`,
  });
  return out;
}
