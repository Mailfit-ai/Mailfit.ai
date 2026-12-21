// Product name and the units every other table counts in.

export const PRODUCT = {
  // Product name: change it here only.
  name: "Mailfit",
  // Technical form of the name (cookies, theme key, headers, HTTP user agent).
  slug: "mailfit",
  tagline: "Une newsletter, une version par type de lecteur.",
} as const;

export const TIME = {
  secondMs: 1000,
  minuteMs: 60_000,
  hourMs: 3_600_000,
  dayMs: 86_400_000,
  weekMs: 604_800_000,
} as const;

// Identifiers written in the database: a prefix, an underscore, then random characters (server/lib/ids.ts).
export const IDS = {
  // Hexadecimal characters taken from a UUID (dashes removed).
  uuidChars: 14,
  // Longer form for organizations, teams and workspaces.
  uuidCharsLong: 16,
  // Random bytes of the base64url form (API objects, workflows, runs): 9 bytes = 12 characters.
  tokenBytes: 9,
  // Short reference shown to the user for an internal error (first characters of a UUID).
  refChars: 8,
} as const;
