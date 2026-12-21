// Readable labels of known (canonical) attributes. An unknown attribute keeps its name.
export const ATTRIBUTE_LABELS: Record<string, string> = {
  plan: "plan",
  billing_interval: "facturation",
  subscription_status: "statut d'abonnement",
  canceled_at: "date de résiliation",
  last_payment_at: "dernier paiement",
  total_paid: "total payé",
  currency: "devise",
  customer_since: "client depuis",
  last_seen_at: "dernière visite",
  country: "pays",
  city: "ville",
  sessions_30d: "sessions sur 30 jours",
  language: "langue",
  first_name: "prénom",
  signup_at: "date d'inscription",
  subscribed_at: "date d'inscription à la newsletter",
  seats: "sièges",
  lifecycle_stage: "étape du cycle de vie",
  lead_status: "statut du lead",
  job_title: "poste",
  deals_count: "deals",
  last_deal_amount: "montant du dernier deal",
  last_visit_at: "dernière visite",
  contact_since: "contact depuis",
  has_organization: "rattaché à une organisation",
  open_deals: "deals en cours",
  won_deals: "deals gagnés",
  won_value: "montant gagné",
  open_deal_stage: "étape du deal en cours",
  last_won_at: "date du dernier deal gagné",
  // Attributes already produced by the Stripe and PostHog connectors, without a label until then
  // (the contact card showed "Peak hour", "Events 30d").
  subscription_amount: "montant de l'abonnement",
  timezone: "fuseau horaire",
  active_hours: "heures d'activité",
  peak_hour: "heure de pointe",
  weekend_share: "part du week-end",
  events_30d: "événements sur 30 jours",
  // Common fields of a craftsmen product database (and of the demo).
  metier: "métier",
  taille_equipe: "taille d'équipe",
  // E-commerce sources (shared model, COMMERCE in shared/config/commerce.ts).
  orders_band: "nombre de commandes",
  spent_band: "total dépensé",
  basket_band: "panier moyen",
  last_order_band: "dernière commande",
  first_order_at: "date de la première commande",
  last_order_at: "date de la dernière commande",
  buyer_type: "type d'acheteur",
  purchased_categories: "catégories achetées",
  top_products: "produits les plus achetés",
  used_discount: "a utilisé un code de réduction",
  abandoned_cart_recent: "panier abandonné récent",
  customer_tags: "étiquettes client",
  customer_group: "groupe de clients",
  shop_segment: "segment d'achat",
  email_marketing_consent: "accepte les emails commerciaux",
  // Enrichment: attributes of the contact's company (ENRICH.attrs).
  company: "entreprise",
  company_sector: "secteur de l'entreprise",
  company_size: "taille de l'entreprise",
  company_country: "pays de l'entreprise",
  company_region: "région de l'entreprise",
  company_city: "ville de l'entreprise",
  company_age: "ancienneté de l'entreprise",
  company_turnover: "chiffre d'affaires de l'entreprise",
  company_type: "type d'organisation",
  company_tech: "technologie du site",
  company_identified: "entreprise identifiée",
};

// Labels of the fields specific to the example data (server/data/example.ts). They only apply in a workspace
// that uses this data: a field with the same name coming from a real client tool keeps its original name.
export const EXAMPLE_ATTRIBUTE_LABELS: Record<string, string> = {
  job_role: "fonction",
  signup_source: "origine de l'inscription",
  paid_last_90d: "payé sur 90 jours",
  active_weeks_12: "semaines actives sur 12",
  addon_export: "option Export",
  addon_api: "option API",
  addon_sso: "option SSO",
  nps_score: "note NPS",
  beta_tester: "testeur en avant-première",
};

// Does the current workspace use the example data? The server answers for the current request
// (server/i18n.ts), the interface for the open account (lib/session.tsx). Default: no.
let exampleScope: () => boolean = () => false;
export function setExampleScope(fn: () => boolean) {
  exampleScope = fn;
}

