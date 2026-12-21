import { currentLocale } from "../i18n.js";
import { DEFAULT_LOCALE, resolveLocale } from "../../shared/locales.js";
import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import {
  ACCOUNT,
  can,
  DEFAULT_PLAN,
  EMAIL_ABUSE,
  LIMITS,
  ORG_TYPES,
  planOf,
  PRODUCT_BADGE,
  ROLES,
  ROUTES,
  type OrgType,
  type Permission,
  type Role,
  IDS,
  TIME,
} from "../../shared/config.js";
import { ACCOUNT_ERR, EDITION_TEXT, ERR, EXTRA_ERR, FIELD_NAMES } from "../../shared/messages.js";
import { editionAllows } from "../env.js";
import { schema } from "../db/index.js";
import { Scope } from "../db/scope.js";
import { countAudit, recordAudit, type AuditAction } from "./audit.js";
import { orgPlan } from "../billing/quota.js";
import { assertNoRunningSubscription } from "../billing/service.js";
import { BudgetedProvider, reserveAiCall } from "../ai/budget.js";
import { invalidateAudience } from "../audience/service.js";
import { storageOf } from "../media/service.js";
import { UserError, type Ctx, type Services, type WorkspaceInfo } from "../context.js";
// A demo organization only has simulated connectors.
import { guardDemo } from "../demo/guard.js";
import { leaveShowcase, sessionShowcase } from "../demo/showcase.js";
import { noteIdentity } from "../analytics/index.js";
import { uuidId } from "../lib/ids.js";
import { nowIso } from "../lib/time.js";

// Accounts, organizations, workspaces, members and invitations, on top of Better Auth.
// Workspace access rules:
// - owner and administrator see all workspaces of the organization;
// - in a company, a member sees the single workspace;
// - in an agency, a member only sees the workspaces (clients) whose team they belong to.

const newId = (p: string) => uuidId(p, IDS.uuidCharsLong);

export interface SessionInfo {
  sessionId: string;
  userId: string;
  userName: string;
  userEmail: string;
  // The team screen requires a verified address.
  emailVerified?: boolean;
  activeOrganizationId: string | null;
}

export async function readSession(s: Services, headers: Headers): Promise<SessionInfo | null> {
  const res = await s.auth.api.getSession({ headers });
  if (!res) return null;
  // Audience analytics: the person of the request (their events, logs and AI calls).
  noteIdentity({ userId: res.user.id });
  return {
    sessionId: res.session.id,
    userId: res.user.id,
    userName: res.user.name,
    userEmail: res.user.email,
    emailVerified: !!res.user.emailVerified,
    activeOrganizationId: (res.session as { activeOrganizationId?: string | null }).activeOrganizationId ?? null,
  };
}

interface MemberRow {
  id: string;
  organizationId: string;
  userId: string;
  role: string;
}

// API and MCP: exported for the context of an API key (server/api/auth.ts).
export function memberships(s: Pick<Services, "db">, userId: string): MemberRow[] {
  return s.db.$client.prepare('SELECT id, organizationId, userId, role FROM "member" WHERE userId = ? ORDER BY createdAt').all(userId) as MemberRow[];
}

export function primaryRole(role: string): Role {
  // Better Auth accepts multiple roles separated by commas: we keep the strongest.
  const parts = role.split(",").map((r) => r.trim());
  return (ROLES.find((r) => parts.includes(r)) ?? "member") as Role;
}

export function orgType(s: Pick<Services, "db">, orgId: string): OrgType {
  const row = s.db.select().from(schema.orgProfiles).where(eq(schema.orgProfiles.orgId, orgId)).get();
  return (row?.type as OrgType) ?? "company";
}

function orgName(s: Services, orgId: string): string {
  const row = s.db.$client.prepare('SELECT name FROM "organization" WHERE id = ?').get(orgId) as { name: string } | undefined;
  return row?.name ?? "";
}

function toInfo(w: typeof schema.workspaces.$inferSelect): WorkspaceInfo {
  return {
    id: w.id,
    name: w.name,
    teamId: w.teamId,
    fromName: w.fromName,
    fromEmail: w.fromEmail,
    replyTo: w.replyTo,
    language: resolveLocale(w.language) ?? DEFAULT_LOCALE,
  };
}

export function accessibleWorkspaces(s: Pick<Services, "db">, userId: string, orgId: string, role: Role, type: OrgType): WorkspaceInfo[] {
  const all = s.db.select().from(schema.workspaces).where(eq(schema.workspaces.orgId, orgId)).all();
  all.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (role === "owner" || role === "admin") return all.map(toInfo);
  // A company has only one workspace, open to all its members. If an organization
  // switched to company keeps several workspaces, the member stays limited to their teams, as in an agency.
  if (type === "company" && all.length <= 1) return all.map(toInfo);
  const teams = new Set((s.db.$client.prepare('SELECT teamId FROM "teamMember" WHERE userId = ?').all(userId) as { teamId: string }[]).map((r) => r.teamId));
  return all.filter((w) => teams.has(w.teamId)).map(toInfo);
}

export interface AccountState {
  user: { id: string; name: string; email: string };
  organization: { id: string; name: string; type: OrgType } | null;
  role: Role | null;
  workspace: WorkspaceInfo | null;
  workspaces: WorkspaceInfo[];
  organizations: { id: string; name: string }[];
  // The shared showcase is open in this session (read-only).
  showcase?: boolean;
}

