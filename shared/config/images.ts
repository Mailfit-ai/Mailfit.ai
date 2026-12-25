// Images of the brand and of newsletters.

// Position of an image in a version (the AI's text never contains an image).
export const NEWSLETTER_IMAGES = {
  positions: ["top", "afterIntro", "beforeButton", "bottom"] as const,
  defaultPosition: "afterIntro",
  maxPerNewsletter: 12,
} as const;

export type ImagePosition = (typeof NEWSLETTER_IMAGES.positions)[number];

export const IMAGES = {
  // Public path: stable address that cannot be guessed (random id).
  path: "/api/media",
  idBytes: 18,
  // Accepted types, checked on the first bytes of the file (never on the extension).
  // WebP is converted in the browser before upload: Outlook for Windows does not display it.
  types: ["image/png", "image/jpeg", "image/gif"],
  // Maximum size of a received file (after compression in the browser).
  maxBytes: 1024 * 1024,
  // File chosen by the user, before compression: refused beyond this.
  maxSourceBytes: 15 * 1024 * 1024,
  // Display width in the email (600 px template) and stored width (high-density screens).
  displayWidth: 600,
  storedMaxWidth: 1200,
  logoDisplayWidth: 120,
  logoStoredMaxWidth: 360,
  // Dimensions refused beyond this (protects decoding).
  maxPixels: 40_000_000,
  // JPEG compression in the browser, and target weight.
  jpegQuality: 0.82,
  targetBytes: 250 * 1024,
  altMaxChars: 200,
  // Weight of an email's images (loaded by the mail client): warning beyond this.
  emailImagesWarnBytes: 800 * 1024,
  // Images per workspace.
  maxPerWorkspace: 500,
  // Cache duration of served images (immutable: a change creates a new address).
  cacheSeconds: 31_536_000,
  // Background color of an image blocked by the mail client (alt text readable in light and dark).
  blockedBg: "#EEF0F3",
  blockedText: "#3B4250",
} as const;
