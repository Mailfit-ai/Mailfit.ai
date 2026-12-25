import { z } from "zod";
import {
  API,
  API_SCOPES,
  CONTACT_STATUSES,
  PERSONALIZATION_REASONS,
  TEMPLATE_KINDS,
  VARIABLE_TYPES,
  VERSION_AUTHORS,
  type ApiScope,
} from "../../shared/config.js";

// Public API responses: one schema per operation, documented in the OpenAPI (docs.mailfit.ai). They describe
// the real serialization (server/api/*.ts, services): tests/api-responses.test.ts calls each operation and
// validates its response against its schema, so that a field added or changed without documentation fails the tests.
// "Strict" objects when all fields are listed; "open" (loose) for rich internal details (graph, send plan,
// results), whose main fields are listed.

const s = (d: string) => z.string().describe(d);
const n = (d: string) => z.number().describe(d);
const b = (d: string) => z.boolean().describe(d);
const ns = (d: string) => z.string().nullable().describe(d);
const nn = (d: string) => z.number().nullable().describe(d);
const page = <T extends z.ZodType>(item: T, more: z.ZodRawShape = {}) =>
  z.strictObject({ data: z.array(item), nextCursor: ns("Cursor of the next page, null on the last page"), ...more });
const list = <T extends z.ZodType>(item: T) =>
  z.strictObject({ data: z.array(item), nextCursor: z.null().describe("Always null: the whole list in one page") });

const Quota = z.strictObject({
  plan: s("Plan id"),
  limit: n("Personalizations per period"),
  used: n("Personalizations used this period"),
  remaining: n("Personalizations left this period"),
  periodStart: s("Start of the period (ISO 8601)"),
  periodEnd: s("End of the period (ISO 8601)"),
});

const Contact = z.strictObject({
  email: s("Email address"),
  attributes: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).describe("Attributes from all sources"),
  status: z.enum(CONTACT_STATUSES).nullable().describe("Address book status"),
  excluded: ns("Why the address receives nothing (unsubscribed, bounced, complained, excluded), or null"),
});

const VersionSummary = z.strictObject({
  id: s("Version id"),
  author: z.enum(VERSION_AUTHORS).describe("Who wrote the current content: mailfit (Mailfit's AI) or client (you)"),
  subject: s("Subject line"),
  preheader: s("Preview text"),
  text: s("Plain text of the email"),
  html: z.string().optional().describe("Preview HTML as it will be sent (only with html=1)"),
  blockingFigures: z.array(z.string()).describe("Figures to validate before sending"),
  blockingLinks: z.array(z.string()).describe("Link domains to validate before sending"),
  ready: b("No figure or link left to validate"),
  updatedAt: s("Last change (ISO 8601)"),
});

const VersionItem = z.strictObject({
  cohortId: s("Group id"),
  name: s("Group name"),
  rule: s("Who is in the group, in words"),
  count: n("Readers who receive this version"),
  skip: b("Group left out of the send"),
  version: VersionSummary.nullable().describe("The group's version, or null if not written yet"),
});

const GroupVersion = z.strictObject({
  author: z.enum(VERSION_AUTHORS).describe("mailfit or client"),
  subject: s("Subject line"),
  ready: b("No figure or link left to validate"),
  blockingFigures: z.array(z.string()).describe("Figures to validate"),
  blockingLinks: z.array(z.string()).describe("Link domains to validate"),
  updatedAt: s("Last change (ISO 8601)"),
});

const Group = z.strictObject({
  cohortId: s("Group id, used to write its version"),
  name: s("Group name"),
  rule: s("Who is in the group, in words"),
  angle: s("What to stress for this group"),
  differences: z.array(z.strictObject({ aspect: s("Aspect of the version"), text: s("What changes") })).describe("What sets this group's version apart"),
  count: n("Readers who receive this group's version"),
  receives: b("The group receives the newsletter (needs a version)"),
  everyoneElse: b("The group of everyone not in another group"),
  singleVersion: b("The single version: same text for a random sample of readers, without personalization"),
  language: s("Language to write this version in"),
  version: GroupVersion.nullable().describe("Its version, or null"),
});

