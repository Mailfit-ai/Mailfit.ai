// npm run stripe:sync [-- --apply] [-- --env-file <path>] [-- --account "<expected name>"]
// Creates or updates at Stripe, without duplicates, one product and one monthly price per paid plan of PLANS, and the
// customer portal. By default: read only (--dry-run). --apply writes. Refuses any key that is not a TEST key,
// except with --live (reserved for the founder, never run by an agent).
// The key is never displayed: only the target account and the mode are.
import dotenv from "dotenv";
import { PATHS } from "../shared/config.js";
import { StripeClient, keyMode } from "../server/billing/stripe.js";
import { planSync } from "../server/billing/catalog.js";

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(n);
const opt = (n: string) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};

dotenv.config({ path: opt("--env-file") ?? PATHS.envFile, quiet: true });
const apply = flag("--apply");
const live = flag("--live");
const key = (process.env.STRIPE_SECRET_KEY ?? "").trim();

async function main() {
  if (!key) throw new Error("STRIPE_SECRET_KEY vide : rien à faire.");
  const mode = keyMode(key);
  if (!mode) throw new Error("STRIPE_SECRET_KEY illisible (préfixe attendu : sk_test_ ou sk_live_).");
  if (mode === "live" && !live) throw new Error("Clé LIVE : refusée sans --live.");
  if (mode === "test" && live) throw new Error("--live demandé avec une clé de test.");
  const stripe = new StripeClient(key);
  const account = await stripe.get("/account");
  const name = account.settings?.dashboard?.display_name || account.business_profile?.name || "(sans nom)";
  console.log(`Compte Stripe : ${name} (${account.id}, ${account.country ?? "?"}) ; mode ${mode === "test" ? "TEST" : "LIVE"}`);
  const expected = opt("--account");
  if (expected && expected !== name) throw new Error(`Compte inattendu : « ${name} » au lieu de « ${expected} ». Rien n'est écrit.`);
  const steps = await planSync(stripe);
  const todo = steps.filter((s) => s.action !== "none");
  for (const s of steps)
    console.log(`${s.action === "none" ? "  déjà là " : s.action === "create" ? "  créer   " : "  modifier"} ${s.kind.padEnd(7)} ${s.target} : ${s.detail}`);
  if (!todo.length) return console.log("Rien à faire : Stripe suit déjà la grille.");
  if (!apply) return console.log(`${todo.length} écriture(s) prévue(s). Lecture seule : relancez avec --apply pour écrire.`);
  for (const s of steps) await s.run?.();
  console.log(`${todo.length} écriture(s) faite(s).`);
}

main().catch((e) => {
  console.error(`ÉCHEC : ${(e as Error).message}`);
  process.exitCode = 1;
});
