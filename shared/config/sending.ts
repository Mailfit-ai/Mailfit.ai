// The integration registry (no dependencies) provides the unsubscribe tags.
import { PLATFORMS } from "../integrations.js";
import { PRODUCT_BADGE } from "./plans.js";
import { PRODUCT } from "./product.js";

// Sending: campaigns, pre-send checks, DNS, personalization, unsubscribe, provider notifications and providers.

// State of a campaign at the provider (campaign mode), read before giving an uncertain send order again.
export type CampaignState = "draft" | "scheduled" | "sending" | "sent" | "unknown";

export const SEND = {
  // Resend: 10 requests per second per team (resend.com/docs/api-reference/rate-limit, read on 2026-12-21);
  // we keep a margin. SES: the account's MaxSendRate (GetAccount), 1 by default (sandbox).
  defaultRatePerSecond: {
    ses: 1,
    resend: 8,
    // Never tried on a real account (unverified) (2026-12-22): Postmark, SendGrid and Mailjet publish no send rate; Mailgun
    // states 80,000 calls per 10 s on /messages. Cautious values, adjustable by the client (maxPerSecond).
    postmark: 10,
    sendgrid: 10,
    mailgun: 20,
    mailjet: 5,
  },
  // Test sends per organization per rolling hour (each one is logged: who, when, to whom).
  testsPerHourPerOrg: 30,
  // New attempts after a transient error: exponential wait starting at retryBaseMs, capped at
  // retryMaxMs; a Retry-After from the provider wins (up to retryAfterMaxMs).
  maxRetries: 4,
  retryBaseMs: 800,
  retryMaxMs: 30_000,
  retryAfterMaxMs: 120_000,
  pollMs: 1000,
  // Timeout of every outgoing call to a provider.
  requestTimeoutMs: 30_000,
  // Rows read per batch in the direct send queue (the pause is read again before EACH recipient).
  batchSize: 50,
  // Scheduling: how often the server looks for scheduled sends that are due.
  schedulerPollMs: 30_000,
  // Minimum delay between now and a scheduled date.
  scheduleMinLeadMinutes: 2,
  // At the set time, the list has grown since confirmation: beyond this share AND this number of extra contacts,
  // the send pauses instead of going out (a decrease never blocks).
  scheduleGrowthMaxShare: 0.1,
  scheduleGrowthMinContacts: 50,
  // Sender identities read at the provider: kept for a few minutes.
  identitiesCacheMs: 5 * 60_000,
  // Campaign mode: a send order left without a clear answer (5xx, timeout, network cut) makes the campaign
  // "uncertain". On resume, its state is read again at the provider; a "draft" is only believed after this
  // delay since the order (time for the provider to have processed the order if it received it).
  campaignRecheckAfterSeconds: 120,
} as const;

// Default time zone of a workspace (central setting; changeable per workspace in Settings > Sending).
export const DEFAULT_TIMEZONE = "Europe/Paris";

// Pre-send checks ("Envoi maîtrisé" batch, controlled sending).
export const CHECKS = {
  // Gmail clips a message whose HTML is over about 102 KB ("View entire message" link):
  // the unsubscribe link in the footer disappears. Above it: blocking; from warnBytes: warning.
  gmailClipBytes: 102_000,
  gmailWarnBytes: 90_000,
  // Checked links (HEAD then GET): timeout and maximum number per newsletter.
  linkTimeoutMs: 6000,
  maxLinksChecked: 40,
  // Redirects followed for a link (each one checked again: never to an internal address).
  linkMaxRedirects: 5,
  // A link's result kept in memory (avoids checking again each time the summary opens).
  linkCacheMs: 10 * 60_000,
} as const;

// DNS check of the sending domain.
export const DNS_CHECK = {
  // Timeout per DNS query and total timeout of one detection: the home page never waits longer.
  timeoutMs: 1500,
  totalMs: 3500,
  // Common sending subdomains (bounce return, MAIL FROM) read in addition to the domain.
  sendSubdomains: ["send", "mail", "news", "newsletter", "email", "em", "bounce"],
  // Cap on DNS queries per detection.
  maxQueries: 40,
  cacheMs: 10 * 60_000,
  // Detections per user per minute (home page route).
  ratePerMinute: 10,
} as const;

