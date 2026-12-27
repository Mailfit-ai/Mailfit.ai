import crypto from "node:crypto";
import { DEMO_CLIENT, PRODUCT_BADGE, IDS, TIME } from "../../shared/config.js";
import { withLocale } from "../i18n.js";
import { cleanName, nameKey, orgType, primaryRole, removeMediaFiles, systemContext, tablesWithColumn } from "../accounts/service.js";
import type { Ctx, Services } from "../context.js";
import { schema } from "../db/index.js";
import { recordAudit } from "../accounts/audit.js";
import { invalidateAudience } from "../audience/service.js";
import { invalidateGraph } from "../graph/service.js";
import { installClock } from "./clock.js";
import { isDemoOrg } from "./guard.js";
import { DEMO_LANGS, populate } from "./seed.js";
import { uuidId } from "../lib/ids.js";

// Demo client in an existing organization (`npm run demo:client`): the demo dataset
// (Atelier Nordaline, three months of simulated sends) in one more client workspace. The workspace is listed in
// demo_workspaces BEFORE any integration: simulated connectors, no network call, no email, neither the
// organization's personalization quota nor its AI cap used up, "Demo data" label.
// Nothing else in the organization changes, except its type: a company switches to agency mode (free, with no
// cap on clients) so that the client switcher appears. `--remove` takes the demo client away again (removeDemoClients),
// without switching the organization back.

export interface DemoClientOptions {
  orgId: string;
  name?: string;
  lang?: string;
  reset?: boolean;
  contacts?: number;
  now?: Date;
  log?: (line: string) => void;
}

export interface DemoClientResult {
  created: boolean;
  orgId: string;
  workspaceId: string;
  switchedToAgency: boolean;
  stats: { contacts: number; newsletters: number; sends: number };
}

export class DemoClientError extends Error {}

const db = (s: Pick<Services, "db">) => s.db.$client;

export function demoClients(s: Pick<Services, "db">, orgId: string): { id: string; name: string; teamId: string }[] {
  return db(s)
    .prepare(
      "SELECT w.id, w.name, w.team_id AS teamId FROM demo_workspaces d JOIN workspaces w ON w.id = d.workspace_id WHERE w.org_id = ? ORDER BY w.created_at",
    )
    .all(orgId) as { id: string; name: string; teamId: string }[];
}

function counts(s: Services, workspaceId: string) {
  const q = (sql: string) => (db(s).prepare(sql).get(workspaceId) as { n: number }).n;
  return {
    contacts: q("SELECT COUNT(*) AS n FROM contacts WHERE workspace_id = ?"),
    newsletters: q("SELECT COUNT(*) AS n FROM newsletters WHERE workspace_id = ?"),
    sends: q("SELECT COUNT(*) AS n FROM sends WHERE workspace_id = ?"),
  };
}

// Owner of the organization: on whose behalf the demo is built (they see all clients).
function ownerOf(s: Services, orgId: string): string {
  const members = db(s).prepare('SELECT userId, role FROM "member" WHERE organizationId = ? ORDER BY createdAt').all(orgId) as {
    userId: string;
    role: string;
  }[];
  const owner = members.find((m) => primaryRole(m.role) === "owner");
  if (!owner) throw new DemoClientError(`Organisation sans propriétaire : ${orgId}`);
  return owner.userId;
}

// Deletes a demo client and all its data (like deleting a client, without confirmation
// by name: only a workspace listed in demo_workspaces). One "client.delete" line in the organization's audit log,
// under the removed workspace (its audit lines stay, like those of a deleted client).
async function removeDemoClient(s: Services, workspaceId: string) {
  const w = db(s)
    .prepare("SELECT w.id, w.name, w.team_id AS teamId, w.org_id AS orgId FROM demo_workspaces d JOIN workspaces w ON w.id = d.workspace_id WHERE w.id = ?")
    .get(workspaceId) as { id: string; name: string; teamId: string; orgId: string } | undefined;
  if (!w) throw new DemoClientError(`Pas un client de démonstration : ${workspaceId}`);
  const ctx = systemContext(s, w.id, ownerOf(s, w.orgId))!;
  const files = (db(s).prepare("SELECT storage_key AS k FROM media WHERE workspace_id = ?").all(w.id) as { k: string }[]).map((r) => r.k);
  db(s).transaction(() => {
    for (const t of tablesWithColumn(s, "workspace_id")) {
      // The organization's audit log and counters stay (the demo client writes nothing counted there).
      if (t === "audit_log") continue;
      db(s).prepare(`DELETE FROM "${t}" WHERE workspace_id = ?`).run(w.id);
    }
    db(s).prepare('DELETE FROM "teamMember" WHERE teamId = ?').run(w.teamId);
    db(s).prepare('DELETE FROM "team" WHERE id = ?').run(w.teamId);
    db(s).prepare("DELETE FROM workspaces WHERE id = ?").run(w.id);
    recordAudit(ctx, "client.delete", `${w.name} (démonstration)`);
  })();
  invalidateAudience(w.id);
  invalidateGraph(w.id);
  await removeMediaFiles(ctx, files);
}

