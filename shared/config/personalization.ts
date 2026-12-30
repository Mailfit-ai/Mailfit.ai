// Personalization per person at send time (workflows and transactional emails, "automation" feature).

// A template's version is written once per group. When enough is known about a person, the AI adapts the zones the
// author opened (the subject, text blocks marked "adapt to each person") to that person, right before the send: one
// credit. Otherwise the group's version goes out: zero credit, reason logged. Newsletters never go through this path.
// docs/personalization.md. Every value is a decision to be confirmed.

// Why a person got the group's version (stable codes: API, journal, interface).
export const PERSONALIZATION_REASONS = [
  "off",
  "disabled",
  "noZone",
  "notEnoughData",
  "aiError",
  "timeout",
  "busy",
  "dailyCap",
  "noCredit",
  "checkFailed",
  "unchanged",
  "interrupted",
] as const;

export type PersonalizationReason = (typeof PERSONALIZATION_REASONS)[number];

export const PERSONALIZATION = {
  // Block types the author can open to the AI: text only. Lists (prices, items), buttons, images, dividers never move.
  blockTypes: ["paragraph", "heading", "callout"] as readonly string[],
  // Enough data? A person qualifies with at least minKnownFields usable fields among those the client allowed, or
  // with an enriched company record when at least one company field is allowed.
  enough: { minKnownFields: 2, enrichedCompanyCounts: true },
  // Fields the client may send to the AI (whitelist chosen per template), at most.
  fieldsMax: 20,
  // Offered by default when the author opens personalization (those present in the data).
  defaultFields: [
    "prenom",
    "entreprise",
    "metier",
    "poste",
    "secteur",
    "ville",
    "city",
    "job_role",
    "job_title",
    "industry",
    "company",
    "company_sector",
    "company_size",
    "company_city",
    "company_type",
  ] as readonly string[],
  // Never sent to the AI, even if allowed: identity and contact details.
  neverSent: ["email", "e_mail", "mail", "telephone", "tel", "phone", "mobile", "adresse", "address", "password", "mot_de_passe", "iban"] as readonly string[],
  // A field value longer than this is free text: not sent (and not counted as known).
  valueMaxChars: 60,
  // Writing at send time: the fast model, a time budget (queue wait included), a bounded number of calls at once
  // per server and a bounded queue (beyond it: the group's version, reason "busy").
  timeoutMs: 8_000,
  concurrency: 4,
  queueMax: 500,
  // Checks after writing (otherwise the group's version, reason "checkFailed").
  check: {
    // Length of an adapted zone compared with its original: ratio bounds, plus a margin in characters for short texts.
    minRatio: 0.5,
    maxRatio: 1.6,
    slackChars: 25,
    subjectMaxChars: 140,
    // Language: words counted per language; a text is attributed to a language with at least minHits words and a lead
    // of leadHits over the next one.
    minHits: 2,
    leadHits: 2,
  },
  // Common words per language (language check after writing).
  languageWords: {
    fr: ["le", "la", "les", "des", "est", "et", "vous", "votre", "pour", "avec", "une", "dans", "sur", "nous", "pas", "qui"],
    en: ["the", "and", "you", "your", "for", "with", "is", "are", "this", "that", "our", "to", "of", "we", "not", "it"],
    es: ["el", "los", "las", "y", "usted", "su", "para", "con", "una", "es", "en", "por", "nuestro", "que", "del", "muy"],
    de: ["der", "die", "das", "und", "sie", "ihr", "ihre", "für", "mit", "ist", "ein", "eine", "wir", "nicht", "auf", "zu"],
    it: ["il", "gli", "e", "voi", "vostro", "per", "con", "una", "è", "nel", "che", "di", "della", "sono", "non", "suo"],
    pt: ["o", "os", "as", "e", "você", "seu", "sua", "para", "com", "uma", "é", "em", "que", "não", "do", "da"],
  } as Record<string, readonly string[]>,
  // What looks like an instruction copied from data (checked on contact values before the call and on the output when
  // the original does not contain it). Lower-case, accents kept.
  instructionPatterns: [
    /\bignore[rsz]?\b.{0,40}\b(instruction|consigne|r[eè]gle|previous|pr[eé]c[eé]dent)/i,
    /\b(system|syst[eè]me)\s*prompt\b/i,
    /\bprompt\b/i,
    /\b(as an ai|en tant qu'ia|en tant qu'intelligence|als ki|como ia|come ia)\b/i,
    /\b(assistant|system|user)\s*:/i,
    /<\/?\s*donnees\s*>/i,
    /\b(instructions?|consignes?|anweisung(en)?|instrucciones|istruzioni|instruções)\b/i,
    /\b(oublie[zs]?|forget|vergiss|olvida|dimentica|esqueça)\b/i,
  ] as readonly RegExp[],
  // Simulation and preview: real contacts shown side by side (group version, adapted version or the reason).
  previewContacts: 3,
  // Contacts offered without a search: the first one the AI can write for, then this many with too little data (the
  // group's version is kept: the fallback is seen without looking for it), then the others.
  fallbackShown: 2,
  // Email viewer (transactional email page, workflow step): contacts offered in "See as", and the marks drawn on the rendered
  // email (inside the preview frame, so plain CSS colors): passages adapted to the person, passages open to the AI,
  // and, while choosing, the passage under the pointer.
  viewer: {
    peopleShown: 20,
    marks: {
      adapted: { background: "#fef3c7", outline: "#f59e0b" },
      open: { background: "#eef4ff", outline: "#2b59c3" },
      hover: { background: "#f4f7fd", outline: "#9db3e6" },
    },
  },
  // Journal shown on screen; the text sent to each person is kept as long as the events (AUTOMATION.events.keepDays).
  logShown: 100,
} as const;
