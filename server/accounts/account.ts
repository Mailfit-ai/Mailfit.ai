import { and, desc, eq } from "drizzle-orm";
import { AUTH, DATA_EXPORT, EMAIL_ABUSE, LEGAL, LOCALES, localeOf, PLAN_REQUESTS, PLANS, PRODUCT, ROUTES, TIME } from "../../shared/config.js";
import { ACCOUNT_ERR, ERR } from "../../shared/messages.js";
import { schema } from "../db/index.js";
import { UserError, type Ctx, type Services } from "../context.js";
import { monthOf, orgPlan, quotaState, usageHistory } from "../billing/quota.js";
import { recordAudit } from "./audit.js";
import { RateWindow } from "../security/rate.js";
import { readSession, requirePermission, tablesWithColumn } from "./service.js";
import { uuidId } from "../lib/ids.js";
import { nowIso } from "../lib/time.js";

// Preferences, plan and change requests, data export, email address and password.

// ---------- Preferences (language) ----------

export function getPrefs(s: Services, userId: string) {
  const row = s.db.select().from(schema.userPrefs).where(eq(schema.userPrefs.userId, userId)).get();
  // saved: the person (or the landing page, at sign-up) chose a language.
  return { locale: localeOf(row?.locale) ?? LOCALES.default, saved: !!localeOf(row?.locale) };
}

export function setLocale(s: Services, userId: string, raw: unknown) {
  const locale = localeOf(raw);
  if (!locale) throw new UserError(ACCOUNT_ERR.localeUnknown, 400, "localeUnknown");
  s.db
    .insert(schema.userPrefs)
    .values({ userId, locale, updatedAt: nowIso() })
    .onConflictDoUpdate({ target: schema.userPrefs.userId, set: { locale, updatedAt: nowIso() } })
    .run();
  return { locale };
}

// Language passed by the landing page at sign-up (?lang=): saved for a new account only (never for an address
// that already had an account, whose sign-up gets the same response).
export function saveSignupLocale(s: Services, email: string, raw: unknown) {
  const locale = localeOf(raw);
  if (!locale) return;
  const u = s.db.$client.prepare('SELECT id, createdAt FROM "user" WHERE lower(email) = lower(?)').get(email) as
    { id: string; createdAt: string | number } | undefined;
  if (!u || Date.now() - new Date(u.createdAt).getTime() > TIME.minuteMs) return;
  if (s.db.select().from(schema.userPrefs).where(eq(schema.userPrefs.userId, u.id)).get()) return;
  setLocale(s, u.id, locale);
}

// Sign-up: the screen shows "En créant un compte, vous acceptez les conditions..." ("By creating an account, you
// accept the terms..."). The date and version of the terms (LEGAL.termsVersion) are kept for a new account only,
// like the language above.
export function recordTermsAcceptance(s: Services, email: string) {
  const u = s.db.$client.prepare('SELECT id, createdAt FROM "user" WHERE lower(email) = lower(?)').get(email) as
    { id: string; createdAt: string | number } | undefined;
  if (!u || Date.now() - new Date(u.createdAt).getTime() > TIME.minuteMs) return;
  s.db.insert(schema.termsAcceptances).values({ userId: u.id, version: LEGAL.termsVersion, acceptedAt: nowIso() }).onConflictDoNothing().run();
}

// ---------- Plan ----------

function monthsBack(now: Date, n: number): string[] {
  const out: string[] = [];
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  for (let i = 0; i < n; i++) {
    out.push(monthOf(d));
    d.setUTCMonth(d.getUTCMonth() - 1);
  }
  return out;
}