// Names the current workspace gave its own fields (Contacts tab): the server answers for the current request
// (server/i18n.ts), the interface for the open account (lib/session.tsx). They come before every other label.
let fieldLabelScope: () => Record<string, string> = () => ({});
export function setFieldLabelScope(fn: () => Record<string, string>) {
  fieldLabelScope = fn;
}

export function attrLabel(name: string, example: boolean = exampleScope()): string {
  // Client-specific field without a label: read without its underscores ("taille equipe", not "taille_equipe").
  return fieldLabelScope()[name] ?? ATTRIBUTE_LABELS[name] ?? (example ? EXAMPLE_ATTRIBUTE_LABELS[name] : undefined) ?? name.replace(/_/g, " ");
}

// Readable labels of known values (the others are shown as is).
export const VALUE_LABELS: Record<string, Record<string, string>> = {
  subscription_status: {
    active: "actif",
    canceled: "résilié",
    none: "aucun",
    past_due: "paiement en retard",
    trialing: "en essai",
    unpaid: "impayé",
    incomplete: "incomplet",
  },
  billing_interval: { month: "mensuelle", year: "annuelle" },
  // E-commerce sources: ranges and segments (keys of COMMERCE in shared/config/commerce.ts).
  orders_band: { none: "aucune", one: "1 commande", two_three: "2 à 3 commandes", four_nine: "4 à 9 commandes", ten_plus: "10 commandes ou plus" },
  spent_band: { lt50: "moins de 50", "50_200": "50 à 200", "200_500": "200 à 500", "500_1000": "500 à 1 000", "1000_plus": "1 000 ou plus" },
  basket_band: { lt25: "moins de 25", "25_50": "25 à 50", "50_100": "50 à 100", "100_200": "100 à 200", "200_plus": "200 ou plus" },
  last_order_band: { lt30: "moins de 30 jours", "30_90": "30 à 90 jours", "90_180": "90 à 180 jours", "180_365": "180 à 365 jours", gt365: "plus d'un an" },
  buyer_type: { none: "aucun achat", one_time: "une seule commande", repeat: "client fidèle" },
  shop_segment: { best: "meilleurs clients", loyal: "fidèles", new: "nouveaux", at_risk: "à relancer", lost: "perdus" },
  // Enrichment: unified ranges and families (keys in ENRICH).
  company_sector: {
    tech: "tech et logiciels",
    finance: "finance et assurance",
    real_estate: "immobilier",
    services: "conseil et services aux entreprises",
    industry: "industrie et énergie",
    construction: "bâtiment et travaux",
    commerce: "commerce",
    transport: "transport et logistique",
    health: "santé",
    education: "enseignement et formation",
    public: "secteur public",
    nonprofit: "associatif",
    hospitality: "hôtellerie, restauration et loisirs",
    media: "médias et culture",
    agrifood: "agriculture et agroalimentaire",
  },
  company_size: {
    micro: "1 à 10 salariés",
    small: "11 à 50 salariés",
    medium: "51 à 200 salariés",
    mid: "201 à 1 000 salariés",
    large: "1 001 à 5 000 salariés",
    xlarge: "plus de 5 000 salariés",
  },
  company_age: { lt2: "moins de 2 ans", y2_5: "de 2 à 5 ans", y5_10: "de 5 à 10 ans", y10_20: "de 10 à 20 ans", y20p: "plus de 20 ans" },
  company_turnover: { lt1m: "moins de 1 M€", m1_10: "de 1 à 10 M€", m10_50: "de 10 à 50 M€", m50_250: "de 50 à 250 M€", m250p: "plus de 250 M€" },
  company_type: {
    company: "entreprise",
    independent: "indépendant",
    nonprofit: "association",
    public: "organisme public",
    education: "établissement d'enseignement",
  },
};

export function valueLabel(attr: string, value: string): string {
  return VALUE_LABELS[attr]?.[value] ?? value;
}

// Canonical name of a field: no accents, lower case, words joined by "_" ("Métier" becomes "metier").
// Imports (CSV, API) write it this way; the group engine also finds a field by this name.
export function slugAttr(h: string): string {
  return h
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
}