// The context of each authenticated request. The ONLY place that chooses the workspace: the one of the
// session, checked against the user's permissions.
export async function resolveContext(s: Services, headers: Headers): Promise<{ ctx: Ctx | null; state: AccountState | null; session: SessionInfo | null }> {
  const session = await readSession(s, headers);
  if (!session) return { ctx: null, state: null, session: null };
  const mine = memberships(s, session.userId);
  const state: AccountState = {
    user: { id: session.userId, name: session.userName, email: session.userEmail },
    organization: null,
    role: null,
    workspace: null,
    workspaces: [],
    organizations: mine.map((m) => ({ id: m.organizationId, name: orgName(s, m.organizationId) })),
  };
  // Showcase opened by this session: its workspace, read-only, whatever the person's own organizations.
  const show = sessionShowcase(s.db, session.sessionId, session.userId);
  if (show) {
    const w = s.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, show.workspaceId)).get()!;
    const workspace = toInfo(w);
    state.organization = { id: show.orgId, name: orgName(s, show.orgId), type: orgType(s, show.orgId) };
    state.role = "owner";
    state.workspaces = [workspace];
    state.workspace = workspace;
    state.showcase = true;
    // AI: the recorded answers of the demo (guardDemo), nothing counted against anyone.
    const ctx: Ctx = guardDemo({
      ...s,
      scope: new Scope(s.db, workspace.id),
      userId: session.userId,
      userName: session.userName,
      orgId: show.orgId,
      orgType: state.organization.type,
      role: "owner",
      workspace,
    });
    return { ctx: { ...ctx, showcase: true }, state, session };
  }
  // The active organization, else the last one opened, else the first where a workspace is
  // accessible. A member removed from all their clients in an organization does not stay stuck there.
  const lastOrg = s.db.select().from(schema.userPrefs).where(eq(schema.userPrefs.userId, session.userId)).get()?.lastOrgId;
  const ordered = [
    ...mine.filter((m) => m.organizationId === session.activeOrganizationId),
    ...mine.filter((m) => m.organizationId !== session.activeOrganizationId && m.organizationId === lastOrg),
    ...mine.filter((m) => m.organizationId !== session.activeOrganizationId && m.organizationId !== lastOrg),
  ];
  const member =
    ordered.find((m) => accessibleWorkspaces(s, session.userId, m.organizationId, primaryRole(m.role), orgType(s, m.organizationId)).length > 0) ?? ordered[0];
  if (!member) return { ctx: null, state, session };
  if (member.organizationId !== session.activeOrganizationId) {
    await s.auth.api.setActiveOrganization({ headers, body: { organizationId: member.organizationId } });
  }
  const role = primaryRole(member.role);
  const type = orgType(s, member.organizationId);
  const workspaces = accessibleWorkspaces(s, session.userId, member.organizationId, role, type);
  state.organization = { id: member.organizationId, name: orgName(s, member.organizationId), type };
  state.role = role;
  state.workspaces = workspaces;
  const chosen = s.db.select().from(schema.sessionWorkspaces).where(eq(schema.sessionWorkspaces.sessionId, session.sessionId)).get();
  const workspace = workspaces.find((w) => w.id === chosen?.workspaceId) ?? workspaces[0] ?? null;
  state.workspace = workspace;
  if (!workspace) return { ctx: null, state, session };
  const orgId = member.organizationId;
  noteIdentity({ userId: session.userId, orgId, workspaceId: workspace.id });
  const ctx: Ctx = guardDemo({
    ...s,
    // Each AI call of this request is counted in the organization's monthly cap.
    ai: new BudgetedProvider(s.ai, (task) => reserveAiCall(s.db, { orgId, workspaceId: workspace.id, task, now: s.deps.now() }), {
      userId: session.userId,
      orgId,
      workspaceId: workspace.id,
    }),
    scope: new Scope(s.db, workspace.id),
    userId: session.userId,
    userName: session.userName,
    orgId: member.organizationId,
    orgType: type,
    role,
    workspace,
  });
  return { ctx, state, session };
}

// Context without a request (syncs, demo): one workspace, owner role. Never for a send: a
// send goes out on behalf of a person whose permissions are re-read at that moment (memberContext).
export function systemContext(s: Services, workspaceId: string, userId: string): Ctx | null {
  const w = s.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get();
  if (!w) return null;
  const orgId = w.orgId;
  return guardDemo({
    ...s,
    ai: new BudgetedProvider(s.ai, (task) => reserveAiCall(s.db, { orgId, workspaceId, task, now: s.deps.now() }), { userId, orgId, workspaceId }),
    scope: new Scope(s.db, workspaceId),
    userId,
    userName: "",
    orgId,
    orgType: orgType(s, orgId),
    role: "owner",
    workspace: toInfo(w),
  });
}

// Context without a request on behalf of a specific person (send scheduled at the set time, following waves): their
// permissions are re-read NOW. Null if they are no longer a member of the workspace's organization, if the workspace
// is no longer accessible to them, or if their role no longer allows sending.
// Recipients of a product email about a workspace (send alerts): the remembered person (who launched
// or scheduled the send) if still a member of the organization AND still sees this workspace; else the
// owners and administrators of the organization. Never someone who no longer has access to the workspace.
export function seesWorkspace(s: Pick<Services, "db">, userId: string, workspaceId: string): boolean {
  const w = s.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get();
  const member = w ? memberships(s, userId).find((m) => m.organizationId === w.orgId) : undefined;
  return !!w && !!member && accessibleWorkspaces(s, userId, w.orgId, primaryRole(member.role), orgType(s, w.orgId)).some((x) => x.id === workspaceId);
}

export function workspaceMailRecipients(
  s: Pick<Services, "db">,
  workspaceId: string,
  userId: string | null | undefined,
): { id: string; name: string; email: string }[] {
  const w = s.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get();
  if (!w) return [];
  const user = (id: string) =>
    s.db.$client.prepare('SELECT id, name, email FROM "user" WHERE id = ?').get(id) as { id: string; name: string; email: string } | undefined;
  if (userId && seesWorkspace(s, userId, workspaceId)) {
    const u = user(userId);
    if (u) return [u];
  }
  const managers = (
    s.db.$client.prepare('SELECT userId, role FROM "member" WHERE organizationId = ? ORDER BY createdAt').all(w.orgId) as { userId: string; role: string }[]
  )
    .filter((m) => primaryRole(m.role) === "owner" || primaryRole(m.role) === "admin")
    .map((m) => user(m.userId))
    .filter((u): u is { id: string; name: string; email: string } => !!u);
  return [...new Map(managers.map((u) => [u.id, u])).values()];
}