export function planOverview(ctx: Ctx) {
  const now = ctx.deps.now();
  const plan = orgPlan(ctx.db, ctx.orgId);
  const quota = quotaState(ctx.db, ctx.orgId, now);
  // Usage of the month per workspace: agency, each client's share of the common quota.
  const { byMonth, perWorkspace } = usageHistory(ctx.db, ctx.orgId, monthOf(now));
  const created = (ctx.db.select().from(schema.orgProfiles).where(eq(schema.orgProfiles.orgId, ctx.orgId)).get()?.createdAt ?? nowIso()).slice(0, 7);
  const history = monthsBack(now, PLAN_REQUESTS.historyMonths)
    .filter((m) => m >= created)
    .map((month) => ({ month, used: byMonth.get(month) ?? 0 }));
  const pending = ctx.db
    .select()
    .from(schema.planRequests)
    .where(and(eq(schema.planRequests.orgId, ctx.orgId), eq(schema.planRequests.status, "pending")))
    .get();
  const requests = ctx.db
    .select()
    .from(schema.planRequests)
    .where(eq(schema.planRequests.orgId, ctx.orgId))
    .orderBy(desc(schema.planRequests.createdAt))
    .limit(10)
    .all();
  return {
    plan: plan.id,
    quota,
    history,
    perWorkspace,
    plans: PLANS,
    pending: pending ? { id: pending.id, toPlan: pending.toPlan, fromPlan: pending.fromPlan, createdAt: pending.createdAt } : null,
    requests: requests.map((r) => ({ id: r.id, fromPlan: r.fromPlan, toPlan: r.toPlan, status: r.status, createdAt: r.createdAt })),
  };
}

// No payment for now: the request is recorded and visible, the team handles it (npm run plan).
export function requestPlan(ctx: Ctx, planId: string) {
  requirePermission(ctx.role, "manageOrganization");
  const target = PLANS.find((p) => p.id === planId);
  if (!target) throw new UserError(ACCOUNT_ERR.planUnknown, 400, "planUnknown");
  const current = orgPlan(ctx.db, ctx.orgId);
  if (current.id === target.id) throw new UserError(ACCOUNT_ERR.planSame, 409, "planSame");
  const pending = ctx.db
    .select()
    .from(schema.planRequests)
    .where(and(eq(schema.planRequests.orgId, ctx.orgId), eq(schema.planRequests.status, "pending")))
    .get();
  if (pending) throw new UserError(ACCOUNT_ERR.planPending, 409, "planPending");
  const id = uuidId("pr");
  ctx.db
    .insert(schema.planRequests)
    .values({
      id,
      orgId: ctx.orgId,
      requestedBy: ctx.userId,
      fromPlan: current.id,
      toPlan: target.id,
      status: "pending",
      createdAt: nowIso(),
      updatedAt: nowIso(),
    })
    .run();
  recordAudit(ctx, "plan.request", `${current.id} > ${target.id}`);
  return { id, toPlan: target.id };
}

export function cancelPlanRequest(ctx: Ctx) {
  requirePermission(ctx.role, "manageOrganization");
  const res = ctx.db
    .update(schema.planRequests)
    .set({ status: "cancelled", updatedAt: nowIso() })
    .where(and(eq(schema.planRequests.orgId, ctx.orgId), eq(schema.planRequests.status, "pending")))
    .run();
  if (!res.changes) throw new UserError(ACCOUNT_ERR.noPendingPlan, 404, "noPendingPlan");
  recordAudit(ctx, "plan.cancel", "");
}

// ---------- Export of the organization's data ----------

// Columns never exported: encrypted secrets, tokens, hashes.
const SECRET_COLUMN = /(_enc|secret|token|password|hash|key)$/i;