// `npm run demo:client -- --org <id> --remove [--dry-run]`: removes the demo client(s) of the organization without
// recreating them. The organization keeps its type (agency or company). Counts are read before the removal.
// Refused when it would leave the organization without any workspace.
export async function removeDemoClients(
  s: Services,
  opts: { orgId: string; dryRun?: boolean; log?: (line: string) => void },
): Promise<{ removed: { id: string; name: string; contacts: number; newsletters: number }[]; dryRun: boolean }> {
  const log = opts.log ?? (() => {});
  const org = db(s).prepare('SELECT id FROM "organization" WHERE id = ?').get(opts.orgId) as { id: string } | undefined;
  if (!org) throw new DemoClientError(`Organisation introuvable : ${opts.orgId}`);
  if (isDemoOrg(s.db, org.id)) throw new DemoClientError("Organisation de démonstration : elle se recrée avec npm run demo -- --reset.");
  const removed = demoClients(s, org.id).map((w) => {
    const c = counts(s, w.id);
    return { id: w.id, name: w.name, contacts: c.contacts, newsletters: c.newsletters };
  });
  const total = (db(s).prepare("SELECT COUNT(*) AS n FROM workspaces WHERE org_id = ?").get(org.id) as { n: number }).n;
  if (removed.length && removed.length >= total)
    throw new DemoClientError("L'organisation n'a pas d'autre espace que la démonstration : rien n'est retiré (elle se retrouverait sans espace).");
  if (!opts.dryRun)
    for (const w of removed) {
      log(`Suppression du client de démonstration « ${w.name} »`);
      await removeDemoClient(s, w.id);
    }
  return { removed, dryRun: !!opts.dryRun };
}

export async function seedDemoClient(s: Services, opts: DemoClientOptions): Promise<DemoClientResult> {
  const log = opts.log ?? (() => {});
  const lang = opts.lang ?? DEMO_LANGS[0];
  if (!(DEMO_LANGS as readonly string[]).includes(lang))
    throw new DemoClientError(`Langue de démonstration non écrite : ${lang} (écrites : ${DEMO_LANGS.join(", ")})`);
  const org = db(s).prepare('SELECT id, name FROM "organization" WHERE id = ?').get(opts.orgId) as { id: string; name: string } | undefined;
  if (!org) throw new DemoClientError(`Organisation introuvable : ${opts.orgId}`);
  if (isDemoOrg(s.db, org.id)) throw new DemoClientError("Organisation de démonstration : elle a déjà ses clients (npm run demo).");
  const name = cleanName(opts.name ?? DEMO_CLIENT.defaultName) || DEMO_CLIENT.defaultName;
  const existing = demoClients(s, org.id);
  if (existing.length && !opts.reset) {
    return { created: false, orgId: org.id, workspaceId: existing[0].id, switchedToAgency: false, stats: counts(s, existing[0].id) };
  }
  for (const w of existing) {
    log(`Suppression du client de démonstration « ${w.name} »`);
    await removeDemoClient(s, w.id);
  }
  const taken = (db(s).prepare("SELECT name FROM workspaces WHERE org_id = ?").all(org.id) as { name: string }[]).some(
    (w) => nameKey(w.name) === nameKey(name),
  );
  if (taken) throw new DemoClientError(`Un client s'appelle déjà « ${name} » dans cette organisation : choisissez un autre nom (--name).`);
  const ownerId = ownerOf(s, org.id);

  // Agency mode: the client switcher and the "Clients" tab only exist for agencies. A company switches to it here
  // only if nobody has the "member" role in it (owners and admins see all clients);
  // otherwise the switch is done in Settings > Organization, which gives each member access to the existing workspace.
  let switchedToAgency = false;
  if (orgType(s, org.id) === "company") {
    const roles = (db(s).prepare('SELECT role FROM "member" WHERE organizationId = ?').all(org.id) as { role: string }[]).map((m) => primaryRole(m.role));
    if (roles.some((r) => r === "member"))
      throw new DemoClientError(
        "L'organisation est en mode entreprise et a des membres : passez-la d'abord en mode agence dans Réglages > Organisation, puis relancez.",
      );
    db(s).prepare("UPDATE org_profiles SET type = 'agency' WHERE org_id = ?").run(org.id);
    switchedToAgency = true;
  }

  // Better Auth team for the new workspace (like creating a client), then the workspace and its "demo" brand.
  const now = new Date().toISOString();
  const teamId = crypto.randomBytes(24).toString("base64url").slice(0, 32);
  const wsId = uuidId("ws", IDS.uuidCharsLong);
  const ref = (opts.now ?? new Date()).getTime();
  db(s).transaction(() => {
    db(s)
      .prepare('INSERT INTO "team" (id, name, memberCount, organizationId, createdAt, updatedAt) VALUES (?, ?, 0, ?, ?, ?)')
      .run(teamId, name, org.id, now, now);
    s.db
      .insert(schema.workspaces)
      .values({
        id: wsId,
        orgId: org.id,
        teamId,
        name,
        fromName: null,
        fromEmail: null,
        replyTo: null,
        createdAt: now,
        timezone: null,
        subscriberRule: null,
        language: lang,
        showBadge: PRODUCT_BADGE.shownByDefault ? 1 : 0,
      })
      .run();
    // Safeguard set before any integration.
    s.db
      .insert(schema.demoWorkspaces)
      .values({ workspaceId: wsId, referenceAt: new Date(ref).toISOString(), contacts: opts.contacts ?? DEMO_CLIENT.contacts, createdAt: now })
      .run();
  })();
  const ownerName = (db(s).prepare('SELECT name FROM "user" WHERE id = ?').get(ownerId) as { name: string } | undefined)?.name ?? "";
  const ctxOf = (id: string): Ctx => ({ ...systemContext(s, id, ownerId)!, userName: ownerName });
  recordAudit(ctxOf(wsId), "client.create", `${name} (démonstration)`);
  if (switchedToAgency) recordAudit(ctxOf(wsId), "org.type", "agency");

  log(`Client de démonstration « ${name} » dans « ${org.name} »`);
  const clock = installClock(ref - 95 * TIME.dayMs);
  try {
    await withLocale(lang, () => populate(s, { wsId, ctxOf, ref, clock, log, extra: [] }));
  } finally {
    clock.restore();
  }
  return { created: true, orgId: org.id, workspaceId: wsId, switchedToAgency, stats: counts(s, wsId) };
}
