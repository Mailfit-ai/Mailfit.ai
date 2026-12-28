// Workflows and transactional emails ("automation" feature).

// CONCEPTION.md, section "Workflows et e-mails unitaires". All values are decisions to be confirmed.
export const TEMPLATE_KINDS = ["transactional", "marketing"] as const;

export type TemplateKind = (typeof TEMPLATE_KINDS)[number];

export const VARIABLE_TYPES = ["text", "number", "date", "amount", "link"] as const;

export type VariableType = (typeof VARIABLE_TYPES)[number];

export const AUTOMATION = {
  // Screens (under ROUTES.app). unitEmailsBefore: the address before the rename, redirected.
  paths: { unitEmails: "/e-mails-transactionnels", unitEmailsBefore: "/e-mails-unitaires", workflows: "/workflows" },
  // Call examples shown on the screen (address on a reserved domain, RFC 2606).
  codeSample: { email: "jeanne@example.com", idempotencyKey: "order-1042", hookProperties: { plan: "pro" } as Record<string, string> },
  // Declared variables of a template.
  variables: {
    max: 30,
    nameChars: 40,
    // Variable name: lower case letters, digits, underscore (like the {{nom}} tags).
    namePattern: /^[a-z][a-z0-9_]{0,39}$/,
    textChars: 500,
    // Readable name of a variable, shown instead of its technical name (transactional email's page, workflows).
    labelChars: 60,
    linkChars: 2_000,
    allowedDomainsMax: 20,
    // Amount: its currency (ISO 4217 code, set on the variable), this one when none is set.
    defaultCurrency: "EUR",
    currencyPattern: /^[A-Z]{3}$/,
  },
  // Tags always known in a template (in addition to declared variables): the person's fields.
  knownTags: ["prenom", "email", "nom", "entreprise"] as readonly string[],
  // Duplicate guard without an idempotency key: same template, same recipient, same variables.
  duplicateWindowSeconds: 600,
  // Caps on template sends (API, MCP, workflows).
  perRecipientPerTemplateDay: 5,
  workspaceDailyCap: 2_000,
  // Circuit breaker: over the rolling window, beyond minSends sends, a bounce or complaint rate above
  // the threshold pauses ALL automatic sends of the workspace (templates through the API and workflows).
  breaker: { windowHours: 24, minSends: 50, bounceRate: 0.05, complaintRate: 0.003 },
  // Send log shown on the screen.
  logSize: 100,
  revisionsShown: 30,
  // Events.
  events: {
    nameChars: 80,
    namePattern: /^[A-Za-z0-9_.:$ -]{1,80}$/,
    propertiesMax: 50,
    propertyChars: 1_000,
    // Name shown instead of the technical name of an event received through the API or a webhook.
    labelChars: 60,
    // Properties an event usually carries: read on its latest receptions (fills a send step's variables).
    propertiesSample: 20,
    dedupChars: 200,
    // "Événements" (events) screen: latest events shown, names seen.
    shown: 100,
    namesShown: 50,
    // Event retention (days).
    keepDays: 90,
    // Retention cleanup, run by the workflow engine timer: at most once per interval, in small batches (a full
    // batch runs again on the next tick, so a backlog drains without holding SQLite for long).
    pruneEveryMs: 10 * 60_000,
    pruneBatch: 500,
    // Event date in the future: beyond this clock skew, the reception date replaces it.
    futureSkewMinutes: 5,
    // Deduplication without a given id: same name, same person, same properties within this window.
    autoDedupSeconds: 60,
    // Workflow chain (an email of a journey opened or clicked, a contact created, makes an internal event that
    // starts another one): beyond this depth, the event no longer lets anyone in (reason in the log).
    maxChainDepth: 3,
  },
  // Source pulls (Stripe, PostHog, internal): at most once per interval and per source.
  sources: {
    pollEveryMs: 5 * 60_000,
    // Events read per pull and per source (beyond this, the next pull resumes at the cursor).
    maxPerPoll: 500,
    posthogEventsMax: 20,
    posthogNamesListed: 100,
    // PostHog event names offered: those seen over this period.
    posthogNamesDays: 30,
    // Stripe: page of the event list (100 at most), customers read again per pull to find an address.
    stripePageSize: 100,
    stripeCustomersPerPoll: 100,
    // Stripe, first pull without a marker from before activation: pages walked per pull to go down to the
    // oldest event (beyond this, the walk resumes at the next pull).
    stripeWalkPages: 10,
    // Stripe keeps the event list for 30 days only (docs.stripe.com/api/events/list).
    stripeRetentionDays: 30,
    // PostHog: read up to this lag before now (an event that reaches PostHog later is lost).
    posthogLagSeconds: 120,
    // Stripe events tracked, under a simple name (Stripe "types[]": 20 at most).
    stripe: {
      "customer.created": "stripe.customer_created",
      "customer.subscription.created": "stripe.subscription_started",
      "customer.subscription.deleted": "stripe.subscription_canceled",
      "customer.subscription.updated": "stripe.subscription_changed",
      "invoice.payment_failed": "stripe.payment_failed",
      "customer.subscription.trial_will_end": "stripe.trial_ending",
    } as Record<string, string>,
    // Names of internal events.
    internal: {
      contactCreated: "mailfit.contact_created",
      opened: "mailfit.email_opened",
      clicked: "mailfit.link_clicked",
      unsubscribed: "mailfit.unsubscribed",
    },
  },
  // Workflow engine: one timer only.
  engine: {
    tickMs: 30_000,
    // Lease on a journey being run (two overlapping passes never run the same step).
    leaseMs: 120_000,
    runsPerTick: 200,
    eventsPerTick: 500,
    // Steps run in a row for a journey (a loop without a wait is refused at activation).
    stepsPerRun: 50,
    // Waiting for an enrichment in progress: read again at this interval.
    enrichPollMs: 15_000,
    // Send refused for a while (automatic sends paused, cap, sending software missing): new attempt.
    retryMinutes: { paused: 15, cap: 60, notDirect: 60, error: 10 } as Record<string, number>,
    // Sending software error: attempts before taking the journey out.
    sendAttempts: 3,
    // Journey log shown, journeys listed on a contact's record.
    logShown: 200,
    runsShown: 20,
  },
  // Default settings of a workflow.
  workflowDefaults: {
    // An older event triggers nothing (server outage: no welcome three days later). Adjustable
    // per workflow, never beyond the global cap (decision to be confirmed).
    maxEventAgeMinutes: 120,
    maxEventAgeCapMinutes: 1440,
    // On resume (pause, outage): a send late by more than this is skipped.
    lateSendToleranceMinutes: 360,
    maxEntriesPerHour: 200,
    entryEveryDays: 30,
    window: { startHour: 8, endHour: 20, days: [1, 2, 3, 4, 5, 6, 7] as number[] },
  },
  // Cap on automatic MARKETING emails per person, across all workflows (transactional ones are exempt).
  marketingCap: { perDay: 2, perWeek: 5 },
  workflow: {
    nameChars: 120,
    stepsMax: 60,
    branchesMax: 8,
    // Conditions of a list (trigger, branch) in blocks: inside a block one mode (AND or OR), between blocks the other.
    // A list saved before blocks is one block (at most conditionsEach conditions, the former cap).
    conditionBlocks: { max: 4, conditionsEach: 10 },
    waitMaxDays: 365,
    labelChars: 80,
    // "Décrivez votre workflow" (describe your workflow): length of the description sent to the AI.
    describeChars: 2000,
    briefChars: 600,
    // Saves of the editor within this time, by the same person, on a draft revision nobody follows: the same
    // revision, rewritten (one revision per editing session, not per click).
    revisionSessionMinutes: 30,
    // Automatic save: delay after the last change, retries before the button appears (delays in ms).
    autosaveDelayMs: 800,
    autosaveRetryMs: [1000, 3000, 8000],
    // Changes kept for Ctrl/Cmd+Z.
    undoDepth: 50,
    // How long the "Undo" of a removal stays on screen (ms).
    undoToastMs: 12_000,
    // Contacts read to list the characteristics known in the workspace (fields of the editor).
    traitSample: 500,
  },
  // Trigger by webhook: each workflow can have its own incoming address (under API.basePath), to paste in a third-party
  // tool. A JSON POST starts the workflow for one person, through the same path as POST /v1/events.
  webhookTrigger: {
    // Address: {API base}{path}/{hook id}/{secret}.
    path: "/hooks",
    // Random bytes of the secret (base64url in the address).
    secretBytes: 32,
    // Body read at most (bytes): beyond, 413 and nothing is recorded.
    bodyBytes: 64 * 1024,
    // Calls accepted per workflow and per minute (all results counted): beyond, 429.
    perMinute: 120,
    // Latest calls kept per workflow, shown in the panel.
    callsKept: 20,
    // Where the person's address is read in the body (dot path), default and length.
    emailPathDefault: "email",
    emailPathChars: 120,
    emailPathPattern: /^[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+){0,7}$/,
    // Optional signature: HMAC-SHA256 of "{timestamp}.{body}" with the signing secret, hexadecimal, in signatureHeader
    // as "sha256=...", the timestamp (Unix seconds) in timestampHeader, at most toleranceSeconds away from the server's clock.
    signatureHeader: "x-mailfit-signature",
    timestampHeader: "x-mailfit-timestamp",
    toleranceSeconds: 300,
    // Name of the event recorded (reserved prefix: never accepted from POST /v1/events).
    eventPrefix: "webhook.",
    // Optional id of the call (same id: recorded once), read in this header.
    idHeader: "idempotency-key",
  },
  // Workflow editor canvas (interface): automatic layout from top to bottom, sizes in pixels.
  canvas: {
    cardWidth: 272,
    cardHeight: 76,
    pillWidth: 164,
    pillHeight: 32,
    addSize: 28,
    // Width taken by a "+" at the end of a path, in card columns: an empty branch stays narrow.
    addColumns: 0.6,
    columnGap: 40,
    rankGap: 88,
    // Distance from a turn to the label of a branch, and from a card to the "+" above it.
    labelGap: 18,
    // Widest label of a branch (px), cut beyond: narrower than the narrowest column (addColumns), so two labels
    // side by side never touch.
    labelMaxWidth: 172,
    // readable: the zoom a card brought into view gets at least.
    zoom: { min: 0.2, max: 1.6, step: 0.2, wheelFactor: 0.006, readable: 0.8 },
    // Margin kept around the flow when fitting it on screen.
    fitPadding: 48,
    // Room left at the top for the activation card, at least; more when the notes under it are taller, plus a gap.
    topInset: 88,
    overlayGap: 16,
    // Dotted background (px between two dots at 100 %), arrow-key move, mouse travel still counted as a click.
    dotGap: 16,
    keyStep: 40,
    clickSlop: 4,
    panelWidth: 400,
    // Screen width from which the panel sits beside the canvas (Tailwind md); below, it covers it.
    panelBeside: 768,
  },
  // "A cliqué sur le lien" (clicked the link): the clicked address contains the typed text, case ignored, without the
  // tracking parameters (their names, or a prefix of their names) nor the scheme and "www.".
  clickedLink: {
    trackingPrefixes: ["utm_"],
    trackingParams: ["fbclid", "gclid", "dclid", "msclkid", "mc_cid", "mc_eid", "_hsenc", "_hsmi", "mkt_tok"],
    // Links offered in the field, per email (links of its versions).
    perTemplate: 30,
  },
  // Waits: units offered.
  waitUnits: { minutes: 60_000, hours: 3_600_000, days: 86_400_000 } as Record<string, number>,
  // Operators of conditions and filters.
  operators: ["eq", "neq", "contains", "notContains", "gt", "gte", "lt", "lte", "exists", "notExists"] as const,
  // Before a journey's first send: wait for an enrichment in progress for the person, at most.
  enrichWaitSeconds: 300,
  // Campaign software: workflows and transactional emails unavailable (the screen says so in one sentence).
} as const;

export type AutomationOperator = (typeof AUTOMATION.operators)[number];