export function exportData(ctx: Ctx) {
  requirePermission(ctx.role, "manageOrganization");
  const db = ctx.db.$client;
  const workspaces = ctx.db.select().from(schema.workspaces).where(eq(schema.workspaces.orgId, ctx.orgId)).all();
  const ids = workspaces.map((w) => w.id);
  const tables: Record<string, unknown[]> = { workspaces };
  const clean = (rows: Record<string, unknown>[]) => rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !SECRET_COLUMN.test(k))));
  for (const t of tablesWithColumn(ctx, "workspace_id")) {
    if (t === "session_workspaces" || t === "unsubscribe_tokens") continue;
    if (!ids.length) continue;
    const rows = db
      .prepare(`SELECT * FROM "${t}" WHERE workspace_id IN (${ids.map(() => "?").join(",")}) LIMIT ${DATA_EXPORT.maxRowsPerTable}`)
      .all(...ids) as Record<string, unknown>[];
    tables[t] = clean(rows);
  }
  for (const t of tablesWithColumn(ctx, "org_id")) {
    const rows = db.prepare(`SELECT * FROM "${t}" WHERE org_id = ? LIMIT ${DATA_EXPORT.maxRowsPerTable}`).all(ctx.orgId) as Record<string, unknown>[];
    tables[t] = clean(rows);
  }
  tables.members = db
    .prepare('SELECT u.name, u.email, m.role, m.createdAt FROM "member" m JOIN "user" u ON u.id = m.userId WHERE m.organizationId = ?')
    .all(ctx.orgId);
  recordAudit(ctx, "data.export", "");
  return { product: PRODUCT.name, exportedAt: nowIso(), organizationId: ctx.orgId, tables };
}

// ---------- Email address and password ----------

const changeEmailHour = new RateWindow(TIME.hourMs, EMAIL_ABUSE.changeEmailPerHour);
const changeEmailDay = new RateWindow(TIME.dayMs, EMAIL_ABUSE.changeEmailPerDay);

export async function changeEmail(s: Services, headers: Headers, ctx: Ctx | null, newEmail: string) {
  const session = await readSession(s, headers);
  if (!session) throw new UserError(ERR.unauthenticated, 401);
  const email = String(newEmail ?? "")
    .trim()
    .toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > AUTH.emailMaxChars) throw new UserError(ACCOUNT_ERR.invalidEmail, 400, "invalidEmail");
  if (email === session.userEmail.toLowerCase()) throw new UserError(ACCOUNT_ERR.emailSame, 400, "emailSame");
  // MAIL_DRIVER=off: the confirmation link would not go out, the address would never change.
  if (s.mail?.enabled === false) throw new UserError(ERR.productEmailOff, 503, "productEmailOff");
  // Each request sends an email to the typed address: capped per account (per hour and per day).
  if (!changeEmailHour.take(session.userId) || !changeEmailDay.take(session.userId)) throw new UserError(ACCOUNT_ERR.tooManyEmails, 429, "tooManyEmails");
  // Same response whether the address already has an account or not (Better Auth does not tell either).
  await s.auth.api.changeEmail({ headers, body: { newEmail: email, callbackURL: `${ROUTES.app}/reglages/profile?email=changed` } });
  if (ctx) recordAudit(ctx, "account.email", "");
  return { ok: true };
}

export async function changePassword(s: Services, headers: Headers, ctx: Ctx | null, input: { currentPassword?: string; newPassword?: string }) {
  const session = await readSession(s, headers);
  if (!session) throw new UserError(ERR.unauthenticated, 401);
  const next = String(input.newPassword ?? "");
  if (next.length < AUTH.passwordMinLength)
    throw new UserError(ACCOUNT_ERR.passwordTooShort.replace("{n}", String(AUTH.passwordMinLength)), 400, "PASSWORD_TOO_SHORT");
  // The other sessions are closed; the current session is renewed (cookie sent back).
  const res = await s.auth.api.changePassword({
    headers,
    body: { currentPassword: String(input.currentPassword ?? ""), newPassword: next, revokeOtherSessions: true },
    returnHeaders: true,
  });
  await s.mail?.send("passwordChanged", { to: session.userEmail, userId: session.userId, name: session.userName, link: s.mail.link(ROUTES.login) });
  if (ctx) recordAudit(ctx, "account.password", "");
  return res.headers;
}
