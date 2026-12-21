import { z } from "zod";
import type { VersionAspect } from "./config.js";
import { LIMITS, UNSUBSCRIBE_TAGS } from "./config.js";

// ---------- Attributes and dictionary ----------

export type AttrValue = string | number | boolean | null;
// No value: absent, null or empty text (0 and false are values).
export const isMissing = (v: AttrValue | undefined): boolean => v === undefined || v === null || v === "";
export type Attributes = Record<string, AttrValue>;

export type AttrType = "string" | "number" | "boolean" | "date";

export interface DictionaryEntry {
  name: string;
  type: AttrType;
  fillRate: number; // 0..1
  filled: number;
  distinct: number;
  topValues: { value: string; count: number }[];
  min?: string | number;
  max?: string | number;
  pii: boolean;
  sources: string[];
}

export interface Dictionary {
  total: number;
  entries: DictionaryEntry[];
}

// ---------- Personalization axes ----------

type AxisKind = "category" | "place" | "language" | "flag" | "recency" | "activity" | "seniority" | "amount";

type AxisLabel =
  | { type: "value"; value: string }
  | { type: "withinDays"; days: number }
  | { type: "betweenDays"; from: number; to: number }
  | { type: "olderThanDays"; days: number }
  | { type: "below"; value: number }
  | { type: "between"; from: number; to: number }
  | { type: "atLeast"; value: number };

export interface AxisBucket {
  label: AxisLabel;
  predicate: Predicate;
  count: number;
}

export interface Axis {
  attr: string;
  kind: AxisKind;
  coverage: number;
  filled: number;
  sources: string[];
  buckets: AxisBucket[];
}

// ---------- Cohort rules ----------

export const OPERATORS = [
  "eq",
  "neq",
  "in",
  "not_in",
  "gt",
  "gte",
  "lt",
  "lte",
  "before",
  "after",
  "within_days",
  "older_than_days",
  "exists",
  "not_exists",
] as const;
export const PredicateSchema = z.object({
  attr: z.string(),
  op: z.enum(OPERATORS),
  // Always a list: one item for eq, gt, before..., several for in / not_in, empty for exists.
  values: z.array(z.string()),
});
export type Predicate = z.infer<typeof PredicateSchema>;

// A rule = OR of groups, each group = AND of conditions.
/** @public Source of the Rule type. */
export const RuleSchema = z.object({
  groups: z.array(z.array(PredicateSchema)),
});
export type Rule = z.infer<typeof RuleSchema>;

export interface Cohort {
  id: string;
  name: string;
  rule: Rule;
  angle: string;
  isFallback: boolean;
  // Cohort removed from the send: its people receive nothing.
  skip: boolean;
  // Choice of versions.
  // What changes in its email compared to the others (proposed by the AI).
  differences?: { aspect: VersionAspect; text: string }[];
  // Closest group (picked by the AI, otherwise by the code): destination of a "to the closest" rejection.
  closest?: string | null;
  // Accepted in one click, or edited by the client: kept as is when the AI regroups.
  status?: "proposed" | "accepted";
  edited?: boolean;
  // Rejected: its readers go to the closest group, follow the other rules, or receive nothing.
  refused?: { to: "closest" | "fallback" | "none"; target?: string } | null;
}

export interface CohortQuestion {
  id: string;
  cohortIds: string[];
  question: string;
  why: string;
  answer: string | null;
}

export interface CohortWithCount extends Cohort {
  count: number;
  ruleText: string;
  // Before the send, single version active: readers of this group drawn at random for the single version (already
  // removed from count, as in the send plan).
  drawn?: number;
}

// ---------- Brand profile ----------