export function memberContext(s: Services, workspaceId: string, userId: string | null | undefined): Ctx | null {
  if (!userId) return null;
  const w = s.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get();
  if (!w) return null;
  const member = memberships(s, userId).find((m) => m.organizationId === w.orgId);
  if (!member) return null;
  const role = primaryRole(member.role);
  if (!can(role, "sendNewsletters")) return null;
  const type = orgType(s, w.orgId);
  const workspace = accessibleWorkspaces(s, userId, w.orgId, role, type).find((x) => x.id === workspaceId);
  if (!workspace) return null;
  const orgId = w.orgId;
  return guardDemo({
    ...s,
    ai: new BudgetedProvider(s.ai, (task) => reserveAiCall(s.db, { orgId, workspaceId, task, now: s.deps.now() }), { userId, orgId, workspaceId }),
    scope: new Scope(s.db, workspaceId),
    userId,
    userName: "",
    orgId,
    orgType: type,
    role,
    workspace,
  });
}

export function requirePermission(role: Role | null, p: Permission) {
  if (!can(role, p)) throw new UserError(ERR.forbidden, 403, "forbidden");
}

// A typed name (organization, client, newsletter, integration): cleaned and bounded.
export function cleanName(raw: unknown, field: string = FIELD_NAMES.name): string {
  const v = String(raw ?? "").trim();
  if (v.length > LIMITS.nameChars) throw new UserError(`${ERR.tooLong}${field}`);
  return v;
}

function slugFor(name: string): string {
  const base = name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 30);
  return `${base || "org"}-${crypto.randomBytes(3).toString("hex")}`;
}

function insertWorkspace(s: Services, orgId: string, teamId: string, name: string): WorkspaceInfo {
  const row = {
    id: newId("ws"),
    orgId,
    teamId,
    name,
    fromName: null,
    fromEmail: null,
    replyTo: null,
    createdAt: nowIso(),
    timezone: null,
    subscriberRule: null,
    language: currentLocale() as string | null,
    showBadge: PRODUCT_BADGE.shownByDefault ? 1 : 0,
  };
  s.db.insert(schema.workspaces).values(row).run();
  return toInfo(row);
}

function setActiveWorkspace(s: Services, sessionId: string, workspaceId: string) {
  s.db
    .insert(schema.sessionWorkspaces)
    .values({ sessionId, workspaceId, updatedAt: nowIso() })
    .onConflictDoUpdate({ target: schema.sessionWorkspaces.sessionId, set: { workspaceId, updatedAt: nowIso() } })
    .run();
}

// Creation of the organization right after sign-up: company (one workspace) or agency (one workspace
// per client, the first client named at sign-up).
export async function createOrganization(s: Services, headers: Headers, input: { name: string; type: string; firstWorkspaceName?: string }) {
  const session = await readSession(s, headers);
  if (!session) throw new UserError(ERR.unauthenticated, 401);
  const type = (ORG_TYPES as readonly string[]).includes(input.type) ? (input.type as OrgType) : "company";
  // Local edition: one organization for the whole installation, never an agency.
  if (type === "agency" && !editionAllows("agencyMode")) throw new UserError(EDITION_TEXT.agencyUnavailable, 403, "agencyUnavailable");
  if (!editionAllows("multipleOrganizations") && organizationCount(s) > 0) throw new UserError(EDITION_TEXT.oneOrganization, 409, "oneOrganization");
  // Cap: an account does not create organizations without limit (each has its quota).
  const owned = memberships(s, session.userId).filter((m) => primaryRole(m.role) === "owner").length;
  if (owned >= ACCOUNT.maxOwnedOrganizations) throw new UserError(ERR.tooManyOrganizations, 409, "tooManyOrganizations");
  // Only one organization on the free plan per account: the new one starts on the free plan, else refusal.
  const ownedFree = memberships(s, session.userId)
    .filter((m) => primaryRole(m.role) === "owner")
    .filter((m) => planOf(s.db.select().from(schema.orgProfiles).where(eq(schema.orgProfiles.orgId, m.organizationId)).get()?.plan).free).length;
  if (planOf(DEFAULT_PLAN).free && ownedFree >= ACCOUNT.maxFreeOrganizations) throw new UserError(ERR.oneFreeOrganization, 409, "oneFreeOrganization");
  const name = cleanName(input.name) || session.userName;
  const firstWorkspace = cleanName(input.firstWorkspaceName, FIELD_NAMES.client);
  const org = await s.auth.api.createOrganization({ headers, body: { name, slug: slugFor(name) } });
  s.db.insert(schema.orgProfiles).values({ orgId: org.id, type, plan: DEFAULT_PLAN, createdAt: nowIso() }).run();
  // Better Auth creates a default team, carrying the organization's name.
  const teams = (await s.auth.api.listOrganizationTeams({ headers, query: { organizationId: org.id } })) as { id: string; name: string }[];
  const firstName = type === "agency" ? firstWorkspace || name : name;
  if (teams[0] && firstName !== teams[0].name) {
    await s.auth.api.updateTeam({ headers, body: { teamId: teams[0].id, data: { name: firstName } } });
  }
  const ws = insertWorkspace(s, org.id, teams[0].id, firstName);
  setActiveWorkspace(s, session.sessionId, ws.id);
  leaveShowcase(s.db, session.sessionId);
  return { organizationId: org.id, workspaceId: ws.id };
}

function organizationCount(s: Pick<Services, "db">): number {
  // The shared showcase is nobody's organization.
  return (
    s.db.$client.prepare('SELECT COUNT(*) AS n FROM "organization" WHERE id NOT IN (SELECT org_id FROM demo_orgs WHERE dataset IS NOT NULL)').get() as {
      n: number;
    }
  ).n;
}

