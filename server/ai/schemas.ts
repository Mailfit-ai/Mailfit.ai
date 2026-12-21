import { z } from "zod";
import { DATA_MAP, MEMORY, VERSIONS } from "../../shared/config.js";
import { BrandLooseSchema, PredicateSchema, VersionContentSchema } from "../../shared/types.js";

// Free strings for the model; the code validates them afterwards (server/brand/sanitize.ts).
export const BrandAiSchema = BrandLooseSchema.omit({
  unsubscribeUrl: true,
  unsubscribeLabel: true,
  logoUrl: true,
  logoWidth: true,
  logoHeight: true,
  logoAlt: true,
});
export const CohortProposalSchema = z.object({
  // Sentence justifying the proposed number of versions; chosen variation axis and other axes.
  countReason: z.string().optional(),
  axis: z.object({ ids: z.array(z.string()), reason: z.string() }).optional(),
  otherAxes: z.array(z.object({ id: z.string(), reason: z.string(), discarded: z.boolean() })).optional(),
  cohorts: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      angle: z.string(),
      groups: z.array(z.array(PredicateSchema)),
      // What changes in its email, and the closest group (destination of a refusal).
      differences: z.array(z.object({ aspect: z.enum(VERSIONS.aspects), text: z.string() })).optional(),
      closest: z.string().nullable().optional(),
    }),
  ),
  fallbackAngle: z.string(),
  fallbackDifferences: z.array(z.object({ aspect: z.enum(VERSIONS.aspects), text: z.string() })).optional(),
  questions: z.array(
    z.object({
      id: z.string(),
      cohortIds: z.array(z.string()),
      question: z.string(),
      why: z.string(),
    }),
  ),
});
export type CohortProposal = z.infer<typeof CohortProposalSchema>;

export { VersionContentSchema };

// Image-alt (alternative text of an imported image); contact graph.
export type TaskName =
  | "brand-profile"
  | "write-version"
  | "retouch"
  | "data-map"
  | "lever-from-text"
  | "site-brand"
  | "regroup"
  | "image-alt"
  | "graph-traits"
  | "graph-trait-from-text"
  | "graph-insights"
  | "graph-branches"
  | "graph-gender"
  | "workflow-from-text"
  | "personalize";

// ---------- Account intelligence and memory ----------

// A lever as the AI proposes it. Group sizes are computed by the code, never by the AI.
const AiLeverSchema = z.object({
  key: z.string(),
  name: z.string(),
  description: z.string(),
  kind: z.enum(DATA_MAP.kinds),
  fields: z.array(z.string()),
  examples: z.array(z.object({ name: z.string(), groups: z.array(z.array(PredicateSchema)) })),
  confidence: z.enum(DATA_MAP.confidences),
  ambiguities: z.array(z.object({ field: z.string(), question: z.string() })),
});
export type AiLever = z.infer<typeof AiLeverSchema>;

export const DataMapSchema = z.object({
  overview: z.string(),
  levers: z.array(AiLeverSchema),
});
export const LeverFromTextSchema = z.object({
  possible: z.boolean(),
  reason: z.string(),
  lever: AiLeverSchema.nullable(),
});

// Brand proposal from the website: the AI picks the color roles among those read by the code.
export const SiteBrandSchema = z.object({
  brandName: z.string(),
  tone: z.string(),
  greeting: z.string(),
  signOff: z.string(),
  writingRules: z.string(),
});

export const MemoryProposalSchema = z.object({
  items: z
    .array(z.object({ kind: z.enum(MEMORY.kinds), text: z.string().min(1).max(MEMORY.itemChars) }))
    .min(1)
    .max(MEMORY.maxProposalsPerTurn),
});

// ---------- Alternative text of an image ----------
export const ImageAltSchema = z.object({ alt: z.string() });

// ---------- Workflows: "Décrivez votre workflow" ("Describe your workflow") ----------
// Flat shape (no free object): the code translates it into a graph then validates it (server/automation/draft.ts).
export const WorkflowDraftSchema = z.object({
  possible: z.boolean(),
  reason: z.string(),
  name: z.string(),
  trigger: z.string(),
  goal: z.string(),
  entryMode: z.enum(["once", "everyDays", "always"]),
  steps: z.array(
    z.object({
      id: z.string(),
      type: z.enum(["send", "wait", "condition", "update", "exit"]),
      label: z.string(),
      templateId: z.string(),
      brief: z.string(),
      waitMode: z.enum(["none", "duration", "date", "event"]),
      amount: z.number(),
      unit: z.enum(["minutes", "hours", "days"]),
      event: z.string(),
      trait: z.string(),
      value: z.string(),
      next: z.string(),
      timeoutNext: z.string(),
      branches: z.array(z.object({ label: z.string(), conditions: z.array(z.object({ id: z.string(), paramsJson: z.string() })), next: z.string() })),
      defaultNext: z.string(),
    }),
  ),
  missingTemplates: z.array(z.string()),
});
export type WorkflowDraft = z.infer<typeof WorkflowDraftSchema>;

// ---------- Personalization per person at send time (server/personalization/) ----------
// The same zones come back, each with its id: the code checks them before anything goes out.
export const PersonalizeSchema = z.object({
  zones: z.array(z.object({ id: z.string(), text: z.string() })),
});
