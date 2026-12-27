// REAL trial of a sending tool never tried on a real account (shared/integrations.ts, unverified). Keys are read from
// environment variables (never as an argument, never in .env nor in a file) and are never displayed.
//
// Direct send (Postmark, SendGrid, Mailgun, Mailjet): tests the connection, then sends ONE test email to --to, and
// displays each provider response (keys masked).
//   POSTMARK_SERVER_TOKEN=… npm run provider:try -- --provider postmark --to me@example.com --from news@my-domain.com
//   --from: sender address on a domain verified at the provider (or TRY_FROM).
//   --test-only: tests the connection without sending anything.
//
// Campaigns (Klaviyo, ActiveCampaign, Customer.io): tests the connection, reads the audience (numbers only, no
// address displayed), then creates at the tool an EMPTY list and a DRAFT campaign that targets it. No send
// order is ever given: this script does not call sendCampaign. Then delete the list and the draft at
// the tool (their identifiers are displayed).
//   KLAVIYO_API_KEY=… TRY_FROM_EMAIL=news@my-domain.com npm run provider:try -- --provider klaviyo
import { getPlatform } from "../server/connectors/registry.js";
import { type Config, type ConnectorDeps } from "../server/connectors/types.js";
import { PRODUCT } from "../shared/config.js";
import { sleep as realSleep } from "../server/lib/time.js";

// Variables read per tool (connection field name → environment variable). A missing variable leaves the
// field empty (its default value in the connector).
const ENV: Record<string, Record<string, string>> = {
  postmark: { serverToken: "POSTMARK_SERVER_TOKEN", messageStream: "POSTMARK_STREAM", accountToken: "POSTMARK_ACCOUNT_TOKEN" },
  sendgrid: { apiKey: "SENDGRID_API_KEY", region: "SENDGRID_REGION" },
  mailgun: { apiKey: "MAILGUN_API_KEY", domain: "MAILGUN_DOMAIN", region: "MAILGUN_REGION" },
  mailjet: { apiKey: "MAILJET_API_KEY", secretKey: "MAILJET_SECRET_KEY" },
  klaviyo: { apiKey: "KLAVIYO_API_KEY", listId: "KLAVIYO_LIST_ID" },
  activecampaign: {
    apiUrl: "ACTIVECAMPAIGN_API_URL",
    apiKey: "ACTIVECAMPAIGN_API_KEY",
    listId: "ACTIVECAMPAIGN_LIST_ID",
    addressId: "ACTIVECAMPAIGN_ADDRESS_ID",
  },
  customerio: {
    appApiKey: "CUSTOMERIO_APP_API_KEY",
    siteId: "CUSTOMERIO_SITE_ID",
    trackApiKey: "CUSTOMERIO_TRACK_API_KEY",
    region: "CUSTOMERIO_REGION",
    segmentId: "CUSTOMERIO_SEGMENT_ID",
  },
};

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const step = (s: string) => console.log(`\n- ${s}`);
const errorFacts = (e: unknown) => JSON.stringify({ kind: (e as any).kind, status: (e as any).status, code: (e as any).code, reason: (e as any).reason });

