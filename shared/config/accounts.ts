import { DEFAULT_LOCALE, LOCALE_CODES, type LocaleCode, resolveLocale } from "../locales.js";
import { PRODUCT } from "./product.js";

// Sign-in, accounts, roles and permissions, languages, product emails.

// Authentication: Better Auth (email and password, cookie sessions, organization plugin).
export const AUTH = {
  basePath: "/api/auth",
  cookiePrefix: PRODUCT.slug,
  sessionDays: 30,
  passwordMinLength: 10,
  // Sign-in attempt limit: N attempts per window (seconds), per IP address
  // (the connection's, or the one given by a trusted relay, TRUST_PROXY).
  signInWindowSeconds: 900,
  signInMaxAttempts: 5,
  // Per pair of targeted email address + IP address: strict block (counted before the attempt, concurrent attempts included).
  signInMaxAttemptsPerEmailAndIp: 10,
  // Per targeted email address, across all IPs (attack spread over many IPs). Higher than the
  // pair cap: ten bad attempts by a stranger do not lock out the account holder from her own IP.
  signInMaxAttemptsPerEmail: 50,
  // Sign-ups per IP and per window.
  signUpMaxAttempts: 10,
  inviteDays: 7,
  resetSeconds: 3600,
  // Maximum length of the name and address entered at sign-up.
  nameMaxChars: 120,
  emailMaxChars: 254,
  // The only Better Auth routes reachable from the browser ("*" = any one segment).
  // Everything else (organizations, members, invitations, teams) goes through the app's routes,
  // which apply PERMISSIONS.
  exposedRoutes: [
    "POST /sign-up/email",
    "POST /sign-in/email",
    "POST /sign-out",
    "GET /get-session",
    "POST /request-password-reset",
    "POST /reset-password",
    // Password reset link: checks the token then redirects to the interface.
    "GET /reset-password/*",
    // Address verification link (and address change link), resending a link.
    "GET /verify-email",
    "POST /send-verification-email",
  ],
  // Routes whose only purpose is to send an email: refused with MAIL_DRIVER=off.
  emailOnlyRoutes: ["POST /request-password-reset", "POST /send-verification-email"],
} as const;

// Accounts: cap on the number of organizations one account can create (and own).
export const ACCOUNT = {
  maxOwnedOrganizations: 3,
  // Free plan organizations one account can own (no multiplying of free quotas).
  maxFreeOrganizations: 1,
} as const;

export const ORG_TYPES = ["company", "agency"] as const;

export type OrgType = (typeof ORG_TYPES)[number];

export const ROLES = ["owner", "admin", "member"] as const;

export type Role = (typeof ROLES)[number];

// What each role can do. One table, read by the API and by the interface.
export const PERMISSIONS = {
  manageIntegrations: ["owner", "admin"],
  manageTeam: ["owner", "admin"],
  manageClients: ["owner", "admin"],
  manageOrganization: ["owner"],
  manageExclusions: ["owner", "admin", "member"],
  editNewsletters: ["owner", "admin", "member"],
  sendNewsletters: ["owner", "admin", "member"],
  editBrand: ["owner", "admin", "member"],
  // See the members' email addresses and the audit log.
  viewTeamEmails: ["owner", "admin"],
  viewAudit: ["owner", "admin"],
  // Plan and billing (the organization's Stripe subscription).
  manageBilling: ["owner", "admin"],
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof PERMISSIONS;

export function can(role: Role | null | undefined, p: Permission): boolean {
  return !!role && (PERMISSIONS[p] as readonly Role[]).includes(role);
}

// Interface languages: the catalog is shared/locales.ts (language + region variants, like the public
// site). Choice: preference saved per user, otherwise the browser language, otherwise `default`.
export const LOCALES = {
  default: DEFAULT_LOCALE,
  supported: LOCALE_CODES,
  // Address parameter set by the landing on the sign-up and sign-in links ("fr" or "fr-FR").
  urlParam: "lang",
  // Language chosen before having an account (landing parameter, selector on the public pages).
  storageKey: `${PRODUCT.slug}.locale`,
  // Header set by the interface on every call: the displayed language (API errors, AI answers).
  header: "x-mailfit-locale",
} as const;

export type Locale = LocaleCode;

// Known variant for a language tag ("pt" → pt-BR, "fr-fr" → fr-FR), otherwise null.
export function localeOf(raw: unknown): Locale | null {
  return resolveLocale(raw);
}

// Emails sent by the product itself (address verification, invitation, password, address
// change, send alerts). Never through a client's sending account.
// Product emails sent to an address typed by someone (invitations, resending the verification link,
// address change): capped, so that the product's domain never serves as a spam relay.
export const EMAIL_ABUSE = {
  // Team invitations per organization: sends, resends AND cancellations counted (audit log).
  invitations: {
    free: { perHour: 10, perDay: 30 },
    paid: { perHour: 50, perDay: 200 },
  },
  // Resending the verification link: per targeted address, and per IP address.
  verificationPerEmailPerHour: 3,
  verificationPerIpPerHour: 10,
  // Address change (a link goes to the new address): per account.
  changeEmailPerHour: 3,
  changeEmailPerDay: 10,
  // Name of a person or organization quoted in an email: bounded, without a web address or line break
  // (otherwise the email does not quote it: "Bonjour,", "une équipe").
  nameMaxChars: 60,
} as const;

export const PRODUCT_EMAIL = {
  // Drivers: "journal" (no email service: kept in the database, links written to the terminal and to journalFile),
  // "resend" or "ses" (set by the MAIL_* variables read in server/env.ts). The hosted edition refuses the journal in
  // production; the self edition uses it by default.
  // "off": no product email (allowed in production, never chosen by default). Sign-up without
  // address confirmation, no forgotten password or address change, invitations by link.
  drivers: ["journal", "resend", "ses", "off"],
  offDriver: "off",
  // Validity of the verification and address change links (seconds). Each link works
  // only once. The password reset link follows AUTH.resetSeconds.
  verifyEmailSeconds: 24 * 3600,
  // Emails kept in the journal; its page, where a signed-in account reads the emails addressed to it; the file
  // next to the database where every journal email writes its kind, recipient and links.
  journalKeep: 200,
  journalPath: "/api/dev/emails",
  journalFile: "product-emails.log",
  resendApi: "https://api.resend.com/emails",
  timeoutMs: 10_000,
  // Template colors (an email carries its colors inline): those of the landing, in light and dark.
  colors: {
    light: { bg: "#f6f9fc", card: "#ffffff", text: "#0a2540", muted: "#5c6b80", border: "#e3eaf3", brand: "#2459c9", button: "#2459c9", buttonText: "#ffffff" },
    dark: { bg: "#070d1f", card: "#0c1429", text: "#e9eef7", muted: "#a9b4c4", border: "#1c2a4a", brand: "#8db4ff", button: "#3568e0", buttonText: "#ffffff" },
  },
  fontFamily: "'Hanken Grotesk', -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif",
  // Send alerts: states that trigger an email to the person who created the newsletter. A pause
  // requested by hand does not trigger one.
  alertStatuses: ["paused", "done", "attention"],
  // Pauses wanted by the team (manual pause, integration disconnected by hand): no alert.
  alertSkipPauseReasons: ["manual", "integrationDisconnected"],
} as const;

// Export of an organization's data (Settings > Account): bounded to stay a reasonable file.
export const DATA_EXPORT = {
  maxRowsPerTable: 50_000,
} as const;
