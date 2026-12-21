import { resetAnalytics, type AnalyticsMeta } from "./analytics";
import { LOCALES } from "../../../shared/config";
import { locale } from "../i18n";
import type { ActionCard, AiMode, Axis, BrandProfile, Brief, CohortQuestion, CohortWithCount, DictionaryEntry, VersionContent } from "../../../shared/types";
import type { PlatformSpec, SourceSpec, StatKey } from "../../../shared/integrations";
import type { Edition, EditionCapability, OrgType, Permission, Plan, Role } from "../../../shared/config";

// API client: one function per route, types shared with the server.

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
  ) {
    super(message);
  }
}

// Headers of every call: the displayed language (errors and AI answers in that language).
function apiHeaders(json: boolean): Record<string, string> {
  return { [LOCALES.header]: locale, ...(json ? { "Content-Type": "application/json" } : {}) };
}

// keepalive: the call goes on after the page is closed (the last save of an editor).
export async function call<T>(method: string, path: string, body?: unknown, opts: { keepalive?: boolean } = {}): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: "same-origin",
    headers: apiHeaders(body !== undefined),
    body: body !== undefined ? JSON.stringify(body) : undefined,
    ...(opts.keepalive ? { keepalive: true } : {}),
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) throw new ApiError(data?.error ?? data?.message ?? `HTTP ${res.status}`, res.status, data?.code);
  return data as T;
}

export interface Workspace {
  id: string;
  name: string;
  teamId: string;
  fromName: string | null;
  fromEmail: string | null;
  replyTo: string | null;
}

interface Quota {
  plan: string;
  limit: number;
  used: number;
  remaining: number;
  month: string;
  // Quota window (billing period or calendar month).
  periodStart?: string;
  periodEnd?: string;
  periodKind?: "billing" | "month";
  // AI calls this month and plan cap.
  ai?: { used: number; limit: number };
}

export interface Account {
  authenticated: boolean;
  // A free organization already exists for the address's domain (never its name).
  domainHasOrganization?: boolean;
  user?: { id: string; name: string; email: string };
  organization?: { id: string; name: string; type: OrgType } | null;
  role?: Role | null;
  workspace?: Workspace | null;
  workspaces?: Workspace[];
  organizations?: { id: string; name: string }[];
  quota?: Quota | null;
  permissions?: Record<Permission, boolean>;
  // Failed payment banner and plan offer.
  billing?: BillingSummary | null;
  // Demo organization; product team (integration requests screen).
  demo?: boolean;
  // The shared showcase is open in this session (read-only).
  showcase?: boolean;
  staff?: boolean;
  // Example data connected: labels of their fields (shared/attributes.ts, EXAMPLE_ATTRIBUTE_LABELS).
  exampleData?: boolean;
  // Names the workspace gave its own fields (Contacts tab), shown instead of the technical names.
  fieldLabels?: Record<string, string>;
  // Example data (or its history) present in the workspace: "Retirer les données d'exemple" (remove example data) button.
  exampleRemovable?: boolean;
  // Closed beta of the "beta" sending software opened to this organization.
  betaOpen?: boolean;
  // Gated features opened to the organization (PostHog feature flags).
  features?: string[];
  // Self edition on a server without any AI set up yet.
  aiMissing?: boolean;
}

export interface ExampleDataPlan {
  present: boolean;
  all: boolean;
  tables: Record<string, number>;
  settings: string[];
  connections: number;
  newsletters: number;
  contacts: number;
  files: number;
}

export interface Meta {
  product: string;
  // Edition of the server and what it allows (shared/config/editions.ts, EDITION_CAPABILITIES): read with editionAllows.
  edition: Edition;
  capabilities: Record<EditionCapability, boolean>;
  // Local edition: true while the installation has no account yet.
  signupOpen: boolean;
  // Shared demo on: its button is shown, and its banner names it.
  showcase: boolean;
  showcaseLabel: string | null;
  landingUrl: string;
  // Advertised addresses of the API (…/v1) and of the MCP server (…/mcp).
  apiUrl: string;
  mcpUrl: string;
  aiMode: AiMode;
  platforms: PlatformSpec[];
  sources: SourceSpec[];
  plans: Plan[];
  passwordMinLength: number;
  // False with MAIL_DRIVER=off: no product email (no forgotten password, invitations by link).
  productEmail: boolean;
  // No email service: links go to the server's terminal and to data/product-emails.log.
  mailJournal: boolean;
  example: { companyName: string };
  // Audience measurement (PostHog): null without POSTHOG_KEY on the server.
  analytics?: AnalyticsMeta | null;
}

