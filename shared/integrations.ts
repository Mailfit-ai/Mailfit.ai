// Central catalog of integrations: identifiers, connection fields and real capabilities.
// Capabilities come from each provider's official documentation (read in December 2026).
// The interface adapts to these capabilities; a test checks that every server connector respects them.
// Texts (display names, steps to find the key) live in web/src/i18n/fr.ts.

export interface FieldSpec {
  key: string;
  type: "text" | "secret" | "textarea" | "number" | "file" | "select";
  required: boolean;
  default?: string;
  // Closed choice: the server rejects any other value.
  options?: string[];
  // Required format (regular expression), checked by the server.
  pattern?: string;
  // The field decides where secrets go (host, region): if it changes, the secrets must be entered again.
  destination?: boolean;
  // Secondary setting: folded under "Réglages avancés" (Advanced settings) on the connection screen.
  advanced?: boolean;
}

// Where the client finds their key and the provider's documentation (public addresses, read on 21/12/2026).
// Texts (steps, permissions) live in web/src/i18n/fr.ts; here, only the links.
interface ProviderLinks {
  // Provider page where the key is created.
  key?: string;
  // Documentation page that describes the permissions or the connection.
  docs: string;
  // Page where you set what is often missing (open tracking, configuration set, domain).
  setup?: string;
}

// Syntax of a provider's merge fields, described as templates: adding a provider needs
// no code in the renderer (server/render/merge.ts reads this table).
// {field}: field name at the provider; {lead}: whitespace before the tag; {fallback}: fallback value.
export interface MergeSyntax {
  field: string;
  conditional: string;
  // Case of field names at the provider.
  case: "upper" | "lower" | "asIs";
  // Maximum length of a field name (beyond it, the field is not translated and takes its fallback).
  maxNameLength?: number;
  firstName: string;
  email: string;
  // Product names translated to the provider's names.
  rename?: Record<string, string>;
}

export const MERGE_SYNTAXES: Record<string, MergeSyntax> = {
  // Brevo: {{ contact.FIRSTNAME }} (developers.brevo.com/docs/node-smtp-relay-example). The {% if %} block follows
  // common Brevo usage; the help page that describes it refuses automated reads (not checked).
  brevo: {
    field: "{{ contact.{field} }}",
    conditional: "{% if contact.{field} %}{lead}{{ contact.{field} }}{% else %}{fallback}{% endif %}",
    case: "upper",
    firstName: "FIRSTNAME",
    email: "EMAIL",
  },
  // Mailchimp: *|FNAME|* and *|IF:FNAME|*…*|ELSE:|*…*|END:IF|* (mailchimp.com/help/use-conditional-merge-tag-blocks).
  mailchimp: {
    field: "*|{field}|*",
    conditional: "*|IF:{field}|*{lead}*|{field}|**|ELSE:|*{fallback}*|END:IF|*",
    case: "upper",
    maxNameLength: 10,
    firstName: "FNAME",
    email: "EMAIL",
  },
  // HubSpot (HubL): {{ contact.firstname }}.
  hubspot: {
    field: "{{ contact.{field} }}",
    conditional: "{% if contact.{field} %}{lead}{{ contact.{field} }}{% else %}{fallback}{% endif %}",
    case: "asIs",
    firstName: "firstname",
    email: "email",
    rename: { first_name: "firstname", language: "hs_language", subscribed_at: "createdate" },
  },
  // Klaviyo: {{ first_name|default:'' }} (help.klaviyo.com/hc/en-us/articles/115005084927). The
  // {% if %} block uses Klaviyo's Django syntax: check it before plugging in the connector.
  klaviyo: {
    field: "{{ {field} }}",
    conditional: "{% if {field} %}{lead}{{ {field} }}{% else %}{fallback}{% endif %}",
    case: "lower",
    firstName: "first_name",
    email: "email",
  },
};

export const STAT_KEYS = ["sent", "delivered", "opens", "clicks", "unsubscribes", "bounces"] as const;
export type StatKey = (typeof STAT_KEYS)[number];

// campaigns: one list and one campaign per cohort, sent by the provider.
// direct: one email per person, sent through the provider's API.
// manual: the product prepares lists and drafts, the user clicks "Envoyer" (Send) at the provider.
type SendMode = "campaigns" | "direct" | "manual";

// Who handles each function of a newsletter tool (CONCEPTION.md, section 2). The interface and the engine
// read these keys, never the provider's name.
export interface DeliveryCapabilities {
  // provider: the subscriber list lives at the provider; ours: the workspace's contact book.
  audience: "provider" | "ours";
  // providerTag: provider tag, the provider handles everything; ours: our hosted page, one-click headers, our exclusions.
  unsubscribe: "providerTag" | "ours";
  // provider: the provider itself drops bounces and complaints; webhook: received by notification, excluded by us.
  bounces: "provider" | "webhook";
  // read: the API returns verified senders (offered as choices); none: free input.
  senders: "read" | "none";
  // separate: reply-to address distinct from the sender; sameAsFrom: the provider has none.
  replyTo: "separate" | "sameAsFrom";
  // Merge field syntax: a MERGE_SYNTAXES key, translated at render time; ours = replaced by us,
  // recipient by recipient.
  mergeTags: string;
  // Campaigns mode: the provider's unsubscribe tag, replaced by the provider at send time.
  unsubscribeTag?: string;
  // Opens and clicks only come back if the client enabled tracking at the provider
  // (Resend: on the domain; SES: OPEN and CLICK events of the configuration set).
  trackingNeedsSetting?: boolean;
  images: "provider" | "ours";
  // stats: statistics read through the API; webhook: received by notification; none.
  tracking: "stats" | "webhook" | "none";
  // ours: scheduling, throughput and pause handled by us.
  scheduling: "provider" | "ours";
  // Throughput: read from the account (account) or documented value (perSecond).
  rateLimit: { source: "account" | "documented" | "provider"; perSecond?: number };
  // Notifications (bounces, complaints, opens, clicks): how the client plugs them in.
  // basic: username and password in the URL (Postmark, Mailjet: they have no signature);
  // ecdsa: public verification key (SendGrid); hmac: signing key (Mailgun).
  webhook: "sns" | "svix" | "basic" | "ecdsa" | "hmac" | "none";
  // Local edition without a public address: what the provider covers of what would otherwise point to this
  // computer (server/sending/local-address.ts). A missing key: not covered, a real send is blocked.
  withoutPublicAddress?: LocalCoverage;
}