const Brief = z.strictObject({
  text: s("What the newsletter announces"),
  mainLink: s("Main link"),
  languages: z.array(z.string()).describe("Languages of the versions"),
});

const BranchGroup = z.looseObject({ name: s("Group name"), count: n("Readers") });

const Newsletter = z.strictObject({
  id: s("Newsletter id"),
  name: s("Name"),
  status: s("draft, scheduled, launching, sending, paused, done, attention"),
  brief: Brief,
  audience: n("Contacts who can receive it"),
  excluded: n("Contacts excluded (unsubscribed, bounced, complained)"),
  openQuestions: z
    .array(
      z.strictObject({
        id: s("Question id"),
        question: s("Question of Mailfit's AI"),
        why: s("Why it asks"),
        cohortIds: z.array(z.string()).describe("Groups concerned"),
      }),
    )
    .describe("Questions to answer with replyNewsletter"),
  sender: z.strictObject({
    fromEmail: s("Sender address"),
    fromName: s("Sender name"),
    replyTo: s("Reply-to address"),
    custom: b("Sender set for this newsletter only"),
  }),
  category: z
    .strictObject({ id: s("Category id"), name: s("Category name"), archived: b("Archived") })
    .nullable()
    .describe("Unsubscribe category, or null"),
  scheduledAt: ns("Scheduled time (ISO 8601), or null"),
  sentAt: ns("Send time (ISO 8601), or null"),
  pauseReason: ns("Why the send is paused, or null"),
  progress: z.record(z.string(), z.number()).describe("Recipients per send state (total, pending, sending, sent, failed, skipped, uncertain, delegated)"),
  lastAssistantMessage: ns("Last message of Mailfit's AI, or null"),
  personalizationCost: z
    .looseObject({
      versions: n("Versions that would be sent"),
      consume: n("Personalizations it takes from the quota: one per group version, except those your AI wrote"),
      remaining: n("Personalizations left"),
      enough: b("Enough personalizations left"),
    })
    .describe("What sending it would cost"),
  versions: z.array(VersionItem),
});

const SendPlan = z.looseObject({
  ok: b("Nothing blocks the send"),
  problems: z.array(z.string()).describe("Ids of the blocking checks"),
  checks: z.array(z.looseObject({ id: s("Check id"), level: s("block, warn or info"), message: s("What to do") })).describe("All checks"),
  recipientCount: n("Recipients: the expectedCount that send and schedule require"),
  excluded: n("Contacts excluded"),
  from: s("Sender address"),
  replyTo: s("Reply-to address"),
  badge: b("Product mention shown in the emails"),
  badgeLocked: b("Product mention required by the plan"),
  timezone: s("Workspace time zone"),
  quota: z.looseObject({
    plan: s("Plan id"),
    remaining: n("Personalizations left"),
    consume: n("Personalizations this send takes from the quota"),
    after: n("Personalizations left after it"),
  }),
});

// Personalization per person at send time (docs/personalization.md).
const Personalization = z.strictObject({
  enabled: b("Adapt the email to each person at send time when enough is known about them"),
  subject: b("The AI may adapt the subject"),
  blocks: z.record(z.string(), z.array(z.number())).describe("Per group (cohortId): indexes of the text blocks the AI may adapt"),
  fields: z.array(z.string()).describe("Contact fields the AI may read"),
});
const PersonalizationOutcome = z.strictObject({
  personalized: b("The email was adapted to the person"),
  reason: z.enum(PERSONALIZATION_REASONS).nullable().describe("Why the group's version was sent instead; null when personalized"),
  credits: n("Personalizations taken from the quota: 1 when personalized, else 0"),
});

