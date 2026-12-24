// End-to-end payment journey on the TEST Stripe account, in a real headless browser:
// signup, "Offre et facturation" (plan and billing) screen, Stripe hosted Checkout paid with the published test card
// (4242 4242 4242 4242), return to the app, webhooks read back from Stripe and sent signed to the local
// instance, active plan; then plan upgrade through the portal (proration), then cancellation at period end.
//
// npm run e2e:stripe -- --env-file /path/.env      (API_PORT and WEB_PORT: 5380 and 5381 by default)
// Refuses any key that is not a TEST key. Throwaway database. The key is never displayed. Stopped by PID.
import { spawn, execSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";
import { chromium, type Page } from "playwright-core";
import { BILLING, PATHS, PORTS, PRODUCT, ROUTES, THEME_STORAGE_KEY, paidPlans } from "../shared/config.js";
import { StripeClient, keyMode, signPayload } from "../server/billing/stripe.js";
import { fr } from "../web/src/i18n/fr.js";
import { PRODUCT_EMAIL } from "../shared/config.js";
import { readJournalFile } from "../server/mail/mailer.js";

const args = process.argv.slice(2);
const opt = (n: string) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};
dotenv.config({ path: opt("--env-file") ?? PATHS.envFile, quiet: true });

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const CAPTURES = path.join(ROOT, "recette-captures", "billing");
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const API = Number(process.env.API_PORT) || 5380;
const WEB = Number(process.env.WEB_PORT) || 5381;
const BASE = `http://${PORTS.host}:${WEB}`;

// Signup waits for the address confirmation. The link is read from the product emails log
// (development: nothing is sent), then opened in the page.
async function verifyLink(email: string): Promise<string> {
  for (let i = 0; i < 30; i++) {
    const list = readJournalFile(path.join(tmp, PRODUCT_EMAIL.journalFile)).map((m) => ({ kind: m.kind, to: m.to, text: m.links.join(" ") }));
    const m = list.find((x) => x.kind === "verifyEmail" && x.to === email.toLowerCase());
    const link = m?.text.match(/https?:\/\/\S+/)?.[0];
    if (link) return link;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Pas de lien de confirmation pour ${email}`);
}

// Executables folder (node_modules of the repository, or of the parent folder for a git worktree).
function binDir(): string {
  for (let d = ROOT; d !== path.dirname(d); d = path.dirname(d))
    if (fs.existsSync(path.join(d, "node_modules/.bin/tsx"))) return path.join(d, "node_modules/.bin");
  throw new Error("node_modules introuvable : npm install.");
}
const BIN = binDir();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `${PRODUCT.slug}-e2e-stripe-`));
const KEY = (process.env.STRIPE_SECRET_KEY ?? "").trim();
// Webhook secret specific to this instance if none is configured (Stripe cannot reach a local address).
const WHSEC = (process.env.STRIPE_WEBHOOK_SECRET ?? "").trim() || `whsec_local_${crypto.randomBytes(18).toString("hex")}`;
const OWNER = { name: "Camille Martin", email: `camille+${Date.now()}@example.com`, password: "motdepasse-exemple-1" };
const [FIRST, SECOND] = paidPlans();
const BILLING_URL = BILLING.returnPath;

function portBusy(port: number): string {
  try {
    return execSync(`lsof -nP -iTCP:${port} -sTCP:LISTEN -t`, { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}
async function waitFor(url: string, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if ((await fetch(url)).status < 500) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Pas de réponse : ${url}`);
}
const children: ChildProcess[] = [];
const ours = new Set<number>();
function start(cmd: string, a: string[], env: Record<string, string>, log: string) {
  const out = fs.openSync(path.join(tmp, log), "a");
  children.push(spawn(cmd, a, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ["ignore", out, out] }));
}
function stopAll() {
  for (const c of children) if (c.pid && c.exitCode === null) c.kill("SIGTERM");
  for (const pid of ours)
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
}
let n = 0;
async function shot(page: Page, name: string) {
  n += 1;
  await page.waitForTimeout(500);
  const file = path.join(CAPTURES, `${String(n).padStart(2, "0")}-${name}.png`);
  await page.screenshot({ path: file, fullPage: true });
  console.log(`capture : ${path.relative(ROOT, file)}`);
}

