// Versions, holdout, each reader's time and the journey of each email.

// Number of versions: bounds of the setting offered to the client (the "Tous les autres" (everyone else) cohort counts as one).
export const VERSIONS = {
  min: 1,
  max: 12,
  // Preview of a group's members: people per page.
  membersPageSize: 25,
  // Differences a version can carry compared with the others (proposed by the AI, shown to the client).
  aspects: ["angle", "argument", "offer", "tone", "language"] as const,
} as const;

export type VersionAspect = (typeof VERSIONS.aspects)[number];

// Holdout group: a share of readers receives the single version, without personalization.
// Statistics page: thresholds for naming a best and a worse version
// (recipients of a version), and number of newsletters on the curve.
export const STATS_VIEW = {
  minPerVersion: 100,
  curveMax: 12,
  branchesMax: 5,
  // "Ce qui a marché, par branche" (what worked, per branch): a branch measured on fewer newsletters comes after
  // the others, with the "à confirmer" (to be confirmed) label, its gap without a verdict color.
  branchMinNewsletters: 2,
};

export const HOLDOUT = {
  // Id of the single version (pseudo-cohort: versions, sends, campaigns, statistics).
  cohortId: "version-unique",
  // Default workspace setting (changeable newsletter by newsletter).
  defaultEnabled: true,
  defaultShare: 0.1,
  minShare: 0.05,
  maxShare: 0.2,
  // Below this audience, the single version is not offered (nothing measurable).
  minAudience: 300,
  // CHOICE TO CONFIRM: the single version does not count in the personalization quota. One setting to switch back.
  countsInQuota: false,
  // Measurement window after the send (days), adjustable by the client.
  windowDays: 7,
  windowDaysMin: 1,
  windowDaysMax: 30,
  // Decision rule: no conclusion without these thresholds. A gap is shown only if it is clear
  // (two-proportion test, two-sided, at the zCritical threshold); the multiplier only if the single
  // version has enough responses for a ratio to make sense.
  minPerArm: 150,
  minConversions: 20,
  minHoldoutConversionsForRatio: 5,
  zCritical: 1.96,
  // Outcomes: clicks (if the provider gives them), payment (Stripe, renewals excluded), return to the
  // product (PostHog) after at least `dormantDays` days without coming. "conversion" = payment or return.
  outcomes: ["conversion", "payment", "return", "clicks"] as const,
  primaryOutcome: "conversion",
  dormantDays: 14,
  // Cumulative gain: over the last measured newsletters.
  cumulativeLast: 6,
} as const;

export type HoldoutOutcome = (typeof HOLDOUT.outcomes)[number];

// Activity attributes read from the sources: used for each reader's time and for measurements, never for cohort
// rules (hidden from the dictionary and from the AI).
export const ACTIVITY_ATTRIBUTES = {
  // Usage histogram "day:hour:count" (day 1 = Monday, UTC hour), aggregated over 90 days at most.
  histogram: "activity",
  // Days of activity (YYYY-MM-DD, 90 at most).
  activeDays: "active_days",
  // Payments excluding renewals (ISO dates, 120 days at most).
  payments: "payments",
  // The person's known time zone (PostHog: $geoip_time_zone; CRM: time zone field).
  timezone: ["timezone", "time_zone", "tz"],
  country: ["country", "pays", "country_code"],
  city: ["city", "ville"],
  // PostHog connector: 24 event counts per local hour, weekend share, last visit.
  activeHours: "active_hours",
  weekendShare: "weekend_share",
  lastSeen: "last_seen_at",
} as const;

export const HIDDEN_ATTRIBUTES: readonly string[] = [ACTIVITY_ATTRIBUTES.histogram, ACTIVITY_ATTRIBUTES.activeDays, ACTIVITY_ATTRIBUTES.payments];