// Personalization: neutral tag "{{prenom}}" or "{{champ|repli}}" (field|fallback), translated per provider at render time.
export const MERGE = {
  // Attribute names that mean the first name, in order of preference.
  firstNameAttrs: ["prenom", "first_name", "firstname", "fname", "given_name"],
  // Neutral aliases accepted in the text.
  firstNameTags: ["prenom", "first_name", "firstname"],
  // Contact field replaced at the provider: maximum length of an inserted value.
  maxValueChars: 200,
} as const;

// Hosted unsubscribe and provider notifications.
export const UNSUBSCRIBE = {
  // Public path (served by the API, relayed by the interface under /api).
  path: "/api/u",
  // Token length (random bytes before base64url encoding).
  tokenBytes: 18,
  // Link parameter that carries the email's category (unsubscribe by category, one-click included).
  categoryParam: "c",
  // Rate per IP address on the public page (read and POST): a link cannot be hammered.
  ratePerMinute: 30,
} as const;

// Unsubscribe categories (direct send): created by the client, none forced. As long as a workspace has
// none, unsubscribe stays total. The examples offered on the empty screen are never created automatically:
// their texts are in the interface (t.categories.examples), in this order.
export const CATEGORIES = {
  maxPerWorkspace: 12,
  nameChars: 60,
  descriptionChars: 200,
  examples: ["promotions", "product", "practical"],
  idPrefix: "cat",
} as const;

// Unsubscribe page: "Personnalisé avec Mailfit" notice at the very bottom, controlled by the same setting as the
// email notice (PRODUCT_BADGE: forced on the free plan, removable on paid plans). Same text as the
// email notice: one source, PRODUCT_BADGE.labels (languages sorted when server/i18n.ts loads).
export const SENT_WITH = {
  labels: PRODUCT_BADGE.labels,
  utm: { utm_source: "unsubscribe", utm_medium: "page-desinscription", utm_campaign: "viralite" },
} as const;

export const WEBHOOKS = {
  path: "/api/webhooks",
  // Allowed gap between a notification's signed timestamp and the server's time.
  toleranceSeconds: 300,
  // Hosts allowed for the signing certificate of Amazon SNS messages.
  snsCertHost: /^sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/,
  maxBodyBytes: 512 * 1024,
  // SNS certificate download and subscription confirmation.
  certTimeoutMs: 5000,
  // Never tried on a real account (unverified). Postmark and Mailjet do not sign their webhooks: user name and password (created by us)
  // in the address. SendGrid (ECDSA) and Mailgun (HMAC) sign a timestamp; their retries last
  // up to 24 h, hence a wide window: a replayed event is counted only once anyway.
  basicUser: PRODUCT.slug,
  basicPasswordBytes: 24,
  signedReplayWindowSeconds: 86_400,
} as const;

// Contact book (direct send): statuses and records.
export const CONTACT_STATUSES = ["subscribed", "unsubscribed", "bounced", "complained", "excluded"] as const;

export type ContactStatus = (typeof CONTACT_STATUSES)[number];

