import { and, asc, eq, isNull } from "drizzle-orm";
import { CATEGORIES, TRUNCATE } from "../../shared/config.js";
import { CATEGORY_TEXT } from "../../shared/messages.js";
import { T, type Scope } from "../db/scope.js";
import { UserError, type Ctx } from "../context.js";
import { requirePermission } from "../accounts/service.js";
import { invalidateAudience } from "../audience/service.js";
import { uuidId } from "../lib/ids.js";
import { nowIso } from "../lib/time.js";

// Unsubscribe categories of a workspace (direct send): "Promotions", "Nouveautés du produit"...
// - Created, renamed, ordered and archived by the client; none is imposed. With no active category, everything
//   works as before: unsubscribing is total.
// - Every newsletter carries one as soon as the workspace has an active one; otherwise the send is refused.
// - A reader unsubscribes from one category (they no longer receive that category's newsletters) or from everything
//   (exclusions table, unchanged). A category already used (newsletter or unsubscribe) is archived, it is not
//   deleted: its unsubscribes stay in force.

export interface CategoryView {
  id: string;
  name: string;
  description: string;
  position: number;
  archived: boolean;
  // Newsletters that carry it, people unsubscribed from this category.
  newsletters: number;
  unsubscribed: number;
}

const clean = (v: unknown, max: number) =>
  String(v ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

export function activeCategories(scope: Scope) {
  return scope.all(T.categories, isNull(T.categories.archivedAt), [asc(T.categories.position), asc(T.categories.createdAt)]);
}

export function hasCategories(scope: Scope): boolean {
  return activeCategories(scope).length > 0;
}

// A category of THIS workspace (active or archived), otherwise undefined: an identifier from another workspace is not found.
export function categoryOf(scope: Scope, id: string | null | undefined) {
  if (!id) return undefined;
  return scope.one(T.categories, eq(T.categories.id, id));
}

export function listCategories(ctx: Ctx, opts: { archived?: boolean } = {}): CategoryView[] {
  const rows = ctx.scope.all(T.categories, opts.archived ? undefined : isNull(T.categories.archivedAt), [
    asc(T.categories.position),
    asc(T.categories.createdAt),
  ]);
  const used = new Map(
    ctx.scope
      .prepare("SELECT category_id AS c, COUNT(*) AS n FROM newsletters WHERE workspace_id = @ws AND category_id IS NOT NULL GROUP BY category_id")
      .all<{ c: string; n: number }>()
      .map((r) => [r.c, r.n]),
  );
  const unsub = new Map(
    ctx.scope
      .prepare("SELECT category_id AS c, COUNT(*) AS n FROM category_unsubscribes WHERE workspace_id = @ws GROUP BY category_id")
      .all<{ c: string; n: number }>()
      .map((r) => [r.c, r.n]),
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    position: r.position,
    archived: !!r.archivedAt,
    newsletters: used.get(r.id) ?? 0,
    unsubscribed: unsub.get(r.id) ?? 0,
  }));
}

function nameTaken(scope: Scope, name: string, except?: string) {
  return activeCategories(scope).some((c) => c.id !== except && c.name.toLowerCase() === name.toLowerCase());
}

export function createCategory(ctx: Ctx, input: { name?: unknown; description?: unknown }) {
  requirePermission(ctx.role, "editNewsletters");
  const name = clean(input.name, CATEGORIES.nameChars);
  if (!name) throw new UserError(CATEGORY_TEXT.nameRequired, 400, "categoryNameRequired");
  if (nameTaken(ctx.scope, name)) throw new UserError(CATEGORY_TEXT.nameTaken, 409, "categoryNameTaken");
  const active = activeCategories(ctx.scope);
  if (active.length >= CATEGORIES.maxPerWorkspace)
    throw new UserError(CATEGORY_TEXT.tooMany.replace("{max}", String(CATEGORIES.maxPerWorkspace)), 409, "categoryLimit");
  const id = uuidId(CATEGORIES.idPrefix);
  const position = active.reduce((m, c) => Math.max(m, c.position), -1) + 1;
  ctx.scope.insert(T.categories, {
    id,
    name,
    description: clean(input.description, CATEGORIES.descriptionChars),
    position,
    archivedAt: null,
    createdAt: nowIso(),
  });
  return listCategories(ctx).find((c) => c.id === id)!;
}

