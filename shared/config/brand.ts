// Brand: ready-made styles and the unsubscribe label per language.

// Unsubscribe link label per language (when the brand keeps the default French label).
export const UNSUBSCRIBE_LABELS: Record<string, string> = {
  fr: "Se désinscrire",
  en: "Unsubscribe",
  de: "Abmelden",
  es: "Darse de baja",
  it: "Annulla l'iscrizione",
  nl: "Uitschrijven",
  pt: "Cancelar inscrição",
};

// Ready-made palettes, computed from ONE brand color (read on the site or typed). Each of the nine colors of the
// email is a recipe: a fixed color, the brand color, or a mix of two of them (t = 0: the first, t = 1: the
// second). The accent (buttons, links) is then moved by the code just enough to stay readable with white button
// text and on the card (server/brand/colors.ts, fitAccent), and every text color is checked (readableColors).
// A saved brand keeps its nine colors: changing a recipe here never changes an email already set.
type PaletteTone = "brand" | `#${string}`;
export type PaletteRecipe = PaletteTone | { mix: readonly [PaletteTone, PaletteTone, number] };
type PaletteColorKey = "accent" | "background" | "card" | "footer" | "text" | "textMuted" | "heading" | "border" | "calloutBg";

interface PaletteDef {
  id: string;
  colors: Record<PaletteColorKey, PaletteRecipe>;
  // Accent used instead when the brand color is too light for white button text (a yellow, a pastel).
  accentWhenLight?: PaletteRecipe;
  // Font imposed by the palette; without it, the brand keeps its font.
  fontFamily?: string;
}

export const BRAND_PALETTES = [
  {
    id: "clair",
    colors: {
      accent: "brand",
      background: "#f4f4f7",
      card: "#ffffff",
      footer: "#fafafa",
      text: "#2d3748",
      textMuted: "#4a5568",
      heading: "#1a202c",
      border: "#edf2f7",
      calloutBg: { mix: ["brand", "#ffffff", 0.93] },
    },
  },
  {
    id: "doux",
    colors: {
      accent: "brand",
      background: { mix: ["brand", "#ffffff", 0.88] },
      card: "#ffffff",
      footer: { mix: ["brand", "#ffffff", 0.88] },
      text: { mix: ["brand", "#000000", 0.7] },
      textMuted: { mix: ["brand", "#000000", 0.45] },
      heading: { mix: ["brand", "#000000", 0.6] },
      border: { mix: ["brand", "#ffffff", 0.8] },
      calloutBg: { mix: ["brand", "#ffffff", 0.94] },
    },
  },
  {
    id: "vif",
    colors: {
      accent: "brand",
      background: "brand",
      card: "#ffffff",
      footer: { mix: ["brand", "#ffffff", 0.9] },
      text: "#1f2937",
      textMuted: "#4b5563",
      heading: "#111827",
      border: { mix: ["brand", "#ffffff", 0.75] },
      calloutBg: { mix: ["brand", "#ffffff", 0.9] },
    },
    accentWhenLight: { mix: ["brand", "#000000", 0.82] },
  },
  {
    id: "sobre",
    colors: {
      accent: "brand",
      background: "#f5f5f5",
      card: "#ffffff",
      footer: "#f5f5f5",
      text: "#374151",
      textMuted: "#6b7280",
      heading: "#111827",
      border: "#e5e7eb",
      calloutBg: "#f3f4f6",
    },
    accentWhenLight: "#111827",
  },
  {
    id: "editorial",
    colors: {
      accent: "brand",
      background: "#f7f3ec",
      card: "#fffdf8",
      footer: "#f7f3ec",
      text: "#3b3530",
      textMuted: "#6f655c",
      heading: "#1c1917",
      border: "#e7ded1",
      calloutBg: "#f3ece1",
    },
    fontFamily: "Georgia, 'Times New Roman', Times, serif",
  },
  {
    id: "sombre",
    colors: {
      accent: "brand",
      background: "#0b1120",
      card: "#111827",
      footer: "#0b1120",
      text: "#d1d5db",
      textMuted: "#9ca3af",
      heading: "#f9fafb",
      border: "#1f2937",
      calloutBg: "#1f2937",
    },
  },
] as const satisfies readonly PaletteDef[];

export type BrandPaletteId = (typeof BRAND_PALETTES)[number]["id"];

