import { cliServices, arg } from "./cli-services.js";
import { settleAutoInsights } from "../server/graph/ai.js";
import { DemoClientError, removeDemoClients, seedDemoClient } from "../server/demo/client.js";
import { DEMO_CLIENT } from "../shared/config.js";
import { DEMO_LANGS } from "../server/demo/seed.js";

// Demo client workspace in an existing organization: the `npm run demo` data set (Atelier Nordaline, three months
// of simulated sends) as one more client workspace, to show by switching client.
//   npm run demo:client -- --org <id>                  creates the "Démo" client if it does not exist (otherwise touches nothing)
//   npm run demo:client -- --org <id> --name "Démo"    client name
//   npm run demo:client -- --org <id> --lang fr-FR     language (only French is written)
//   npm run demo:client -- --org <id> --reset          deletes the demo client and recreates it, dated today
//   npm run demo:client -- --org <id> --remove         deletes the demo client(s) and all their data, without recreating
//                                                       them; the organization keeps its type (agency or company)
//   npm run demo:client -- --org <id> --remove --dry-run   says what would be deleted, deletes nothing
// The workspace is simulated: no network call, no email, no version quota and no AI cap consumed. An
// organization in company mode switches to agency mode (free, no client cap) if it has no member
// with the "member" role. A removal writes one "client.delete" line in the organization's audit log.

const orgId = arg("--org");
const reset = process.argv.includes("--reset");
const remove = process.argv.includes("--remove");
const dryRun = process.argv.includes("--dry-run");
if (!orgId) {
  console.error('Organisation manquante : npm run demo:client -- --org <id> [--name "Démo"] [--lang fr-FR] [--reset | --remove [--dry-run]]');
  process.exit(1);
}
if (remove && reset) {
  console.error("--remove et --reset ne vont pas ensemble : --reset recrée le client de démonstration, --remove le retire sans le recréer.");
  process.exit(1);
}
if (dryRun && !remove) {
  console.error("--dry-run ne s'emploie qu'avec --remove (la création et --reset écrivent dans la base).");
  process.exit(1);
}
const lang = arg("--lang") ?? DEMO_LANGS[0];
const s = await cliServices();
const started = Date.now();
try {
  if (remove) {
    const r = await removeDemoClients(s, { orgId, dryRun, log: (l) => console.log(`  ${l}`) });
    if (!r.removed.length) console.log("Aucun client de démonstration dans cette organisation : rien n'a changé.");
    else {
      for (const w of r.removed) console.log(`  « ${w.name} » (${w.id}) : ${w.contacts} contacts, ${w.newsletters} newsletters`);
      console.log(
        dryRun
          ? `Essai (--dry-run) : ${r.removed.length} client(s) de démonstration seraient retirés, rien n'a été supprimé.`
          : `Retiré : ${r.removed.length} client(s) de démonstration. Le mode de l'organisation n'a pas changé. Redémarrez le service pour vider ses caches.`,
      );
    }
  } else {
    const r = await seedDemoClient(s, {
      orgId,
      name: arg("--name") ?? DEMO_CLIENT.defaultName,
      lang,
      reset,
      log: (l) => console.log(`  ${l}`),
    });
    if (r.created) {
      console.log(
        `Client de démonstration créé en ${Math.round((Date.now() - started) / 1000)} s (${r.workspaceId}) : ${r.stats.contacts} contacts, ${r.stats.newsletters} newsletters, ${r.stats.sends} envois simulés.`,
      );
      if (r.switchedToAgency) console.log("L'organisation est passée en mode agence : la bascule de client apparaît dans la barre latérale.");
    } else console.log(`Le client de démonstration existe déjà (${r.workspaceId}, rien n'a changé). Pour le recréer : --reset`);
  }
} catch (e) {
  console.error(e instanceof DemoClientError ? e.message : (e as Error).stack);
  process.exitCode = 1;
} finally {
  await settleAutoInsights();
  s.db.$client.close();
}