export interface TestFacts {
  account?: string;
  contacts?: number;
  lists?: number;
  campaigns?: number;
  records?: number;
  mode?: string;
  unsubscribed?: number;
  pastCampaigns?: number;
  // Points checked by the test (text: t.integrations.checks).
  checks?: TestCheck[];
  events?: number;
}

// ---------- Integrations (lifecycle, requests), images ----------
export interface TestCheck {
  id: string;
  level: "ok" | "warn" | "error";
  vars?: Record<string, string | number>;
}
export interface SyncEntry {
  trigger: string;
  startedAt: string;
  finishedAt: string | null;
  ok: boolean;
  records: number;
  truncated: boolean;
  reason: string | null;
  message: string | null;
}
export interface Interest {
  provider: string;
  volume: string | null;
  // Tool name of a free-form request ("Mon outil n'y est pas", my tool is not listed).
  note?: string | null;
  createdAt: string;
}
// Product team screen.
interface InterestBoardRow {
  provider: string;
  name: string;
  note: string | null;
  volume: string | null;
  createdAt: string;
  email: string | null;
  workspace: string | null;
  org: string | null;
  plan: string;
}
export interface InterestBoard {
  total: number;
  providers: { provider: string; name: string; count: number; last: string; rows: InterestBoardRow[] }[];
}
export interface Discovery {
  collections: string[];
  fields: { path: string; type: string; share: number }[];
}
export interface MediaItem {
  id: string;
  url: string;
  usage: "logo" | "newsletter";
  newsletterId: string | null;
  cohortId: string | null;
  mime: string;
  bytes: number;
  width: number;
  height: number;
  alt: string;
  altSource: "ai" | "user" | "site";
  createdAt: string;
}

// Image placed in a version (cohortId null: all versions).
export interface PlacedImage {
  id: string;
  mediaId: string;
  cohortId: string | null;
  position: string;
  href: string | null;
  bytes: number;
  image: { mediaId: string; src: string; alt: string; width: number; height: number };
}

export interface Connection {
  id: string;
  kind: "platform" | "source";
  provider: string;
  label: string;
  status: "new" | "ok" | "error" | "disconnected";
  lastError: string | null;
  lastSyncAt: string | null;
  recordCount: number;
  summary: TestFacts;
  fields: Record<string, string | boolean>;
  errorSince: string | null;
  errorReason: string | null;
  lastSuccessAt: string | null;
  disconnectedAt: string | null;
  truncated: boolean;
  // Load handling: waiting for its turn, or running (null: nothing running).
  syncState: "queued" | "running" | null;
}

export interface Knowledge {
  total: number;
  sendable: number;
  excluded: number;
  base: "platform" | "sources" | "none";
  axes: Axis[];
  dictionary: DictionaryEntry[];
  sources: { id: string; provider: string; label: string; status: string; records: number; enriched: number }[];
}

export interface NewsletterSummary {
  id: string;
  name: string;
  status: NewsletterStatus;
  updatedAt: string;
  sentAt: string | null;
  cohortCount: number;
  versionCount: number;
}

export type NewsletterStatus = "draft" | "scheduled" | "launching" | "sending" | "paused" | "awaiting_provider" | "attention" | "done";

interface CampaignRow {
  cohortId: string;
  status: string;
  recipients: number;
  missing: number | null;
  error: string | null;
  campaignId: string | null;
}

export interface Category {
  id: string;
  name: string;
  description: string;
  position: number;
  archived: boolean;
  newsletters: number;
  unsubscribed: number;
}

export interface Newsletter {
  id: string;
  name: string;
  status: NewsletterStatus;
  brief: Brief;
  cohorts: CohortWithCount[];
  audience: number;
  excluded: number;
  total: number;
  questions: CohortQuestion[];
  openQuestions: number;
  sender: { fromEmail: string; fromName: string; replyTo: string; custom: boolean };
  category: { id: string; name: string; archived: boolean } | null;
  sentAt: string | null;
  scheduledAt: string | null;
  pauseReason: string | null;
  pauseMessage: string | null;
  progress: { total: number; pending: number; sending: number; sent: number; failed: number; skipped: number; uncertain: number; delegated?: number };
  campaigns: CampaignRow[];
}

