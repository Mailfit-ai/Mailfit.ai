import { fromNodeHeaders } from "better-auth/node";
import type { FastifyInstance } from "fastify";
import { AUTH, EMAIL_ABUSE, ROUTES, TIME, localeOf } from "../../shared/config.js";
import { ACCOUNT_ERR, EDITION_TEXT, ERR, FIELD_NAMES } from "../../shared/messages.js";
import { recordTermsAcceptance, saveSignupLocale } from "../accounts/account.js";
import { authRetryMinutes, translateAuthBody } from "../accounts/auth-errors.js";
import { closeSignupAfterFirst, createFirstOrganization, invitationOpenFor, signupOpen } from "../accounts/first-account.js";
import * as accounts from "../accounts/service.js";
import { trackAuth } from "../analytics/http.js";
import { analyticsEnabled } from "../analytics/index.js";
import { type Services, UserError } from "../context.js";
import { editionAllows } from "../env.js";
import { currentLocale } from "../i18n.js";
import { linkUsed, markLinkUsed } from "../mail/product.js";
import { RateWindow } from "../security/rate.js";
import { isDisposableEmail } from "../sending/settings.js";
import { CLIENT_IP_HEADER } from "./auth.js";

// The Better Auth routes, behind an allowlist (AUTH.exposedRoutes), with the checks of the product around them:
// sign-up rules of the edition, sign-in and verification rates, single-use verification links, translated refusals.
// Registered by server/app.ts.

// Exposed Better Auth routes: allowlist from AUTH.exposedRoutes.
function authRouteAllowed(method: string, path: string): boolean {
  return AUTH.exposedRoutes.some((r) => {
    const [m, pattern] = r.split(" ");
    if (m !== method) return false;
    const a = pattern.split("/");
    const b = path.split("/");
    return a.length === b.length && a.every((seg, i) => (seg === "*" ? b[i] !== "" : seg === b[i]));
  });
}