export interface LocalCoverage {
  // The provider writes the unsubscribe link in place of `tag` (at most maxTags times in the email) and the
  // one-click headers, and hosts the page; Mailfit reads the unsubscribed people back (direct.hostedUnsubscribes).
  unsubscribe?: { tag: string; maxTags: number };
  // Bounces and complaints read back through the API, without notifications (direct.suppressions).
  bounces?: "polled";
  // Uploaded images embedded as attachments referenced by content id; maxEmailBytes: the provider's cap for one
  // email, attachments encoded.
  images?: { maxEmailBytes: number };
}

interface PlatformCapabilities {
  // yes: always; optional: only if the tool also stores the contacts; no: never.
  readAudience: "yes" | "optional" | "no";
  readUnsubscribed: boolean;
  // html: the HTML of past campaigns; text: only the text; no: nothing.
  pastCampaigns: "html" | "text" | "no";
  send: SendMode;
  sendTest: boolean;
  // Statistics the API returns for a send. The others show as "non disponible chez …" (not available at …).
  stats: StatKey[];
  delivery: DeliveryCapabilities;
}

// A provider's DNS signatures: what its setup leaves in the client's DNS. Used to detect the
// sending tool at signup (server/dns/detect.ts, `npm run detect`). Weight: 3 = proof specific to this
// provider, 2 = strong, 1 = hint shared with another provider (decided by the other signs).
// Collected on 21/12/2026 from the providers' documentation and their own domains (JOURNAL.md).
export interface DnsSignature {
  // SPF include fragments ("include:amazonses.com"), looked for in the SPF of the domain and the sending subdomains.
  spf: { contains: string; weight: number }[];
  // Known DKIM selectors: TXT or CNAME at <selector>._domainkey.<domain>; expected CNAME target if given.
  dkim: { selector: string; cnameContains?: string; weight: number }[];
  // MX of a sending subdomain (bounce return): host fragments.
  mx: { contains: string; weight: number }[];
  // Domain verification TXT ("brevo-code:").
  txt: { startsWith: string; weight: number }[];
  // Proof without which the provider is not selected (Resend always publishes its key at resend._domainkey:
  // without it, shared SES signs point to SES).
  requires?: "dkim";
}

// soon: described in the registry, without a connector; shown as "bientôt" (soon) and not connectable.
// beta: connector written from the documentation, never tried on a real account. Open to everyone, without a mark on screen,
// except an entry marked closedBeta (CLOSED beta): connectable only by the organizations in BETA_ORGS (betaOpenFor,
// server/connections/closed-beta.ts); the others see it as "bientôt" (soon) (ask to be notified).
type Availability = "available" | "soon" | "beta";

// Release state of a registry entry. closedBeta only makes sense with availability "beta": CLOSED beta, reserved
// for the organizations in BETA_ORGS (tools that send real emails). Without it, the beta is open to everyone.
// No tool has been in beta since 22/12/2026 (founder's decision: the whole platform is); the mechanism stays
// for a future tool, tested on a test entry.
// unverified: connector written from the documentation, never tried on a real account. Shown NOWHERE
// (removed from /api/meta); only sent in the connectors' PostHog events ("unverified" property).
export interface Released {
  availability?: Availability;
  closedBeta?: boolean;
  unverified?: boolean;
}

// Logo: brand identifier in the shared library of official logos (brand/logos/manifest.json),
// when it differs from the integration identifier; a brand without a logo shows as a tile with its initial.
export interface PlatformSpec extends Released {
  id: string;
  kind: "platform";
  logo?: string;
  fields: FieldSpec[];
  capabilities: PlatformCapabilities;
  dns?: DnsSignature;
  example?: boolean;
  links?: ProviderLinks;
  // Rank in the home page grid: featured tools first (1, 2…), then the other available ones
  // in registry order, then the ones "in beta" or never tried (unverified).
  featured?: number;
}

// What a source brings, for the interface ("what we read"): attributes produced by the connector.
export interface SourceSpec extends Released {
  id: string;
  kind: "source";
  logo?: string;
  fields: FieldSpec[];
  example?: boolean;
  links?: ProviderLinks;
  // The source can list its collections and fields (helps choose fields, without reading anything else).
  discover?: boolean;
  // Online store: its customers are buyers, never subscribers just because they bought something. Only those who
  // accept marketing emails (COMMERCE.attrs.consent) can join the audience.
  commerce?: boolean;
}