export interface VersionItem {
  cohort: CohortWithCount;
  version: null | {
    id: string;
    content: VersionContent;
    html: string;
    previewHtml: string;
    text: string;
    updatedAt: string;
    replyTo: string | null;
    // Product mention: shown at render time; locked (free plan).
    badge: boolean;
    badgeLocked: boolean;
    hasUnsubscribe: boolean;
    unknownFigures: string[];
    validatedFigures: string[];
    blockingFigures: string[];
    unknownLinks: string[];
    validatedLinks: string[];
    blockingLinks: string[];
  };
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  actions: ActionCard[];
  undone: boolean;
  aiMode: AiMode | null;
  createdAt: string;
  canUndo: boolean;
}

interface SendCheck {
  id: string;
  level: "block" | "warn";
  message: string;
  cohortId?: string;
}

export interface Preflight {
  ok: boolean;
  problems: string[];
  checks: SendCheck[];
  notSubscribed: number;
  replyTo: string;
  badge: boolean;
  badgeLocked: boolean;
  timezone: string;
  recap: { cohortId: string; name: string; count: number; subject: string }[];
  figures: { cohortId: string; name: string; figures: string[] }[];
  links: { cohortId: string; name: string; domains: string[] }[];
  recipientCount: number;
  skippedCohorts: { name: string; count: number }[];
  excluded: number;
  platform: { provider: string; label: string; mode: "campaigns" | "direct" | "manual"; sendTest: boolean } | null;
  from: string;
  quota: Quota & { consume: number; after: number; shared?: boolean };
  // Single version and per-person send time.
  holdout: { count: number; countsInQuota: boolean };
  timing: import("./versions-api").TimingPreview;
}

// Statistics page: measured figures per newsletter and per branch.
interface StatsComparison {
  verdict: "better" | "worse" | "noDifference" | "insufficient";
  personalized: { n: number; conversions: number; rate: number };
  holdout: { n: number; conversions: number; rate: number };
  gapPoints: number | null;
}
export interface StatsOverview {
  items: {
    id: string;
    name: string;
    status: NewsletterStatus;
    sentAt: string | null;
    // Branch: saved graph axes, otherwise rule fields (key); names: their displayed names.
    branch: string[];
    names: string[];
    versions: { id: string; name: string; holdout: boolean; n: number; opens: number | null; clicks: number | null }[];
    clicks: StatsComparison | null;
  }[];
  branches: { attrs: string[]; names: string[]; newsletters: number; clicks: StatsComparison | null }[];
}

export interface Stats {
  id: string;
  name: string;
  sentAt: string | null;
  provider: string;
  example: boolean;
  available: StatKey[];
  keys: StatKey[];
  errors: string[];
  // Removed integration: figures already read stay.
  disconnected?: boolean;
  uncertain?: number;
  // Unsubscribe category of the newsletter; categoryUnsubscribes: unsubscribed from this category only
  // (direct send), null elsewhere.
  category?: { id: string; name: string } | null;
  cohorts: {
    cohortId: string;
    name: string;
    recipients: number;
    values: Partial<Record<StatKey, number>> | null;
    fetchedAt: string | null;
    campaignStatus: string | null;
    categoryUnsubscribes?: number | null;
  }[];
}

export interface TeamMember {
  id: string;
  userId: string;
  name: string;
  email: string;
  role: Role;
  you: boolean;
  workspaceIds: string[] | null;
}

export interface Invitation {
  id: string;
  email: string;
  role: Role;
  workspaceId: string | null;
  expiresAt: string;
  link: string;
}

export interface Exclusion {
  id: string;
  kind: "email" | "domain" | "unsubscribed" | "bounced" | "complained";
  value: string;
  reason: string | null;
  createdAt: string;
}

type Confidence = "high" | "medium" | "low";
export interface Detection {
  domain: string | null;
  consumer: boolean;
  partial: boolean;
  candidates: {
    provider: string;
    score: number;
    confidence: Confidence;
    proofs: { kind: "spf" | "dkim" | "mx" | "txt"; host: string; value: string; weight: number }[];
  }[];
}

interface SenderIdentity {
  kind: "email" | "domain";
  value: string;
  verified: boolean;
  dkim?: "ok" | "pending" | "failed";
}

