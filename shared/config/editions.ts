// The two editions (self, cloud) and what each one allows.

// Two editions of the same code: "self" (the default) runs on the user's own computer with one account, the user's
// own AI key and no billing; "cloud" is the hosted service (several organizations, plans, Stripe). Every difference
// between them is one row of EDITION_CAPABILITIES, read through editionAllows() only (server/env.ts on the server,
// web/src/lib/edition.ts in the interface). The variable MAILFIT_EDITION picks the edition (server/env.ts).
export const EDITIONS = ["self", "cloud"] as const;

export type Edition = (typeof EDITIONS)[number];

export const DEFAULT_EDITION: Edition = "self";

export const EDITION_ENV = "MAILFIT_EDITION";

export const EDITION_CAPABILITIES = {
  // Plans, prices, Stripe checkout and portal, billing screens, routes and webhooks.
  billing: { self: false, cloud: true },
  // Caps of the plans: personalizations (newsletters, emails, per person), AI calls and enrichment records. Off: unlimited.
  personalizationLimits: { self: false, cloud: true },
  // An account may own or join more than one organization.
  multipleOrganizations: { self: false, cloud: true },
  // Agency organizations and their client workspaces.
  agencyMode: { self: false, cloud: true },
  // Anyone can create an account. Off: the first sign-up creates the owner, then sign-up closes.
  openSignup: { self: false, cloud: true },
  // Inviting teammates. Self edition: by a link to copy (no email service needed); the invited person signs up with
  // it even though sign-up is closed.
  teamInvitations: { self: true, cloud: true },
  // Address confirmation by email, disposable address refusal, free plan sharing by domain or sending account.
  signupChecks: { self: false, cloud: true },
  // Product analytics (PostHog), integration request reports and AI call reports.
  analytics: { self: false, cloud: true },
  // Back office of the product team (integration requests, enrichment alerts, daily digest).
  staffBackOffice: { self: false, cloud: true },
  // The "Personalized with Mailfit" notice can be turned off by a workspace setting (paid plans).
  removableBadge: { self: false, cloud: true },
  // Every feature of FEATURES and the closed-beta integrations are open to everyone, without PostHog.
  betaOpen: { self: true, cloud: false },
  // The hosted service's terms and legal pages (acceptance at sign-up, links in the interface).
  hostedLegalPages: { self: false, cloud: true },
  // The product's public site (link "Back to site" on the sign-in and sign-up pages).
  publicSite: { self: false, cloud: true },
  // AI provider chosen in Settings (OpenAI-compatible service, Anthropic key, or demo mode).
  userAiSettings: { self: true, cloud: false },
  // Real sends are blocked when their links or images would point to this computer (no public address).
  localAddressGuard: { self: true, cloud: false },
  // Installation on one's own server (NODE_ENV=production): any AI set up by variables or in Settings > AI, or none
  // yet (said on screen). Off: an Anthropic or OpenRouter key is required at startup.
  anyAiInProduction: { self: true, cloud: false },
  // In production, the Node process also serves the built interface (dist/). Off: a separate web server does.
  servesInterface: { self: true, cloud: false },
  // In production without an email service, product emails go to the journal (terminal and data/product-emails.log).
  // Off: MAIL_DRIVER must be resend, ses or off.
  journalInProduction: { self: true, cloud: false },
  // In production behind HTTPS (PUBLIC_URL in https), TRUST_PROXY is required at startup: otherwise every request
  // seems to come from the proxy, and a stranger's failed sign-ins would lock the owner out.
  proxyRequiredBehindHttps: { self: true, cloud: false },
  // Contact enrichment with the user's own key for the company data service, named in the interface.
  userEnrichKey: { self: true, cloud: false },
} as const satisfies Record<string, Record<Edition, boolean>>;

export type EditionCapability = keyof typeof EDITION_CAPABILITIES;

// The only function that reads the table.
export function editionAllowsIn(edition: Edition, capability: EditionCapability): boolean {
  return EDITION_CAPABILITIES[capability][edition];
}

export function editionOf(raw: unknown): Edition | null {
  const v = String(raw ?? "")
    .trim()
    .toLowerCase();
  return (EDITIONS as readonly string[]).includes(v) ? (v as Edition) : null;
}
