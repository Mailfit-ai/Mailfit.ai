// Lengths and counts that bound what is stored, logged or accepted.

// Lengths at which texts from outside are cut before being stored, logged or repeated in a message (characters).
export const TRUNCATE = {
  // Error message kept in a row (send, sync, AI reading) or returned to the API.
  errorChars: 300,
  // Short error message: a step log, a retry detail, a delivery attempt, the text of a provider's error.
  shortErrorChars: 200,
  // Error message of an AI call shown in the thread.
  aiErrorChars: 400,
  // Reason of a contact status change or of a category unsubscribe.
  reasonChars: 200,
  // Link clicked, as reported by the sending tool.
  clickUrlChars: 300,
  // Error stack sent to the analytics.
  stackChars: 3000,
  // Error of an AI generation sent to the analytics.
  aiAnalyticsErrorChars: 2000,
} as const;

export const LIMITS = {
  // Maximum request size: low by default, high only for imports (CSV, lists).
  bodyBytes: 256 * 1024,
  importBodyBytes: 20 * 1024 * 1024,
  // Newsletters pasted to learn the brand (full HTML).
  brandBodyBytes: 3 * 1024 * 1024,
  brandSamples: 3,
  brandSampleChars: 500_000,
  chatMessageChars: 4000,
  // Names (organization, client, newsletter, integration) and free texts.
  nameChars: 120,
  briefChars: 8000,
  brandFieldChars: 4000,
  // Exclusions: one value (address or domain) and the number of values per addition.
  exclusionValueChars: 254,
  exclusionsPerRequest: 100_000,
  // Domain pattern: one star at most ("*.exemple.fr", "exemple.*", "*test").
  domainPatternStars: 1,
  contactsQueryChars: 200,
  // Name a workspace gives one of its fields (Contacts tab), shown everywhere instead of the technical name.
  fieldLabelChars: 60,
  // Contact book (Settings > Sending): rows per page.
  addressBookPage: 25,
  // Audiences kept in memory (most recent workspaces).
  audienceCacheEntries: 50,
  // Raw SQL statements kept prepared per database (Scope.prepare), and the longest query kept.
  statementCacheEntries: 500,
  statementCacheQueryChars: 2000,
  // Longest wait for a write held by another process on the same database (the showcase builder).
  dbBusyTimeoutMs: 5000,
} as const;