interface SenderReport {
  email: string;
  domain: string | null;
  consumer: boolean;
  identities: SenderIdentity[] | null;
  verified: boolean | null;
  auth: {
    domain: string;
    spf: "ok" | "missing" | "otherProvider";
    dkim: "ok" | "missing" | "unknown";
    dmarc: "ok" | "missing";
    dmarcPolicy: string | null;
  } | null;
  senderCapability: "read" | "none" | null;
  replyTo: "separate" | "sameAsFrom" | null;
}

export type ContactStatus = "subscribed" | "unsubscribed" | "bounced" | "complained" | "excluded";
type ContactCounts = Record<ContactStatus, number> & { total: number; bySource: Record<string, number> };
interface SubscriberRule {
  connectionId: string;
  field: string | null;
  values: string[];
}

export interface WebhookInfo {
  kind: "sns" | "svix" | "basic" | "ecdsa" | "hmac";
  url: string;
  hasSecret: boolean;
  topicArn: string;
  confirmedAt: string | null;
  lastEventAt: string | null;
}

export interface SendingSettings {
  sender: { fromEmail: string; fromName: string; replyTo: string };
  timezone: string;
  platform: {
    provider: string;
    label: string;
    status: string;
    mode: "campaigns" | "direct" | "manual";
    delivery: PlatformSpec["capabilities"]["delivery"];
  } | null;
  report: SenderReport | null;
  direct: boolean;
  rule: SubscriberRule | null;
  counts: ContactCounts;
  webhook: WebhookInfo | null;
  // Product mention (emails and unsubscribe page).
  badge: { shown: boolean; locked: boolean; setting: boolean };
}

export interface AddressBook {
  rule: SubscriberRule | null;
  direct: boolean;
  counts: ContactCounts;
  items: { email: string; status: ContactStatus; source: string | null; firstSeenAt: string; statusChangedAt: string }[];
}

// ---------- Plan and billing ----------
export interface BillingSummary {
  enabled: boolean;
  pastDue: { since: string; graceUntil: string; expired: boolean } | null;
  suggestion: { planId: string; over: boolean } | null;
}
interface BillingInvoice {
  id: string;
  number: string | null;
  status: string | null;
  total: number;
  currency: string | null;
  created: string;
  hostedUrl: string | null;
  pdfUrl: string | null;
}
export interface BillingOverview extends BillingSummary {
  mode: "test" | "live" | null;
  quota: Quota;
  hasCustomer: boolean;
  demo?: boolean;
  subscription: {
    status: string;
    planId: string | null;
    periodEnd: string | null;
    cancelAtPeriodEnd: boolean;
    cancelAt: string | null;
    pendingPlanId: string | null;
    pendingAt: string | null;
  } | null;
  invoices: BillingInvoice[];
}