export async function switchOrganization(s: Services, headers: Headers, organizationId: string) {
  const session = await readSession(s, headers);
  if (!session) throw new UserError(ERR.unauthenticated, 401);
  if (!memberships(s, session.userId).some((m) => m.organizationId === organizationId)) throw new UserError(ERR.notFound, 404);
  await s.auth.api.setActiveOrganization({ headers, body: { organizationId } });
  s.db.delete(schema.sessionWorkspaces).where(eq(schema.sessionWorkspaces.sessionId, session.sessionId)).run();
  // Choosing one of one's organizations leaves the showcase.
  leaveShowcase(s.db, session.sessionId);
  rememberOrganization(s, session.userId, organizationId);
}

// The last organization opened is reopened at the next sign-in.
function rememberOrganization(s: Services, userId: string, orgId: string) {
  s.db
    .insert(schema.userPrefs)
    .values({ userId, lastOrgId: orgId, updatedAt: nowIso() })
    .onConflictDoUpdate({ target: schema.userPrefs.userId, set: { lastOrgId: orgId, updatedAt: nowIso() } })
    .run();
}

export function switchWorkspace(s: Services, state: AccountState, sessionId: string, workspaceId: string) {
  if (!state.workspaces.some((w) => w.id === workspaceId)) throw new UserError(ERR.workspaceNotFound, 404);
  setActiveWorkspace(s, sessionId, workspaceId);
}

export async function updateOrganization(ctx: Ctx, headers: Headers, input: { name?: string; type?: string }) {
  requirePermission(ctx.role, "manageOrganization");
  const name = cleanName(input.name);
  if (input.name !== undefined && !name) throw new UserError(ACCOUNT_ERR.nameRequired);
  if (name && name !== orgName(ctx, ctx.orgId)) {
    await ctx.auth.api.updateOrganization({ headers, body: { organizationId: ctx.orgId, data: { name } } });
    recordAudit(ctx, "org.rename", name);
  }
  if (input.type === "agency" && !editionAllows("agencyMode")) throw new UserError(EDITION_TEXT.agencyUnavailable, 403, "agencyUnavailable");
  if (input.type && (ORG_TYPES as readonly string[]).includes(input.type) && input.type !== ctx.orgType) {
    const workspaces = ctx.db.select().from(schema.workspaces).where(eq(schema.workspaces.orgId, ctx.orgId)).all();
    // Switching to company would open all clients to all members. Refused while more than one
    // remains.
    if (input.type === "company" && workspaces.length > 1) throw new UserError(ACCOUNT_ERR.companyNeedsOneWorkspace, 409, "companyNeedsOneWorkspace");
    if (input.type === "agency") {
      // The single workspace becomes the first client: each member keeps their access there.
      const ws = workspaces[0];
      if (ws) {
        const inTeam = new Set(
          (ctx.db.$client.prepare('SELECT userId FROM "teamMember" WHERE teamId = ?').all(ws.teamId) as { userId: string }[]).map((r) => r.userId),
        );
        const members = ctx.db.$client.prepare('SELECT userId FROM "member" WHERE organizationId = ?').all(ctx.orgId) as { userId: string }[];
        for (const m of members) if (!inTeam.has(m.userId)) await ctx.auth.api.addTeamMember({ headers, body: { teamId: ws.teamId, userId: m.userId } });
      }
    }
    ctx.db.update(schema.orgProfiles).set({ type: input.type }).where(eq(schema.orgProfiles.orgId, ctx.orgId)).run();
    recordAudit(ctx, "org.type", input.type);
  }
}

// ---------- Workspaces (clients of an agency) ----------

export async function createClientWorkspace(ctx: Ctx, headers: Headers, name: string) {
  requirePermission(ctx.role, "manageClients");
  if (!editionAllows("agencyMode")) throw new UserError(EDITION_TEXT.agencyUnavailable, 403, "agencyUnavailable");
  if (ctx.orgType !== "agency") throw new UserError(ERR.agencyOnly, 409);
  const clean = cleanName(name);
  if (!clean) throw new UserError(ACCOUNT_ERR.nameRequired, 400, "nameRequired");
  assertClientNameFree(ctx, clean);
  const team = (await ctx.auth.api.createTeam({ headers, body: { name: clean, organizationId: ctx.orgId } })) as { id: string };
  const ws = insertWorkspace(ctx, ctx.orgId, team.id, clean);
  recordAudit(ctx, "client.create", clean);
  return ws;
}

// Two clients of the same agency do not carry the same name (case and accents ignored).
export function nameKey(v: string) {
  return v
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}
function assertClientNameFree(ctx: Ctx, name: string, exceptId?: string) {
  const taken = ctx.db
    .select()
    .from(schema.workspaces)
    .where(eq(schema.workspaces.orgId, ctx.orgId))
    .all()
    .some((w) => w.id !== exceptId && nameKey(w.name) === nameKey(name));
  if (taken) throw new UserError(ACCOUNT_ERR.clientNameTaken, 409, "clientNameTaken");
}

export async function renameWorkspace(ctx: Ctx, headers: Headers, workspaceId: string, name: string) {
  requirePermission(ctx.role, "manageClients");
  const ws = ctx.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get();
  if (!ws || ws.orgId !== ctx.orgId) throw new UserError(ERR.workspaceNotFound, 404);
  const clean = cleanName(name);
  if (!clean) throw new UserError(ACCOUNT_ERR.nameRequired, 400, "nameRequired");
  assertClientNameFree(ctx, clean, ws.id);
  ctx.db.update(schema.workspaces).set({ name: clean }).where(eq(schema.workspaces.id, ws.id)).run();
  await ctx.auth.api.updateTeam({ headers, body: { teamId: ws.teamId, data: { name: clean } } });
  recordAudit(ctx, "client.rename", clean);
}

