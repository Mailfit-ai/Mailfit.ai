import { eq } from "drizzle-orm";
import { DEFAULT_TIMEZONE, FREE_GUARD, planOf } from "../../shared/config.js";
import { platformSpec } from "../../shared/integrations.js";
import { EDITION_TEXT, ERR } from "../../shared/messages.js";
import { editionAllows } from "../env.js";
import { schema } from "../db/index.js";
import { UserError, type Ctx, type Services } from "../context.js";
import { requirePermission, updateSenderDefaults } from "../accounts/service.js";
import { detect, isConsumerDomain, nodeResolver, normalizeDomain } from "../dns/detect.js";
import { domainOf } from "../billing/quota.js";
import { platformRow } from "../connections/service.js";
import { badgeState } from "../render/badge.js";
import { senderReport } from "./deliverability.js";
import { counts, directMode, getRule } from "../subscribers/service.js";
import { webhookInfo } from "./provider-webhooks.js";

// Workspace sending settings (Settings > Sending screen) and free plan protections at sign-up.

export function isDisposableEmail(email: string): boolean {
  const d = domainOf(email);
  return !!d && (FREE_GUARD.disposableDomains as readonly string[]).some((x) => d === x || d.endsWith(`.${x}`));
}

// Does a free organization already exist for the (company) domain of this address?
// Never its name or its members: only yes or no, to offer to request an invitation.
export function domainHasFreeOrganization(s: Services, email: string, userId: string): boolean {
  const d = domainOf(email);
  if (!d || isConsumerDomain(d)) return false;
  const rows = s.db.$client
    .prepare(
      `SELECT DISTINCT p.plan FROM "user" u JOIN "member" m ON m.userId = u.id JOIN org_profiles p ON p.org_id = m.organizationId
       WHERE u.id != ? AND lower(u.email) LIKE ? AND m.role LIKE '%owner%'`,
    )
    .all(userId, `%@${d}`) as { plan: string | null }[];
  return rows.some((r) => planOf(r.plan).free);
}

function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("fr-FR", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export async function sendingSettings(ctx: Ctx) {
  const w = ctx.db.select({ tz: schema.workspaces.timezone }).from(schema.workspaces).where(eq(schema.workspaces.id, ctx.workspace.id)).get();
  const row = platformRow(ctx);
  const spec = row ? platformSpec(row.provider) : undefined;
  const fromEmail = ctx.workspace.fromEmail ?? "";
  return {
    sender: { fromEmail, fromName: ctx.workspace.fromName ?? "", replyTo: ctx.workspace.replyTo ?? "" },
    timezone: w?.tz || DEFAULT_TIMEZONE,
    platform:
      row && spec ? { provider: row.provider, label: row.label, status: row.status, delivery: spec.capabilities.delivery, mode: spec.capabilities.send } : null,
    report: fromEmail ? await senderReport(ctx, fromEmail).catch(() => null) : null,
    direct: directMode(ctx),
    rule: getRule(ctx),
    counts: counts(ctx.scope),
    webhook: webhookInfo(ctx),
    // Product mention (emails and unsubscribe page): locked on the free plan.
    badge: badgeState(ctx.db, ctx.workspace.id, ctx.deps.now()),
  };
}

export async function updateSendingSettings(
  ctx: Ctx,
  input: { timezone?: unknown; sender?: { fromName?: string; fromEmail?: string; replyTo?: string }; badge?: unknown },
) {
  requirePermission(ctx.role, "manageIntegrations");
  if (input.badge !== undefined) {
    if (typeof input.badge !== "boolean") throw new UserError(ERR.badgeInvalid);
    // Free plan: the mention is mandatory, turning it off is refused (never silently ignored).
    if (!input.badge && badgeState(ctx.db, ctx.workspace.id, ctx.deps.now()).locked)
      throw new UserError(editionAllows("removableBadge") ? ERR.badgeLocked : EDITION_TEXT.badgeKept, 403, "badgeLocked");
    ctx.db
      .update(schema.workspaces)
      .set({ showBadge: input.badge ? 1 : 0 })
      .where(eq(schema.workspaces.id, ctx.workspace.id))
      .run();
  }
  if (input.timezone !== undefined) {
    const tz = String(input.timezone);
    if (!isValidTimezone(tz)) throw new UserError(ERR.timezoneInvalid);
    ctx.db.update(schema.workspaces).set({ timezone: tz }).where(eq(schema.workspaces.id, ctx.workspace.id)).run();
  }
  if (input.sender) {
    updateSenderDefaults(ctx, input.sender);
    const w = ctx.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, ctx.workspace.id)).get()!;
    ctx.workspace = { ...ctx.workspace, fromName: w.fromName, fromEmail: w.fromEmail, replyTo: w.replyTo };
  }
  return sendingSettings(ctx);
}

// Onboarding: likely sending software, based on the domain of the sign-up address (or an entered domain).
export async function detectForAccount(ctx: Ctx, domainInput: string | null) {
  const email = ctx.db.$client.prepare('SELECT email FROM "user" WHERE id = ?').get(ctx.userId) as { email: string } | undefined;
  const input = domainInput ?? domainOf(email?.email) ?? "";
  const domain = normalizeDomain(input);
  if (!domain) return { domain: null, consumer: false, candidates: [], partial: false };
  const d = await detect(domain, ctx.deps.dns ?? nodeResolver());
  return d
    ? { domain: d.domain, consumer: d.consumer, candidates: d.candidates, partial: d.partial }
    : { domain, consumer: false, candidates: [], partial: true };
}