export const BRAND_PALETTE_DEFAULTS = {
  // Palette preselected after reading a site, and for a site whose page background is dark.
  light: "clair",
  dark: "sombre",
  // Brand color when nothing colored was found (a black and white site).
  ink: "#111827",
  // Minimum contrast of the accent with white button text, and with the card (links). Step of the search, toward
  // black or white, when the brand color does not reach it: the smallest change wins, so the hue stays.
  accentContrast: 3,
  accentStep: 0.02,
} as const satisfies { light: BrandPaletteId; dark: BrandPaletteId; ink: string; accentContrast: number; accentStep: number };

// ---------- Reading the brand color on a site ----------
// Never guessed by the AI, never a plain count of the page's colors: signals read by the code, each with a weight.
// A color found by several kinds of signal adds their weights (one weight per kind, slightly more when the kind
// repeats it). Close shades are grouped (distance in the Lab space). Same site, same bytes: same result.
export const BRAND_COLOR_SIGNALS = {
  weights: {
    // Dominant saturated color of the logo (decoded image) or of the logo in SVG (its fill colors).
    logo: 10,
    // CSS custom property named like a brand color (--primary, --brand, --accent...).
    cssVariable: 8,
    // Background of buttons in the stylesheets or in the page.
    button: 8,
    // Dominant color of the icon (apple-touch-icon, icons of the manifest).
    icon: 6,
    // <meta name="theme-color"> and theme_color of the manifest.
    themeColor: 5,
    // Color of links.
    link: 3,
    // Seen often in the styles: a weak hint, never enough on its own against a real signal.
    frequent: 1,
  },
  // Repetition inside one kind: weight x min(repeatCap, 1 + repeatBonus x (occurrences - 1)).
  repeatBonus: 0.15,
  repeatCap: 1.6,
  // Variable names: the weight of cssVariable is multiplied by the factor of the first pattern that matches.
  variableNames: [
    { pattern: "brand", factor: 1 },
    { pattern: "primary", factor: 1 },
    { pattern: "(^|-)(cta|button|btn)(-|$)", factor: 0.9 },
    { pattern: "accent", factor: 0.8 },
    { pattern: "(^|-)(main|theme|key)(-|$)", factor: 0.6 },
    { pattern: "(^|-)link(-|$)", factor: 0.4 },
  ],
  // A variable, a selector or a stylesheet whose name says one of these is not about the brand color
  // (text on the color, backgrounds, states, consent banners, social buttons...).
  ignoredNames:
    "foreground|(^|-)fg(-|$)|(^|-)on-|text|contrast|background|(^|-)bg(-|$)|surface|border|shadow|ring|overlay|outline|disabled|placeholder|muted|gr[ae]y|neutral|white|black|error|danger|success|warning|(^|-)info(-|$)|destructive|alert|invalid|(^|-)valid|positive|negative|caution|secondary|tertiary|ghost|cookie|consent|gdpr|(^|-)cmp(-|$)|social|share|vivid-",
  // Selectors that style a button (background) or a link (color).
  buttonSelector: "(^|[^a-z-])(button|btn|cta)([^a-z]|$)|w-button|\\[type=.?submit|-button(__link)?([^a-z-]|$)",
  linkSelector: "(^|[\\s,>])a(:hover|:focus|:visited|:link)?\\s*$",
  // Colors that are not a brand: state colors of the common frameworks and the default palette of WordPress,
  // present on any site built with them.
  ignoredColors: [
    "#dc3545",
    "#198754",
    "#28a745",
    "#ffc107",
    "#0dcaf0",
    "#17a2b8",
    "#ef4444",
    "#dc2626",
    "#22c55e",
    "#16a34a",
    "#f59e0b",
    "#eab308",
    "#f44336",
    "#4caf50",
    "#ff9800",
    "#b00020",
    "#abb8c3",
    "#ff6900",
    "#fcb900",
    "#7bdcb5",
    "#00d084",
    "#8ed1fc",
    "#0693e3",
    "#9b51e0",
    "#cf2e2e",
    "#f78da7",
    "#0000ee",
    "#551a8b",
  ],
  // A gray, a white, a black: chroma (max - min of the channels, 0 to 1) below minChroma, or a lightness outside the
  // bounds (0 to 1).
  minChroma: 0.14,
  minLightness: 0.08,
  maxLightness: 0.85,
  // Two colors closer than this (CIE76 distance in Lab) are the same brand color.
  sameColorDistance: 12,
  // Candidates shown, the first one preselected.
  maxCandidates: 5,
  // Share of the opaque pixels a color needs to be the dominant color of a logo or an icon.
  minPixelShare: 0.03,
  // Decoding of an image to read its colors: beyond this, the image is only used as a logo, not read.
  maxDecodedPixels: 4_000_000,
} as const;

