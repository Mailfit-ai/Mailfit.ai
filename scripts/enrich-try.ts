// npm run enrich:try -- --domains a.fr,b.com [--env-file <path>] [--page-size 200]
// Calls the REAL company data service with ENRICH_API_KEY (read from .env by the script, never
// displayed) and shows, for each domain: the classification (company, webmail…), whether a record was matched,
// the attributes that come out of it, then the calls and rows consumed. Writes nothing to the database.
// Run by hand by the founder only: each record returned consumes one row of their plan.
import dotenv from "dotenv";
import { PATHS } from "../shared/config.js";
import { readEnrichEnv } from "../server/enrich/service.js";
import { bareDomain, classifyDomain } from "../server/enrich/domains.js";
import { HttpLookup } from "../server/enrich/provider.js";
import { companyAttrs, notFoundAttrs } from "../server/enrich/normalize.js";

const args = process.argv.slice(2);
const opt = (n: string) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};

dotenv.config({ path: opt("--env-file") ?? PATHS.envFile, quiet: true });

async function main() {
  const raw = (opt("--domains") ?? "")
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean);
  if (!raw.length) throw new Error("--domains a.fr,b.com attendu.");
  const env = readEnrichEnv({ ...process.env, ...(opt("--page-size") ? { ENRICH_PAGE_SIZE: opt("--page-size") } : {}) });
  if (!env.apiKey) throw new Error("ENRICH_API_KEY vide : rien à faire.");
  const domains: string[] = [];
  for (const r of raw) {
    const d = bareDomain(r);
    const kind = d ? classifyDomain(d) : "invalid";
    console.log(`${r.padEnd(32)} ${d ?? "-"} : ${kind}`);
    if (d && kind === "company" && !domains.includes(d)) domains.push(d);
  }
  if (!domains.length) return console.log("\nAucun domaine d'entreprise : aucun appel.");
  console.log(`\nService : ${env.apiUrl}${env.path}, pages de ${env.pageSize}. Domaines envoyés : ${domains.length}.\n`);
  const used = { requests: 0, rows: 0 };
  const lookup = new HttpLookup(env, globalThis.fetch);
  const out = await lookup.lookupCompanies(
    domains,
    (u) => {
      used.requests += u.requests;
      used.rows += u.rows;
    },
    { verifyBudget: { left: 10 } },
  );
  const now = new Date();
  for (const d of domains) {
    const r = out.get(d) ?? null;
    console.log(`--- ${d} : ${r ? `rattaché à « ${r.company_name ?? "?"} » (${r.domain ?? r.website ?? "?"})` : "non trouvé"}`);
    console.log(JSON.stringify(r ? companyAttrs(r, now) : notFoundAttrs(), null, 2));
  }
  console.log(`\nConsommé : ${used.requests} appel(s), ${used.rows} ligne(s).`);
}

main().catch((e) => {
  console.error(`Erreur : ${(e as Error).message}`);
  process.exit(1);
});
