import { z } from "zod";
import { DATA_MAP, GRAPH } from "../../shared/config.js";
import { PredicateSchema } from "../../shared/types.js";

// What the AI returns for the graph. The code checks everything (fields, bounds, rules, cited axes) before using it.

const AiTraitSchema = z.object({
  key: z.string(),
  name: z.string(),
  description: z.string(),
  kind: z.enum(DATA_MAP.kinds),
  confidence: z.enum(DATA_MAP.confidences),
  method: z.enum(GRAPH.traits.methods),
  // value, numberBuckets, dateBuckets: the field read.
  field: z.string().nullable(),
  // numberBuckets: increasing bounds; dateBuckets: ages in days, increasing.
  bounds: z.array(z.number()),
  // One more label than bounds (numberBuckets, dateBuckets).
  labels: z.array(z.string()),
  // rules: named groups (rule = groups joined by OR, conditions joined by AND).
  rules: z.array(z.object({ label: z.string(), groups: z.array(z.array(PredicateSchema)) })),
  // rules: can a contact be in several groups at once (purchased options)?
  multi: z.boolean(),
  // rules: name for those who fit no group (null = not specified).
  otherLabel: z.string().nullable(),
});
export type AiTrait = z.infer<typeof AiTraitSchema>;

export const TraitsProposalSchema = z.object({ traits: z.array(AiTraitSchema) });

export const TraitFromTextSchema = z.object({
  possible: z.boolean(),
  reason: z.string(),
  trait: AiTraitSchema.nullable(),
});

export const InsightsSchema = z.object({
  items: z.array(
    z.object({
      text: z.string(),
      // What the finding shows in the graph: an axis, possibly a value, possibly a second axis.
      axis: z.string(),
      value: z.string().nullable(),
      crossAxis: z.string().nullable(),
      crossValue: z.string().nullable(),
    }),
  ),
});

export const BranchesSchema = z.object({
  recommended: z.array(z.object({ axes: z.array(z.string()), reason: z.string() })),
  rejected: z.array(z.object({ axis: z.string(), reason: z.string() })),
});

export const GenderSchema = z.object({
  names: z.array(z.object({ name: z.string(), gender: z.enum(["f", "m", "u"]), confidence: z.number() })),
});
