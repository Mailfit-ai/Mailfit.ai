import fs from "node:fs";
import path from "node:path";
import { PATHS } from "../shared/config.js";
import { openDb } from "../server/db/index.js";
import { integrationName, interestReport, prepareInterestNotice } from "../server/interest/service.js";
import { INTEREST_TEXT } from "../shared/messages.js";

// Requests for "à venir" (upcoming) integrations, to decide what to build first.
//   npm run interest                       number of requests per provider, then the list
//   npm run interest -- notice <provider>  prepares the announcement (recipients and text) in a file;
//                                          sends nothing.

const db = openDb(process.env.DB_FILE || PATHS.dbFile);
const [cmd, provider] = process.argv.slice(2);

if (cmd === "notice") {
  if (!provider) throw new Error("Indiquez le fournisseur, par exemple : npm run interest -- notice loops");
  const n = prepareInterestNotice(db, provider);
  const file = path.join(process.env.OUTBOX_DIR || PATHS.outboxDir, `annonce-${provider}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(n, null, 2));
  console.log(`${n.recipients.length} destinataire(s) pour ${integrationName(provider)}. Annonce préparée, rien n'est envoyé : ${file}`);
} else {
  const r = interestReport(db);
  if (!r.counts.length) console.log("Aucune demande.");
  for (const c of r.counts) console.log(`${integrationName(c.provider)} : ${c.n}`);
  for (const row of r.rows)
    console.log(
      `${row.createdAt.slice(0, 10)}  ${integrationName(row.provider)}${row.note ? ` (${row.note})` : ""}  ${row.org ?? ""}  ${row.email ?? ""}  ${row.volume ? INTEREST_TEXT.volumes[row.volume] : INTEREST_TEXT.noVolume}`,
    );
}