export function registerAuthRoutes(app: FastifyInstance, s: Services, productEmail: boolean) {
  // Sign-in attempts per email address + IP pair (strict) and per email address across all IPs (higher).
  // Counted BEFORE the call: simultaneous attempts do not all pass; given back if nothing was evaluated.
  const signInByEmailIp = new RateWindow(AUTH.signInWindowSeconds * 1000, AUTH.signInMaxAttemptsPerEmailAndIp);
  const signInByEmail = new RateWindow(AUTH.signInWindowSeconds * 1000, AUTH.signInMaxAttemptsPerEmail);
  // Resend of the verification link (an email to the given address): per targeted address and per IP.
  const verifyByEmail = new RateWindow(TIME.hourMs, EMAIL_ABUSE.verificationPerEmailPerHour);
  const verifyByIp = new RateWindow(TIME.hourMs, EMAIL_ABUSE.verificationPerIpPerHour);

  app.route({
    method: ["GET", "POST"],
    url: `${AUTH.basePath}/*`,
    async handler(req, reply) {
      const url = new URL(req.url, s.runtime.publicUrl);
      const path = url.pathname.slice(AUTH.basePath.length);
      if (!authRouteAllowed(req.method, path)) return reply.status(404).send({ error: ERR.notFound });
      const body = (req.body ?? {}) as Record<string, unknown>;
      // MAIL_DRIVER=off: neither a reset link nor a confirmation link can go out.
      if (!productEmail && (AUTH.emailOnlyRoutes as readonly string[]).includes(`${req.method} ${path}`))
        throw new UserError(ERR.productEmailOff, 503, "productEmailOff");
      // Self edition: once the installation has its account, sign-up stays open only to a person invited by it, who
      // comes with the invitation's id (from the link) and the invited address.
      const invitationId = path === "/sign-up/email" && !editionAllows("openSignup") ? String(body.invitationId ?? "") : "";
      if (path === "/sign-up/email" && !editionAllows("openSignup")) delete body.invitationId;
      const invited = !!invitationId && !signupOpen(s) && invitationOpenFor(s, invitationId, String(body.email ?? ""));
      // Local edition: the first account is the only one; its organization is created with it.
      const organizationName = path === "/sign-up/email" && !editionAllows("openSignup") && !invited ? String(body.organizationName ?? "") : null;
      if (path === "/sign-up/email") {
        if (!editionAllows("openSignup")) delete body.organizationName;
        if (!editionAllows("openSignup") && !signupOpen(s) && !invited) throw new UserError(EDITION_TEXT.signupClosed, 403, "signupClosed");
        if (String(body.name ?? "").length > AUTH.nameMaxChars) throw new UserError(`${ERR.tooLong}${FIELD_NAMES.name}`);
        if (String(body.email ?? "").length > AUTH.emailMaxChars) throw new UserError(`${ERR.tooLong}${FIELD_NAMES.email}`);
        // Disposable addresses: no account (free plan multiplied).
        if (editionAllows("signupChecks") && isDisposableEmail(String(body.email ?? ""))) throw new UserError(ERR.disposableEmail, 400, "disposableEmail");
      }
      // Language coming from the landing page (?lang=), removed from the body passed to Better Auth.
      const signupLang = path === "/sign-up/email" ? (body.lang ?? null) : undefined;
      if (signupLang !== undefined) delete body.lang;
      const emailKey =
        path === "/sign-in/email"
          ? String(body.email ?? "")
              .trim()
              .toLowerCase()
          : "";
      if (path === "/send-verification-email" && s.runtime.authRateLimit) {
        const to = String(body.email ?? "")
          .trim()
          .toLowerCase();
        if (!verifyByIp.take(req.ip) || (to && !verifyByEmail.take(to))) throw new UserError(ACCOUNT_ERR.tooManyEmails, 429, "tooManyEmails");
      }
      // Audience analytics: the person signing out (read before the session disappears).
      const priorUserId =
        path === "/sign-out" && analyticsEnabled() ? ((await accounts.readSession(s, fromNodeHeaders(req.headers)).catch(() => null))?.userId ?? null) : null;
      const pairKey = `${emailKey}|${req.ip}`;
      const counted = !!emailKey && s.runtime.authRateLimit;
      if (counted) {
        if (!signInByEmailIp.take(pairKey)) return reply.status(429).send({ error: ERR.tooManyAttempts, code: "TOO_MANY_REQUESTS" });
        if (!signInByEmail.take(emailKey)) {
          signInByEmailIp.release(pairKey);
          return reply.status(429).send({ error: ERR.tooManyAttempts, code: "TOO_MANY_REQUESTS" });
        }
      }
      // A verification link works only once (the signed token also carries its expiry date).
      const verifyToken = path === "/verify-email" ? (url.searchParams.get("token") ?? "") : "";
      if (verifyToken && linkUsed(s.db, verifyToken)) {
        const asked = url.searchParams.get("callbackURL") ?? "";
        const back = asked.startsWith("/") && !asked.startsWith("//") ? asked : ROUTES.login;
        return reply.redirect(`${back}${back.includes("?") ? "&" : "?"}error=TOKEN_USED`);
      }
      const h = fromNodeHeaders(req.headers);
      // The IP address is the one Fastify established, never a header supplied by the browser.
      h.delete(CLIENT_IP_HEADER);
      h.delete("x-forwarded-for");
      h.delete("x-real-ip");
      h.set(CLIENT_IP_HEADER, req.ip);
      const request = new Request(url.toString(), {
        method: req.method,
        headers: h,
        ...(req.body !== undefined && req.method !== "GET" ? { body: JSON.stringify(req.body) } : {}),
      });
      const res = await s.auth.handler(request).catch((e) => {
        if (counted) {
          signInByEmailIp.release(pairKey);
          signInByEmail.release(emailKey);
        }
        throw e;
      });
      // Only a wrong password (401) stays counted.
      if (counted && res.status !== 401) {
        signInByEmailIp.release(pairKey);
        signInByEmail.release(emailKey);
      }
      // Language of the new account: that of the public site (?lang=), else that of the interface doing the sign-up.
      if (signupLang !== undefined && res.status === 200) saveSignupLocale(s, String(body.email ?? ""), localeOf(signupLang) ?? currentLocale());
      if (signupLang !== undefined && res.status === 200 && editionAllows("hostedLegalPages")) recordTermsAcceptance(s, String(body.email ?? ""));
      if (organizationName !== null && res.status === 200) {
        // Two first sign-ups at the same time: the later one is removed and refused.
        if (!closeSignupAfterFirst(s, String(body.email ?? ""))) throw new UserError(EDITION_TEXT.signupClosed, 403, "signupClosed");
        await createFirstOrganization(s, res.headers.getSetCookie?.() ?? [], organizationName);
      }
      const verified = !!verifyToken && res.status >= 300 && res.status < 400 && !(res.headers.get("location") ?? "").includes("error=");
      if (verified) markLinkUsed(s.db, verifyToken, "verifyEmail");
      reply.status(res.status);
      res.headers.forEach((value, key) => {
        if (key.toLowerCase() !== "set-cookie") reply.header(key, value);
      });
      const cookies = res.headers.getSetCookie?.() ?? [];
      if (cookies.length) reply.header("set-cookie", cookies);
      const text = res.body ? await res.text() : null;
      trackAuth(s, { path, status: res.status, text, email: String(body.email ?? ""), priorUserId, verifyToken, verified });
      // Translated Better Auth refusals (never an English message on screen).
      if (text && res.status >= 400) return reply.send(translateAuthBody(text, res.status, authRetryMinutes(res.headers.get("x-retry-after"))));
      return reply.send(text);
    },
  });
}
