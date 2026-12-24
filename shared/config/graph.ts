// Contact graph.

// Traits of each contact, axes, crossings, weekly snapshots, ranking of branches.
export const GRAPH = {
  // Automatic update: one snapshot at the latest every refreshDays days; the scheduler checks
  // every schedulerPollMs milliseconds whether a snapshot is due (data synced or old snapshot).
  refreshDays: 7,
  schedulerPollMs: 60_000,
  // Mechanical buckets (before any AI proposal). Ages in days, from most recent to oldest.
  seniorityDays: [30, 90, 365, 730],
  recencyDays: [7, 30, 90],
  // Amounts and numbers: buckets at quantiles, rounded bounds.
  numberQuantiles: [0.34, 0.67, 0.9],
  // A text field becomes a "value" axis if it has at most maxValues frequent values that cover minCategoryCoverage.
  maxValues: 8,
  minCategoryCoverage: 0.6,
  // Worth of axes as a basis for personalization.
  quality: {
    // Below: "sparse" axis.
    minCoverage: 0.25,
    // Above (share of the largest value): "unbalanced" axis.
    maxTopShare: 0.85,
    // Minimum normalized entropy of the groups.
    minBalance: 0.35,
  },
  // Notable crossings: never noise presented as a discovery.
  crossings: {
    // Minimum size of the group and of the intersection.
    minGroup: 40,
    minBoth: 30,
    // Minimum gap between the share in the group and the share overall (in points, 0..1), minimum ratio,
    // and minimum standardized gap (proportion test, z).
    minDelta: 0.12,
    minLift: 1.3,
    minZ: 4,
    maxStored: 40,
    maxPerPair: 2,
    // One axis in at most this many kept crossings, and a crossing between two axes of the same family
    // (usage and payment, for example) weighs less: the obvious does not hide the discoveries.
    maxPerAxis: 4,
    sameKindWeight: 0.5,
  },
  // Movements from one snapshot to the next: transitions kept per axis.
  maxTransitionsPerAxis: 5,
  minTransition: 3,
  // Snapshots kept per workspace.
  maxRuns: 60,
  // Points sent to the browser: beyond this, a regular sample (counts stay those of all contacts).
  maxPoints: 60_000,
  maxPointsMobile: 8000,
  // 3D scene (web/src/components/graph): layout, rendering, framing, motion, labels. Distances in scene
  // units, durations in milliseconds. Colors: --graph-* tokens (web/src/theme/tokens.css).
  scene: {
    // Clusters: radius = minRadius + radiusPerCbrt × cube root of the count; two neighbors on the ring keep
    // at least gap between their edges; height offset (share of the ring radius) for relief.
    minRadius: 0.6,
    radiusPerCbrt: 0.45,
    gap: 2.2,
    lift: 0.12,
    // Gaussian cloud: standard deviation = radius / sigma; points go up to (1 + fringe) radius.
    sigma: 2.1,
    fringe: 0.25,
    // Crossing: the cluster becomes a column (radius as a share of its ball's radius, same volume), empty space
    // between two strata (share of the height).
    columnRadius: 0.62,
    columnWall: 0.22,
    // Row of columns: curvature of the arc (edge pull-back, share of the half-width), camera sway
    // instead of a full rotation (amplitude in degrees, speed).
    rowCurve: 0.35,
    swayDeg: 14,
    swaySpeed: 0.22,
    crossElevationDeg: 11,
    strataGap: 0.012,
    // Not filled in: disk under the whole (radii in multiples of the ring radius, height in multiples of
    // the clusters' half-height, thickness).
    dustInner: 0.2,
    dustOuter: 1.05,
    dustDrop: 0.9,
    dustThickness: 0.5,
    // Points: diameter in scene units for densityRef points, adjusted to the number shown.
    pointSize: 0.3,
    pointSizeLite: 0.36,
    densityRef: 3000,
    minPointPx: 1.6,
    pointAlpha: 0.95,
    minAlpha: 0.5,
    unknownAlpha: 0.5,
    unknownSize: 0.6,
    // Glowing core of a cluster (size in radii, opacity), ring of a notable crossing.
    coreScale: 1.5,
    coreOpacity: 0.32,
    ringScale: 2.5,
    ringOpacity: 0.65,
    // Depth: share of brightness lost at the back of the scene.
    fog: 0.62,
    // Framing: field of view (degrees), share of the height taken by the clusters, camera height (degrees).
    fov: 30,
    fill: 0.8,
    elevationDeg: 27,
    // Angle of the largest cluster on the ring at start; a notable crossing gets its badge by default only
    // from this ratio between the share in the cluster and the share overall (the others on hover).
    firstAngleDeg: 70,
    badgeMinLift: 1.6,
    badgesShown: 3,
    // Motion.
    openMs: 1900,
    // Sphere the points are born from at opening (share of the whole's radius).
    birthRadius: 0.3,
    regroupMs: 1600,
    flyMs: 1100,
    stagger: 0.32,
    overshoot: 0.9,
    arc: 0.22,
    autoRotateSpeed: 0.5,
    idleResumeMs: 5000,
    breathe: 0.022,
    hoverDim: 0.4,
    selectDim: 0.12,
    zoomStep: 1.4,
    // Labels: at most labelMax (labelMaxLite on a phone), a small cluster gets its own only beyond labelMinPx
    // of on-screen radius (or on hover).
    labelMax: 14,
    labelMaxLite: 6,
    labelMinPx: 22,
    // Flows (movements since the previous snapshot): minimum count, curve height, segments.
    flowMin: 3,
    flowLift: 0.45,
    flowSegments: 64,
    // Particles of a flow: one per person who moved, between these bounds; speed (curve laps per second),
    // size in scene units.
    flowParticlesMin: 14,
    flowParticlesMax: 90,
    flowSpeed: 0.14,
    flowParticleSize: 0.45,
    // Small clusters: raised brightness (opacity, and size by square root) up to smallBoostMax, the more so as the
    // cluster is small compared with smallBoostRef contacts.
    smallBoostRef: 400,
    smallBoostMax: 2,
  },
  // Traits proposed by the AI and added by the client.
  traits: {
    maxAi: 10,
    maxClient: 30,
    maxRules: 6,
    maxBounds: 6,
    nameChars: 60,
    descriptionChars: 240,
    labelChars: 40,
    textChars: 600,
    methods: ["value", "numberBuckets", "dateBuckets", "rules"],
  },
  // Gender inferred from the first name: off by default, turned on by the client. Confidence threshold below which
  // the gender stays "unknown". Only the list of distinct first names goes to the AI, in batches.
  gender: {
    enabledByDefault: false,
    minConfidence: 0.9,
    namesPerCall: 400,
    maxNames: 4000,
    nameChars: 40,
  },
  // AI findings on the graph: three to six, regenerated when the graph really changes (the share of a value
  // moves by more than signatureStep, an axis or a crossing appears or disappears).
  // autoRead: findings read in the background from the first snapshot (without waiting for a click), pollMs: waiting screen.
  // Home arrival screen: findings shown, branches proposed, groups per branch.
  arrival: { insights: 3, branches: 3, groups: 4 },
  // Axis families whose movement counts first in "Depuis le relevé précédent" (since the previous snapshot).
  meaningfulKinds: ["payment", "offer", "usage", "purchases", "engagement"] as string[],
  insights: { min: 3, max: 6, textChars: 280, signatureStep: 0.05, maxCrossingsSent: 20, autoRead: true, pollMs: 1500 },
  // "Par quelle branche décliner ?" (which branch to split by?): recommended axes, two-axis combinations, groups per proposal.
  branches: { maxRecommended: 5, maxCombos: 3, maxGroups: 6, briefChars: 8000, cacheEntries: 30 },
  // Brief words that point to an axis family (fallback without AI, French). The family comes from DATA_MAP.kinds.
  briefHints: {
    offer: ["offre", "plan", "tarif", "prix", "formule", "upgrade", "passer", "abonnement", "pro", "équipe"],
    place: ["pays", "ville", "région", "local", "salon", "événement", "rencontre", "fuseau", "heure", "atelier"],
    language: ["anglais", "langue", "traduction", "english", "international"],
    usage: ["fonction", "fonctionnalité", "nouveauté", "utiliser", "usage", "astuce", "découvrir", "tableau de bord"],
    seniority: ["anniversaire", "ancien", "fidèle", "bienvenue", "nouveaux", "depuis"],
    purchases: ["option", "module", "achat", "export", "api", "dépense", "panier", "commande"],
    payment: ["paiement", "facture", "essai", "résilié", "renouvellement", "carte", "retard", "revenir"],
    role: ["métier", "poste", "développeur", "marketing", "fondateur", "équipe", "rôle"],
    engagement: ["newsletter", "lecteurs", "ouvert", "clic"],
    other: [],
  } as Record<string, string[]>,
  // Countries: broad region and main time zone (traits inferred from the country).
  countries: {
    FR: { zone: "westEurope", tz: "Europe/Paris" },
    BE: { zone: "westEurope", tz: "Europe/Brussels" },
    CH: { zone: "westEurope", tz: "Europe/Zurich" },
    LU: { zone: "westEurope", tz: "Europe/Luxembourg" },
    DE: { zone: "centralEurope", tz: "Europe/Berlin" },
    AT: { zone: "centralEurope", tz: "Europe/Vienna" },
    NL: { zone: "westEurope", tz: "Europe/Amsterdam" },
    GB: { zone: "britishIsles", tz: "Europe/London" },
    IE: { zone: "britishIsles", tz: "Europe/Dublin" },
    ES: { zone: "southEurope", tz: "Europe/Madrid" },
    PT: { zone: "southEurope", tz: "Europe/Lisbon" },
    IT: { zone: "southEurope", tz: "Europe/Rome" },
    CA: { zone: "northAmerica", tz: "America/Toronto" },
    US: { zone: "northAmerica", tz: "America/New_York" },
    MA: { zone: "africa", tz: "Africa/Casablanca" },
    SN: { zone: "africa", tz: "Africa/Dakar" },
  } as Record<string, { zone: string; tz: string }>,
  // A contact whose domain is shared by at least sharedDomainMin contacts belongs to a company
  // "with several accounts". Buckets of the number of accounts per domain.
  domainSizeBounds: [2, 5, 15],
  // Sample data domain that stands in for personal email (@example.com addresses).
  examplePersonalDomains: ["example.com"],
  // Family of a field recognized by its name (mechanical traits, before the AI). Words in lower case.
  kindHints: {
    offer: ["plan", "offre", "tier", "formule", "seats", "sieges"],
    payment: ["status", "statut", "paiement", "payment", "billing"],
    role: ["role", "poste", "job", "metier", "title", "fonction"],
    usage: ["session", "usage", "active", "visit", "seen", "login"],
    purchases: ["addon", "option", "paid", "total", "amount", "montant", "achat", "order", "commande", "revenue"],
    seniority: ["since", "created", "signup", "subscribed", "depuis", "inscription"],
    place: ["country", "pays", "city", "ville", "region", "locality"],
    language: ["language", "langue", "lang", "locale"],
    engagement: ["newsletter", "open", "click", "nps"],
  } as Record<string, string[]>,
} as const;