// Addresses and batch sizes of third-party APIs (read in their official documentation, December 2026).
export const PROVIDERS = {
  brevo: {
    apiBase: "https://api.brevo.com/v3",
    contactsPage: 1000,
    listContactsPage: 500,
    foldersPage: 50,
    maxPagedScan: 5000,
    readPaceMs: 110,
    listAddBatch: 150,
    folderName: PRODUCT.name,
    pastCampaigns: 3,
    // Page of a campaign in the Brevo application (followed by the campaign id).
    campaignEditUrl: "https://app.brevo.com/marketing-campaign/edit/",
    // Campaign state (GET /emailCampaigns/{id}, status field), from the public documentation, without a real
    // test. Only "draft" allows giving the send order again; a state missing from this table stays uncertain
    // ("suspended" included: a suspended send may have partly gone out).
    campaignStates: { draft: "draft", sent: "sent", archive: "sent", queued: "sending", in_process: "sending", inReview: "scheduled" } as Record<
      string,
      CampaignState
    >,
  },
  mailchimp: {
    apiPath: "/3.0",
    defaultHost: "https://api.mailchimp.com",
    membersPage: 1000,
    segmentBatch: 500,
    pastCampaigns: 3,
    // Campaign state (GET /campaigns/{id}, status field), from the public documentation, without a real test.
    // "save" is the draft. "canceled", "canceling", "paused", "archived": uncertain.
    campaignStates: { save: "draft", schedule: "scheduled", sending: "sending", sent: "sent" } as Record<string, CampaignState>,
  },
  hubspot: {
    apiBase: "https://api.hubapi.com",
    contactsPage: 100,
    batchRead: 100,
    listAddBatch: 100,
    pastCampaigns: 3,
    // Page of a campaign in the HubSpot application (followed by the campaign id).
    campaignEditUrl: "https://app.hubspot.com/email/edit/",
  },
  resend: {
    apiBase: "https://api.resend.com",
    userAgent: `${PRODUCT.slug}/0.2`,
    pageSize: 100,
    metricsIds: 100,
    pastCampaigns: 3,
    readsPerSecond: 8,
    trackingDomainsChecked: 5,
  },
  // maxContacts: contacts read from the SES contact list, at most (cap of 200,000 per source).
  ses: { suppressionPage: 1000, contactsPage: 1000, identitiesPage: 1000, maxContacts: 200_000 },
  // Never tried on a real account (unverified): direct send connectors written from the documentation (read on 2026-12-22).
  postmark: { apiBase: "https://api.postmarkapp.com", sendersPage: 500 },
  sendgrid: { apiBases: { global: "https://api.sendgrid.com", eu: "https://api.eu.sendgrid.com" } as Record<string, string>, sendScope: "mail.send" },
  mailgun: { apiBases: { us: "https://api.mailgun.net", eu: "https://api.eu.mailgun.net" } as Record<string, string>, domainsPage: 1000 },
  mailjet: { apiBase: "https://api.mailjet.com", campaignPrefix: `${PRODUCT.slug}-` },
  stripe: { apiBase: "https://api.stripe.com/v1", pageSize: 100 },
  posthog: {
    defaultHost: "https://eu.posthog.com",
    pageSize: 10_000,
    lastSeenWindowDays: 365,
    recentSessionsDays: 30,
  },
  pipedrive: { pageSize: 500, defaultHost: "https://api.pipedrive.com" },
  mongodb: { batchSize: 1000, maxDocs: 500_000 },
  // ---------- Never tried on a real account (unverified): campaign connectors written from the documentation, without a test on a real account ----------
  // Klaviyo (developers.klaviyo.com, OpenAPI specification of revision 2026-07-15, read on 2026-12-22). Pinned
  // revision: 2026-10-15 changes the shape of campaigns ("omnichannel" model). A state missing from the table stays
  // uncertain ("Cancelled...", "Queued without Recipients", "Unknown").
  klaviyo: {
    apiBase: "https://a.klaviyo.com",
    revision: "2026-07-15",
    mediaType: "application/vnd.api+json",
    profilesPage: 100,
    // Bulk import: 10,000 profiles at most per request.
    importBatch: 10_000,
    pastCampaigns: 3,
    // Reads: 10 per second at most on most of the routes used.
    readPaceMs: 110,
    campaignStates: {
      Draft: "draft",
      Scheduled: "scheduled",
      "Preparing to schedule": "scheduled",
      "Preparing to send": "sending",
      "Adding Recipients": "sending",
      Sending: "sending",
      "Sending Segments": "sending",
      Sent: "sent",
      "Variations Sent": "sent",
    } as Record<string, CampaignState>,
  },
  // ActiveCampaign API v3 (developers.activecampaign.com, read on 2026-12-22). Numeric status: 0 draft,
  // 1 scheduled, 2 sending, 5 completed, 7 under review at ActiveCampaign (goes out afterwards). 3 (paused), 4 (stopped),
  // 6 (disabled): uncertain.
  activecampaign: {
    apiPath: "/api/3",
    contactsPage: 100,
    // Bulk import: 250 contacts at most per request, 100 requests per minute.
    importBatch: 250,
    importPaceMs: 650,
    // 5 requests per second per account.
    readPaceMs: 220,
    pastCampaigns: 3,
    campaignStates: { "0": "draft", "1": "scheduled", "2": "sending", "5": "sent", "7": "scheduled" } as Record<string, CampaignState>,
  },
  // Customer.io (docs.customer.io/integrations/api, read on 2026-12-22): one-off sends ("newsletters") of the App API,
  // manual segment filled by the Track API. State: only "drafted" is documented; a send date (sent_at) means
  // "sent"; everything else is uncertain.
  customerio: {
    app: { us: "https://api.customer.io", eu: "https://api-eu.customer.io" } as Record<string, string>,
    track: { us: "https://track.customer.io", eu: "https://track-eu.customer.io" } as Record<string, string>,
    regions: ["us", "eu"],
    peoplePage: 1000,
    attributesBatch: 100,
    segmentAddBatch: 1000,
    // App API: 10 requests per second.
    readPaceMs: 110,
    pastCampaigns: 3,
    campaignStates: { drafted: "draft" } as Record<string, CampaignState>,
  },
} as const;