// Languages: language of the active workspace. The graph is recomputed in the new language at the next computation.
export function setWorkspaceLanguage(ctx: Ctx, raw: unknown) {
  requirePermission(ctx.role, "manageClients");
  const language = resolveLocale(raw);
  if (!language) throw new UserError(EXTRA_ERR.workspaceLanguage, 400, "localeUnknown");
  ctx.db.update(schema.workspaces).set({ language }).where(eq(schema.workspaces.id, ctx.workspace.id)).run();
  ctx.workspace.language = language;
  return { language };
}

// Deletes a client of an agency and all its data (name typed to confirm).
export async function deleteClientWorkspace(ctx: Ctx, headers: Headers, workspaceId: string, confirmName: string) {
  requirePermission(ctx.role, "manageClients");
  if (ctx.orgType !== "agency") throw new UserError(ERR.agencyOnly, 409);
  const all = ctx.db.select().from(schema.workspaces).where(eq(schema.workspaces.orgId, ctx.orgId)).all();
  const ws = all.find((w) => w.id === workspaceId);
  if (!ws) throw new UserError(ERR.workspaceNotFound, 404);
  if (all.length <= 1) throw new UserError(ACCOUNT_ERR.lastWorkspace, 409, "lastWorkspace");
  if (confirmName.trim() !== ws.name) throw new UserError(ACCOUNT_ERR.confirmClientName, 400, "confirmName");
  const sending = (ctx.db.$client.prepare("SELECT COUNT(*) AS n FROM newsletters WHERE status = 'sending' AND workspace_id = ?").get(ws.id) as { n: number }).n;
  if (sending) throw new UserError(ACCOUNT_ERR.workspaceSending, 409, "workspaceSending");
  await ctx.auth.api.removeTeam({ headers, body: { teamId: ws.teamId, organizationId: ctx.orgId } });
  const db = ctx.db.$client;
  const files = mediaKeys(ctx, [ws.id]);
  db.transaction(() => {
    for (const t of tablesWithColumn(ctx, "workspace_id")) db.prepare(`DELETE FROM "${t}" WHERE workspace_id = ?`).run(ws.id);
    db.prepare('DELETE FROM "teamMember" WHERE teamId = ?').run(ws.teamId);
    db.prepare("DELETE FROM workspaces WHERE id = ?").run(ws.id);
  })();
  invalidateAudience(ws.id);
  await removeMediaFiles(ctx, files);
  recordAudit(ctx, "client.delete", ws.name);
}

// Tables that carry a given column (workspace_id, org_id): the list follows the schema by itself, including
// tables added later. Used for deletions and the export.
export function tablesWithColumn(s: Pick<Services, "db">, column: string): string[] {
  const tables = s.db.$client.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
  return tables
    .map((t) => t.name)
    .filter((t) => t !== "workspaces" && (s.db.$client.prepare(`PRAGMA table_info("${t}")`).all() as { name: string }[]).some((c) => c.name === column));
}

export function listClientWorkspaces(ctx: Ctx) {
  // A restricted member only sees their clients.
  const visible = new Set(accessibleWorkspaces(ctx, ctx.userId, ctx.orgId, ctx.role, ctx.orgType).map((w) => w.id));
  const all = ctx.db
    .select()
    .from(schema.workspaces)
    .where(eq(schema.workspaces.orgId, ctx.orgId))
    .all()
    .filter((w) => visible.has(w.id));
  all.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return all.map((w) => {
    const counts = ctx.db.$client
      .prepare(
        "SELECT (SELECT COUNT(*) FROM newsletters WHERE workspace_id = @id) AS newsletters, (SELECT COUNT(*) FROM connections WHERE workspace_id = @id) AS integrations",
      )
      .get({ id: w.id }) as { newsletters: number; integrations: number };
    return { ...toInfo(w), createdAt: w.createdAt, ...counts };
  });
}

export function updateSenderDefaults(ctx: Ctx, input: { fromName?: string; fromEmail?: string; replyTo?: string }) {
  requirePermission(ctx.role, "editBrand");
  ctx.db
    .update(schema.workspaces)
    .set({
      fromName: cleanName(input.fromName, FIELD_NAMES.sender) || null,
      fromEmail: cleanName(input.fromEmail, FIELD_NAMES.email) || null,
      replyTo: cleanName(input.replyTo, FIELD_NAMES.replyTo) || null,
    })
    .where(eq(schema.workspaces.id, ctx.workspace.id))
    .run();
}

// ---------- Team ----------

export async function listTeam(ctx: Ctx, headers: Headers) {
  const res = (await ctx.auth.api.listMembers({ headers, query: { organizationId: ctx.orgId } })) as {
    members: { id: string; role: string; userId: string; user: { name: string; email: string } }[];
  };
  const teamRows = ctx.db.$client
    .prepare('SELECT tm.userId, tm.teamId FROM "teamMember" tm JOIN "team" t ON t.id = tm.teamId WHERE t.organizationId = ?')
    .all(ctx.orgId) as {
    userId: string;
    teamId: string;
  }[];
  const workspaces = ctx.db.select().from(schema.workspaces).where(eq(schema.workspaces.orgId, ctx.orgId)).all();
  const wsByTeam = new Map(workspaces.map((w) => [w.teamId, w.id]));
  // The email addresses of other members are only shown to the roles that manage the team.
  const showEmails = can(ctx.role, "viewTeamEmails");
  const members = res.members.map((m) => {
    const role = primaryRole(m.role);
    const restricted = ctx.orgType === "agency" && role === "member";
    return {
      id: m.id,
      userId: m.userId,
      name: m.user.name,
      email: showEmails || m.userId === ctx.userId ? m.user.email : "",
      role,
      you: m.userId === ctx.userId,
      // null = all workspaces.
      workspaceIds: restricted
        ? teamRows
            .filter((r) => r.userId === m.userId)
            .map((r) => wsByTeam.get(r.teamId))
            .filter(Boolean)
        : null,
    };
  });
  let invitations: { id: string; email: string; role: string; workspaceId: string | null; expiresAt: string; link: string }[] = [];
  if (can(ctx.role, "manageTeam")) {
    const inv = (await ctx.auth.api.listInvitations({ headers, query: { organizationId: ctx.orgId } })) as {
      id: string;
      email: string;
      role: string;
      status: string;
      teamId?: string | null;
      expiresAt: Date | string;
    }[];
    invitations = inv
      .filter((i) => i.status === "pending" && new Date(i.expiresAt).getTime() > Date.now())
      .map((i) => ({
        id: i.id,
        email: i.email,
        role: primaryRole(i.role),
        workspaceId: i.teamId ? (wsByTeam.get(i.teamId) ?? null) : null,
        expiresAt: new Date(i.expiresAt).toISOString(),
        link: invitationLink(ctx, i.id),
      }));
  }
  return { members, invitations };
}