// Accepted formats: they are written into the HTML and CSS of the emails, so never a free string.
export const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
export const FONT_FAMILY = /^[A-Za-z0-9 ,'"_.-]{1,200}$/;
export const HTTPS_URL = /^https:\/\/[^\s"'<>`\\]{1,2000}$/;
export const HTTP_URL = /^https?:\/\/[^\s"'<>`\\]{1,2000}$/;
// Image served by the app in development (local http); in production, the address is https.
export const LOCAL_MEDIA_URL = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{2,5})?\/api\/media\/[A-Za-z0-9_-]{10,64}$/;

const text = (max: number = LIMITS.brandFieldChars) => z.string().max(max);
const color = z.string().regex(HEX_COLOR, "couleur hexadécimale attendue (#RRGGBB)");
const colorsOf = <T extends z.ZodTypeAny>(c: T) =>
  z.object({ accent: c, background: c, card: c, footer: c, text: c, textMuted: c, heading: c, border: c, calloutBg: c });

const brandShape = {
  brandName: text(LIMITS.nameChars),
  logoUrl: z.union([z.literal(""), z.string().regex(HTTPS_URL, "adresse https attendue"), z.string().regex(LOCAL_MEDIA_URL)]),
  // Real dimensions and alt text of the imported logo (explicit height in the email).
  logoWidth: z.number().int().positive().max(10000).optional(),
  logoHeight: z.number().int().positive().max(10000).optional(),
  logoAlt: text(LIMITS.nameChars).optional(),
  colors: colorsOf(color),
  fontFamily: z.string().regex(FONT_FAMILY, "police invalide"),
  structure: z.object({
    header: text(),
    card: text(),
    button: text(),
    footer: text(),
  }),
  tone: text(),
  greeting: text(),
  signOff: text(),
  formulas: z.array(text()).max(50),
  // An http(s) URL or a provider's unsubscribe tag.
  unsubscribeUrl: z.union([
    z.literal(""),
    z.string().regex(HTTP_URL, "adresse http(s) attendue"),
    z.enum(Object.values(UNSUBSCRIBE_TAGS) as [string, ...string[]]),
  ]),
  unsubscribeLabel: text(LIMITS.nameChars),
  footerText: text(),
  writingRules: text(),
};

export const BrandProfileSchema = z.object(brandShape);

// What the AI returns: free strings, cleaned afterwards by the code (server/brand/sanitize.ts).
export const BrandLooseSchema = z.object({
  ...brandShape,
  logoUrl: z.string(),
  colors: colorsOf(z.string()),
  fontFamily: z.string(),
  unsubscribeUrl: z.string(),
});
export type BrandProfile = z.infer<typeof BrandProfileSchema>;

// ---------- Content of a version ----------

const BlockSchema = z.object({
  type: z.enum(["paragraph", "heading", "list", "button", "callout", "divider"]),
  // paragraph, heading: text. list: items. button: text + url. callout: title + text.
  text: z.string(),
  title: z.string(),
  url: z.string(),
  items: z.array(z.string()),
});
export type Block = z.infer<typeof BlockSchema>;

export const VersionContentSchema = z.object({
  subject: z.string(),
  preheader: z.string(),
  blocks: z.array(BlockSchema),
  // Opening and closing lines translated when the version is not in the brand's language
  // (empty or missing: the brand's ones).
  greeting: z.string().optional(),
  signOff: z.string().optional(),
});
export type VersionContent = z.infer<typeof VersionContentSchema>;

// ---------- Images in a version ----------
// An image is a separate block, placed by the user (never written by the AI: absent from the schema sent to the AI).
// The text stays HTML: around the image, or on top of it (overlay), never burned into the pixels.
// cohortId: image specific to one version; null: shared by all versions of the newsletter.
/** @public Source of the ImageRef type. */
export const ImageRefSchema = z.object({
  mediaId: z.string().regex(/^[A-Za-z0-9_-]{10,64}$/),
  src: z.string().max(2000),
  alt: z.string().min(1).max(200),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  href: z.string().max(2000).optional(),
  cohortId: z.string().nullable().optional(),
  // Text shown on top of the image (colored background if the image is blocked).
  overlay: z
    .object({ title: z.string().max(200), text: z.string().max(600), buttonText: z.string().max(80).optional(), buttonUrl: z.string().max(2000).optional() })
    .optional(),
});
export type ImageRef = z.infer<typeof ImageRefSchema>;
interface ImageBlock {
  type: "image";
  image: ImageRef;
}
export type RenderBlock = Block | ImageBlock;

export interface Brief {
  text: string;
  mainLink: string;
  languages: string[];
}

// "none": self edition in production without any AI set up (the interface says so, Settings > AI).
export type AiMode = "anthropic" | "openrouter" | "openai-compatible" | "claude-cli" | "demo" | "none";

// Card shown in the thread for each assistant action.
export interface ActionCard {
  tool: string;
  ok: boolean;
  // Label parameters (the text lives in the interface texts, key chat.cards.<tool>).
  params: Record<string, string | number>;
  error?: string;
}
