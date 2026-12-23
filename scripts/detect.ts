import { detect, authFor } from "../server/dns/detect.js";

// Detect the sending tool of one or more domains from their DNS (DNS reads only).
//   npm run detect -- example.com resend.com           readable output
//   npm run detect -- --json example.com resend.com    one JSON line per domain

const args = process.argv.slice(2);
const json = args.includes("--json");
const domains = args.filter((a) => !a.startsWith("--"));
if (!domains.length) {
  console.error("Usage : npm run detect -- [--json] domaine.fr [autre.com ...]");
  process.exit(1);
}
const CONF = { high: "sûr", medium: "probable", low: "supposition" } as const;
for (const input of domains) {
  const d = await detect(input);
  if (!d) {
    console.log(json ? JSON.stringify({ input, error: "domaine invalide" }) : `${input} : domaine invalide`);
    continue;
  }
  if (json) {
    const best = d.candidates[0];
    console.log(JSON.stringify({ ...d, auth: best ? authFor(d, best.provider) : null }));
    continue;
  }
  console.log(`\n${d.domain}${d.partial ? " (lecture DNS incomplète)" : ""}`);
  if (d.consumer) {
    console.log("  messagerie grand public : pas de détection");
    continue;
  }
  if (!d.candidates.length) console.log("  aucun logiciel d'envoi reconnu");
  for (const c of d.candidates) {
    console.log(`  ${c.provider} : ${CONF[c.confidence]} (score ${c.score})`);
    for (const p of c.proofs) console.log(`    - ${p.kind.toUpperCase()} ${p.host} : ${p.value}`);
  }
  console.log(`  SPF : ${d.records.spf ?? "absent"}`);
  console.log(`  DMARC : ${d.records.dmarc ? `présent (p=${d.records.dmarcPolicy ?? "?"})` : "absent"}`);
}