// Regions where Amazon SES is available (docs.aws.amazon.com/general/latest/gr/ses.html, read on 21/12/2026).
const SES_REGIONS = [
  "eu-west-3",
  "eu-west-1",
  "eu-west-2",
  "eu-central-1",
  "eu-central-2",
  "eu-north-1",
  "eu-south-1",
  "eu-south-2",
  "us-east-1",
  "us-east-2",
  "us-west-1",
  "us-west-2",
  "ca-central-1",
  "ca-west-1",
  "mx-central-1",
  "sa-east-1",
  "af-south-1",
  "il-central-1",
  "me-south-1",
  "ap-east-2",
  "ap-northeast-1",
  "ap-northeast-2",
  "ap-northeast-3",
  "ap-south-1",
  "ap-south-2",
  "ap-southeast-1",
  "ap-southeast-2",
  "ap-southeast-3",
  "ap-southeast-4",
  "ap-southeast-5",
  "ap-southeast-6",
  "ap-southeast-7",
  "us-gov-east-1",
  "us-gov-west-1",
];

export const PLATFORMS: PlatformSpec[] = [
  {
    id: "brevo",
    kind: "platform",
    // Brevo: DKIM brevo1/brevo2 as CNAME to *.dkim.brevo.com (collected on brevo.com), old "mail._domainkey"
    // (Sendinblue), SPF spf.brevo.com or spf.sendinblue.com, "brevo-code:" verification TXT.
    dns: {
      spf: [
        { contains: "spf.brevo.com", weight: 3 },
        { contains: "spf.sendinblue.com", weight: 3 },
      ],
      dkim: [
        { selector: "brevo1", cnameContains: "dkim.brevo.com", weight: 3 },
        { selector: "brevo2", cnameContains: "dkim.brevo.com", weight: 3 },
        { selector: "mail", weight: 1 },
      ],
      mx: [],
      txt: [
        { startsWith: "brevo-code:", weight: 3 },
        { startsWith: "Sendinblue-code:", weight: 3 },
      ],
    },
    links: {
      key: "https://app.brevo.com/settings/keys/api",
      docs: "https://developers.brevo.com/docs/getting-started",
      setup: "https://app.brevo.com/senders",
    },
    fields: [
      { key: "apiKey", type: "secret", required: true },
      // The newsletter's subscriber list (otherwise: all contacts of the account).
      { key: "listId", type: "text", required: false, pattern: "^\\d{0,12}$" },
      { key: "folderId", type: "text", required: false, pattern: "^\\d{0,12}$", advanced: true },
    ],
    capabilities: {
      readAudience: "yes",
      readUnsubscribed: true,
      pastCampaigns: "html",
      send: "campaigns",
      sendTest: true,
      stats: ["sent", "delivered", "opens", "clicks", "unsubscribes", "bounces"],
      // Brevo offers marketing webhooks (POST /webhooks, marketing type): not plugged in, Brevo itself drops
      // bounces and unsubscribed contacts, and statistics are read through the API.
      delivery: {
        audience: "provider",
        unsubscribe: "providerTag",
        unsubscribeTag: "{{ unsubscribe }}",
        bounces: "provider",
        senders: "read",
        replyTo: "separate",
        mergeTags: "brevo",
        images: "ours",
        tracking: "stats",
        scheduling: "ours",
        rateLimit: { source: "provider" },
        webhook: "none",
      },
    },
  },
  {
    id: "mailchimp",
    kind: "platform",
    // Mailchimp: DKIM k2 and k3 as CNAME to dkim2.mcsv.net and dkim3.mcsv.net (collected on mailchimp.com),
    // SPF servers.mcsv.net (old, still common).
    dns: {
      spf: [{ contains: "servers.mcsv.net", weight: 2 }],
      dkim: [
        { selector: "k2", cnameContains: "mcsv.net", weight: 3 },
        { selector: "k3", cnameContains: "mcsv.net", weight: 3 },
        { selector: "k1", cnameContains: "mcsv.net", weight: 3 },
      ],
      mx: [],
      txt: [],
    },
    links: {
      key: "https://us1.admin.mailchimp.com/account/api/",
      docs: "https://mailchimp.com/developer/marketing/guides/quick-start/",
      setup: "https://mailchimp.com/help/set-up-email-domain-authentication/",
    },
    fields: [
      { key: "apiKey", type: "secret", required: true },
      { key: "audienceId", type: "text", required: false, pattern: "^[A-Za-z0-9]{0,20}$" },
    ],
    capabilities: {
      readAudience: "yes",
      readUnsubscribed: true,
      pastCampaigns: "html",
      send: "campaigns",
      sendTest: true,
      stats: ["sent", "opens", "clicks", "unsubscribes", "bounces"],
      // Sending domains read by GET /verified-domains. No distinct sender address: "reply_to" serves
      // as both sender and reply-to.
      delivery: {
        audience: "provider",
        unsubscribe: "providerTag",
        unsubscribeTag: "*|UNSUB|*",
        bounces: "provider",
        senders: "read",
        replyTo: "sameAsFrom",
        mergeTags: "mailchimp",
        images: "ours",
        tracking: "stats",
        scheduling: "ours",
        rateLimit: { source: "provider" },
        webhook: "none",
      },
    },
  },
  {
    id: "hubspot",
    kind: "platform",
    // HubSpot: SPF "include:<id>.spf0N.hubspotemail.net" or "shared.hubspot.com" (HubSpot help); the
    // DKIM selectors carry the account number (hs1-<id>), so they cannot be guessed.
    dns: {
      spf: [
        { contains: "hubspotemail.net", weight: 3 },
        { contains: "shared.hubspot.com", weight: 2 },
      ],
      dkim: [],
      mx: [],
      txt: [],
    },
    // Service key: private apps can no longer be created since 26/10/2026 (HubSpot changelog).
    links: {
      key: "https://app.hubspot.com/l/developer-keys",
      docs: "https://developers.hubspot.com/docs/apps/developer-platform/build-apps/authentication/account-service-keys",
      setup: "https://knowledge.hubspot.com/marketing-email/create-marketing-emails-in-the-drag-and-drop-email-editor",
    },
    fields: [{ key: "token", type: "secret", required: true }],
    capabilities: {
      readAudience: "yes",
      readUnsubscribed: true,
      // The marketing email API documents no rendered HTML field: only the plain text.
      pastCampaigns: "text",
      // Publishing a marketing email through the API requires Marketing Hub Enterprise: honest degraded mode.
      send: "manual",
      sendTest: false,
      stats: ["sent", "delivered", "opens"],
      delivery: {
        audience: "provider",
        unsubscribe: "providerTag",
        unsubscribeTag: "{{ unsubscribe_link }}",
        bounces: "provider",
        senders: "none",
        replyTo: "separate",
        mergeTags: "hubspot",
        images: "ours",
        tracking: "stats",
        scheduling: "provider",
        rateLimit: { source: "provider" },
        webhook: "none",
      },
    },
  },
  {
    id: "ses",
    kind: "platform",
    featured: 1,
    // Amazon SES: SPF amazonses.com, MX feedback-smtp.<region>.amazonses.com on the MAIL FROM domain. The Easy DKIM
    // CNAMEs (<token>._domainkey) cannot be guessed. Resend also sends through SES: these signs are shared
    // (weight 1) and the "resend" selector decides.
    dns: {
      spf: [{ contains: "amazonses.com", weight: 1 }],
      dkim: [],
      mx: [{ contains: "amazonses.com", weight: 1 }],
      txt: [{ startsWith: "amazonses:", weight: 2 }],
    },
    links: {
      key: "https://console.aws.amazon.com/iam/home#/users",
      docs: "https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonsimpleemailservicev2.html",
      setup: "https://docs.aws.amazon.com/ses/latest/dg/configure-sns-notifications.html",
    },
    fields: [
      { key: "accessKeyId", type: "secret", required: true },
      { key: "secretAccessKey", type: "secret", required: true },
      { key: "region", type: "select", required: true, default: "eu-west-3", options: SES_REGIONS, destination: true },
      // SES configuration set that publishes events (bounces, complaints, opens, clicks) to SNS.
      { key: "configurationSet", type: "text", required: false, pattern: "^[A-Za-z0-9_-]{0,64}$" },
      { key: "contactListName", type: "text", required: false, pattern: "^[A-Za-z0-9_-]{0,64}$", advanced: true },
      { key: "maxPerSecond", type: "number", required: false, pattern: "^\\d{0,5}$", advanced: true },
    ],
    capabilities: {
      readAudience: "optional",
      readUnsubscribed: true,
      pastCampaigns: "no",
      send: "direct",
      sendTest: true,
      stats: [],
      delivery: {
        audience: "ours",
        unsubscribe: "ours",
        bounces: "webhook",
        senders: "read",
        replyTo: "separate",
        mergeTags: "ours",
        images: "ours",
        tracking: "webhook",
        trackingNeedsSetting: true,
        scheduling: "ours",
        rateLimit: { source: "account" },
        webhook: "sns",
        // docs.aws.amazon.com/ses/latest/dg/sending-email-subscription-management.html (placeholder, two at most),
        // sending-email-suppression-list.html, attachments.html (40 MB per message), read on 23/12/2026.
        withoutPublicAddress: {
          unsubscribe: { tag: "{{amazonSESUnsubscribeUrl}}", maxTags: 2 },
          bounces: "polled",
          images: { maxEmailBytes: 40 * 1024 * 1024 },
        },
      },
    },
  },
  {
    id: "resend",
    kind: "platform",
    featured: 2,
    // Resend: DKIM as TXT at resend._domainkey (collected on resend.com), "send" sending subdomain with SPF
    // amazonses.com and MX feedback-smtp.*.amazonses.com (same as SES, hence the tie-break by selector).
    dns: {
      spf: [{ contains: "amazonses.com", weight: 1 }],
      dkim: [{ selector: "resend", weight: 3 }],
      mx: [{ contains: "amazonses.com", weight: 1 }],
      txt: [],
      requires: "dkim",
    },
    links: { key: "https://resend.com/api-keys", docs: "https://resend.com/docs/dashboard/api-keys/permissions", setup: "https://resend.com/domains" },
    fields: [
      { key: "apiKey", type: "secret", required: true },
      // Resend segment of subscribers (otherwise: all contacts of the account).
      { key: "segmentId", type: "text", required: false, pattern: "^[A-Za-z0-9-]{0,64}$", advanced: true },
      { key: "maxPerSecond", type: "number", required: false, pattern: "^\\d{0,5}$", advanced: true },
    ],
    capabilities: {
      readAudience: "yes",
      readUnsubscribed: true,
      pastCampaigns: "html",
      send: "direct",
      sendTest: true,
      stats: ["sent", "delivered", "opens", "clicks", "unsubscribes", "bounces"],
      delivery: {
        audience: "ours",
        unsubscribe: "ours",
        bounces: "webhook",
        senders: "read",
        replyTo: "separate",
        mergeTags: "ours",
        images: "ours",
        tracking: "webhook",
        trackingNeedsSetting: true,
        scheduling: "ours",
        rateLimit: { source: "documented", perSecond: 10 },
        webhook: "svix",
      },
    },
  },
  // ---------- Written from the documentation, never tried on a real account (unverified) ----------
  {
    id: "postmark",
    kind: "platform",
    unverified: true,
    // Postmark (postmarkapp.com/developer, read on 22/12/2026): POST /email with the server token
    // (X-Postmark-Server-Token), "broadcast" message stream for a newsletter, batch of 500 at most
    // (POST /email/batch, not used: the engine sends one message at a time). No idempotency key.
    // Webhooks Delivery, Bounce, SpamComplaint, Open, Click, SubscriptionChange, WITHOUT signature: protected by
    // username and password in the URL (webhooks-overview). Senders: GET /senders, which requires the
    // ACCOUNT token (optional here). Throughput: not published (429 if exceeded).
    links: {
      key: "https://account.postmarkapp.com/servers",
      docs: "https://postmarkapp.com/developer/api/email-api",
      setup: "https://account.postmarkapp.com/signature_domains",
    },
    fields: [
      { key: "serverToken", type: "secret", required: true },
      { key: "messageStream", type: "text", required: false, default: "broadcast", pattern: "^([A-Za-z][A-Za-z0-9_-]{0,29})?$" },
      { key: "accountToken", type: "secret", required: false, advanced: true },
      { key: "maxPerSecond", type: "number", required: false, pattern: "^\\d{0,5}$", advanced: true },
    ],
    capabilities: {
      readAudience: "no",
      readUnsubscribed: false,
      pastCampaigns: "no",
      send: "direct",
      sendTest: true,
      stats: [],
      delivery: {
        audience: "ours",
        unsubscribe: "ours",
        bounces: "webhook",
        senders: "read",
        replyTo: "separate",
        mergeTags: "ours",
        images: "ours",
        tracking: "webhook",
        trackingNeedsSetting: true,
        scheduling: "ours",
        rateLimit: { source: "provider" },
        webhook: "basic",
      },
    },
  },
  {
    id: "klaviyo",
    kind: "platform",
    unverified: true,
    // Klaviyo, revision 2026-07-15 (official OpenAPI specification, read on 22/12/2026): a list created for the
    // cohort (POST /api/lists, import POST /api/profile-bulk-import-jobs), campaign targeting only this list, estimated
    // number of recipients (campaign-recipient-estimation-jobs) checked again before POST /api/campaign-send-jobs. Test:
    // POST /api/template-preview-send-jobs (the template, not the subject). Unsubscribe: {% unsubscribe_link %} gives
    // the address only (help.klaviyo.com/hc/en-us/articles/115006054267); {% unsubscribe_url %} does not exist.
    // Klaviyo itself drops unsubscribed and suppressed profiles at send time.
    links: { key: "https://www.klaviyo.com/settings/account/api-keys", docs: "https://developers.klaviyo.com/en/docs/authenticate_" },
    fields: [
      { key: "apiKey", type: "secret", required: true },
      // The newsletter's subscriber list (otherwise: all profiles of the account).
      { key: "listId", type: "text", required: false, pattern: "^[A-Za-z0-9]{0,12}$" },
    ],
    capabilities: {
      readAudience: "yes",
      readUnsubscribed: true,
      pastCampaigns: "html",
      send: "campaigns",
      sendTest: true,
      stats: ["sent", "delivered", "opens", "clicks", "unsubscribes", "bounces"],
      delivery: {
        audience: "provider",
        unsubscribe: "providerTag",
        unsubscribeTag: "{% unsubscribe_link %}",
        bounces: "provider",
        senders: "none",
        replyTo: "separate",
        mergeTags: "klaviyo",
        images: "ours",
        tracking: "stats",
        scheduling: "ours",
        rateLimit: { source: "provider" },
        webhook: "none",
      },
    },
  },
  // Expected capabilities based on each provider's public documentation; to check again when plugging in the connector
  // (moving to "available" = removing availability and writing the connector).
  {
    id: "sendgrid",
    kind: "platform",
    unverified: true,
    // SendGrid (twilio.com/docs/sendgrid, read on 22/12/2026): POST /v3/mail/send (202 Accepted, header
    // X-Message-ID), 1,000 personalizations at most per call (only one used here). No idempotency key.
    // Region: api.sendgrid.com, or api.eu.sendgrid.com for a European subuser. Permissions read by GET /v3/scopes
    // (mail.send). Senders: GET /v3/verified_senders and GET /v3/whitelabel/domains. Signed event webhook
    // (ECDSA, X-Twilio-Email-Event-Webhook-Signature and -Timestamp): the public key is pasted on our side.
    // Throughput of /mail/send: not published (429 if exceeded).
    links: {
      key: "https://app.sendgrid.com/settings/api_keys",
      docs: "https://www.twilio.com/docs/sendgrid/api-reference/mail-send/mail-send",
      setup: "https://app.sendgrid.com/settings/mail_settings/webhook_settings",
    },
    fields: [
      { key: "apiKey", type: "secret", required: true },
      { key: "region", type: "select", required: false, default: "global", options: ["global", "eu"], destination: true, advanced: true },
      { key: "maxPerSecond", type: "number", required: false, pattern: "^\\d{0,5}$", advanced: true },
    ],
    capabilities: {
      readAudience: "no",
      readUnsubscribed: false,
      pastCampaigns: "no",
      send: "direct",
      sendTest: true,
      stats: [],
      delivery: {
        audience: "ours",
        unsubscribe: "ours",
        bounces: "webhook",
        senders: "read",
        replyTo: "separate",
        mergeTags: "ours",
        images: "ours",
        tracking: "webhook",
        trackingNeedsSetting: true,
        scheduling: "ours",
        rateLimit: { source: "provider" },
        webhook: "ecdsa",
      },
    },
  },
  {
    id: "mailgun",
    kind: "platform",
    unverified: true,
    // Mailgun (documentation.mailgun.com, read on 22/12/2026): POST /v3/{domain}/messages as multipart/form-data,
    // basic authentication (api, key). Regions: api.mailgun.net (United States) or api.eu.mailgun.net (Europe),
    // the domain only exists in its region. 1,000 recipients at most per batch (only one here). No idempotency
    // key. Domains: GET /v4/domains (state active, unverified, disabled). Throughput: 80,000 calls per 10 s
    // on /messages; 429, and 420 for the recipient limit. Webhooks signed with HMAC-SHA256 (timestamp + token)
    // using the account's webhook signing key ("HTTP webhook signing key").
    links: {
      key: "https://app.mailgun.com/settings/api_security",
      docs: "https://documentation.mailgun.com/docs/mailgun/api-reference/send/mailgun/messages/post-v3--domain-name--messages",
      setup: "https://app.mailgun.com/mg/sending/domains",
    },
    fields: [
      { key: "apiKey", type: "secret", required: true },
      { key: "domain", type: "text", required: true, pattern: "^[A-Za-z0-9.-]{3,253}$" },
      { key: "region", type: "select", required: false, default: "us", options: ["us", "eu"], destination: true },
      { key: "maxPerSecond", type: "number", required: false, pattern: "^\\d{0,5}$", advanced: true },
    ],
    capabilities: {
      readAudience: "no",
      readUnsubscribed: false,
      pastCampaigns: "no",
      send: "direct",
      sendTest: true,
      stats: [],
      delivery: {
        audience: "ours",
        unsubscribe: "ours",
        bounces: "webhook",
        senders: "read",
        replyTo: "separate",
        mergeTags: "ours",
        images: "ours",
        tracking: "webhook",
        trackingNeedsSetting: true,
        scheduling: "ours",
        rateLimit: { source: "provider" },
        webhook: "hmac",
      },
    },
  },
  {
    id: "mailjet",
    kind: "platform",
    unverified: true,
    // Mailjet (dev.mailjet.com, read on 22/12/2026): POST /v3.1/send, basic authentication (API key, secret
    // key), 50 messages at most per call (only one here). No idempotency key, but CustomCampaign with
    // DeduplicateCampaign: a contact receives a message from the same campaign only once (safeguard on top of the
    // engine). Senders: GET /v3/REST/sender (Status Active), domains: GET /v3/REST/dns. Throughput: not published.
    // Webhooks (open, click, bounce, spam, blocked, unsub, sent) WITHOUT signature: username and password
    // in the URL, as Mailjet recommends; single or grouped events (Version 2).
    links: {
      key: "https://app.mailjet.com/account/apikeys",
      docs: "https://dev.mailjet.com/email/guides/send-api-v31/",
      setup: "https://app.mailjet.com/account/triggers",
    },
    fields: [
      { key: "apiKey", type: "secret", required: true },
      { key: "secretKey", type: "secret", required: true },
      { key: "maxPerSecond", type: "number", required: false, pattern: "^\\d{0,5}$", advanced: true },
    ],
    capabilities: {
      readAudience: "no",
      readUnsubscribed: false,
      pastCampaigns: "no",
      send: "direct",
      sendTest: true,
      stats: [],
      delivery: {
        audience: "ours",
        unsubscribe: "ours",
        bounces: "webhook",
        senders: "read",
        replyTo: "separate",
        mergeTags: "ours",
        images: "ours",
        tracking: "webhook",
        trackingNeedsSetting: true,
        scheduling: "ours",
        rateLimit: { source: "provider" },
        webhook: "basic",
      },
    },
  },
  {
    id: "customerio",
    kind: "platform",
    unverified: true,
    // Customer.io (docs.customer.io/integrations/api, read on 22/12/2026): one-off send created and sent through the App API
    // (POST /v1/newsletters, POST /v1/newsletters/{id}/send), targeting a manual segment created for the cohort
    // (POST /v1/segments) and filled through the Track API (add_customers, by email). The transactional API is ruled out:
    // forbidden for marketing, and it writes to unsubscribed people by default. No documented test send for a
    // one-off send. Unsubscribe: {% unsubscribe_url %} (docs.customer.io/messaging/channels/subscriptions/overview).
    links: { docs: "https://docs.customer.io/accounts/settings/managing-credentials/" },
    fields: [
      // App API key (reading, segments, one-off sends).
      { key: "appApiKey", type: "secret", required: true },
      // Site identifier and Track API key (adding to the manual segment).
      { key: "siteId", type: "secret", required: true },
      { key: "trackApiKey", type: "secret", required: true },
      { key: "region", type: "select", required: true, default: "us", options: ["us", "eu"], destination: true },
      // Segment of the newsletter's subscribers (otherwise: all people who have an email).
      { key: "segmentId", type: "text", required: false, pattern: "^\\d{0,12}$" },
    ],
    capabilities: {
      readAudience: "yes",
      readUnsubscribed: true,
      pastCampaigns: "html",
      send: "campaigns",
      sendTest: false,
      stats: ["sent", "delivered", "opens", "clicks", "unsubscribes", "bounces"],
      delivery: {
        audience: "provider",
        unsubscribe: "providerTag",
        unsubscribeTag: "{% unsubscribe_url %}",
        bounces: "provider",
        senders: "none",
        replyTo: "sameAsFrom",
        mergeTags: "ours",
        images: "ours",
        tracking: "stats",
        scheduling: "ours",
        rateLimit: { source: "provider" },
        webhook: "none",
      },
    },
  },
  {
    id: "loops",
    kind: "platform",
    // Loops stays "bientôt" (soon): no connector is possible today (loops.so/docs, openapi.json 1.29.0, read on
    // 22/12/2026). The API creates a campaign draft but does not send it ("The API doesn't have an endpoint to send
    // or publish a campaign", guides/first-campaign-api); no route lists contacts (audience cannot be read);
    // the content is LMX, without raw HTML; transactional sending is forbidden for a newsletter and ignores
    // unsubscribes. Only realistic mode later: "manual" (targeted draft, the client clicks Send).
    availability: "soon",
    links: { docs: "https://loops.so/docs/api-reference" },
    fields: [{ key: "apiKey", type: "secret", required: true }],
    capabilities: {
      readAudience: "no",
      readUnsubscribed: false,
      pastCampaigns: "no",
      send: "manual",
      sendTest: false,
      stats: [],
      delivery: {
        audience: "provider",
        unsubscribe: "providerTag",
        bounces: "provider",
        senders: "none",
        replyTo: "separate",
        mergeTags: "ours",
        images: "ours",
        tracking: "stats",
        scheduling: "ours",
        rateLimit: { source: "provider" },
        webhook: "none",
      },
    },
  },
  {
    id: "activecampaign",
    kind: "platform",
    unverified: true,
    // ActiveCampaign API v3 (developers.activecampaign.com, read on 22/12/2026): a list created for the cohort
    // (POST /lists, import POST /import/bulk_import which never subscribes an unsubscribed contact), campaign (POST /campaign,
    // PUT /campaigns/{id}/edit listIds, message POST /messages and /campaignMessages), active subscribers of the list
    // checked again (contacts?listid=&status=1) before PUT /campaigns/{id}/enable. Test: POST /campaigns/test-send.
    // %UNSUBSCRIBELINK% tag (ActiveCampaign help, read in excerpts: the page refuses automated reads).
    links: { docs: "https://developers.activecampaign.com/reference/authentication" },
    fields: [
      // The account's API address (Settings, Developer): https://<account>.api-us1.com.
      { key: "apiUrl", type: "text", required: true, pattern: "^https://[A-Za-z0-9-]{1,63}\\.api-us1\\.com/?$", destination: true },
      { key: "apiKey", type: "secret", required: true },
      // The newsletter's subscriber list: required (subscription status is read per list).
      { key: "listId", type: "text", required: true, pattern: "^\\d{1,12}$" },
      // Footer postal address (ActiveCampaign identifier), if the account has several.
      { key: "addressId", type: "text", required: false, pattern: "^\\d{0,12}$", advanced: true },
    ],
    capabilities: {
      readAudience: "yes",
      readUnsubscribed: true,
      pastCampaigns: "html",
      send: "campaigns",
      sendTest: true,
      stats: ["sent", "opens", "clicks", "unsubscribes", "bounces"],
      delivery: {
        audience: "provider",
        unsubscribe: "providerTag",
        unsubscribeTag: "%UNSUBSCRIBELINK%",
        bounces: "provider",
        senders: "none",
        replyTo: "separate",
        mergeTags: "ours",
        images: "ours",
        tracking: "stats",
        scheduling: "ours",
        rateLimit: { source: "provider" },
        webhook: "none",
      },
    },
  },
  {
    id: "example",
    kind: "platform",
    example: true,
    fields: [],
    capabilities: {
      readAudience: "yes",
      readUnsubscribed: true,
      pastCampaigns: "html",
      send: "campaigns",
      sendTest: true,
      stats: ["sent", "delivered", "opens", "clicks", "unsubscribes", "bounces"],
      delivery: {
        audience: "provider",
        unsubscribe: "providerTag",
        unsubscribeTag: "https://example.com/desinscription",
        bounces: "provider",
        senders: "none",
        replyTo: "separate",
        mergeTags: "ours",
        images: "ours",
        tracking: "stats",
        scheduling: "ours",
        rateLimit: { source: "provider" },
        webhook: "none",
      },
    },
  },
];