// Reads recent billing events back from Stripe and sends them, signed, to the local instance.
const delivered = new Set<string>();
async function relay(stripe: StripeClient, since: number) {
  const list = await stripe.get<{ data: any[] }>("/events", { types: [...BILLING.webhookEvents], created: { gte: since }, limit: 100 });
  for (const ev of [...list.data].reverse()) {
    if (delivered.has(ev.id)) continue;
    delivered.add(ev.id);
    const payload = JSON.stringify(ev);
    const r = await fetch(`http://${PORTS.host}:${API}${BILLING.webhookPath}`, {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": signPayload(payload, WHSEC, Math.floor(Date.now() / 1000)) },
      body: payload,
    });
    console.log(`webhook ${ev.type} -> ${r.status}`);
  }
}
async function relayUntil(stripe: StripeClient, since: number, page: Page, done: () => Promise<boolean>, ms = 90_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await relay(stripe, since);
    await page.reload();
    await page.getByTestId("billing").waitFor();
    if (await done()) return;
    await page.waitForTimeout(3000);
  }
  throw new Error("L'offre n'a pas suivi les webhooks à temps.");
}

async function payCheckout(page: Page) {
  await page.waitForURL(/checkout\.stripe\.com/, { timeout: 60_000 });
  await page.waitForLoadState("networkidle").catch(() => undefined);
  await shot(page, "stripe-checkout");
  fs.writeFileSync(path.join(tmp, "checkout.html"), await page.content());
  // Card fields: inside Stripe's secure frame (payment element), otherwise in the page.
  const frame = page.frameLocator('iframe[name^="__privateStripeFrame"][title]').first();
  const inFrame =
    (await frame
      .locator('input[name="number"]')
      .count()
      .catch(() => 0)) > 0;
  const scope = inFrame ? frame : page;
  const field = (frameSel: string, pageSel: string) => (inFrame ? frame.locator(frameSel) : page.locator(pageSel)).first();
  await field('input[name="number"]', "#cardNumber").fill("4242424242424242");
  await field('input[name="expiry"]', "#cardExpiry").fill("12 / 34");
  await field('input[name="cvc"]', "#cardCvc").fill("123");
  for (const sel of ['input[name="name"]', 'input[name="billingName"]', "#billingName"]) {
    const loc = scope.locator(sel).first();
    if (await loc.count().catch(() => 0)) await loc.fill(OWNER.name).catch(() => undefined);
    const ploc = page.locator(sel).first();
    if (inFrame && (await ploc.count().catch(() => 0))) await ploc.fill(OWNER.name).catch(() => undefined);
  }
  await shot(page, "stripe-checkout-rempli");
  await clickButton(page, /abonner|subscribe|payer|pay/i);
  await page.waitForURL(new RegExp(`^${BASE}`), { timeout: 90_000 });
}

// Button of a Stripe page, looked up by its label in the page and then in its frames.
async function clickButton(page: Page, name: RegExp) {
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    for (const f of [page.mainFrame(), ...page.frames()]) {
      const b = f.getByRole("button", { name });
      const count = await b.count().catch(() => 0);
      for (let i = count - 1; i >= 0; i--) {
        if (
          await b
            .nth(i)
            .isVisible()
            .catch(() => false)
        ) {
          await b.nth(i).click();
          return;
        }
      }
    }
    await page.waitForTimeout(500);
  }
  throw new Error(`Bouton introuvable : ${name}`);
}