function invitationLink(s: Services, id: string): string {
  return `${s.runtime.publicUrl}${ROUTES.invitation}/${id}`;
}

// Invitations: each email goes from the product's domain to an address typed by the organization. Cap per
// hour and per day (sends, resends and cancellations counted: an invitation-cancellation cycle does not escape it),
// lower on the free plan; and the inviter's address verified when product emails go out.
const INVITE_ACTIONS: AuditAction[] = ["member.invite", "invitation.resend", "invitation.cancel"];

function assertCanSendInvitation(ctx: Ctx) {
  if (!editionAllows("teamInvitations")) throw new UserError(EDITION_TEXT.invitationsUnavailable, 403, "invitationsUnavailable");
  // Self edition: addresses are never confirmed (signupChecks off), the invitation goes by link.
  if (editionAllows("signupChecks") && ctx.mail?.enabled !== false) {
    const u = ctx.db.$client.prepare('SELECT emailVerified AS v FROM "user" WHERE id = ?').get(ctx.userId) as { v: number | boolean } | undefined;
    if (!u?.v) throw new UserError(ACCOUNT_ERR.verifyEmailFirst, 403, "verifyEmailFirst");
  }
  const lim = orgPlan(ctx.db, ctx.orgId).free ? EMAIL_ABUSE.invitations.free : EMAIL_ABUSE.invitations.paid;
  const now = Date.now();
  const since = (ms: number) => INVITE_ACTIONS.reduce((n, a) => n + countAudit(ctx.db, ctx.orgId, a, new Date(now - ms)), 0);
  if (since(TIME.hourMs) >= lim.perHour || since(TIME.dayMs) >= lim.perDay) throw new UserError(ACCOUNT_ERR.inviteLimit, 429, "inviteLimit");
}

export async function inviteMember(ctx: Ctx, headers: Headers, input: { email: string; role: string; workspaceId?: string | null }) {
  requirePermission(ctx.role, "manageTeam");
  const role = (["admin", "member"] as const).find((r) => r === input.role) ?? "member";
  if (role === "admin") requirePermission(ctx.role, "manageOrganization");
  const email = String(input.email ?? "")
    .trim()
    .toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new UserError(ACCOUNT_ERR.invalidEmail, 400, "invalidEmail");
  let teamId: string | undefined;
  if (ctx.orgType === "agency" && role === "member") {
    const ws = ctx.db
      .select()
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, String(input.workspaceId ?? ctx.workspace.id)))
      .get();
    if (!ws || ws.orgId !== ctx.orgId) throw new UserError(ERR.workspaceNotFound, 404);
    teamId = ws.teamId;
  } else if (ctx.orgType === "company") {
    teamId = ctx.workspace.teamId;
  }
  // Already a member: clear refusal; identical invitation pending: it is resent (same
  // link, new expiry) instead of being silently cancelled.
  const already = ctx.db.$client
    .prepare('SELECT 1 FROM "member" m JOIN "user" u ON u.id = m.userId WHERE m.organizationId = ? AND lower(u.email) = ?')
    .get(ctx.orgId, email);
  if (already) throw new UserError(ACCOUNT_ERR.alreadyMember, 409, "alreadyMember");
  const pending = ctx.db.$client
    .prepare("SELECT id, role, teamId FROM \"invitation\" WHERE organizationId = ? AND lower(email) = ? AND status = 'pending'")
    .get(ctx.orgId, email) as { id: string; role: string; teamId: string | null } | undefined;
  const resend = !!pending && primaryRole(pending.role) === role && (pending.teamId ?? undefined) === teamId;
  assertCanSendInvitation(ctx);
  const inv = (await ctx.auth.api.createInvitation({
    headers,
    body: { email, role, organizationId: ctx.orgId, ...(teamId ? { teamId } : {}), ...(resend ? { resend: true } : {}) },
  })) as { id: string; email: string; expiresAt: Date | string };
  recordAudit(ctx, resend ? "invitation.resend" : "member.invite", `${inv.email} (${role})`);
  return {
    id: inv.id,
    email: inv.email,
    role,
    workspaceId: input.workspaceId ?? null,
    expiresAt: new Date(inv.expiresAt).toISOString(),
    link: invitationLink(ctx, inv.id),
    resent: resend,
    replaced: !!pending && !resend,
  };
}

// Resends a pending invitation (same link, expiry pushed back, email resent).
export async function resendInvitation(ctx: Ctx, headers: Headers, invitationId: string) {
  requirePermission(ctx.role, "manageTeam");
  const inv = ctx.db.$client
    .prepare('SELECT email, role, teamId, status FROM "invitation" WHERE id = ? AND organizationId = ?')
    .get(invitationId, ctx.orgId) as { email: string; role: string; teamId: string | null; status: string } | undefined;
  if (!inv || inv.status !== "pending") throw new UserError(ERR.invitationInvalid, 404);
  const role = primaryRole(inv.role);
  if (role === "admin") requirePermission(ctx.role, "manageOrganization");
  assertCanSendInvitation(ctx);
  const res = (await ctx.auth.api.createInvitation({
    headers,
    body: { email: inv.email, role: role === "owner" ? "admin" : role, organizationId: ctx.orgId, ...(inv.teamId ? { teamId: inv.teamId } : {}), resend: true },
  })) as { id: string; expiresAt: Date | string };
  recordAudit(ctx, "invitation.resend", inv.email);
  return { id: res.id, expiresAt: new Date(res.expiresAt).toISOString(), link: invitationLink(ctx, res.id) };
}