// Sources of a color candidate, in the order they are shown.
export type BrandColorSource = keyof typeof BRAND_COLOR_SIGNALS.weights;

// ---------- Reading the logo on a site ----------
// Candidates by order of confidence: image of the top of the page marked as a logo, inline SVG of the header,
// high-resolution icon, icons of the manifest, icon in SVG, .ico, share image last. An SVG or an .ico is turned into
// a PNG first (LOGO_CONVERT). Each candidate is downloaded, checked and copied
// into the workspace's images: an email never points to the client's site.
export const LOGO_READ = {
  // Words that mark a logo (class, id, alt text, address, parent link).
  keywords: "logo|brand|wordmark|site-title|custom-logo|navbar-brand|header__heading",
  // Words that mark someone else's logo (customers, partners, press, payment, reviews).
  excluded:
    "customer|client|partner|testimonial|award|badge|trustpilot|capterra|review|press|featured|sponsor|payment|flag|avatar|logos/|/logos|integration|investor|backed|trusted|as-seen",
  // Lazy loading: attributes that hold the real address.
  lazySrc: ["data-src", "data-lazy-src", "data-original", "data-lazy", "data-url"],
  lazySrcset: ["data-srcset", "data-lazy-srcset"],
  // Image optimizers: the original address is in a parameter or after a prefix.
  optimizerParams: [
    { path: "/_next/image", param: "url" },
    { path: "/_image", param: "href" },
  ],
  optimizerPrefixes: ["/cdn-cgi/image/", "/_ipx/"],
  // Width asked from a srcset (the logo is shown at 120 px, stored at 360 px for high-density screens).
  srcsetTargetWidth: 400,
  // Where the header is looked for when the page has no <header>: the first characters of the body.
  headerFallbackChars: 20_000,
  // Score of an image of the page: needed to be a candidate, and points per sign.
  minScore: 4,
  points: { inHeader: 2, keyword: 3, keywordInAddress: 1, homeLink: 3, siteName: 2, excluded: -6 },
  // Icon sizes: an icon smaller than this is not a logo.
  iconMinSize: 64,
  // Default address of the high-resolution icon, tried when the page declares none.
  defaultIconPath: "/apple-touch-icon.png",
  // Default address of the .ico, tried when the page declares none (kept only if it holds a large PNG).
  defaultIcoPath: "/favicon.ico",
  // Candidates downloaded, and kept (copied into the images).
  maxDownloads: 6,
  maxKept: 3,
} as const;

// ---------- Logos in SVG or ICO, turned into PNG ----------
// Email clients do not show SVG: a logo found only in SVG (file or markup of the header) is drawn into a PNG when the
// site is read. The SVG is a document from a third party: cleaned before (no external address, no script, no
// entity), drawn in a separate process killed after timeoutMs, at a bounded size.
export const LOGO_CONVERT = {
  // SVG larger than this: not drawn.
  maxInputBytes: 256 * 1024,
  // Size of the PNG: the drawing is scaled to fit in this box (height proportional), and smaller than minSide on one
  // side it is not a logo. The PNG is refused beyond maxOutputBytes.
  maxWidth: 600,
  maxHeight: 240,
  minSide: 8,
  maxOutputBytes: 400 * 1024,
  // Margin kept around the drawing, once cropped to what is visible (share of the larger side).
  cropMargin: 0.02,
  // Time given to the process that draws, killed after it.
  timeoutMs: 4000,
  // Color of "currentColor" (the text color of the page, unknown without its stylesheets): dark on a light page,
  // light on a dark page.
  currentColor: { lightPage: "#111111", darkPage: "#ffffff" },
  // A logo made for a dark background (offered on a dark tile, preselected only when the palette is dark): its
  // opaque pixels have a mean relative luminance (0 to 1) above lightLuminance, or veryLightShare of them are
  // above veryLightLuminance; and at least minTransparentShare of the image is transparent (an icon that fills its
  // square carries its own background).
  lightLuminance: 0.7,
  veryLightLuminance: 0.8,
  veryLightShare: 0.4,
  minTransparentShare: 0.05,
  // An icon in .ico: kept only if it holds a PNG image at least this wide.
  icoMinSize: 64,
  // Elements of the ICO header read at most.
  icoMaxEntries: 32,
} as const;

// Delay before recomputing the live brand preview while typing.
export const BRAND_PREVIEW_DELAY_MS = 300;
