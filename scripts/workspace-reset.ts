import { cliServices, arg } from "./cli-services.js";
import { settleAutoInsights } from "../server/graph/ai.js";
import { systemContext } from "../server/accounts/service.js";
import { previewReset, resetWorkspace, RESET_PLAN } from "../server/data/example-reset.js";
import { isDemoWorkspace } from "../server/demo/guard.js";

// Remove the example data from a workspace (or reset it), from the command line.
//   npm run workspace:reset -- --workspace <id>             removes the example data and what derives from it
//   npm run workspace:reset -- --workspace <id> --dry-run   lists the rows per table, deletes nothing
//   npm run workspace:reset -- --workspace <id> --all       also empties the workspace's own content to start from
//                                                           scratch: newsletters, transactional emails and templates (with
//                                                           their send history), workflows with their revisions,
//                                                           addresses, journeys (waiting ones included) and events,
//                                                           names given to fields and events, brand, memory, images
// Always kept: account, organization, members, subscription, API keys, categories, sending settings, event sources,
// automatic send pause, integration requests, logs (audit: one line added), quotas (versions, AI, personalization
// credits), other workspaces, real integrations, real contacts and real exclusions. Table by table: RESET_PLAN in
// server/data/example-reset.ts. Run with the service stopped (deploy/run.sh); restart it afterwards (the server's
// in-memory audiences are read again).

const workspaceId = arg("--workspace");
const dryRun = process.argv.includes("--dry-run");
const all = process.argv.includes("--all");
if (!workspaceId) {
  console.error("Espace manquant : npm run workspace:reset -- --workspace <id> [--dry-run] [--all]");
  process.exit(1);
}
const s = await cliServices();
try {
  const ws = s.db.$client.prepare("SELECT id, name, org_id AS orgId FROM workspaces WHERE id = ?").get(workspaceId) as
    { id: string; name: string; orgId: string } | undefined;
  if (!ws) throw new Error(`Espace introuvable : ${workspaceId}`);
  if (isDemoWorkspace(s.db, ws.id)) throw new Error("Espace de démonstration : il se recrée avec npm run demo:client -- --reset (ou npm run demo -- --reset).");
  const owner = s.db.$client
    .prepare(`SELECT userId FROM "member" WHERE organizationId = ? AND role LIKE '%owner%' ORDER BY createdAt LIMIT 1`)
    .get(ws.orgId) as { userId: string } | undefined;
  const ctx = systemContext(s, ws.id, owner?.userId ?? "system")!;
  const plan = previewReset(ctx, { all });
  console.log(
    `Espace « ${ws.name} » (${ws.id}) : ${plan.present ? "données d'exemple trouvées" : "aucune donnée d'exemple"}${all ? ", remise à zéro demandée (--all)" : ""}.`,
  );
  const rows = Object.entries(plan.tables);
  if (!rows.length && !plan.settings.length) {
    console.log("Rien à supprimer.");
  } else {
    for (const [t, n] of rows) console.log(`  ${t.padEnd(24)} ${String(n).padStart(8)} ligne${n > 1 ? "s" : ""}`);
    if (plan.settings.length) console.log(`  réglages remis à vide : ${plan.settings.join(", ")}`);
    if (plan.files) console.log(`  images effacées du stockage : ${plan.files}`);
    // Kept: the `keep` tables, and without --all the content tables that only `all` empties.
    const kept = Object.entries(RESET_PLAN).filter(([t, r]) => "keep" in r || (!all && r.example === "0" && !(t in plan.tables)));
    console.log(`  gardées : ${kept.map(([t]) => t).join(", ")}`);
    if (dryRun) console.log("Essai (--dry-run) : rien n'a été supprimé.");
    else {
      const done = await resetWorkspace(ctx, { all });
      console.log(`Supprimé : ${Object.values(done.tables).reduce((a, b) => a + b, 0)} lignes. Redémarrez le service pour vider ses caches.`);
    }
  }
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
} finally {
  await settleAutoInsights();
  s.db.$client.close();
}