const Template = z.strictObject({
  id: s("Template id"),
  name: s("Name"),
  newsletterId: s("Newsletter it was frozen from"),
  createdAt: s("Creation time (ISO 8601)"),
  updatedAt: s("Last change (ISO 8601)"),
  archived: b("Archived: can no longer be sent"),
  from: s("Sender address"),
  kind: z.enum(TEMPLATE_KINDS).describe("transactional or marketing"),
  categoryId: ns("Unsubscribe category (marketing templates)"),
  revision: n("Revision number: each change adds one"),
  variables: z.array(
    z.strictObject({
      name: s("Variable name"),
      type: z.enum(VARIABLE_TYPES),
      required: b("Required"),
      example: s("Example value"),
      fallback: s("Value used when not given"),
      currency: z.string().optional().describe("amount only: ISO 4217 currency code"),
    }),
  ),
  allowedDomains: z.array(z.string()).describe("Domains allowed in link variables"),
  personalization: Personalization,
  unknownTags: z.array(z.string()).describe("Merge tags without a declared variable: the template cannot be sent until they are declared"),
  versions: z.array(
    z.strictObject({ cohortId: s("Group id"), name: s("Group name"), rule: s("Group rule, in words"), lang: s("Language"), subject: s("Subject line") }),
  ),
});

const TemplateChoice = z.strictObject({ cohortId: s("Group id"), name: s("Group name"), subject: s("Subject line"), reason: s("Why this version") });

const Webhook = z.strictObject({
  id: s("Webhook id"),
  url: s("Receiving address"),
  events: z.array(z.enum(API.webhooks.events)),
  createdAt: s("Creation time (ISO 8601)"),
  active: b("Active"),
});

// GET /v1/me according to what the caller sees (apiVisibility): permissions of its features, template send rate.
function meResponse(v: { scopes: readonly ApiScope[]; modelSends: boolean }) {
  return z.strictObject({
    workspace: z.strictObject({ id: s("Workspace id"), name: s("Workspace name") }),
    role: s("Role of the person who created the key"),
    key: z.strictObject({ id: s("Key id"), name: s("Key name"), scopes: z.array(z.enum(v.scopes.map((x) => API.publicScopes[x]) as [string, ...string[]])) }),
    quota: Quota,
    rateLimit: z.strictObject({
      appliesTo: z.literal("workspace").describe("The limit is shared by all keys of the workspace, API and MCP"),
      requestsPerMinute: n("Requests allowed per minute"),
      remaining: nn("Requests left in the current minute"),
      resetSeconds: nn("Seconds until the minute ends"),
      ...(v.modelSends ? { templateSendsPerHour: n("Template sends allowed per hour (paid plans)").optional() } : {}),
    }),
  });
}