export const api = {
  // Plan and billing
  billing: () => call<BillingOverview>("GET", "/billing"),
  billingCheckout: (planId: string) => call<{ url: string }>("POST", "/billing/checkout", { planId }),
  billingPortal: (kind: "manage" | "cancel" | "payment") => call<{ url: string }>("POST", "/billing/portal", { kind }),

  // Authentication (Better Auth)
  signUp: (body: { name: string; email: string; password: string }) => call("POST", "/auth/sign-up/email", body),
  signIn: (body: { email: string; password: string }) => call("POST", "/auth/sign-in/email", body),
  signOut: () => call("POST", "/auth/sign-out", {}).finally(resetAnalytics),
  requestReset: (email: string, redirectTo: string) => call("POST", "/auth/request-password-reset", { email, redirectTo }),
  resetPassword: (token: string, newPassword: string) => call("POST", "/auth/reset-password", { token, newPassword }),

  meta: () => call<Meta>("GET", "/meta"),
  account: () => call<Account>("GET", "/account"),
  createOrganization: (body: { name: string; type: OrgType; firstWorkspaceName?: string }) => call("POST", "/account/organization", body),
  switchWorkspace: (workspaceId: string) => call("POST", "/account/switch-workspace", { workspaceId }),
  switchOrganization: (organizationId: string) => call("POST", "/account/switch-organization", { organizationId }),
  // The interface language picks the showcase (French or English labels).
  enterShowcase: (locale: string) => call("POST", "/showcase/enter", { locale }),
  exitShowcase: () => call("POST", "/showcase/exit"),
  updateOrganization: (body: { name?: string; type?: OrgType }) => call("PATCH", "/organization", body),
  deleteOrganization: (confirmName: string) => call("DELETE", "/organization", { confirmName }),
  deleteAccount: (password: string) => call("DELETE", "/account", { password }),
  audit: () => call<{ id: number; action: string; target: string | null; user: string; createdAt: string }[]>("GET", "/audit"),
  updateWorkspace: (body: { fromName?: string; fromEmail?: string; replyTo?: string }) => call("PATCH", "/workspace", body),
  invitation: (id: string) => call<{ email: string; role: Role; organization: string }>("GET", `/invitations/${id}`),
  acceptInvitation: (id: string) => call("POST", `/invitations/${id}/accept`, {}),

  team: () => call<{ members: TeamMember[]; invitations: Invitation[] }>("GET", "/team"),
  invite: (body: { email: string; role: Role; workspaceId?: string | null }) => call<Invitation>("POST", "/team/invitations", body),
  cancelInvitation: (id: string) => call("DELETE", `/team/invitations/${id}`),
  removeMember: (id: string) => call("DELETE", `/team/members/${id}`),
  updateMember: (id: string, body: { role?: Role; workspaceIds?: string[] }) => call("PATCH", `/team/members/${id}`, body),
  clients: () => call<(Workspace & { newsletters: number; integrations: number; createdAt: string })[]>("GET", "/clients"),
  createClient: (name: string) => call<Workspace>("POST", "/clients", { name }),
  renameClient: (id: string, name: string) => call("PATCH", `/clients/${id}`, { name }),

  connections: (kind?: "platform" | "source") => call<Connection[]>("GET", `/connections${kind ? `?kind=${kind}` : ""}`),
  testConnection: (body: { provider: string; config: Record<string, string>; connectionId?: string }) =>
    call<{ ok: true; facts: TestFacts } | { ok: false; error: string }>("POST", "/connections/test", body),
  createConnection: (body: { provider: string; label?: string; config: Record<string, string>; exampleData?: "remove" | "keep" }) =>
    call<Connection>("POST", "/connections", body),
  exampleData: () => call<ExampleDataPlan>("GET", "/workspace/example-data"),
  removeExampleData: () => call<ExampleDataPlan>("POST", "/workspace/example-data/remove", { confirm: true }),
  updateConnection: (id: string, body: { label?: string; config?: Record<string, string> }) => call<Connection>("PATCH", `/connections/${id}`, body),
  deleteConnection: (id: string) => call("DELETE", `/connections/${id}`),
  syncConnection: (id: string) => call<Connection>("POST", `/connections/${id}/sync`, {}),
  // Lifecycle, requests for upcoming integrations, images.
  disconnectConnection: (id: string) => call<Connection>("POST", `/connections/${id}/disconnect`, {}),
  reconnectConnection: (id: string, body: { config: Record<string, string> }) => call<Connection>("POST", `/connections/${id}/reconnect`, body),
  connectionHistory: (id: string) => call<SyncEntry[]>("GET", `/connections/${id}/history`),
  connectionPolicy: () => call<{ erased: string[]; kept: string[] }>("GET", "/connections/policy"),
  discoverConnection: (body: { provider: string; config: Record<string, string>; connectionId?: string }) =>
    call<Discovery>("POST", "/connections/discover", body),
  interests: () => call<Interest[]>("GET", "/interests"),
  addInterest: (body: { provider: string; volume?: string; note?: string }) => call<Interest[]>("POST", "/interests", body),
  removeInterest: (provider: string) => call<Interest[]>("DELETE", `/interests/${encodeURIComponent(provider)}`),
  // Product team screen (404 for a client).
  adminInterests: () => call<InterestBoard>("GET", "/admin/interests"),
  media: (q: { usage?: string; newsletterId?: string } = {}) =>
    call<MediaItem[]>("GET", `/media?${new URLSearchParams(q as Record<string, string>).toString()}`),
  uploadMedia: (body: { data: string; alt?: string; usage: "logo" | "newsletter"; newsletterId?: string; cohortId?: string }) =>
    call<MediaItem>("POST", "/media", body),
  updateMedia: (id: string, body: { alt?: string; cohortId?: string | null }) => call<MediaItem>("PATCH", `/media/${id}`, body),
  deleteMedia: (id: string) => call("DELETE", `/media/${id}`),
  // Images placed in the versions of a newsletter.
  newsletterImages: (id: string) => call<PlacedImage[]>("GET", `/newsletters/${id}/images`),
  addNewsletterImage: (id: string, body: { mediaId: string; cohortId?: string | null; position?: string }) =>
    call<PlacedImage[]>("POST", `/newsletters/${id}/images`, body),
  updateNewsletterImage: (id: string, imageId: string, body: { cohortId?: string | null; position?: string }) =>
    call<PlacedImage[]>("PATCH", `/newsletters/${id}/images/${imageId}`, body),
  removeNewsletterImage: (id: string, imageId: string) => call<PlacedImage[]>("DELETE", `/newsletters/${id}/images/${imageId}`),
  loadExample: () => call<{ ok: true; brandError: string }>("POST", "/onboarding/example", {}),

  knowledge: () => call<Knowledge>("GET", "/knowledge"),
  setFieldLabel: (name: string, label: string) =>
    call<{ labels: Record<string, string> }>("PUT", `/contacts/fields/${encodeURIComponent(name)}/label`, { label }),
  contacts: (q: string, offset: number) =>
    call<{ total: number; items: { email: string; attrs: Record<string, unknown>; excluded: string | null }[] }>(
      "GET",
      `/contacts?q=${encodeURIComponent(q)}&offset=${offset}&limit=50`,
    ),

  brand: () =>
    call<{
      profile: BrandProfile;
      samples: string[];
      analyzed: boolean;
      learnedFrom: string;
      preview: string;
      proposal: { profile: BrandProfile; learnedFrom: string; site?: SiteChoices } | null;
      proposalPreview: string | null;
    }>("GET", "/brand"),
  acceptBrandProposal: (choice?: SiteChoice) => call("POST", "/brand/proposal/accept", { choice }),
  dismissBrandProposal: () => call("DELETE", "/brand/proposal"),
  learnBrand: () => call("POST", "/brand/learn", {}),
  analyzeBrand: (samples: string[]) => call("POST", "/brand/analyze", { samples }),
  saveBrand: (profile: BrandProfile) => call("PUT", "/brand", { profile }),

  newsletters: () => call<NewsletterSummary[]>("GET", "/newsletters"),
  createNewsletter: (name?: string) => call<{ id: string }>("POST", "/newsletters", { name }),
  newsletter: (id: string) => call<Newsletter>("GET", `/newsletters/${id}`),
  renameNewsletter: (id: string, name: string) => call<Newsletter>("PATCH", `/newsletters/${id}`, { name }),
  // Languages: main language of a newsletter, workspace language.
  setNewsletterLanguage: (id: string, language: string) => call<Newsletter>("PATCH", `/newsletters/${id}`, { language }),
  workspaceLanguage: () => call<{ language: string }>("GET", "/workspace/language"),
  setWorkspaceLanguage: (language: string) => call<{ language: string }>("PUT", "/workspace/language", { language }),
  setSender: (id: string, sender: { fromEmail?: string; fromName?: string; replyTo?: string; reset?: boolean }) =>
    call<Newsletter>("PATCH", `/newsletters/${id}`, { sender }),
  setVersionReplyTo: (id: string, cohortId: string, replyTo: string) => call("PUT", `/newsletters/${id}/versions/${cohortId}/reply-to`, { replyTo }),
  deleteNewsletter: (id: string) => call("DELETE", `/newsletters/${id}`),
  versions: (id: string) => call<VersionItem[]>("GET", `/newsletters/${id}/versions`),
  sample: (id: string, cohortId: string) => call<{ email: string; attrs: Record<string, unknown> }[]>("GET", `/newsletters/${id}/cohorts/${cohortId}/sample`),
  editCohorts: (id: string, edits: Record<string, unknown>[]) => call<Newsletter>("POST", `/newsletters/${id}/cohorts/edit`, { edits }),
  validateFigures: (id: string, cohortId: string, figures: string[]) => call("POST", `/newsletters/${id}/versions/${cohortId}/figures`, { figures }),
  validateLinks: (id: string, cohortId: string, domains: string[]) => call("POST", `/newsletters/${id}/versions/${cohortId}/links`, { domains }),
  messages: (id: string) => call<ChatMessage[]>("GET", `/newsletters/${id}/messages`),
  sendMessage: (id: string, text: string) => call<ChatMessage[]>("POST", `/newsletters/${id}/messages`, { text }),
  undo: (id: string) => call<ChatMessage[]>("POST", `/newsletters/${id}/undo`, {}),
  preflight: (id: string) => call<Preflight>("GET", `/newsletters/${id}/preflight`),
  sendTest: (id: string, cohortId: string, to: string) => call<{ to: string }>("POST", `/newsletters/${id}/test`, { cohortId, to }),
  schedule: (id: string, expectedCount: number, at: string) =>
    call<{ scheduledAt: string }>("POST", `/newsletters/${id}/schedule`, { confirm: true, expectedCount, at }),
  unschedule: (id: string) => call("DELETE", `/newsletters/${id}/schedule`),
  retryFailed: (id: string) => call("POST", `/newsletters/${id}/retry-failed`, {}),
  resolveUncertain: (id: string, action: "sent" | "resend") => call("POST", `/newsletters/${id}/uncertain`, { decision: action }),
  launch: (id: string, expectedCount: number) => call("POST", `/newsletters/${id}/send`, { confirm: true, expectedCount }),
  pause: (id: string) => call("POST", `/newsletters/${id}/pause`, {}),
  // expectedCount: only for a send that never went out (stopped at the set time), number of recipients reconfirmed.
  resume: (id: string, expectedCount?: number) => call("POST", `/newsletters/${id}/resume`, expectedCount === undefined ? {} : { expectedCount }),
  providerSent: (id: string) => call("POST", `/newsletters/${id}/provider-sent`, {}),

  stats: () =>
    call<{ id: string; name: string; status: NewsletterStatus; sentAt: string | null; cohortCount: number; totals: Record<string, number> }[]>("GET", "/stats"),
  statsOverview: () => call<StatsOverview>("GET", "/stats/overview"),
  newsletterStats: (id: string, refresh: boolean) => call<Stats | null>("GET", `/stats/${id}${refresh ? "?refresh=1" : ""}`),

  detectProvider: (domain?: string) => call<Detection>("GET", `/sending/detect${domain ? `?domain=${encodeURIComponent(domain)}` : ""}`),
  sending: () => call<SendingSettings>("GET", "/sending"),
  updateSending: (body: { timezone?: string; sender?: { fromName?: string; fromEmail?: string; replyTo?: string }; badge?: boolean }) =>
    call<SendingSettings>("PATCH", "/sending", body),
  updateWebhook: (body: { secret?: string; topicArn?: string }) => call<WebhookInfo>("PUT", "/sending/webhook", body),
  setSubscriberRule: (body: { connectionId: string; field?: string | null; values?: string[] }) => call("PUT", "/subscribers/rule", body),
  subscribers: (q: string, status: string, offset: number) =>
    call<AddressBook>("GET", `/subscribers?q=${encodeURIComponent(q)}&status=${encodeURIComponent(status)}&offset=${offset}`),
  contactHistory: (email: string) =>
    call<{ id: number; email: string; fromStatus: string | null; toStatus: string; reason: string | null; at: string }[]>(
      "GET",
      `/subscribers/history?email=${encodeURIComponent(email)}`,
    ),
  eraseContact: (email: string) => call("POST", "/subscribers/erase", { email }),

  exclusions: () => call<Exclusion[]>("GET", "/exclusions"),
  addExclusions: (kind: string, values: string[], reason: string) => call("POST", "/exclusions", { kind, values, reason }),
  deleteExclusion: (id: string) => call("DELETE", `/exclusions/${id}`),

  // Unsubscribe categories
  categories: (archived = false) => call<Category[]>("GET", `/categories${archived ? "?archived=1" : ""}`),
  createCategory: (body: { name: string; description: string }) => call<Category>("POST", "/categories", body),
  updateCategory: (id: string, body: { name?: string; description?: string; archived?: boolean }) => call<Category>("PATCH", `/categories/${id}`, body),
  moveCategory: (id: string, delta: number) => call<Category[]>("POST", `/categories/${id}/move`, { delta }),
  deleteCategory: (id: string) => call("DELETE", `/categories/${id}`),
  setNewsletterCategory: (id: string, categoryId: string | null) => call<Newsletter>("PATCH", `/newsletters/${id}`, { categoryId }),

  // Account intelligence and memory
  dataMap: () => call<DataMap>("GET", "/data-map"),
  refreshDataMap: (force = false) => call<DataMap>("POST", "/data-map/refresh", { force }),
  addLever: (text: string) => call<Lever>("POST", "/levers", { text }),
  updateLever: (id: string, body: { enabled?: boolean; name?: string; description?: string }) => call<Lever>("PATCH", `/levers/${id}`, body),
  deleteLever: (id: string) => call("DELETE", `/levers/${id}`),
  answerAmbiguity: (id: string, ambId: string, answer: string) => call<Lever>("POST", `/levers/${id}/ambiguities/${ambId}`, { answer }),
  memory: () => call<MemoryState>("GET", "/memory"),
  addMemory: (kind: MemoryKind, text: string) => call<MemoryItem>("POST", "/memory", { kind, text }),
  updateMemory: (id: string, body: { kind?: MemoryKind; text?: string }) => call<MemoryItem>("PATCH", `/memory/${id}`, body),
  validateMemory: (id: string, body: { text?: string } = {}) => call<MemoryItem>("POST", `/memory/${id}/validate`, body),
  deleteMemory: (id: string) => call("DELETE", `/memory/${id}`),
  memoryProposals: (newsletterId: string) => call<MemoryItem[]>("GET", `/newsletters/${newsletterId}/memory-proposals`),
  chatPending: (newsletterId: string) => call<{ pending: boolean }>("GET", `/newsletters/${newsletterId}/messages/pending`),
  siteSuggestion: () => call<{ domain: string; url: string; consumer: boolean }>("GET", "/brand/site-suggestion"),
  brandFromSite: (url: string) => call("POST", "/brand/site", { url }),
  brandPalettes: (accent: string, source: "profile" | "proposal") =>
    call<BrandPalette[]>("GET", `/brand/styles?accent=${encodeURIComponent(accent)}&source=${source}`),
  brandPreview: (profile: BrandProfile) => call<{ html: string }>("POST", "/brand/preview", { profile }),
  acceptBrandProposalParts: (parts: string[], choice?: SiteChoice) => call("POST", "/brand/proposal/accept", { parts, choice }),
};