function mustFind(ctx: Ctx, id: string) {
  const row = categoryOf(ctx.scope, id);
  if (!row) throw new UserError(CATEGORY_TEXT.notFound, 404, "categoryNotFound");
  return row;
}

export function updateCategory(ctx: Ctx, id: string, input: { name?: unknown; description?: unknown; archived?: unknown }) {
  requirePermission(ctx.role, "editNewsletters");
  const row = mustFind(ctx, id);
  const set: Partial<typeof row> = {};
  if (input.name !== undefined) {
    const name = clean(input.name, CATEGORIES.nameChars);
    if (!name) throw new UserError(CATEGORY_TEXT.nameRequired, 400, "categoryNameRequired");
    if (nameTaken(ctx.scope, name, id)) throw new UserError(CATEGORY_TEXT.nameTaken, 409, "categoryNameTaken");
    set.name = name;
  }
  if (input.description !== undefined) set.description = clean(input.description, CATEGORIES.descriptionChars);
  if (input.archived !== undefined) {
    const archive = input.archived === true;
    if (!archive && row.archivedAt) {
      if (activeCategories(ctx.scope).length >= CATEGORIES.maxPerWorkspace)
        throw new UserError(CATEGORY_TEXT.tooMany.replace("{max}", String(CATEGORIES.maxPerWorkspace)), 409, "categoryLimit");
      if (nameTaken(ctx.scope, set.name ?? row.name, id)) throw new UserError(CATEGORY_TEXT.nameTaken, 409, "categoryNameTaken");
    }
    set.archivedAt = archive ? (row.archivedAt ?? nowIso()) : null;
  }
  if (Object.keys(set).length) ctx.scope.update(T.categories, set, eq(T.categories.id, id));
  // An archived category no longer applies to drafts: they will choose another one.
  if (set.archivedAt)
    ctx.scope.prepare("UPDATE newsletters SET category_id = NULL WHERE workspace_id = @ws AND category_id = @c AND status = 'draft'").run({ c: id });
  return listCategories(ctx, { archived: true }).find((c) => c.id === id)!;
}

export function moveCategory(ctx: Ctx, id: string, delta: number) {
  requirePermission(ctx.role, "editNewsletters");
  mustFind(ctx, id);
  const list = activeCategories(ctx.scope);
  const i = list.findIndex((c) => c.id === id);
  const j = i + (delta < 0 ? -1 : 1);
  if (i < 0 || j < 0 || j >= list.length) return listCategories(ctx);
  [list[i], list[j]] = [list[j], list[i]];
  ctx.scope.transaction(() => list.forEach((c, k) => ctx.scope.update(T.categories, { position: k }, eq(T.categories.id, c.id))));
  return listCategories(ctx);
}

// Deletion: only a category never used (no newsletter, no unsubscribe). Otherwise: archive.
export function deleteCategory(ctx: Ctx, id: string) {
  requirePermission(ctx.role, "editNewsletters");
  mustFind(ctx, id);
  const view = listCategories(ctx, { archived: true }).find((c) => c.id === id)!;
  const events =
    ctx.scope.prepare("SELECT COUNT(*) AS n FROM category_events WHERE workspace_id = @ws AND category_id = @c").get<{ n: number }>({ c: id })?.n ?? 0;
  if (view.newsletters || view.unsubscribed || events) throw new UserError(CATEGORY_TEXT.inUse, 409, "categoryInUse");
  ctx.scope.delete(T.categories, eq(T.categories.id, id));
  return { ok: true };
}

// ---------- Newsletter ----------

export function setNewsletterCategory(ctx: Ctx, newsletterId: string, categoryId: string | null) {
  requirePermission(ctx.role, "editNewsletters");
  const row = ctx.scope.one(T.newsletters, eq(T.newsletters.id, newsletterId));
  if (!row) throw new UserError(CATEGORY_TEXT.newsletterNotFound, 404);
  if (row.status !== "draft") throw new UserError(CATEGORY_TEXT.notEditable, 409, "notEditable");
  if (categoryId) {
    const cat = categoryOf(ctx.scope, categoryId);
    if (!cat || cat.archivedAt) throw new UserError(CATEGORY_TEXT.notFound, 404, "categoryNotFound");
  }
  ctx.scope.update(T.newsletters, { categoryId: categoryId || null, updatedAt: nowIso() }, eq(T.newsletters.id, newsletterId));
  return { categoryId: categoryId || null };
}

