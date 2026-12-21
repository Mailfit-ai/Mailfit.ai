import { currentLocale } from "../i18n.js";
import { eq } from "drizzle-orm";
import { NEWSLETTER_LIST } from "../../shared/config.js";
import { ACCOUNT_ERR } from "../../shared/messages.js";
import { T } from "../db/scope.js";
import { UserError, type Ctx } from "../context.js";
import { cleanName, requirePermission } from "../accounts/service.js";
import { recordAudit } from "../accounts/audit.js";
import { getNlRow } from "./service.js";
import { uuidId } from "../lib/ids.js";
import { nowIso } from "../lib/time.js";

// The newsletter list (archives, copy, names). The editor and the send stay in newsletters.ts.

// A free name in the workspace: "Nom", otherwise "Nom (2)", "Nom (3)"... (never ten newsletters with the same
// default name).
export function uniqueNewsletterName(ctx: Ctx, base: string): string {
  const taken = new Set(ctx.scope.all(T.newsletters).map((n) => n.name.trim().toLowerCase()));
  if (!taken.has(base.trim().toLowerCase())) return base;
  for (let n = 2; ; n++) {
    const candidate = ACCOUNT_ERR.numbered.replace("{name}", base).replace("{n}", String(n));
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

// Default name of a new newsletter: today's date, in the interface language.
export function defaultNewsletterName(ctx: Ctx, locale: string = currentLocale()): string {
  const date = ctx.deps.now().toLocaleDateString(locale, { day: "numeric", month: "long" });
  return uniqueNewsletterName(ctx, ACCOUNT_ERR.defaultNewsletterName.replace("{date}", date));
}

export function archivedIds(ctx: Ctx): string[] {
  return ctx.scope.all(T.newsletterArchives).map((a) => a.newsletterId);
}

export function setArchived(ctx: Ctx, id: string, archived: boolean) {
  requirePermission(ctx.role, "editNewsletters");
  const row = getNlRow(ctx, id);
  if (archived) {
    if (!(NEWSLETTER_LIST.archivable as readonly string[]).includes(row.status)) throw new UserError(ACCOUNT_ERR.notArchivable, 409, "notArchivable");
    ctx.scope.insert(T.newsletterArchives, { newsletterId: id, archivedAt: nowIso(), archivedBy: ctx.userId }, { ignoreConflict: true });
    recordAudit(ctx, "newsletter.archive", row.name);
  } else {
    ctx.scope.delete(T.newsletterArchives, eq(T.newsletterArchives.newsletterId, id));
  }
}

// Copy: the brief, the cohorts, the questions, the sender and the written versions. The copy is a brand-new
// draft (no send, no statistics).
export function duplicateNewsletter(ctx: Ctx, id: string) {
  requirePermission(ctx.role, "editNewsletters");
  const row = getNlRow(ctx, id);
  const copyId = uuidId("nl");
  const name = uniqueNewsletterName(ctx, cleanName(ACCOUNT_ERR.copyOf.replace("{name}", row.name).slice(0, 120)));
  ctx.scope.transaction(() => {
    ctx.scope.insert(T.newsletters, {
      ...row,
      id: copyId,
      name,
      status: "draft",
      sentAt: null,
      scheduledAt: null,
      pauseReason: null,
      createdBy: ctx.userId,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    } as never);
    for (const v of ctx.scope.all(T.versions, eq(T.versions.newsletterId, id))) {
      ctx.scope.insert(T.versions, { ...v, id: uuidId("v"), newsletterId: copyId, updatedAt: nowIso() } as never);
    }
  });
  return { id: copyId, name };
}