// Direct send: ONE test message to --to.
async function tryDirect(provider: string, config: Config) {
  const to = arg("to") ?? "";
  const from = arg("from") ?? process.env.TRY_FROM ?? "";
  const testOnly = process.argv.includes("--test-only");
  if (!testOnly && (!/^[^\s@]+@[^\s@]+$/.test(to) || !/@/.test(from))) {
    throw new Error(`Usage : npm run provider:try -- --provider ${provider} --to adresse@exemple.fr --from expediteur@domaine-verifie.fr [--test-only]`);
  }
  const secrets = Object.values(config).filter((v) => v && v.length >= 8);
  const hide = (s: string) => secrets.reduce((acc, x) => acc.split(x).join("***"), s);
  // Each call and its response, displayed as is (keys masked).
  const deps: ConnectorDeps = {
    now: () => new Date(),
    sleep: realSleep,
    fetch: (async (input: any, init: RequestInit = {}) => {
      const res = await fetch(input, init);
      const text = await res.clone().text();
      console.log(`\n${init.method ?? "GET"} ${hide(String(input))}\n  → ${res.status} ${res.statusText}`);
      const id = res.headers.get("x-message-id");
      if (id) console.log(`  X-Message-ID: ${id}`);
      console.log(`  ${hide(text).slice(0, 2000)}`);
      return res;
    }) as typeof fetch,
  };
  const connector = getPlatform(provider);
  step("Test de la connexion");
  try {
    console.log(JSON.stringify(await connector.test(config, deps), null, 2));
  } catch (e) {
    console.error("\nTest refusé :", hide(String((e as Error).message)), errorFacts(e));
    process.exit(2);
  }
  if (testOnly) return;
  step(`Envoi d'UN email de test à ${to}`);
  try {
    const now = new Date().toISOString();
    const res = await connector.direct!.send(
      config,
      {
        to,
        from,
        subject: `[Essai] Connecteur ${provider}`,
        html: `<p>Essai du connecteur ${provider}, envoyé le ${now}.</p>`,
        text: `Essai du connecteur ${provider}, envoyé le ${now}.`,
        idempotencyKey: `try:${provider}:${Date.now()}`,
      },
      deps,
    );
    console.log("\nEnvoyé, identifiant du message :", res.messageId || "(vide)");
  } catch (e) {
    console.error("\nEnvoi refusé :", hide(String((e as Error).message)), errorFacts(e));
    process.exit(3);
  }
}

// Campaigns: EMPTY list and DRAFT campaign, never a send order.
async function tryCampaigns(provider: string, config: Config) {
  const deps: ConnectorDeps = { fetch: globalThis.fetch, now: () => new Date(), sleep: realSleep };
  const c = getPlatform(provider);
  step("Test de la connexion");
  console.log(await c.test(config, deps));
  if (c.readAudience) {
    step("Lecture de l'audience (nombres seulement)");
    const aud = await c.readAudience(config, deps);
    console.log({
      contacts: aud.records.length,
      desinscrits: aud.unsubscribed.length,
      attributs: [...new Set(aud.records.flatMap((r) => Object.keys(r.attrs)))].slice(0, 20),
    });
  }
  const ops = c.campaigns!;
  const content = {
    name: `${PRODUCT.name} essai ${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")}`,
    subject: `${PRODUCT.name} : essai de connexion`,
    preheader: "Brouillon créé par un essai, jamais envoyé.",
    html: "<p>Brouillon créé par un essai de connexion, jamais envoyé.</p>",
    text: "Brouillon créé par un essai de connexion, jamais envoyé.",
    fromName: process.env.TRY_FROM_NAME ?? PRODUCT.name,
    fromEmail: process.env.TRY_FROM_EMAIL ?? "",
    replyTo: "",
  };
  if (!content.fromEmail) throw new Error("TRY_FROM_EMAIL manquante : une adresse d'expédition vérifiée chez l'outil.");
  step(`Liste vide « ${content.name} » (aucun contact ajouté)`);
  const { listId } = await ops.createList(config, deps, { name: content.name, size: 0 });
  console.log({ listId });
  step("Campagne en BROUILLON qui vise cette liste vide (jamais envoyée)");
  const { campaignId } = await ops.createCampaign(config, deps, content, listId);
  if (ops.setContent) await ops.setContent(config, deps, campaignId, content);
  console.log({ campaignId });
  if (ops.campaignStatus) console.log({ etat: await ops.campaignStatus(config, deps, campaignId) });
  step("Terminé : rien n'a été envoyé. Supprimez la liste et le brouillon chez l'outil.");
}

async function main() {
  const provider = arg("provider") ?? "";
  const vars = ENV[provider];
  if (!vars) throw new Error(`--provider attendu parmi : ${Object.keys(ENV).join(", ")}`);
  const config: Config = {};
  for (const [field, name] of Object.entries(vars)) if (process.env[name]) config[field] = String(process.env[name]);
  if (!Object.keys(config).length) throw new Error(`Clé manquante pour ${provider} : ${Object.values(vars).join(", ")}.`);
  const c = getPlatform(provider);
  if (c.direct) return tryDirect(provider, config);
  if (c.campaigns) return tryCampaigns(provider, config);
  throw new Error(`${provider} : ni envoi direct ni campagnes.`);
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
