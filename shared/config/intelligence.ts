import { PRODUCT } from "./product.js";

// Account intelligence: cohorts, the dictionary of traits, axes, the data map, memory and site reading.

export const COHORTS = {
  // Below this number of people, a cohort must be merged.
  minSize: 30,
  maxCount: 12,
  fallbackId: "tous-les-autres",
  fallbackName: "Tous les autres",
  sampleRecipients: 3,
  // Group of a graph branch with no attribute rule (address type, sources, gender...):
  // the rule carries the list of addresses, on this reserved attribute (never a data field).
  memberAttr: "$contact",
} as const;

export const DICTIONARY = {
  topValues: 8,
  // Beyond this number of distinct values, a text field has no "frequent values".
  maxDistinctForTopValues: 60,
  // Personal attributes: their values are never sent to the AI. Words of the field name (six languages), in addition
  // to the shape of the values (email, phone, birth date, IBAN: server/cohorts/profiles.ts).
  piiPatterns: [
    "email",
    "mail",
    "courriel",
    "correo",
    "name",
    "nom",
    "prenom",
    "firstname",
    "lastname",
    "surname",
    "vorname",
    "nachname",
    "nombre",
    "apellido",
    "cognome",
    "sobrenome",
    "phone",
    "telephone",
    "tel",
    "mobile",
    "portable",
    "gsm",
    "cell",
    "cellphone",
    "handy",
    "telefon",
    "telefono",
    "telefone",
    "celular",
    "cellulare",
    "address",
    "adresse",
    "anschrift",
    "direccion",
    "indirizzo",
    "endereco",
    "street",
    "rue",
    "strasse",
    "naissance",
    "birth",
    "birthday",
    "birthdate",
    "dob",
    "geburtsdatum",
    "geburtstag",
    "nacimiento",
    "nascita",
    "nascimento",
    "iban",
    "bic",
    "ssn",
    "ip",
  ],
  // A value is sent to the AI only if at least this number of records share it (never the value of a single
  // person, never free text written by a contact). Maximum length of each value sent.
  minSharedForAi: 5,
  valueMaxCharsForAi: 80,
  // Share of a field's values shaped like personal data (email, phone, IBAN) for the field
  // to be classed as personal, whatever its name. Dates: share of dates more than N years old (birth).
  personalShapeShare: 0.2,
  birthDateMinYears: 16,
  birthDateShare: 0.9,
} as const;

// Detection of personalization axes from the data (no industry hard-coded).
export const AXES = {
  minFillRate: 0.15,
  maxCategories: 10,
  // Share of people covered by the frequent values for a text field to be an axis.
  minCategoryCoverage: 0.6,
  recencyBucketsDays: [30, 180],
  placeAttributes: ["country", "pays", "city", "ville", "region", "locality"],
  languageAttributes: ["language", "langue", "lang", "locale"],
  sinceHints: ["since", "created", "signup", "add_time", "createdate", "depuis", "inscription"],
  activityHints: ["last", "seen", "visit", "activity", "derniere"],
} as const;

// Data map: personalization levers drawn by the AI from the field inventory (never any
// personal data). Stored per workspace, recomputed only if the sources' fingerprint changes.
export const DATA_MAP = {
  maxLevers: 8,
  maxGroupsPerLever: 4,
  maxAmbiguitiesPerLever: 2,
  // Frequent values given to the AI per field (with their share).
  valuesPerField: 8,
  kinds: ["offer", "seniority", "place", "language", "usage", "purchases", "payment", "role", "engagement", "other"],
  confidences: ["high", "medium", "low"],
  nameChars: 80,
  descriptionChars: 300,
  // Lever described by the client in free text.
  leverTextChars: 600,
  maxClientLevers: 30,
  answerChars: 300,
} as const;

// Account memory: what the client has approved. Nothing enters it without the client's click.
export const MEMORY = {
  kinds: ["fact", "answer", "vocabulary", "rule"],
  itemChars: 500,
  maxItems: 300,
  // AI proposals per thread round.
  maxProposalsPerTurn: 3,
  // What enters the context of the chat and of the writing: bounded.
  context: { maxChars: 7000, maxLevers: 10, maxFacts: 25, maxRules: 20, maxPastNewsletters: 3, maxGroupsPerLever: 3 },
} as const;

// Reading of the client's site (design without history): home page only, bounded.
export const SITE_READ = {
  timeoutMs: 8000,
  maxBytes: 1_500_000,
  maxRedirects: 3,
  // Files read besides the page: stylesheets (any public host, a site often keeps them on a CDN), the manifest,
  // the logo candidates. All go through the same checks as the page (public address, checked again on each
  // redirect), in HTTPS only, with their own size and their content type checked; a file too large is refused,
  // never cut. maxFiles bounds the whole reading, totalMs its duration (no new file after it).
  maxStylesheets: 4,
  stylesheetMaxBytes: 600_000,
  manifestMaxBytes: 50_000,
  imageMaxBytes: 1024 * 1024,
  maxFiles: 12,
  totalMs: 20_000,
  // Files of one kind downloaded at the same time (stylesheets, then images): a quiet pace for the client's site.
  parallel: 3,
  // Content types accepted for each kind of file (the real type of an image is then read on its first bytes).
  contentTypes: { stylesheet: ["text/css"], manifest: ["application/manifest+json", "application/json"], image: ["image/"] },
  // Stylesheets never read: fonts, consent banners, chat and widget providers.
  ignoredStylesheetHosts: [
    "fonts.googleapis.com",
    "use.typekit.net",
    "fonts.bunny.net",
    "use.fontawesome.com",
    "cdnjs.cloudflare.com",
    "sdk.privacy-center.org",
    "cdn.cookielaw.org",
    "static.axept.io",
    "client.crisp.chat",
    "widget.intercom.io",
  ],
  textChars: 5000,
  userAgent: `Mozilla/5.0 (compatible; ${PRODUCT.name}Bot/0.1; lecture de la page d'accueil)`,
  // Consumer mail services: their domain is not the client's site.
  consumerDomains: [
    "gmail.com",
    "googlemail.com",
    "outlook.com",
    "outlook.fr",
    "hotmail.com",
    "hotmail.fr",
    "live.com",
    "live.fr",
    "msn.com",
    "yahoo.com",
    "yahoo.fr",
    "icloud.com",
    "me.com",
    "mac.com",
    "aol.com",
    "orange.fr",
    "wanadoo.fr",
    "free.fr",
    "sfr.fr",
    "laposte.net",
    "bbox.fr",
    "neuf.fr",
    "numericable.fr",
    "protonmail.com",
    "proton.me",
    "pm.me",
    "gmx.com",
    "gmx.fr",
    "gmx.de",
    "web.de",
    "yandex.com",
    "mail.com",
    "zoho.com",
    "tutanota.com",
  ],
} as const;