async function main() {
  if (keyMode(KEY) !== "test") throw new Error("STRIPE_SECRET_KEY de TEST requise (sk_test_).");
  for (const port of [API, WEB]) if (portBusy(port)) throw new Error(`Port ${port} déjà pris.`);
  fs.mkdirSync(CAPTURES, { recursive: true });
  const stripe = new StripeClient(KEY);
  const account = await stripe.get("/account");
  console.log(`Compte Stripe : ${account.settings?.dashboard?.display_name ?? account.business_profile?.name} (mode TEST)`);
  const since = Math.floor(Date.now() / 1000) - 5;

  const env = {
    API_PORT: String(API),
    WEB_PORT: String(WEB),
    PUBLIC_URL: BASE,
    DB_FILE: path.join(tmp, "e2e.sqlite"),
    OUTBOX_DIR: path.join(tmp, "outbox"),
    AI_MODE: "demo",
    MASTER_KEY: crypto.randomBytes(32).toString("base64"),
    BETTER_AUTH_SECRET: crypto.randomBytes(32).toString("hex"),
    STRIPE_SECRET_KEY: KEY,
    STRIPE_WEBHOOK_SECRET: WHSEC,
  };
  start(path.join(BIN, "tsx"), ["server/index.ts"], env, "api.log");
  start(path.join(BIN, "vite"), ["--config", "web/vite.config.ts", "--bypass-lock"], { API_PORT: String(API), WEB_PORT: String(WEB) }, "web.log");
  await waitFor(`http://${PORTS.host}:${API}/api/meta`);
  await waitFor(BASE);
  for (const port of [API, WEB]) for (const pid of portBusy(port).split("\n").filter(Boolean)) ours.add(Number(pid));

  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "fr-FR" });
    const page = await ctx.newPage();
    // Signup and organization.
    await page.goto(`${BASE}${ROUTES.signup}`);
    await page.getByLabel(fr.auth.name).fill(OWNER.name);
    await page.getByLabel(fr.auth.email).fill(OWNER.email);
    await page.getByLabel(fr.auth.password).fill(OWNER.password);
    await page.getByRole("button", { name: fr.auth.signup }).click();
    await page.goto(await verifyLink(OWNER.email));
    await page.getByText(fr.auth.orgTitle).waitFor();
    await page.getByLabel(fr.auth.orgName).fill("Société Exemple");
    await page.getByRole("button", { name: fr.auth.createOrg }).click();
    await page.waitForURL(/\/app/);

    // Plan and billing screen, free plan.
    await page.goto(`${BASE}${BILLING_URL}`);
    await page.getByTestId("billing-plans").waitFor();
    await shot(page, "offre-gratuite");

    // Purchase of the first paid plan.
    await page.getByTestId(`billing-choose-${FIRST.id}`).click();
    await payCheckout(page);
    await page.getByTestId("billing-return").waitFor();
    await shot(page, "retour-avant-webhook");
    await relayUntil(stripe, since, page, async () => (await page.getByTestId("billing-current").innerText()).includes(fr.billing.status.active));
    await shot(page, "offre-active");
    console.log(`offre active : ${(await page.getByTestId("billing-current").innerText()).split("\n").slice(0, 3).join(" | ")}`);

    // Upgrade: confirmation in the Stripe portal (proration billed right away).
    await page.goto(`${BASE}${BILLING_URL}`);
    await page.getByTestId(`billing-choose-${SECOND.id}`).click();
    await page.waitForURL(/billing\.stripe\.com/, { timeout: 60_000 });
    await page.waitForLoadState("networkidle").catch(() => undefined);
    await shot(page, "portail-montee");
    await clickButton(page, /confirmer|confirm|s.abonner et payer|payer/i);
    await page.waitForURL(new RegExp(`^${BASE}`), { timeout: 90_000 });
    await relayUntil(stripe, since, page, async () => (await page.getByTestId("billing-usage").innerText()).includes(String(SECOND.personalizationsPerMonth)));
    await shot(page, "offre-montee");

    // Cancellation at period end.
    await page.getByTestId("billing-cancel").click();
    await page.waitForURL(/billing\.stripe\.com/, { timeout: 60_000 });
    await page.waitForLoadState("networkidle").catch(() => undefined);
    await shot(page, "portail-resiliation");
    await clickButton(page, /résilier|annuler l.abonnement|cancel subscription|confirmer|confirm/i);
    await page.waitForURL(new RegExp(`^${BASE}`), { timeout: 90_000 });
    await relayUntil(stripe, since, page, async () => (await page.getByTestId("billing-renewal").innerText()).includes(fr.billing.endsOn.split(" ")[0]));
    await page.goto(`${BASE}${BILLING_URL}`);
    await page.getByTestId("billing-invoices").waitFor();
    await shot(page, "resiliation-prevue");

    // Dark mode.
    const dark = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "dark", locale: "fr-FR" });
    await dark.addInitScript((k) => localStorage.setItem(k, "dark"), THEME_STORAGE_KEY);
    await dark.addCookies(await ctx.cookies());
    const dp = await dark.newPage();
    await dp.goto(`${BASE}${BILLING_URL}`);
    await dp.getByTestId("billing-invoices").waitFor();
    await shot(dp, "sombre-facturation");
    // Bottom of the screen (invoices) and widths 1024 and 390, light and dark.
    const bottom = async (p: Page) => p.evaluate(() => document.querySelector("main")?.scrollTo(0, 1e6));
    await bottom(dp);
    await shot(dp, "sombre-factures");
    for (const [p, theme] of [
      [page, "clair"],
      [dp, "sombre"],
    ] as const) {
      for (const width of [1024, 390]) {
        await p.setViewportSize({ width, height: width === 390 ? 844 : 768 });
        await p.goto(`${BASE}${BILLING_URL}`);
        await p.getByTestId("billing-invoices").waitFor();
        await shot(p, `${theme}-${width}`);
        await bottom(p);
        await shot(p, `${theme}-${width}-bas`);
      }
    }
    console.log("Parcours Stripe terminé.");
  } finally {
    await browser.close();
  }
}

main()
  .catch((e) => {
    console.error(`ÉCHEC : ${(e as Error).message}`);
    console.error(`journaux : ${tmp}`);
    process.exitCode = 1;
  })
  .finally(() => {
    stopAll();
    setTimeout(() => console.log([API, WEB].some((p) => portBusy(p)) ? "Ports encore pris." : "Serveurs arrêtés."), 800);
  });