export async function cancelInvitation(ctx: Ctx, headers: Headers, invitationId: string) {
  requirePermission(ctx.role, "manageTeam");
  const own = ctx.db.$client.prepare('SELECT 1 FROM "invitation" WHERE id = ? AND organizationId = ?').get(invitationId, ctx.orgId);
  if (!own) throw new UserError(ERR.invitationInvalid, 404);
  await ctx.auth.api.cancelInvitation({ headers, body: { invitationId } });
  recordAudit(ctx, "invitation.cancel", invitationId);
}

export async function removeMember(ctx: Ctx, headers: Headers, memberId: string) {
  requirePermission(ctx.role, "manageTeam");
  const who = ctx.db.$client
    .prepare('SELECT u.email FROM "member" m JOIN "user" u ON u.id = m.userId WHERE m.id = ? AND m.organizationId = ?')
    .get(memberId, ctx.orgId) as { email: string } | undefined;
  await ctx.auth.api.removeMember({ headers, body: { memberIdOrEmail: memberId, organizationId: ctx.orgId } });
  recordAudit(ctx, "member.remove", who?.email ?? memberId);
}

export async function updateMemberRole(ctx: Ctx, headers: Headers, memberId: string, role: string) {
  requirePermission(ctx.role, "manageOrganization");
  if (!(["admin", "member"] as string[]).includes(role)) throw new UserError(ERR.forbidden, 403);
  await ctx.auth.api.updateMemberRole({ headers, body: { memberId, role: role as "admin" | "member", organizationId: ctx.orgId } });
  recordAudit(ctx, "member.role", `${memberId} (${role})`);
}

// Agency: chooses the clients a member sees (membership in Better Auth teams).
export async function setMemberWorkspaces(ctx: Ctx, headers: Headers, memberId: string, workspaceIds: string[]) {
  requirePermission(ctx.role, "manageClients");
  if (ctx.orgType !== "agency") throw new UserError(ERR.agencyOnly, 409);
  const member = ctx.db.$client.prepare('SELECT userId FROM "member" WHERE id = ? AND organizationId = ?').get(memberId, ctx.orgId) as
    { userId: string } | undefined;
  if (!member) throw new UserError(ERR.notFound, 404);
  const workspaces = ctx.db.select().from(schema.workspaces).where(eq(schema.workspaces.orgId, ctx.orgId)).all();
  const wanted = new Set(workspaceIds);
  const current = new Set(
    (ctx.db.$client.prepare('SELECT teamId FROM "teamMember" WHERE userId = ?').all(member.userId) as { teamId: string }[]).map((r) => r.teamId),
  );
  for (const w of workspaces) {
    if (wanted.has(w.id) && !current.has(w.teamId)) await ctx.auth.api.addTeamMember({ headers, body: { teamId: w.teamId, userId: member.userId } });
    if (!wanted.has(w.id) && current.has(w.teamId)) await ctx.auth.api.removeTeamMember({ headers, body: { teamId: w.teamId, userId: member.userId } });
  }
  recordAudit(ctx, "member.access", memberId);
}

// Public page of an invitation: only what is needed to sign up or sign in.
export function invitationPublicInfo(s: Services, invitationId: string) {
  const inv = s.db.$client
    .prepare(
      'SELECT i.email, i.role, i.status, i.expiresAt, o.name AS orgName FROM "invitation" i JOIN "organization" o ON o.id = i.organizationId WHERE i.id = ?',
    )
    .get(invitationId) as { email: string; role: string; status: string; expiresAt: string | number; orgName: string } | undefined;
  if (!inv || (inv.status !== "pending" && inv.status !== "accepted")) throw new UserError(ERR.invitationInvalid, 404, "invitationInvalid");
  // An expired or already accepted invitation says so, with the organization's name.
  if (inv.status === "accepted") throw new UserError(ERR.invitationInvalid, 410, "invitationAccepted");
  if (new Date(inv.expiresAt).getTime() < Date.now()) return { email: "", role: primaryRole(inv.role), organization: inv.orgName, expired: true };
  return { email: inv.email, role: primaryRole(inv.role), organization: inv.orgName, expired: false };
}

export async function acceptInvitation(s: Services, headers: Headers, invitationId: string) {
  if (!editionAllows("teamInvitations")) throw new UserError(EDITION_TEXT.invitationsUnavailable, 403, "invitationsUnavailable");
  const session = await readSession(s, headers);
  if (!session) throw new UserError(ERR.unauthenticated, 401);
  // Already a member of this organization: the invitation is simply opened.
  const target = s.db.$client.prepare('SELECT organizationId FROM "invitation" WHERE id = ?').get(invitationId) as { organizationId: string } | undefined;
  if (target && memberships(s, session.userId).some((m) => m.organizationId === target.organizationId)) {
    await switchOrganization(s, headers, target.organizationId);
    return;
  }
  const res = (await s.auth.api.acceptInvitation({ headers, body: { invitationId } })) as { invitation: { organizationId: string } };
  await s.auth.api.setActiveOrganization({ headers, body: { organizationId: res.invitation.organizationId } });
  s.db.delete(schema.sessionWorkspaces).where(eq(schema.sessionWorkspaces.sessionId, session.sessionId)).run();
  rememberOrganization(s, session.userId, res.invitation.organizationId);
}

// ---------- Deletions ----------