export const RESPONSES: Record<string, z.ZodType> = {
  // Everything open; a caller's document goes through responseFor.
  getMe: meResponse({ scopes: API_SCOPES, modelSends: true }),
  listContacts: page(Contact, { total: n("Contacts matching the filter") }),
  getContact: Contact.extend({
    graph: z.looseObject({
      sources: z.array(z.string()).describe("Sources that know the contact"),
      traits: z.array(z.looseObject({ key: s("Trait key"), name: s("Trait name"), value: s("Value") })),
    }),
  }),
  upsertContacts: z.strictObject({
    created: n("Contacts created"),
    updated: n("Contacts updated"),
    subscribed: n("Contacts added as subscribed"),
    invalid: z.array(z.string()).describe("Invalid addresses, ignored"),
  }),
  deleteContact: z.strictObject({ erased: z.literal(true), email: s("Erased address") }),
  getGraph: z.looseObject({
    status: s("Graph state"),
    contacts: n("Contacts"),
    audience: n("Contacts who can receive"),
    axes: z.array(z.looseObject({ id: s("Axis id"), name: s("Axis name"), values: z.array(z.unknown()) })),
    crossings: z.array(z.looseObject({ text: s("What the crossing shows") })),
    traits: z.array(z.strictObject({ key: s("Trait key"), name: s("Trait name"), kind: s("Trait kind") })),
  }),
  rankBranches: z.looseObject({
    brief: s("The brief"),
    mode: s("ai or rules"),
    contacts: n("Contacts"),
    recommended: z.array(
      z.looseObject({
        id: s("Branch id"),
        axes: z.array(z.string()).describe("Axis ids, for createDraft or chooseBranch"),
        name: s("Branch name"),
        reason: s("Why"),
        groups: z.array(BranchGroup),
      }),
    ),
    rejected: z.array(z.looseObject({ axis: s("Axis id"), name: s("Axis name"), reason: s("Why not") })),
  }),
  getWritingContext: z.looseObject({
    workspace: z.strictObject({ id: s("Workspace id"), name: s("Workspace name"), language: s("Workspace language") }),
    brand: z.looseObject({
      name: s("Brand name"),
      tone: s("Tone"),
      writingRules: s("Writing rules"),
      greeting: s("Greeting added by Mailfit"),
      signOff: s("Sign-off added by Mailfit"),
      styleExamples: z.array(z.string()).describe("Phrases showing the style, never facts"),
    }),
    sender: z.strictObject({ fromName: s("Sender name"), fromEmail: s("Sender address"), replyTo: s("Reply-to address") }),
    memory: z.strictObject({ rules: z.array(z.string()).describe("Rules to follow"), facts: z.array(z.string()).describe("Confirmed facts") }),
    pastNewsletters: z.array(
      z.looseObject({ newsletter: s("Name"), versions: z.array(z.looseObject({ subject: s("Subject line"), text: s("Start of the text") })) }),
    ),
    format: z.looseObject({
      blocks: z.record(z.string(), z.string()),
      inline: s("Inline syntax"),
      mergeTags: z.looseObject({
        syntax: s("Merge tag syntax"),
        fields: z.array(z.strictObject({ field: s("Contact field"), fillRate: n("Share of contacts with a value") })),
      }),
      limits: z.record(z.string(), z.number()),
    }),
    addedByMailfit: z.record(z.string(), z.boolean()).describe("Added when rendering: never write it in the blocks"),
    checks: z.record(z.string(), z.string()).describe("Checks before sending"),
  }),
  createDraft: z.strictObject({
    id: s("Newsletter id"),
    name: s("Name"),
    groups: z.array(Group),
    branches: z.array(z.looseObject({ id: s("Axis id"), name: s("Axis name"), reason: s("Why"), chosen: b("Chosen"), groups: z.array(BranchGroup) })),
  }),
  listGroups: z.strictObject({
    newsletterId: s("Newsletter id"),
    status: s("Newsletter status"),
    brief: Brief,
    groups: z.array(Group),
    missing: z.array(z.string()).describe("Groups that receive it and still need a version"),
  }),
  writeVersion: z.strictObject({
    cohortId: s("Group id"),
    replaced: b("A version was replaced"),
    version: VersionSummary,
    holdout: b("This is the single version"),
    blocks: n("Blocks kept"),
    missing: z.array(z.string()).describe("Groups still without a version"),
  }),
  listNewsletters: page(
    z.strictObject({
      id: s("Newsletter id"),
      name: s("Name"),
      status: s("Status"),
      updatedAt: s("Last change"),
      sentAt: ns("Send time, or null"),
      cohortCount: n("Groups"),
      versionCount: n("Versions written"),
    }),
  ),
  createNewsletter: Newsletter,
  getNewsletter: Newsletter,
  listCategories: list(z.strictObject({ id: s("Category id"), name: s("Name"), description: s("Description shown to readers") })),
  setNewsletterCategory: Newsletter,
  replyNewsletter: Newsletter,
  listVersions: list(VersionItem),
  regenerateVersions: z.strictObject({
    written: n("Versions written"),
    errors: z.array(z.unknown()).describe("Groups that could not be written"),
    newsletter: Newsletter,
  }),
  retouchVersion: z.strictObject({ retouched: n("Versions fixed"), errors: z.array(z.unknown()).describe("Errors"), version: VersionItem.nullable() }),
  validateVersion: VersionItem,
  getBranches: z.strictObject({
    chosen: z
      .looseObject({ ids: z.array(z.string()) })
      .nullable()
      .describe("Chosen axes, or null"),
    candidates: z.array(z.looseObject({ id: s("Axis id"), name: s("Axis name"), reason: s("Why"), chosen: b("Chosen"), groups: z.array(BranchGroup) })),
  }),
  chooseBranch: z.strictObject({ chosen: z.looseObject({ ids: z.array(z.string()) }).nullable(), candidates: z.array(z.looseObject({ id: s("Axis id") })) }),
  getSendPlan: SendPlan,
  sendTest: z.looseObject({ ok: b("Sent"), to: s("Test address") }),
  launchSend: z.strictObject({ pending: n("Recipients queued"), skipped: n("Recipients skipped") }),
  scheduleSend: z.strictObject({ scheduledAt: s("Scheduled time (UTC, ISO 8601)") }),
  cancelSend: z.strictObject({ id: s("Newsletter id"), status: s("New status") }),
  getResults: z.looseObject({
    id: s("Newsletter id"),
    name: s("Name"),
    status: s("Status"),
    sentAt: ns("Send time"),
    available: z.array(z.string()).describe("Measures the sending tool provides"),
    cohorts: z.array(
      z.looseObject({
        cohortId: s("Group id"),
        name: s("Group name"),
        recipients: n("Recipients"),
        values: z
          .record(z.string(), z.number().nullable())
          .describe("Measures (sent, delivered, opens, clicks, bounces, unsubscribes); null when not provided"),
      }),
    ),
  }),
  listTemplates: page(Template),
  createTemplate: Template,
  getTemplate: Template,
  archiveTemplate: Template,
  updateTemplate: Template,
  chooseTemplateVersion: TemplateChoice,
  sendTemplate: z.strictObject({
    id: s("Send id"),
    status: s("sent"),
    to: s("Recipient"),
    messageId: ns("Message id from the sending tool"),
    version: TemplateChoice,
    personalization: PersonalizationOutcome,
  }),
  getTemplateResults: z.strictObject({
    id: s("Template id"),
    name: s("Name"),
    totals: z.record(z.string(), z.number()).describe("sent, failed, opened, clicked, bounced"),
    personalization: z.looseObject({
      personalized: n("Emails adapted to the person"),
      fallback: n("Emails sent as the group's version"),
      share: z.number().nullable().describe("Share adapted, from 0 to 1"),
      credits: n("Personalizations taken from the quota"),
    }),
    versions: z.array(z.looseObject({ cohortId: s("Group id"), name: s("Group name") })),
  }),
  trackEvent: z.strictObject({
    id: s("Event id"),
    duplicate: b("Already recorded (same dedupKey)"),
    personCreated: b("The person was added to the contacts (not subscribed unless subscribe is true)"),
    subscribed: b("The person was subscribed to marketing emails by this call (subscribe: true; never an unsubscribed person)"),
    occurredAt: s("When it happened (ISO 8601)"),
  }),
  listUnsubscribes: page(z.strictObject({ email: s("Address"), kind: s("unsubscribed or complained"), at: s("When (ISO 8601)") })),
  createUnsubscribe: z.strictObject({ email: s("Address"), unsubscribed: z.literal(true) }),
  listWebhooks: list(Webhook),
  createWebhook: Webhook.extend({ secret: s("Signing secret, shown only here") }),
  deleteWebhook: z.strictObject({ deleted: z.literal(true), id: s("Webhook id") }),
  listDeliveries: list(z.looseObject({ id: s("Delivery id"), type: s("Event type"), status: s("pending, delivered or failed"), attempts: n("Attempts") })),
  testWebhook: z.strictObject({ delivered: b("The receiver answered 2xx"), status: nn("Receiver's HTTP status") }),
};

// Documented schema of an operation for what the caller sees: the ones that depend on it are built for that caller.
const BY_VISIBILITY: Record<string, (v: { scopes: readonly ApiScope[]; modelSends: boolean }) => z.ZodType> = { getMe: meResponse };
export function responseFor(id: string, v: { scopes: readonly ApiScope[]; modelSends: boolean }): z.ZodType | undefined {
  return BY_VISIBILITY[id]?.(v) ?? RESPONSES[id];
}
