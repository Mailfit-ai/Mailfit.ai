// Integrations: connection, sync, source limits, requests for upcoming integrations.

// Values read in the official documentation on 2026-12-21 (page cited next to each value).
export const INTEGRATIONS = {
  // Rate reset headers, in seconds: Resend, Brevo, Pipedrive.
  resetHeaders: ["ratelimit-reset", "x-sib-ratelimit-reset", "x-ratelimit-reset"],
  // Timeout of a connection test (shorter than a sync: the client is waiting in front of the screen).
  testTimeoutMs: 15_000,
  // Automatic sync of connected integrations: interval, and how often to check.
  autoSyncEveryMs: 6 * 3600_000,
  autoSyncPollMs: 5 * 60_000,
  // Syncs kept in the history of each integration.
  historyKept: 30,
  // A disconnected integration keeps its history and settings (without secrets) for this number of days.
  disconnectedKeptDays: 90,
  // Load handling (benchmark scripts/bench-import.ts, 2 GB machine): one sync at a time
  // in the process, the next ones wait their turn.
  parallelSyncs: 1,
  // Writing the contacts read: in batches of this size, each in a short transaction, the event
  // loop taking back control between two batches (other requests and sends get through).
  writeChunkRows: 5000,
  // At startup: an interrupted sync (restart, update) is resumed after this delay.
  resumeDelayMs: 30_000,
  // Integrations screen: read again at this pace while a sync is waiting its turn or running.
  pollWhileSyncingMs: 3000,
} as const;

export const SOURCE_LIMITS = {
  stripe: {
    // Pinned API version (docs.stripe.com/api/versioning): the fields read do not change without us.
    apiVersion: "2026-12-16.endive",
    // 25 reads per second per endpoint (docs.stripe.com/rate-limits): 1 call every 50 ms.
    paceMs: 50,
    // Payments read: the last N days only, and at most maxInvoices invoices.
    paymentsDays: 400,
    maxInvoices: 20_000,
    maxCustomers: 200_000,
  },
  posthog: {
    // Query API: 240 per minute, 3 in parallel, 10 s of execution, 50,000 rows at most with an
    // explicit LIMIT; OFFSET refused with a personal key (posthog.com/docs/api/queries).
    pageSize: 10_000,
    paceMs: 300,
    maxPersons: 200_000,
    // Activity: window read for the usage time and the last activity (time-bounded query).
    activityDays: 30,
    // Contacts read per activity query: at most 48 rows each (24 hours, weekday or weekend), so
    // 1000 × 48 = 48,000 rows, under the 50,000 cap.
    activityBatch: 1000,
  },
  hubspot: {
    // 100 requests per 10 seconds on the free and Starter plans (developers.hubspot.com/docs/api/usage-details).
    paceMs: 110,
    maxContacts: 200_000,
  },
  pipedrive: {
    // Custom fields requested per call: 15 at most (custom_fields parameter of /api/v2/persons).
    customFieldsPerCall: 15,
    // Custom fields read (beyond this, the next ones are ignored).
    maxCustomFields: 40,
    maxPersons: 200_000,
    paceMs: 120,
  },
  mongodb: {
    serverSelectionTimeoutMs: 8000,
    connectTimeoutMs: 8000,
    socketTimeoutMs: 30_000,
    // Maximum duration of a query on the server side (maxTimeMS).
    maxTimeMs: 20_000,
    pageSize: 1000,
    maxDocs: 200_000,
    // Documents read to suggest the fields of a collection ($sample).
    discoverSample: 200,
    discoverMaxFields: 200,
    discoverMaxCollections: 200,
  },
  csv: {
    // Beyond this: refused with a message, announced BEFORE the upload (field help, check in the
    // browser). Cap of 200,000 contacts per source; size under LIMITS.importBodyBytes (the file goes
    // in a JSON request, a bit heavier than the file).
    maxRows: 200_000,
    maxBytes: 16 * 1024 * 1024,
    maxColumns: 300,
    // Recognized separators, in order of preference on a tie.
    separators: [",", ";", "\t", "|"],
  },
} as const;

export const INTEREST = {
  // Volumes offered (emails sent per month), optional question.
  volumes: ["lt10k", "10k-100k", "100k-1m", "gt1m"],
  posthogHost: "https://eu.i.posthog.com",
  posthogEvent: "integration_interest",
  timeoutMs: 5000,
} as const;

// Screen reserved for the product team: "à venir" (upcoming) integration requests and free requests.
// ADMIN_EMAILS (list of addresses, commas) opens the screen; empty = screen closed for everyone.
export const STAFF = {
  // Provider of the free requests "Mon outil n'y est pas" (my tool is not listed; text typed by the client).
  otherProvider: "other",
  otherMaxChars: 80,
  otherMinChars: 2,
  // Daily summary of requests by email (INTEREST_DIGEST_TO empty: nothing goes out). Send hour in UTC.
  digestHourUtc: 7,
  digestPollMs: 15 * 60_000,
  // Rows at most in the CSV export and on the screen.
  maxRows: 5000,
  // Prefixes that turn a cell into a formula in a spreadsheet: neutralized with an apostrophe.
  csvFormulaPrefixes: ["=", "+", "-", "@", "\t", "\r"],
  // Address of the screen (under the app) and of its API.
  screenPath: (app: string) => `${app}/demandes`,
  api: "/api/admin/interests",
  csvName: "demandes-integrations.csv",
} as const;
