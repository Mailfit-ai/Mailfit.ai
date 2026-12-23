import { eq } from "drizzle-orm";
import { AUTH, EMAIL_ABUSE, localeOf, PRODUCT_EMAIL, ROUTES } from "../../shared/config.js";
import { PRODUCT_EMAILS, type ProductEmailKind } from "../../shared/messages.js";
import { schema, type Db } from "../db/index.js";
import type { AuthEmails, AuthUser } from "../auth/auth.js";
import type { Mailer } from "./mailer.js";
import { currentLocale } from "../i18n.js";
import { renderProductEmail, type EmailVars } from "./templates.js";
import { registerSendAlerts } from "./send-alerts.js";
import { isDemoOrg } from "../demo/guard.js";
import { sha256Hex } from "../lib/hash.js";

// The product's emails, on top of the single sending interface (mailer.ts) and the template (templates.ts).
// The language is the person's (saved preference), otherwise French.

// A name repeated in an email (person, organization): it comes from the person who triggers the email, who can
// write it to turn it into an ad. Kept only if it is short, on one line, with no web address or email.
function safeEmailName(raw: unknown): string | null {
  const v = String(raw ?? "").trim();
  if (!v || v.length > EMAIL_ABUSE.nameMaxChars) return null;
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(v)) return null;
  if (/https?:|www\.|:\/\/|@/i.test(v)) return null;
  // A domain name (promo.example, site.com): letter or digit, dot, at least two letters.
  if (/[\p{L}\p{N}-]\.\p{L}{2,}/u.test(v)) return null;
  return v;
}

export class ProductMail {
  constructor(
    private db: Db,
    private mailer: Mailer,
    private publicUrl: string,
    // Address of the landing page: links to the legal pages in the footer of each email.
    private landingUrl: string | null = null,
  ) {
    registerSendAlerts(db, this);
  }

  get driver() {
    return this.mailer.driver;
  }

  // False with MAIL_DRIVER=off: no email is sent (sign-up without confirmation, invitations by link).
  get enabled() {
    return this.mailer.driver !== PRODUCT_EMAIL.offDriver;
  }

  localeFor(userIdOrEmail: { userId?: string | null; email?: string | null }): string {
    let userId = userIdOrEmail.userId ?? null;
    if (!userId && userIdOrEmail.email) {
      const u = this.db.$client.prepare('SELECT id FROM "user" WHERE lower(email) = lower(?)').get(userIdOrEmail.email) as { id: string } | undefined;
      userId = u?.id ?? null;
    }
    // Without a saved preference: the language of the current request (the one of the interface that triggered the email).
    if (!userId) return currentLocale();
    const row = this.db.select().from(schema.userPrefs).where(eq(schema.userPrefs.userId, userId)).get();
    return localeOf(row?.locale) ?? currentLocale();
  }

  // Never fails: an email that is not sent is written to the server log.
  // template: a template of another type than the saved one (invitation without a repeated name: "invitationTeam").
  async send(
    kind: ProductEmailKind,
    o: { to: string; userId?: string | null; name?: string | null; lang?: string | null; vars?: EmailVars; link?: string | null; template?: ProductEmailKind },
  ) {
    const lang = o.lang ?? this.localeFor({ userId: o.userId, email: o.to });
    const r = renderProductEmail(o.template ?? kind, { lang, name: safeEmailName(o.name), vars: o.vars, link: o.link, landingUrl: this.landingUrl });
    try {
      await this.mailer.send({ kind, to: o.to, lang: r.lang, subject: r.subject, html: r.html, text: r.text });
    } catch (e) {
      console.error(`[email du produit] ${kind} vers ${o.to} : ${(e as Error).message}`);
    }
  }

  link(path: string) {
    return `${this.publicUrl}${path}`;
  }

  // The emails triggered by Better Auth (server/auth/auth.ts).
  authEmails(): AuthEmails {
    const hours = Math.round(PRODUCT_EMAIL.verifyEmailSeconds / 3600);
    return {
      verifyEmail: (u: AuthUser, url: string) => this.send("verifyEmail", { to: u.email, userId: u.id, name: u.name, link: url, vars: { hours } }),
      changeEmail: async (u: AuthUser, oldEmail: string, newEmail: string, url: string) => {
        await this.send("changeEmail", { to: newEmail, userId: u.id, name: u.name, link: url, vars: { hours, email: newEmail } });
        await this.send("emailChangeNotice", { to: oldEmail, userId: u.id, name: u.name, vars: { old: oldEmail, new: newEmail } });
      },
      accountExists: (u: AuthUser) => this.send("accountExists", { to: u.email, userId: u.id, name: u.name, link: this.link(ROUTES.login) }),
      resetPassword: (u: AuthUser, url: string) =>
        this.send("resetPassword", { to: u.email, userId: u.id, name: u.name, link: url, vars: { minutes: Math.round(AUTH.resetSeconds / 60) } }),
      passwordReset: (u: AuthUser) => this.send("passwordChanged", { to: u.email, userId: u.id, name: u.name, link: this.link(ROUTES.login) }),
      invitation: async (d) => {
        // The demo account never sends an email (the invitation is only saved).
        if (d.organizationId && isDemoOrg(this.db, d.organizationId)) return;
        const lang = this.localeFor({ email: d.email });
        const dict = PRODUCT_EMAILS[lang] ?? PRODUCT_EMAILS.fr;
        const role = d.role.split(",")[0].trim();
        // The inviter's or organization's name cannot be repeated (web address, too long...): the email only says
        // "une équipe" ("a team").
        const inviter = safeEmailName(d.inviterName);
        const org = safeEmailName(d.organizationName);
        return this.send("invitation", {
          to: d.email,
          lang,
          link: this.link(`${ROUTES.invitation}/${d.id}`),
          ...(inviter && org ? {} : { template: "invitationTeam" as const }),
          vars: {
            inviter: inviter ?? "",
            org: org ?? "",
            role: dict.roles[role] ?? PRODUCT_EMAILS.fr.roles[role] ?? role,
            date: d.expiresAt.toLocaleDateString(lang, { day: "numeric", month: "long", year: "numeric" }),
          },
        });
      },
    };
  }
}

// ---------- Single-use links ----------

// Hash of a token (never the token itself in the database).
function linkHash(token: string): string {
  return sha256Hex(token);
}

export function linkUsed(db: Db, token: string): boolean {
  return !!db
    .select()
    .from(schema.usedLinks)
    .where(eq(schema.usedLinks.hash, linkHash(token)))
    .get();
}

export function markLinkUsed(db: Db, token: string, kind: string) {
  db.insert(schema.usedLinks)
    .values({ hash: linkHash(token), kind, usedAt: new Date().toISOString() })
    .onConflictDoNothing()
    .run();
}
