import type Database from "better-sqlite3";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins/organization";
import { getMigrations } from "better-auth/db/migration";
import { AUTH, PRODUCT, PRODUCT_EMAIL } from "../../shared/config.js";
import { editionAllows } from "../env.js";

// Authentication: Better Auth (email and password, httpOnly cookie sessions, "organization" plugin
// with teams). An organization = a company or an agency. A Better Auth team = a workspace (a client
// workspace for an agency). Product emails (address verification, password reset, invitation, address
// change) go out through `emails` (server/mail/product.ts).

// Header set by our proxy (server/auth/routes.ts) with the client IP address, computed by Fastify from the
// connection (or from a trusted proxy, TRUST_PROXY). Any value coming from the browser is stripped.
export const CLIENT_IP_HEADER = `x-${PRODUCT.slug}-client-ip`;

export interface AuthOptions {
  sqlite: Database.Database;
  secret: string;
  // Address of the UI as seen by the browser (PUBLIC_URL), which proxies /api to the API.
  baseURL: string;
  trustedOrigins: string[];
  // "Secure" cookie as soon as the UI is served over HTTPS.
  secureCookies: boolean;
  rateLimit?: boolean;
  // Tests: receives each reset link. Without an email service, the journal mailer writes it to the terminal and to
  // data/product-emails.log (server/mail/mailer.ts).
  onResetLink?: (email: string, url: string) => void;
  // Product emails triggered by Better Auth.
  emails?: AuthEmails;
  // False with MAIL_DRIVER=off: the account is usable right after signup, without a confirmation link. Accounts
  // created this way stay "unverified": once emails are back, their next sign-in sends the link.
  verifyEmail?: boolean;
}

// What Better Auth has us send. None of these functions throws (an email that fails to go out
// does not block signup). The failure is written to the server log.
export interface AuthUser {
  id: string;
  email: string;
  name: string;
}
export interface AuthEmails {
  verifyEmail(user: AuthUser, url: string): Promise<void>;
  changeEmail(user: AuthUser, oldEmail: string, newEmail: string, url: string): Promise<void>;
  accountExists(user: AuthUser): Promise<void>;
  resetPassword(user: AuthUser, url: string): Promise<void>;
  passwordReset(user: AuthUser): Promise<void>;
  invitation(data: {
    id: string;
    email: string;
    role: string;
    organizationName: string;
    inviterName: string;
    expiresAt: Date;
    organizationId?: string;
  }): Promise<void>;
}

// Payload of a verification token (JWT signed by Better Auth). Read without checking the signature, only to pick
// the right email: verification happens on click, by Better Auth.
function tokenPayload(token: string): { email?: string; updateTo?: string; requestType?: string } {
  try {
    return JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
  } catch {
    return {};
  }
}

function authConfig(o: AuthOptions) {
  // Local edition: no address confirmation (one account, on the user's own computer).
  const verify = (o.verifyEmail ?? true) && editionAllows("signupChecks");
  return {
    appName: PRODUCT.name,
    baseURL: o.baseURL,
    basePath: AUTH.basePath,
    secret: o.secret,
    database: o.sqlite,
    trustedOrigins: o.trustedOrigins,
    emailAndPassword: {
      enabled: true,
      minPasswordLength: AUTH.passwordMinLength,
      // The address is confirmed by a link before any sign-in. Intended side effect: signup
      // answers the same whether an account exists or not (no account enumeration).
      // Without emails (MAIL_DRIVER=off): the session opens right after signup.
      requireEmailVerification: verify,
      autoSignIn: !verify,
      resetPasswordTokenExpiresIn: AUTH.resetSeconds,
      // A reset closes all open sessions of the account.
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user, url }: { user: AuthUser; url: string }) => {
        o.onResetLink?.(user.email, url);
        await o.emails?.resetPassword(user, url);
      },
      onPasswordReset: async ({ user }: { user: AuthUser }) => {
        await o.emails?.passwordReset(user);
      },
      // Signup with an address that already has an account: the response is the same, the account holder is notified.
      onExistingUserSignUp: async ({ user }: { user: AuthUser }) => {
        await o.emails?.accountExists(user);
      },
    },
    emailVerification: {
      sendOnSignUp: verify,
      // Sign-in before confirming: a new link is sent.
      sendOnSignIn: verify,
      autoSignInAfterVerification: true,
      expiresIn: PRODUCT_EMAIL.verifyEmailSeconds,
      sendVerificationEmail: async ({ user, url, token }: { user: AuthUser; url: string; token: string }) => {
        const p = tokenPayload(token);
        if (p.requestType === "change-email-verification" && p.updateTo && p.email) await o.emails?.changeEmail(user, p.email, p.updateTo, url);
        else await o.emails?.verifyEmail(user, url);
      },
    },
    user: {
      // Address change: a link goes to the new address, nothing changes before the click.
      changeEmail: { enabled: true },
    },
    session: { expiresIn: AUTH.sessionDays * 86_400 },
    rateLimit: {
      enabled: o.rateLimit ?? true,
      storage: "memory" as const,
      customRules: {
        "/sign-in/email": { window: AUTH.signInWindowSeconds, max: AUTH.signInMaxAttempts },
        "/request-password-reset": { window: AUTH.signInWindowSeconds, max: AUTH.signInMaxAttempts },
        "/sign-up/email": { window: AUTH.signInWindowSeconds, max: AUTH.signUpMaxAttempts },
      },
    },
    advanced: {
      cookiePrefix: AUTH.cookiePrefix,
      useSecureCookies: o.secureCookies,
      // The IP address comes from our proxy only, never from an X-Forwarded-For supplied by the browser.
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
      defaultCookieAttributes: { httpOnly: true, sameSite: "lax" as const },
    },
    plugins: [
      organization({
        teams: { enabled: true, allowRemovingAllTeams: false },
        creatorRole: "owner",
        invitationExpiresIn: AUTH.inviteDays * 86_400,
        cancelPendingInvitationsOnReInvite: true,
        // The link is also shown on screen (/api/team/invitations), to copy if the email is slow.
        sendInvitationEmail: async (d: {
          id: string;
          email: string;
          role: string;
          organization: { id?: string; name: string };
          inviter: { user: { name: string } };
          invitation: { expiresAt: Date };
        }) => {
          await o.emails?.invitation({
            id: d.id,
            email: d.email,
            role: d.role,
            organizationName: d.organization.name,
            // A demo organization sends no invitation.
            organizationId: d.organization.id,
            inviterName: d.inviter.user.name,
            expiresAt: new Date(d.invitation.expiresAt),
          });
        },
      }),
    ],
  };
}

export function createAuth(o: AuthOptions) {
  return betterAuth(authConfig(o));
}

export type Auth = ReturnType<typeof createAuth>;

// Creates or completes the Better Auth tables in the database (built-in Kysely adapter).
export async function migrateAuth(o: AuthOptions) {
  const { runMigrations } = await getMigrations(authConfig(o) as any);
  await runMigrations();
}