// Campaign mode, never tried on a real account (unverified): check of the target at the provider just before the send order. The number of
// recipients read back there must not exceed the number we expect (the cohort size) plus this
// margin: otherwise, no send. Zero margin by default: the target is a list or segment created for this one
// cohort only, it cannot be larger.
export const TARGET_CHECK = {
  extraAllowed: 0,
  extraShare: 0,
  // Asynchronous jobs at the provider (import, estimate): read again at most this many times, with this wait.
  jobPolls: 10,
  jobPollMs: 3000,
} as const;

// Unsubscribe link managed by the provider, in campaign mode (tag replaced at send time).
// Documentation: Brevo {{ unsubscribe }}, Mailchimp *|UNSUB|*, HubSpot {{ unsubscribe_link }}.
// In direct send (SES, Resend), the tag is ours: replaced recipient by recipient with the
// signed link to our hosted unsubscribe page.
export const OUR_UNSUBSCRIBE_TAG = "{{lien_desinscription}}";

// Tags read from the registry (delivery.unsubscribeTag); a provider added to the registry is
// taken into account without touching this file.
export const UNSUBSCRIBE_TAGS: Record<string, string> = Object.fromEntries(
  PLATFORMS.map((p) => [p.id, p.capabilities.delivery.unsubscribe === "ours" ? OUR_UNSUBSCRIBE_TAG : (p.capabilities.delivery.unsubscribeTag ?? "")]).filter(
    ([, tag]) => tag,
  ),
);

// Local edition without a public address (server/sending/local-address.ts): what the sending provider takes over
// (shared/integrations.ts, delivery.withoutPublicAddress), and how often Mailfit reads it back.
export const LOCAL_SENDING = {
  // Unsubscribes, bounces and complaints read back at the provider: every pollMinutes, and before each launch,
  // resume and wave.
  pollMinutes: 10,
  // Provider settings read before a transactional email or a workflow step (Easy DKIM, suppression list): kept this long.
  readinessCacheMinutes: 10,
  // Images embedded in the email: total weight of one email's images, before encoding. Beyond: blocked.
  inlineImagesMaxBytes: 2 * 1024 * 1024,
  // Base64 makes an attachment about 4/3 larger: what is left of the provider's cap for the raw images.
  base64Growth: 4 / 3,
  // Content id of an embedded image: this prefix and the image identifier (referenced as cid: in the HTML).
  contentIdPrefix: "mf-",
} as const;