// Category by its identifier or its name (the assistant refers to it by name). Active ones only.
export function findActiveCategory(scope: Scope, ref: string) {
  const r = String(ref ?? "")
    .trim()
    .toLowerCase();
  if (!r) return undefined;
  const list = activeCategories(scope);
  return list.find((c) => c.id.toLowerCase() === r) ?? list.find((c) => c.name.toLowerCase() === r);
}

// ---------- Readers ----------

export function categoryUnsubscribedEmails(scope: Scope, categoryId: string | null | undefined): Set<string> {
  if (!categoryId) return new Set();
  return new Set(
    scope
      .prepare("SELECT email FROM category_unsubscribes WHERE workspace_id = @ws AND category_id = @c")
      .all<{ email: string }>({ c: categoryId })
      .map((r) => r.email),
  );
}

export function unsubscribedCategoryIds(scope: Scope, email: string): Set<string> {
  return new Set(
    scope
      .prepare("SELECT category_id AS c FROM category_unsubscribes WHERE workspace_id = @ws AND email = @e")
      .all<{ c: string }>({ e: email.trim().toLowerCase() })
      .map((r) => r.c),
  );
}

export function unsubscribeCategory(scope: Scope, email: string, categoryId: string, reason: string): boolean {
  const e = email.trim().toLowerCase();
  const changed = scope.transaction(() => {
    const done = scope.insert(
      T.categoryUnsubscribes,
      { email: e, categoryId, reason: reason.slice(0, TRUNCATE.reasonChars), createdAt: nowIso() },
      { ignoreConflict: true },
    );
    if (done) scope.insert(T.categoryEvents, { email: e, categoryId, action: "unsubscribed", reason: reason.slice(0, TRUNCATE.reasonChars), at: nowIso() });
    return done > 0;
  });
  if (changed) invalidateAudience(scope.workspaceId);
  return changed;
}

export function resubscribeCategory(scope: Scope, email: string, categoryId: string, reason: string): boolean {
  const e = email.trim().toLowerCase();
  const changed = scope.transaction(() => {
    const done = scope.delete(T.categoryUnsubscribes, and(eq(T.categoryUnsubscribes.email, e), eq(T.categoryUnsubscribes.categoryId, categoryId))!);
    if (done) scope.insert(T.categoryEvents, { email: e, categoryId, action: "resubscribed", reason: reason.slice(0, TRUNCATE.reasonChars), at: nowIso() });
    return done > 0;
  });
  if (changed) invalidateAudience(scope.workspaceId);
  return changed;
}

// A person's state per active category (contact record, contacts table).
export function subscriptionsOf(scope: Scope, email: string) {
  const off = unsubscribedCategoryIds(scope, email);
  const at = new Map(
    scope
      .prepare("SELECT category_id AS c, created_at AS at FROM category_unsubscribes WHERE workspace_id = @ws AND email = @e")
      .all<{ c: string; at: string }>({ e: email.trim().toLowerCase() })
      .map((r) => [r.c, r.at]),
  );
  return activeCategories(scope).map((c) => ({ id: c.id, name: c.name, subscribed: !off.has(c.id), unsubscribedAt: at.get(c.id) ?? null }));
}

// For a page of contacts: email -> identifiers of the categories the person has unsubscribed from.
export function categoryUnsubscribesByEmail(scope: Scope, emails: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!emails.length) return out;
  const wanted = new Set(emails);
  for (const r of scope.prepare("SELECT email, category_id AS c FROM category_unsubscribes WHERE workspace_id = @ws").all<{ email: string; c: string }>()) {
    if (!wanted.has(r.email)) continue;
    out.set(r.email, [...(out.get(r.email) ?? []), r.c]);
  }
  return out;
}
