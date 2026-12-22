import { FIELD_NAMES } from "../../shared/messages.js";
import { EXTRA_ERR } from "../../shared/messages.js";
import { asc, eq } from "drizzle-orm";
import { ACCOUNT_ERR, ERR } from "../../shared/messages.js";
import { normalizeEmail } from "../cohorts/profiles.js";
import { T } from "../db/scope.js";
import { UserError, type Ctx } from "../context.js";
import { requirePermission } from "../accounts/service.js";
import { invalidateAudience } from "../audience/service.js";
import { LIMITS } from "../../shared/config.js";
import { isValidDomainPattern } from "./filter.js";
import { uuidId } from "../lib/ids.js";
import { nowIso } from "../lib/time.js";

// Entered by the team: email, domain, unsubscribed. Added by notifications: bounced, complained.
const KINDS = ["email", "domain", "unsubscribed"] as const;
/** @public All kinds of exclusion, source of the type of the kind parameter. */
export const ALL_KINDS = [...KINDS, "bounced", "complained"] as const;

export function listExclusions(ctx: Ctx) {
  return ctx.scope.all(T.exclusions, undefined, [asc(T.exclusions.createdAt)]);
}

export function addExclusionRows(ctx: Ctx, kind: (typeof ALL_KINDS)[number], values: string[], reason = ""): number {
  let added = 0;
  ctx.scope.transaction(() => {
    for (const raw of values) {
      const value = raw.trim().toLowerCase();
      if (!value) continue;
      added += ctx.scope.insert(T.exclusions, { id: uuidId("ex"), kind, value, reason: reason || null, createdAt: nowIso() }, { ignoreConflict: true });
    }
  });
  return added;
}

export function addExclusions(ctx: Ctx, kind: string, values: string[], reason = "") {
  requirePermission(ctx.role, "manageExclusions");
  if (!(KINDS as readonly string[]).includes(kind)) throw new UserError(ERR.unknownExclusion);
  if (!Array.isArray(values) || values.length > LIMITS.exclusionsPerRequest) throw new UserError(`${ERR.tooLong}${FIELD_NAMES.values}`);
  const invalid: string[] = [];
  for (const raw of values) {
    const v = String(raw ?? "").trim();
    if (!v) continue;
    if (v.length > LIMITS.exclusionValueChars) throw new UserError(`${ERR.tooLong}${v.slice(0, 40)}`);
    // An address must be one; a domain has at least one dot ("exemple.fr",
    // "exemple.*"). A domain pattern is validated on entry: never an expression that is costly to evaluate.
    if (kind !== "domain" && !normalizeEmail(v)) invalid.push(v);
    if (kind === "domain" && (!isValidDomainPattern(v) || !v.includes("."))) invalid.push(v);
  }
  if (invalid.length) {
    const label = kind === "domain" ? ACCOUNT_ERR.invalidExclusionDomain : ACCOUNT_ERR.invalidExclusionEmail;
    throw new UserError(
      EXTRA_ERR.invalidList.replace("{label}", label).replace(
        "{values}",
        `${invalid
          .slice(0, 3)
          .map((v) => v.slice(0, 60))
          .join(", ")}${invalid.length > 3 ? "…" : ""}`,
      ),
      400,
      kind === "domain" ? "domainPattern" : "invalidEmail",
    );
  }
  // An address already excluded (unsubscribed, bounced, complained or entered) does not come back
  // a second time under another type.
  const existing = new Set(
    listExclusions(ctx)
      .filter((e) => (kind === "domain" ? e.kind === "domain" : e.kind !== "domain"))
      .map((e) => e.value),
  );
  const fresh = [...new Set(values.map((v) => String(v).trim().toLowerCase()).filter(Boolean))].filter((v) => !existing.has(v));
  const added = addExclusionRows(
    ctx,
    kind as (typeof KINDS)[number],
    fresh,
    String(reason ?? "")
      .trim()
      .slice(0, LIMITS.nameChars),
  );
  invalidateAudience(ctx.workspace.id);
  return { added, skipped: values.filter((v) => String(v).trim()).length - added };
}

// An unsubscribe (coming from the newsletter software or entered) is never deleted, neither through the interface
// nor through the API: only the person can resubscribe (at the provider, or on our page in direct send).
export function deleteExclusion(ctx: Ctx, id: string) {
  requirePermission(ctx.role, "manageExclusions");
  const row = ctx.scope.one(T.exclusions, eq(T.exclusions.id, id));
  if (!row) throw new UserError(ERR.notFound, 404);
  // A complaint ("spam") counts as an unsubscribe: it cannot be deleted either.
  if (row.kind === "unsubscribed" || row.kind === "complained") throw new UserError(ERR.unsubscribedLocked, 403, "unsubscribedLocked");
  ctx.scope.delete(T.exclusions, eq(T.exclusions.id, id));
  invalidateAudience(ctx.workspace.id);
}
