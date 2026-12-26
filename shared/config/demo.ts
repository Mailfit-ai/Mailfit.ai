// Sample data, demo account and example reset.

// Sample data: a generic fictional company, @example.com addresses only.
export const EXAMPLE = {
  companyName: "Société Exemple",
  domain: "example.com",
  contacts: 3000,
  customersShare: 0.7,
  seed: 42,
  // Reference date: relative dates are computed from it.
  referenceDate: "2026-12-21T09:00:00.000Z",
  unsubscribedShare: 0.03,
} as const;

// Demo account (`npm run demo`): a fictional software subscription company, name checked as absent from the
// legal registry on 2026-12-21 ("Atelier Nord" is listed there: discarded). Addresses on reserved domains only
// (RFC 2606: example.com, .example). No real send: simulated drivers forced for every demo organization.
export const DEMO = {
  companyName: "Atelier Nordaline",
  // Second client workspace (agency mode): a sister brand, same reserved domain.
  secondWorkspaceName: "Nordaline Formation",
  organizationName: "Atelier Nordaline",
  // Company domain (sender, site) and domain of the team accounts: reserved TLD.
  domain: "atelier-nordaline.example",
  // Contacts: personal addresses @example.com, company addresses on subdomains of example.org.
  personalDomain: "example.com",
  companyDomainSuffix: "example.org",
  contacts: 3200,
  seed: 20261221,
  // Team: owner, admin, member, one pending invitation (addresses on the reserved domain).
  team: {
    owner: { local: "camille.roussel", name: "Camille Roussel" },
    admin: { local: "hugo.lefevre", name: "Hugo Lefèvre" },
    member: { local: "ines.marchand", name: "Inès Marchand" },
    invited: { local: "theo.garnier", role: "member" },
  },
  // Simulated paid plan (no call to Stripe): id from PLANS.
  planId: "v100",
  // File ignored by git where the sign-in credentials are written.
  credentialsFile: ".demo-credentials",
  passwordChars: 20,
  // Simulated integrations: registry ids, served by server/demo/simulators.ts.
  platform: "resend",
  sources: ["stripe", "posthog", "mongodb"],
  // Fake key (never sent: the simulated connectors make no network call).
  fakeSecret: "demo-simulation-sans-reseau",
  // Dated graph snapshots (days before today), the last one today.
  graphRunsDaysAgo: [21, 14, 7, 0],
  // Send simulator rate (emails per second, no network).
  simulatedRatePerSecond: 5000,
  // Holdout group share (single version) of the demo newsletters.
  holdoutShare: 0.15,
  // Most draws of the single version tried to reach a data set's holdoutMin (server/demo/seed.ts).
  holdoutDraws: 3000,
  // API and MCP in the demo: read-only key, webhook to a reserved domain, transactional template.
  api: {
    keyName: "Tableau de bord interne (lecture)",
    keyScopes: ["lecture"],
    webhookHost: "hooks.atelier-nordaline.example",
    webhookPath: "/mailfit",
    webhookEvents: ["send.finished", "contact.bounced"],
    modelFrom: "demarrer",
    modelName: "Bienvenue après l'inscription",
    modelSendsPerDay: 3,
    // Sample workflow ("automation" feature): welcome, wait for the first project, then a call offered
    // to business addresses. Left as a draft, simulated once.
    workflow: {
      name: "Bienvenue des nouveaux inscrits",
      trigger: "user.signed_up",
      waitEvent: "project.created",
      waitDays: 3,
      followTrait: "suivi",
      followValue: "appel proposé",
      simulatedEmail: "camille@atelier-nordaline.example",
      labels: { welcome: "Bienvenue", wait: "Premier projet sous trois jours", pro: "Adresse professionnelle", follow: "Appel à proposer", end: "Fin" },
    },
  },
} as const;

// Removal of a workspace's sample data (button, connecting a real tool, npm run workspace:reset):
// refused while a newsletter concerned is in one of these states (the send engine is still writing).
export const EXAMPLE_RESET = {
  busyStatuses: ["sending", "launching"],
} as const;

// Demo client in an existing organization (npm run demo:client): same data set as the demo,
// in one more client workspace, marked "Données de démonstration" (demo data). The organization switches to agency mode if needed
// (free, no cap on clients per plan); the workspace uses neither the personalization quota nor the AI quota.
export const DEMO_CLIENT = {
  defaultName: "Démo",
  contacts: DEMO.contacts,
} as const;

// The showcase: one shared, read-only demo organization per language that every signed-in person opens in one click and
// leaves in one click (server/demo/showcase.ts). Simulated connectors only, no network call, no email, no quota, no
// billing (the demo_orgs safeguard), and every write is refused (server/http/context.ts). What it shows (name, emails,
// readers) is not here: the hosted edition plugs it in.
export const SHOWCASE = {
  // The single on/off switch (server/env.ts, showcaseOn): off unless set to on, read once at start. Off: nothing
  // built, nothing listed or opened, no button; rows already built stay in the database, unseen, still guarded.
  toggle: { env: "MAILFIT_DEMO", on: "on", off: "off" },
  // One showcase per language of its labels: French for a French interface, English for every other language.
  langs: ["fr", "en"],
  // Writes allowed in the showcase: renderings and simulations that change nothing anyone else sees.
  readRoutes: [
    "/api/brand/preview",
    "/api/unit-emails/:id/try",
    "/api/unit-emails/:id/view",
    "/api/unit-emails/:id/personalization/preview",
    "/api/workflows/:id/simulate",
  ] as readonly string[],
} as const;
export type ShowcaseLang = (typeof SHOWCASE.langs)[number];
