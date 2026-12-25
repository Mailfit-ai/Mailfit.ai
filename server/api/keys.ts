import { guardDemo } from "../demo/guard.js";
import crypto from "node:crypto";
import net from "node:net";
import { and, desc, eq, isNull } from "drizzle-orm";
import { API, API_SCOPES, type ApiScope } from "../../shared/config.js";
import { API_ERR, AUTOMATION_ERR } from "../../shared/messages.js";
import { featureEnabled } from "../accounts/features.js";
import { schema } from "../db/index.js";
import { Scope, T } from "../db/scope.js";
import { UserError, type Ctx, type Services } from "../context.js";
import { BudgetedProvider, reserveAiCall } from "../ai/budget.js";
import { accessibleWorkspaces, memberships, orgType, primaryRole } from "../accounts/service.js";
import { recordAudit } from "../accounts/audit.js";
import { tokenId } from "../lib/ids.js";
import { nowIso } from "../lib/time.js";
import { sha256Hex } from "../lib/hash.js";

// API keys of a workspace (CONCEPTION.md "API et MCP").
// - Shown ONCE, at creation; only the SHA-256 hash is kept, with a readable prefix.
// - Constant-time comparison; a revoked key never works again.
// - The key acts on behalf of the person who created it, with that person's current role in the organization:
//   a key never does what this person could not do in the interface.

type KeyRow = typeof schema.apiKeys.$inferSelect;

function hashKey(secret: string): string {
  return sha256Hex(secret);
}

function view(r: KeyRow) {
  return {
    id: r.id,
    name: r.name,
    prefix: r.prefix,
    scopes: JSON.parse(r.scopes) as ApiScope[],
    createdAt: r.createdAt,
    lastUsedAt: r.lastUsedAt,
    revokedAt: r.revokedAt,
    // Optional restrictions: allowed templates, allowed IP addresses (null: no restriction).
    templateIds: r.templateIds ? (JSON.parse(r.templateIds) as string[]) : null,
    allowedIps: r.allowedIps ? (JSON.parse(r.allowedIps) as string[]) : null,
  };
}

// IP address or range (CIDR) allowed for a key.
function parseIpRule(v: string): { ip: string; prefix: number | null; family: "ipv4" | "ipv6" } | null {
  const [ip, p] = v.trim().split("/");
  const fam = net.isIP(ip);
  if (!fam) return null;
  const max = fam === 4 ? 32 : 128;
  const prefix = p === undefined ? null : Number(p);
  if (prefix !== null && (!Number.isInteger(prefix) || prefix < 0 || prefix > max)) return null;
  return { ip, prefix, family: fam === 4 ? "ipv4" : "ipv6" };
}

export function ipAllowed(rules: readonly string[], ip: string | null | undefined): boolean {
  if (!ip) return false;
  const addr = ip.startsWith("::ffff:") && net.isIPv4(ip.slice(7)) ? ip.slice(7) : ip;
  const fam = net.isIP(addr);
  if (!fam) return false;
  const list = new net.BlockList();
  for (const r of rules) {
    const x = parseIpRule(r);
    if (!x) continue;
    if (x.prefix === null) list.addAddress(x.ip, x.family);
    else list.addSubnet(x.ip, x.prefix, x.family);
  }
  return list.check(addr, fam === 4 ? "ipv4" : "ipv6");
}

function cleanIps(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return null;
  const list = (Array.isArray(raw) ? raw : String(raw).split(/[\s,;]+/)).map((x) => String(x).trim()).filter(Boolean);
  if (!list.length) return null;
  for (const ip of list) if (!parseIpRule(ip)) throw new UserError(AUTOMATION_ERR.ipInvalid.replace("{ip}", ip.slice(0, 60)), 400, "ipInvalid");
  return [...new Set(list)].slice(0, API.keyAllowedIpsMax);
}

function cleanTemplateIds(ctx: Ctx, raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return null;
  const list = (Array.isArray(raw) ? raw : []).map(String).filter(Boolean);
  if (!list.length) return null;
  for (const id of list) if (!ctx.scope.one(T.apiModels, eq(T.apiModels.id, id))) throw new UserError(API_ERR.notFound, 404, "notFound");
  return [...new Set(list)].slice(0, API.keyTemplatesMax);
}
function assertManager(ctx: Ctx) {
  if (!API.manageRoles.includes(ctx.role)) throw new UserError(API_ERR.keyManage, 403, "forbidden");
}

export function listApiKeys(ctx: Ctx) {
  assertManager(ctx);
  return ctx.scope.all(T.apiKeys, undefined, [desc(T.apiKeys.createdAt)]).map(view);
}