// Each reader's time.
export const TIMING = {
  modes: ["same", "local", "best"] as const,
  defaultMode: "same",
  defaultLocalTime: "09:00",
  // "Au meilleur moment de chacun" (at each reader's best time): send window (days).
  windowDays: 2,
  windowDaysMin: 1,
  windowDaysMax: 7,
  // Below this number of events, a person takes the time of their group, then the chosen time.
  minEvents: 8,
  // A group has a usage time only if enough of its members have one.
  minGroupMembers: 10,
  // Share of weekend events above which the person receives on the weekend.
  weekendShare: 0.7,
  // Waves: departures grouped at this step (minutes).
  waveStepMinutes: 15,
  // Campaigns (Brevo, Mailchimp...): beyond this number of campaigns, local time is not offered.
  maxCampaigns: 40,
  // Confidence in a person's time zone, depending on where it comes from.
  confidence: { timezone: "high", city: "high", country: "medium", countryMulti: "low", workspace: "none" } as const,
  // Time zones kept in memory (one formatter per time zone, never one per person: each formatter costs
  // memory outside the JavaScript heap). Beyond that, the cache is emptied and rebuilt.
  cachedZones: 1000,
} as const;

export type TimingMode = (typeof TIMING.modes)[number];

export type TzSource = keyof typeof TIMING.confidence;

// Country → main time zone; "multi": the country has several time zones (the city or the known time zone wins).
export const COUNTRY_TIMEZONES: Record<string, { tz: string; multi?: boolean }> = {
  FR: { tz: "Europe/Paris" },
  BE: { tz: "Europe/Brussels" },
  CH: { tz: "Europe/Zurich" },
  LU: { tz: "Europe/Luxembourg" },
  MC: { tz: "Europe/Monaco" },
  DE: { tz: "Europe/Berlin" },
  AT: { tz: "Europe/Vienna" },
  NL: { tz: "Europe/Amsterdam" },
  ES: { tz: "Europe/Madrid", multi: true },
  IT: { tz: "Europe/Rome" },
  PT: { tz: "Europe/Lisbon", multi: true },
  GB: { tz: "Europe/London" },
  IE: { tz: "Europe/Dublin" },
  SE: { tz: "Europe/Stockholm" },
  DK: { tz: "Europe/Copenhagen" },
  NO: { tz: "Europe/Oslo" },
  FI: { tz: "Europe/Helsinki" },
  PL: { tz: "Europe/Warsaw" },
  MA: { tz: "Africa/Casablanca" },
  TN: { tz: "Africa/Tunis" },
  DZ: { tz: "Africa/Algiers" },
  SN: { tz: "Africa/Dakar" },
  CI: { tz: "Africa/Abidjan" },
  SG: { tz: "Asia/Singapore" },
  JP: { tz: "Asia/Tokyo" },
  IN: { tz: "Asia/Kolkata" },
  AE: { tz: "Asia/Dubai" },
  IL: { tz: "Asia/Jerusalem" },
  US: { tz: "America/New_York", multi: true },
  CA: { tz: "America/Toronto", multi: true },
  MX: { tz: "America/Mexico_City", multi: true },
  BR: { tz: "America/Sao_Paulo", multi: true },
  AU: { tz: "Australia/Sydney", multi: true },
  RU: { tz: "Europe/Moscow", multi: true },
};

// Cities → time zone (mostly countries with several time zones). Key in lower case, without accents.
export const CITY_TIMEZONES: Record<string, string> = {
  "new york": "America/New_York",
  boston: "America/New_York",
  miami: "America/New_York",
  chicago: "America/Chicago",
  austin: "America/Chicago",
  denver: "America/Denver",
  "san francisco": "America/Los_Angeles",
  "los angeles": "America/Los_Angeles",
  seattle: "America/Los_Angeles",
  montreal: "America/Toronto",
  quebec: "America/Toronto",
  toronto: "America/Toronto",
  vancouver: "America/Vancouver",
  calgary: "America/Edmonton",
  sydney: "Australia/Sydney",
  melbourne: "Australia/Melbourne",
  perth: "Australia/Perth",
  "sao paulo": "America/Sao_Paulo",
  mexico: "America/Mexico_City",
  "las palmas": "Atlantic/Canary",
  "pointe-a-pitre": "America/Guadeloupe",
  "fort-de-france": "America/Martinique",
  "saint-denis": "Indian/Reunion",
  noumea: "Pacific/Noumea",
  papeete: "Pacific/Tahiti",
  cayenne: "America/Cayenne",
};

// Journey of each email: search and pagination.
// Steps tracked for each email (live tracking). A step the provider does not give is shown as such.
export const STAT_KEYS_JOURNEY = ["planned", "sent", "delivered", "bounced", "opened", "clicked", "unsubscribed"] as const;

export const JOURNEY = {
  searchLimit: 20,
  pollMs: 4000,
} as const;