export const SOURCES: SourceSpec[] = [
  {
    id: "stripe",
    kind: "source",
    links: { key: "https://dashboard.stripe.com/apikeys/create", docs: "https://docs.stripe.com/keys/restricted-api-keys" },
    fields: [
      { key: "apiKey", type: "secret", required: true },
      { key: "planMapping", type: "textarea", required: false },
    ],
  },
  {
    id: "posthog",
    kind: "source",
    links: { key: "https://eu.posthog.com/settings/user-api-keys", docs: "https://posthog.com/docs/api/queries" },
    fields: [
      { key: "apiKey", type: "secret", required: true },
      { key: "projectId", type: "text", required: true, pattern: "^\\d{1,12}$" },
      {
        key: "host",
        type: "select",
        required: false,
        default: "https://eu.posthog.com",
        options: ["https://eu.posthog.com", "https://us.posthog.com"],
        destination: true,
      },
    ],
  },
  {
    id: "hubspot_crm",
    kind: "source",
    logo: "hubspot",
    links: {
      key: "https://app.hubspot.com/l/developer-keys",
      docs: "https://developers.hubspot.com/docs/apps/developer-platform/build-apps/authentication/account-service-keys",
    },
    fields: [
      { key: "token", type: "secret", required: true },
      { key: "extraProperties", type: "text", required: false, advanced: true },
    ],
  },
  {
    id: "pipedrive",
    kind: "source",
    links: { key: "https://app.pipedrive.com/settings/api", docs: "https://pipedrive.readme.io/docs/how-to-find-the-api-token" },
    fields: [{ key: "apiToken", type: "secret", required: true }],
  },
  {
    id: "mongodb",
    kind: "source",
    discover: true,
    links: { docs: "https://www.mongodb.com/docs/manual/reference/built-in-roles/" },
    fields: [
      { key: "uri", type: "secret", required: true },
      { key: "database", type: "text", required: true, pattern: '^[^/\\\\. "$]{1,64}$' },
      { key: "collection", type: "text", required: true, pattern: "^[^$\\u0000]{1,120}$" },
      { key: "mapping", type: "textarea", required: true },
    ],
  },
  {
    id: "csv",
    kind: "source",
    fields: [{ key: "content", type: "file", required: true }],
  },
  // ---------- E-commerce sources (unverified: written from the documentation, never tried on a real store) ----------
  // Shopify: app created by the merchant in the Dev Dashboard (client ID and secret), or shpat_
  // token of an app created in the admin before 2026 (shopify.dev, read on 22/12/2026).
  {
    id: "shopify",
    kind: "source",
    unverified: true,
    commerce: true,
    links: {
      key: "https://dev.shopify.com/dashboard",
      docs: "https://shopify.dev/docs/apps/build/dev-dashboard/get-api-access-tokens",
      setup: "https://shopify.dev/docs/apps/launch/protected-customer-data",
    },
    fields: [
      { key: "shop", type: "text", required: true, pattern: "^(https://)?[A-Za-z0-9][A-Za-z0-9-]{0,99}\\.myshopify\\.com/?$", destination: true },
      { key: "clientId", type: "text", required: false, pattern: "^[A-Za-z0-9_-]{0,100}$" },
      { key: "clientSecret", type: "secret", required: true },
    ],
  },
  // WooCommerce: REST API key and secret, read-only (woocommerce.github.io/woocommerce-rest-api-docs).
  {
    id: "woocommerce",
    kind: "source",
    unverified: true,
    commerce: true,
    links: { docs: "https://woocommerce.com/document/woocommerce-rest-api/" },
    fields: [
      { key: "url", type: "text", required: true, pattern: "^https?://[^\\s]{3,300}$", destination: true },
      { key: "consumerKey", type: "secret", required: true },
      { key: "consumerSecret", type: "secret", required: true },
      { key: "consentMetaKey", type: "text", required: false, pattern: "^[A-Za-z0-9_.:-]{0,100}$", advanced: true },
    ],
  },
  // PrestaShop: web service key, "Voir" (View) permission only (devdocs.prestashop-project.org/9/webservice).
  {
    id: "prestashop",
    kind: "source",
    unverified: true,
    commerce: true,
    links: { docs: "https://devdocs.prestashop-project.org/9/webservice/tutorials/creating-access/" },
    fields: [
      { key: "url", type: "text", required: true, pattern: "^https?://[^\\s]{3,300}$", destination: true },
      { key: "apiKey", type: "secret", required: true },
    ],
  },
  // ---------- E-commerce sources: end ----------
  {
    id: "example_source",
    kind: "source",
    example: true,
    fields: [],
  },
];

