// npm run stripe:relay -- --to http://127.0.0.1:5380 [--since <unix timestamp>] [--watch <seconds>] [--env-file <path>]
// Development only: reads back the billing events of the TEST Stripe account (API /v1/events) and
// sends them, signed with STRIPE_WEBHOOK_SECRET, to the webhook address of a local instance (which Stripe
// cannot reach). Replaces "stripe listen" without the machine's stripe command. Refuses a live key.
import dotenv from "dotenv";
import { BILLING, PATHS } from "../shared/config.js";
import { StripeClient, keyMode, signPayload } from "../server/billing/stripe.js";

const args = process.argv.slice(2);
const opt = (n: string) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};
dotenv.config({ path: opt("--env-file") ?? PATHS.envFile, quiet: true });

async function main() {
  const key = (process.env.STRIPE_SECRET_KEY ?? "").trim();
  const secret = (process.env.STRIPE_WEBHOOK_SECRET ?? "").trim();
  if (keyMode(key) !== "test") throw new Error("Clé de TEST requise.");
  if (!secret) throw new Error("STRIPE_WEBHOOK_SECRET vide.");
  const to = `${(opt("--to") ?? "").replace(/\/+$/, "")}${BILLING.webhookPath}`;
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+\//.test(to)) throw new Error("--to doit viser une instance locale (http://127.0.0.1:<port>).");
  const stripe = new StripeClient(key);
  let since = Number(opt("--since") ?? Math.floor(Date.now() / 1000) - 3600);
  const until = Date.now() + Number(opt("--watch") ?? 0) * 1000;
  const seen = new Set<string>();
  do {
    const list = await stripe.get<{ data: any[] }>("/events", { types: [...BILLING.webhookEvents], created: { gte: since }, limit: 100 });
    for (const ev of [...list.data].reverse()) {
      if (seen.has(ev.id)) continue;
      seen.add(ev.id);
      const payload = JSON.stringify(ev);
      const r = await fetch(to, {
        method: "POST",
        headers: { "content-type": "application/json", "stripe-signature": signPayload(payload, secret, Math.floor(Date.now() / 1000)) },
        body: payload,
      });
      console.log(`${ev.type} ${ev.id} -> ${r.status}`);
      since = Math.max(since, ev.created);
    }
    if (Date.now() < until) await new Promise((r) => setTimeout(r, 2000));
  } while (Date.now() < until);
}

main().catch((e) => {
  console.error(`ÉCHEC : ${(e as Error).message}`);
  process.exitCode = 1;
});