export async function createApiKey(ctx: Ctx, input: { name?: unknown; scopes?: unknown; templateIds?: unknown; allowedIps?: unknown }) {
  assertManager(ctx);
  // Permissions of a reserved feature (modeles): only if the organization has the feature.
  const allowed: ApiScope[] = [];
  for (const sc of API_SCOPES) {
    const f = API.featureScopes[sc];
    if (!f || (await featureEnabled(ctx, ctx.orgId, f))) allowed.push(sc);
  }
  const name = String(input.name ?? "")
    .replace(/[\u0000-\u001f]/g, "")
    .trim()
    .slice(0, API.keyNameChars);
  if (!name) throw new UserError(API_ERR.keyName, 400, "keyName");
  const asked = Array.isArray(input.scopes) ? input.scopes.map(String) : [];
  const scopes = allowed.filter((s) => asked.includes(s));
  if (scopes.length === 0) throw new UserError(API_ERR.keyScopes, 400, "keyScopes");
  const active = ctx.scope.all(T.apiKeys, isNull(T.apiKeys.revokedAt)).length;
  if (active >= API.maxKeysPerWorkspace) throw new UserError(API_ERR.keyLimit, 409, "keyLimit");
  // Restrictions reserved to a feature (API.featureKeyRestrictions): ignored without it, like its permissions.
  const restriction = async (k: keyof typeof API.featureKeyRestrictions) => featureEnabled(ctx, ctx.orgId, API.featureKeyRestrictions[k]);
  const allowedIps = (await restriction("allowedIps")) ? cleanIps(input.allowedIps) : null;
  const templateIds = (await restriction("templateIds")) ? cleanTemplateIds(ctx, input.templateIds) : null;
  const secret = `${API.keyPrefix}${crypto.randomBytes(API.keyRandomBytes).toString("base64url")}`;
  const id = tokenId("key");
  ctx.scope.insert(T.apiKeys, {
    id,
    orgId: ctx.orgId,
    createdBy: ctx.userId,
    name,
    prefix: secret.slice(0, API.keyVisibleChars),
    hash: hashKey(secret),
    scopes: JSON.stringify(scopes),
    createdAt: nowIso(),
    lastUsedAt: null,
    revokedAt: null,
    templateIds: templateIds ? JSON.stringify(templateIds) : null,
    allowedIps: allowedIps ? JSON.stringify(allowedIps) : null,
  });
  recordAudit(
    ctx,
    "api.key.create",
    // Public names of the permissions (read, write...), as in Settings > API and MCP.
    `${name} (${scopes.map((x) => API.publicScopes[x as ApiScope] ?? x).join(", ")}${templateIds ? `, ${templateIds.length} templates` : ""}${allowedIps ? `, IP ${allowedIps.join(" ")}` : ""})`,
  );
  // The full key appears only here, never in another response nor in the log.
  return { ...view(ctx.scope.one(T.apiKeys, eq(T.apiKeys.id, id))!), key: secret };
}

export function revokeApiKey(ctx: Ctx, id: string) {
  assertManager(ctx);
  const row = ctx.scope.one(T.apiKeys, eq(T.apiKeys.id, String(id)));
  if (!row) throw new UserError(API_ERR.notFound, 404, "notFound");
  if (!row.revokedAt) ctx.scope.update(T.apiKeys, { revokedAt: nowIso() }, eq(T.apiKeys.id, row.id));
  recordAudit(ctx, "api.key.revoke", row.name);
  return view(ctx.scope.one(T.apiKeys, eq(T.apiKeys.id, row.id))!);
}

// Key read from the Authorization: Bearer … header (never from the URL nor from a cookie).
export function bearerOf(header: string | string[] | undefined): string | null {
  const h = Array.isArray(header) ? header[0] : header;
  const m = /^Bearer\s+(\S+)$/i.exec(String(h ?? "").trim());
  return m ? m[1] : null;
}

const KEY_SHAPE = new RegExp(`^${API.keyPrefix}[A-Za-z0-9_-]{16,128}$`);

// Lookup by hash (unique index), then constant-time comparison of the hashes.
export function findKey(s: Pick<Services, "db">, secret: string): KeyRow | null {
  if (!KEY_SHAPE.test(secret)) return null;
  const hash = hashKey(secret);
  const row = s.db
    .select()
    .from(schema.apiKeys)
    .where(and(eq(schema.apiKeys.hash, hash), isNull(schema.apiKeys.revokedAt))!)
    .get();
  if (!row) return null;
  const a = Buffer.from(row.hash, "hex");
  const b = Buffer.from(hash, "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return row;
}

// Context of a request made with a key: the key's workspace, the current role of its creator.
// null: the person is no longer a member, or no longer has access to this workspace (unusable key).
export function keyContext(s: Services, key: KeyRow): Ctx | null {
  const member = memberships(s, key.createdBy).find((m) => m.organizationId === key.orgId);
  if (!member) return null;
  const role = primaryRole(member.role);
  const workspace = accessibleWorkspaces(s, key.createdBy, key.orgId, role, orgType(s, key.orgId)).find((w) => w.id === key.workspaceId);
  if (!workspace) return null;
  const user = s.db.$client.prepare('SELECT name FROM "user" WHERE id = ?').get(key.createdBy) as { name: string } | undefined;
  const orgId = key.orgId;
  // A key of a demo workspace gets the same safeguard as the interface
  // (simulators only, network cut off, no product email).
  return guardDemo({
    ...s,
    // Each AI call is counted in the organization's monthly cap, as in the interface.
    ai: new BudgetedProvider(s.ai, (task) => reserveAiCall(s.db, { orgId, workspaceId: workspace.id, task, now: s.deps.now() }), {
      userId: key.createdBy,
      orgId,
      workspaceId: workspace.id,
    }),
    scope: new Scope(s.db, workspace.id),
    userId: key.createdBy,
    userName: user?.name ?? "",
    orgId,
    orgType: orgType(s, orgId),
    role,
    workspace,
  });
}

// Last use dated, written at most once per API.lastUsedEveryMs.
export function touchKey(s: Pick<Services, "db">, key: KeyRow, now: Date) {
  if (key.lastUsedAt && now.getTime() - Date.parse(key.lastUsedAt) < API.lastUsedEveryMs) return;
  s.db.update(schema.apiKeys).set({ lastUsedAt: now.toISOString() }).where(eq(schema.apiKeys.id, key.id)).run();
}

export type { KeyRow };