// Integrations that can be connected. Closed beta (closedBeta): only if the organization is allowed
// (ctx.betaOpen, read by betaOpenFor on the server). Second argument as an object: safe when the function is used as a
// filter (index).
export function isConnectable(spec: Released, ctx?: { betaOpen?: boolean }): boolean {
  if (spec.availability === "soon") return false;
  if (spec.availability === "beta" && spec.closedBeta) return ctx?.betaOpen === true;
  return true;
}

// The integration has a server-side connector (available, in open or closed beta).
export function hasConnector(spec: Released): boolean {
  return spec.availability !== "soon";
}

export function platformSpec(id: string): PlatformSpec | undefined {
  return PLATFORMS.find((p) => p.id === id);
}

export function sourceSpec(id: string): SourceSpec | undefined {
  return SOURCES.find((s) => s.id === id);
}

// Source of an online store (consent rule: a purchase never counts as a signup).
export function isCommerceSource(id: string): boolean {
  return !!sourceSpec(id)?.commerce;
}

export function integrationSpec(id: string): PlatformSpec | SourceSpec | undefined {
  return platformSpec(id) ?? sourceSpec(id);
}

// Display order of integrations (home page and Settings grids): featured, other available ones,
// then "in beta" and those never tried on a real account. Stable sort: at equal rank, registry order.
// Provider of the example data (tool or source).
export function isExampleProvider(id: string): boolean {
  return !!integrationSpec(id)?.example;
}

// ctx: same meaning as for isConnectable (a closed beta open to the organization is ranked with the betas).
export function displayOrder<S extends PlatformSpec | SourceSpec>(specs: S[], ctx?: { betaOpen?: boolean }): S[] {
  const rank = (s: S) => ("featured" in s ? (s.featured ?? 0) : 0);
  // Beta, or never tried on a real account (unverified, without a label): after the other available ones.
  const group = (s: S) => (!isConnectable(s, ctx) ? 3 : s.availability === "beta" || s.unverified ? 2 : rank(s) ? 0 : 1);
  return [...specs].sort((a, b) => group(a) - group(b) || rank(a) - rank(b));
}