// Data tables stored per workspace (workspace_id) and tables stored per organization (org_id).
const WORKSPACE_TABLES = [
  "connections",
  "source_records",
  "brand_profiles",
  "newsletters",
  "versions",
  "exclusions",
  "sends",
  "campaign_sends",
  "test_campaigns",
  "campaign_stats",
  "chat_messages",
  "ai_calls",
  "contacts",
  "contact_events",
  "contact_snapshots",
  "unsubscribe_tokens",
  "send_events",
  "webhook_endpoints",
  // Account intelligence and memory.
  "data_maps",
  "levers",
  "memory_items",
  // Versions, single version, per-person send time.
  "newsletter_options",
  "contact_timing",
  "send_plan",
  "holdout_results",
  // Contact graph.
  "graph_traits",
  "graph_meta",
  "graph_runs",
  "graph_contact_traits",
  "graph_names",
  "graph_overrides",
  "graph_insights",
  "graph_rankings",
] as const;
const ORG_TABLES = ["version_usage", "ai_usage", "audit_log", "org_profiles"] as const;

// Deletes the organization and ALL its data (owner only, name typed to confirm).
export async function deleteOrganization(ctx: Ctx, confirmName: string) {
  requirePermission(ctx.role, "manageOrganization");
  if (confirmName.trim() !== orgName(ctx, ctx.orgId)) throw new UserError(ERR.confirmName, 400, "confirmName");
  const workspaces = ctx.db.select().from(schema.workspaces).where(eq(schema.workspaces.orgId, ctx.orgId)).all();
  const ids = workspaces.map((w) => w.id);
  const sending = ids.length
    ? (
        ctx.db.$client
          .prepare(`SELECT COUNT(*) AS n FROM newsletters WHERE status = 'sending' AND workspace_id IN (${ids.map(() => "?").join(",")})`)
          .get(...ids) as { n: number }
      ).n
    : 0;
  if (sending) throw new UserError(ERR.sendingInProgress, 409);
  // A running Stripe subscription is cancelled first (it would keep being billed).
  assertNoRunningSubscription(ctx.db, ctx.orgId);
  const db = ctx.db.$client;
  // Image files: their keys are read before the rows go, then erased from storage.
  const files = mediaKeys(ctx, ids);
  db.transaction(() => {
    for (const id of ids) {
      // All tables stored per workspace, including those added since (list read from the schema).
      for (const t of new Set([...WORKSPACE_TABLES, "session_workspaces", ...tablesWithColumn(ctx, "workspace_id")]))
        db.prepare(`DELETE FROM "${t}" WHERE workspace_id = ?`).run(id);
    }
    db.prepare("DELETE FROM workspaces WHERE org_id = ?").run(ctx.orgId);
    for (const t of new Set([...ORG_TABLES, ...tablesWithColumn(ctx, "org_id")])) db.prepare(`DELETE FROM "${t}" WHERE org_id = ?`).run(ctx.orgId);
    // Subscription state and copied invoices (Stripe keeps the invoices). Already covered by the
    // search for tables with an org_id column; named here so that a rename does not forget them.
    for (const t of ["billing_accounts", "billing_invoices", "billing_events"]) db.prepare(`DELETE FROM "${t}" WHERE org_id = ?`).run(ctx.orgId);
    // Better Auth tables.
    db.prepare('DELETE FROM "teamMember" WHERE teamId IN (SELECT id FROM "team" WHERE organizationId = ?)').run(ctx.orgId);
    db.prepare('DELETE FROM "team" WHERE organizationId = ?').run(ctx.orgId);
    db.prepare('DELETE FROM "invitation" WHERE organizationId = ?').run(ctx.orgId);
    db.prepare('DELETE FROM "member" WHERE organizationId = ?').run(ctx.orgId);
    db.prepare('UPDATE "session" SET activeOrganizationId = NULL WHERE activeOrganizationId = ?').run(ctx.orgId);
    db.prepare('DELETE FROM "organization" WHERE id = ?').run(ctx.orgId);
  })();
  for (const id of ids) invalidateAudience(id);
  await removeMediaFiles(ctx, files);
}

// Storage keys of the images of one or more workspaces.
function mediaKeys(ctx: Ctx, workspaceIds: string[]): string[] {
  if (!workspaceIds.length) return [];
  return (
    ctx.db.$client.prepare(`SELECT storage_key AS k FROM media WHERE workspace_id IN (${workspaceIds.map(() => "?").join(",")})`).all(...workspaceIds) as {
      k: string;
    }[]
  ).map((r) => r.k);
}

// A file that cannot be erased is written to the server log (the data deletion is done).
export async function removeMediaFiles(ctx: Ctx, keys: string[]) {
  const storage = storageOf(ctx);
  for (const k of keys) await storage.remove(k).catch((e: Error) => console.error(`Image ${k} non effacée du stockage : ${e.message}`));
}

// Deletes one's own account. Refused while it owns an organization (to delete first).
export async function deleteAccount(s: Services, headers: Headers, password: string) {
  const session = await readSession(s, headers);
  if (!session) throw new UserError(ERR.unauthenticated, 401);
  if (memberships(s, session.userId).some((m) => primaryRole(m.role) === "owner")) throw new UserError(ERR.ownsOrganizations, 409, "ownsOrganizations");
  const ok = await s.auth.api.verifyPassword({ headers, body: { password } }).catch(() => null);
  if (!ok) throw new UserError(ERR.wrongPassword, 403, "wrongPassword");
  const db = s.db.$client;
  db.transaction(() => {
    db.prepare('DELETE FROM "teamMember" WHERE userId = ?').run(session.userId);
    db.prepare('DELETE FROM "member" WHERE userId = ?').run(session.userId);
    db.prepare('DELETE FROM "invitation" WHERE inviterId = ?').run(session.userId);
    db.prepare('DELETE FROM session_workspaces WHERE session_id IN (SELECT id FROM "session" WHERE userId = ?)').run(session.userId);
    db.prepare('DELETE FROM "session" WHERE userId = ?').run(session.userId);
    db.prepare('DELETE FROM "account" WHERE userId = ?').run(session.userId);
    db.prepare('DELETE FROM "user" WHERE id = ?').run(session.userId);
  })();
}