// ---------- Account intelligence and memory ----------

interface LeverAmbiguity {
  id: string;
  field: string;
  question: string;
  answer: string | null;
  answeredAt: string | null;
  answeredBy: string | null;
}

export interface Lever {
  id: string;
  key: string;
  origin: "ai" | "client";
  name: string;
  description: string;
  kind: string;
  fields: { name: string; fillRate: number; present: boolean }[];
  coverage: number;
  covered: number;
  groups: { name: string; ruleText: string; count: number }[];
  confidence: "high" | "medium" | "low";
  enabled: boolean;
  edited: boolean;
  available: boolean;
  ambiguities: LeverAmbiguity[];
  clientText: string | null;
}

export interface DataMap {
  status: "none" | "empty" | "ok" | "stale" | "error" | "running";
  generatedAt: string | null;
  overview: string;
  error: string | null;
  contacts: number;
  levers: Lever[];
}

export type MemoryKind = "fact" | "answer" | "vocabulary" | "rule";

export interface MemoryItem {
  id: string;
  kind: MemoryKind;
  text: string;
  status: "proposed" | "active";
  newsletterId: string | null;
  newsletterName: string | null;
  proposedBy: "ai" | "client";
  createdAt: string;
  validatedByName: string | null;
  validatedAt: string | null;
}

interface PastGroups {
  newsletterId: string;
  newsletterName: string;
  sentAt: string;
  groups: { id: string; name: string; ruleText: string; skipped: boolean; recipients: number; results: Record<string, number> | null }[];
}

export interface MemoryState {
  proposed: MemoryItem[];
  active: MemoryItem[];
  pastGroups: PastGroups[];
  limit: number;
}

// Brand: palettes computed from one color, and what a site reading found (server/brand/service.ts).
export interface BrandPalette {
  id: string;
  colors: BrandProfile["colors"];
  fontFamily: string;
  preview: string;
}

export interface ColorCandidate {
  value: string;
  score: number;
  sources: string[];
}

export interface SiteChoices {
  url: string;
  colors: ColorCandidate[];
  logos: { url: string; width: number; height: number; kind: string; light?: boolean }[];
  brandColor: string;
  palette: string;
}

export interface SiteChoice {
  brandColor?: string;
  palette?: string;
  logoUrl?: string;
}
