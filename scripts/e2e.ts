// Full journey in a real headless browser (the Mac's Chrome via playwright-core):
// agency signup, onboarding with the example data, "Ce que nous savons" (what we know), newsletter through the thread
// up to the versions, test, simulated send, statistics per cohort, member invitation, second client workspace.
// Throwaway database and sending mailbox; no real email. The servers started here are stopped by their PID.
//
// npm run e2e     : replays the recorded answers (server/ai/demo/fixtures.json).
// npm run record  : same journey with `claude -p`, and records the answers to replay them.
import { spawn, execSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { API as API_PATHS, PORTS, PRODUCT, PRODUCT_EMAIL, THEME_STORAGE_KEY } from "../shared/config.js";
import { fr } from "../web/src/i18n/fr.js";
import { en } from "../web/src/i18n/en.js";
import { readJournalFile } from "../server/mail/mailer.js";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const CAPTURES = path.join(ROOT, "captures");
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
// API_PORT and WEB_PORT: ports of this instance (by default the development ones). The journey refuses to
// start if one is taken, and never stops a server it did not start.
const API = Number(process.env.API_PORT) || PORTS.api;
const WEB = Number(process.env.WEB_PORT) || PORTS.web;
const BASE = `http://${PORTS.host}:${WEB}`;
const RECORD = process.env.AI_RECORD === "1";
// E2E_AI_MODE=openrouter (or anthropic): the whole journey with a real model, without recording anything.
const LIVE = process.env.E2E_AI_MODE ?? "";
const AI_WAIT = RECORD || LIVE ? 420_000 : 30_000;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `${PRODUCT.slug}-e2e-`));

const OWNER = { name: "Camille Martin", email: "camille@example.com", password: "motdepasse-exemple-1" };
const MEMBER = { name: "Léo Bernard", email: "leo@example.com", password: "motdepasse-exemple-2" };

// User messages in the thread, in order. Replayed identically (keys turn1, turn2…).
const BRIEF =
  "Annonce de nos nouveautés de décembre : les modèles partagés entre collègues et l'export CSV en un clic. Lien principal : https://example.com/nouveautes. Pas d'offre promotionnelle, pas de date limite.";
const ANSWERS =
  "Réponses : les modèles partagés sont inclus dans toutes les offres payantes, l'export CSV aussi. Rien de spécial pour les anciens clients, juste leur montrer ce qui a changé. Tu peux écrire toutes les versions maintenant.";
const WRITE_NOW = "Écris toutes les versions maintenant.";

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
      const r = await fetch(url);
      if (r.status < 500) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Pas de réponse : ${url}`);
}

const children: ChildProcess[] = [];
function start(cmd: string, args: string[], env: Record<string, string>, log: string) {
  const out = fs.openSync(path.join(tmp, log), "a");
  // The journey covers the hosted edition (agencies, plans): cloud unless MAILFIT_EDITION says otherwise.
  const child = spawn(cmd, args, {
    cwd: ROOT,
    env: { ...process.env, MAILFIT_EDITION: process.env.MAILFIT_EDITION || "cloud", ...env },
    stdio: ["ignore", out, out],
  });
  children.push(child);
  return child;
}

// PIDs listening on our ports once our servers have started (the ports were free before: they are ours).
const ours = new Set<number>();
function rememberListeners() {
  for (const port of [API, WEB]) for (const pid of portBusy(port).split("\n").filter(Boolean)) ours.add(Number(pid));
}

function stopAll() {
  // Stop by PID: the children's, then those we saw listening on our ports. Never another one.
  for (const c of children) if (c.pid && c.exitCode === null) c.kill("SIGTERM");
  for (const pid of ours) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
}

let n = 0;
const shots: string[] = [];
async function shot(page: Page, name: string) {
  n += 1;
  const file = path.join(CAPTURES, `${String(n).padStart(2, "0")}-${name}.png`);
  await page.waitForTimeout(400);
  await page.screenshot({ path: file });
  shots.push(file);
  console.log(`capture : ${path.basename(file)}`);
}

const errors: string[] = [];
async function newPage(browser: Browser, dark = false) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: "fr-FR", colorScheme: dark ? "dark" : "light" });
  // Preview iframes are isolated (no localStorage): the script only targets the page.
  if (dark)
    await ctx.addInitScript((key) => {
      try {
        localStorage.setItem(key, "dark");
      } catch {}
    }, THEME_STORAGE_KEY);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && !m.text().includes("401") && errors.push(m.text()));
  return page;
}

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

async function chat(page: Page, text: string) {
  const before = await page.getByTestId("action-card").count();
  await page.getByTestId("chat-input").fill(text);
  await page.getByTestId("chat-send").click();
  await page.getByTestId("thinking").waitFor();
  await page.getByTestId("thinking").waitFor({ state: "detached", timeout: AI_WAIT });
  const after = await page.getByTestId("action-card").count();
  console.log(`fil : ${after - before} actions`);
}

// The shared demo off: no button, no banner, no session inside it.
async function expectNoShowcase(page: Page) {
  for (const id of ["showcase-enter", "showcase-banner"]) if (await page.getByTestId(id).count()) throw new Error(`Démo éteinte, pourtant visible : ${id}`);
  const meta = (await (await page.request.get(`${BASE}/api/meta`)).json()) as { showcase?: boolean };
  const account = (await (await page.request.get(`${BASE}/api/account`)).json()) as { showcase?: boolean };
  if (meta.showcase !== false || account.showcase) throw new Error("Démo éteinte, pourtant ouverte");
}

async function main() {
  for (const port of [API, WEB]) if (portBusy(port)) throw new Error(`Port ${port} déjà pris : choisissez d'autres ports (API_PORT, WEB_PORT).`);
  fs.mkdirSync(CAPTURES, { recursive: true });
  for (const f of fs.readdirSync(CAPTURES)) if (f.endsWith(".png")) fs.rmSync(path.join(CAPTURES, f));

  const ports = { API_PORT: String(API), WEB_PORT: String(WEB), PUBLIC_URL: BASE };
  // Empty STRIPE_SECRET_KEY: this journey checks that payment is closed, whatever the local .env (see e2e:stripe).
  // Empty POSTHOG_KEY: no audience measurement during the journey.
  // Announced API and MCP hosts different from the page (here the server is reached directly): the
  // Settings > API and MCP screen must show those.
  const announced = { API_PUBLIC_URL: `http://${PORTS.host}:${API}`, MCP_PUBLIC_URL: `http://${PORTS.host}:${API}` };
  const env = {
    ...ports,
    ...announced,
    DB_FILE: path.join(tmp, "e2e.sqlite"),
    OUTBOX_DIR: path.join(tmp, "outbox"),
    MEDIA_DIR: path.join(tmp, "media"),
    AI_MODE: LIVE || (RECORD ? "claude-cli" : "demo"),
    AI_RECORD: RECORD ? "1" : "",
    STRIPE_SECRET_KEY: "",
    POSTHOG_KEY: "",
    ENRICH_API_KEY: "",
    // The shared demo off (its default), whatever the local .env: a new account sees neither its button nor its space.
    MAILFIT_DEMO: "",
  };
  start(path.join(binDir(), "tsx"), ["server/index.ts"], env, "api.log");
  // --bypass-lock: another Vite server from the same folder may already be running (development).
  start(path.join(binDir(), "vite"), ["--config", "web/vite.config.ts", "--bypass-lock"], ports, "web.log");
  await waitFor(`http://${PORTS.host}:${API}/api/meta`);
  await waitFor(BASE);
  rememberListeners();

  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  try {
    const page = await newPage(browser);

    // 1. Signup
    await page.goto(BASE);
    await page.waitForURL(/\/connexion/);
    await page.getByRole("link", { name: fr.auth.toSignup }).click();
    await page.getByLabel(fr.auth.name).fill(OWNER.name);
    await page.getByLabel(fr.auth.email).fill(OWNER.email);
    await page.getByLabel(fr.auth.password).fill(OWNER.password);
    await shot(page, "inscription");
    await page.getByRole("button", { name: fr.auth.signup }).click();
    await page.getByTestId("check-inbox").waitFor();
    await shot(page, "inscription-verifiez-votre-boite");
    await page.goto(await verifyLink(OWNER.email));

    // 2. Organization: an agency and its first client workspace
    await page.getByText(fr.auth.orgTitle).waitFor();
    await page.getByRole("button", { name: new RegExp(fr.auth.orgAgency) }).click();
    await page.getByLabel(fr.auth.orgName).fill("Agence Exemple");
    await page.getByLabel(fr.auth.firstClient).fill("Société Exemple");
    await shot(page, "organisation-agence");
    await page.getByRole("button", { name: fr.auth.createOrg }).click();

    // 3. Onboarding, step 1: newsletter tool (Brevo connection screen, then example data)
    await page.getByText(fr.onboarding.platformTitle).waitFor();
    await expectNoShowcase(page);
    await shot(page, "accueil-logiciel");
    await page.getByTestId("integration-brevo").click();
    await page.getByText(fr.integrations.howTo).waitFor();
    await shot(page, "connexion-brevo");
    await page.keyboard.press("Escape");
    await page.getByTestId("try-example").click();

    // 4. Onboarding, step 2: data sources
    await page.getByText(fr.onboarding.sourcesTitle).waitFor({ timeout: AI_WAIT });
    await page.getByTestId("connection-example_source").waitFor();
    await shot(page, "accueil-sources");
    await page.getByTestId("onboarding-finish").click();
    // End of onboarding: what the AI understood about the contacts (findings read without a click), then "Passer" (Skip).
    await page.waitForURL(/\/app\/bienvenue\/arrivee$/);
    await page.getByTestId("arrival-insights").locator("ol li").first().waitFor({ timeout: AI_WAIT });
    await shot(page, "accueil-arrivee");
    await page.getByTestId("arrival-skip").click();
    await page.waitForURL(/\/app\/newsletters$/);
    await shot(page, "newsletters-vide");
    await expectNoShowcase(page);

    // 5. What we know about your contacts
    await page.getByRole("link", { name: fr.nav.contacts }).click();
    // The page opens on the contact graph; "Ce que nous savons" (what we know) keeps the attributes.
    await page.getByTestId("graph-stage").waitFor();
    await page.getByTestId("graph-canvas").waitFor({ timeout: 20_000 });
    await page.getByRole("tab", { name: fr.contacts.knowledgeTab }).click();
    await page.getByTestId("traits-panel").waitFor();
    await shot(page, "ce-que-nous-savons");

    // 5 bis. Enrichment of contacts through their company (simulated provider: made-up companies).
    await page.getByRole("tab", { name: fr.graph.tabGraph }).click();
    await page.getByTestId("enrich-open").waitFor();
    await shot(page, "enrichir-bouton");
    await page.getByTestId("enrich-open").click();
    await page.getByTestId("enrich-summary").waitFor();
    await shot(page, "enrichir-resume");
    // Progress: the simulated task finishes instantly; the "en cours" (in progress) state is frozen during the screenshot.
    await page.route("**/api/enrich", async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      if (body.job) Object.assign(body.job, { status: "running", done: Math.floor(body.job.total / 2), found: Math.floor(body.job.total / 3), result: null });
      await route.fulfill({ response: res, json: body });
    });
    await page.getByTestId("enrich-start").click();
    await page.getByTestId("enrich-progress").waitFor();
    await shot(page, "enrichir-avancement");
    await page.unroute("**/api/enrich");
    await page.getByTestId("enrich-result").waitFor({ timeout: 30_000 });
    await shot(page, "enrichir-resultat");
    await page.getByRole("button", { name: fr.enrich.seeGroups }).click();
    await page.getByTestId("graph-canvas").waitFor({ timeout: 20_000 });
    await shot(page, "enrichir-groupes");
    await page.getByRole("tab", { name: fr.contacts.knowledgeTab }).click();
    await page.getByTestId("traits-panel").waitFor();
    const showAll = page.getByTestId("traits-panel").getByRole("button", { name: new RegExp(fr.graph.traits.showAll.replace("{n}", "\\d+")) });
    if (await showAll.count()) await showAll.click();
    await page
      .getByTestId("traits-panel")
      .getByText(/secteur de l'entreprise/i)
      .first()
      .scrollIntoViewIfNeeded();
    await shot(page, "enrichir-caracteristiques");

    // 6. New newsletter through the thread
    await page.getByTestId("new-newsletter").click();
    await page.getByTestId("chat-input").waitFor();
    await shot(page, "editeur-vide");
    await chat(page, BRIEF);
    await page.getByTestId("tab-cohorts").click();
    await shot(page, "cohortes-proposees");

    // Possible questions: we answer in the thread; if there are no versions yet, we ask for them.
    await chat(page, ANSWERS);
    if ((await page.getByText(fr.editor.noVersions).count()) > 0 || (await page.getByTestId("preview-subject").count()) === 0) {
      await page.getByRole("tab", { name: fr.editor.tabs.preview }).click();
      if ((await page.getByTestId("preview-subject").count()) === 0) await chat(page, WRITE_NOW);
    }
    await page.getByRole("tab", { name: fr.editor.tabs.preview }).click();
    await page.getByTestId("preview-subject").waitFor({ timeout: AI_WAIT });
    await shot(page, "version-bureau");
    const banner = await page.getByTestId("figures-banner").count();
    console.log(`chiffres à valider sur la première version : ${banner ? "oui" : "non"}`);
    await page.getByTestId("device-mobile").click();
    await shot(page, "version-mobile");

    // Another cohort, then comparison and code
    const chips = page.getByTestId("version-picker").locator("button");
    console.log(`versions : ${await chips.count()}`);
    const names = await chips.allInnerTexts();
    if ((await chips.count()) > 1) await chips.nth(1).click();
    await page.getByRole("button", { name: fr.editor.desktop }).click();
    await shot(page, "version-autre-cohorte");
    await page.getByTestId("tab-compare").click();
    await page.getByTestId("compare").waitFor();
    // Two versions in the same language: the highlighted differences are the content ones.
    const french = names.map((x) => x.replace(/[\d\s\u00a0]+$/, "").trim()).filter((x) => !/anglophone|english/i.test(x));
    if (french.length >= 2) {
      const pick = async (index: number, label: string) => {
        await page.getByTestId("compare").getByRole("combobox").nth(index).click();
        await page.getByRole("option", { name: label, exact: true }).click();
      };
      await pick(0, french[0]);
      await pick(1, french[french.length - 1]);
    }
    await shot(page, "comparer");
    await page.getByRole("tab", { name: fr.editor.tabs.preview }).click();

    // Possible blocking figures: validated from the banner
    for (let i = 0; i < 10; i++) {
      const btn = page.getByRole("button", { name: fr.editor.figuresValidate });
      if ((await btn.count()) === 0) {
        const blocked = page.getByTestId("version-picker").locator("button:has(svg.text-warning)");
        if ((await blocked.count()) === 0) break;
        await blocked.first().click();
        continue;
      }
      await btn.first().click();
      await page.waitForTimeout(300);
    }

    // 7. Test
    await page.getByTestId("open-test").click();
    await page.getByTestId("send-test").click();
    await page.getByText(fr.editor.sendTestDone.replace("{to}", OWNER.email)).waitFor();
    await shot(page, "test-envoye");

    // 8. Send: summary, quota, confirmation, progress
    await page.getByTestId("open-send").click();
    await page.getByTestId("quota-line").waitFor();
    await shot(page, "envoi-confirmation");
    const confirm = page.getByTestId("confirm-send");
    if ((await confirm.count()) === 0) throw new Error(`Envoi bloqué : ${await page.getByRole("dialog").innerText()}`);
    await confirm.check();
    await page.getByTestId("launch").click();
    await page.getByTestId("send-progress").waitFor();
    await page.getByTestId("send-progress").getByText(fr.newsletters.status.done, { exact: true }).waitFor({ timeout: 60000 });
    await shot(page, "envoi-termine");
    const quota = await page.getByTestId("quota").innerText();
    console.log(`quota : ${quota.trim()}`);

    // 9. Statistics per cohort
    await page.getByTestId("send-progress").getByRole("link", { name: fr.nav.stats }).click();
    await page.getByTestId("stats-table").waitFor();
    await shot(page, "statistiques");

    // 9 bis. Newsletter whose versions are written by the client's assistant (public API, without Mailfit's AI): it
    // shows, previews, sends and shows its results like the others.
    const key = await page.evaluate(async () => {
      const r = await fetch("/api/api-keys", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Assistant", scopes: ["lecture", "ecriture", "envoi"] }),
      });
      return ((await r.json()) as { key: string }).key;
    });
    const v1 = async (method: string, url: string, body?: unknown) => {
      const r = await fetch(`${BASE}${url}`, {
        method,
        headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const json = (await r.json()) as any;
      if (r.status >= 400) throw new Error(`${method} ${url} : ${r.status} ${JSON.stringify(json)}`);
      return json;
    };
    const draft = await v1("POST", "/v1/newsletters/drafts", { name: "Écrite par l'assistant", brief: "Les modèles partagés arrivent." });
    const groups = await v1("GET", `/v1/newsletters/${draft.id}/groups`);
    for (const id of groups.missing)
      await v1("PUT", `/v1/newsletters/${draft.id}/versions/${id}`, {
        subject: "Les modèles partagés arrivent",
        preheader: "Ce qui change ce mois-ci",
        blocks: [
          { type: "heading", text: "Un modèle pour toute l'équipe" },
          { type: "paragraph", text: "Bonjour {{prenom|à vous}}, vos modèles se partagent maintenant avec **toute l'équipe**." },
        ],
      });
    const clientPlan = await v1("GET", `/v1/newsletters/${draft.id}/send-plan`);
    if (clientPlan.quota.consume !== 0) throw new Error(`versions de l'assistant comptées : ${clientPlan.quota.consume}`);
    await page.goto(`${BASE}/app/newsletters/${draft.id}`);
    await page.getByRole("tab", { name: fr.editor.tabs.preview }).click();
    await page.getByTestId("preview-subject").waitFor();
    await shot(page, "assistant-version");
    await page.getByTestId("open-test").click();
    await page.getByTestId("send-test").click();
    await page.getByText(fr.editor.sendTestDone.replace("{to}", OWNER.email)).waitFor();
    await page.getByTestId("open-send").click();
    await page.getByTestId("quota-line").waitFor();
    await shot(page, "assistant-envoi-confirmation");
    const confirm2 = page.getByTestId("confirm-send");
    if ((await confirm2.count()) === 0) throw new Error(`Envoi bloqué (assistant) : ${await page.getByRole("dialog").innerText()}`);
    await confirm2.check();
    await page.getByTestId("launch").click();
    await page.getByTestId("send-progress").getByText(fr.newsletters.status.done, { exact: true }).waitFor({ timeout: 60000 });
    await page.getByTestId("send-progress").getByRole("link", { name: fr.nav.stats }).click();
    await page.getByTestId("stats-table").waitFor();
    await shot(page, "assistant-statistiques");
    console.log(`newsletter de l'assistant : ${groups.missing.length} versions, ${clientPlan.recipientCount} destinataires, 0 version comptée`);

    // 10. Invitation of a member, limited to the current client workspace
    await page.goto(`${BASE}/app/reglages/team`);
    await page.getByTestId("invite-open").click();
    await page.getByLabel(fr.settings.team.email).fill(MEMBER.email);
    await page.getByTestId("invite-submit").click();
    const link = await page.getByTestId("invite-link").first().inputValue();
    await shot(page, "invitation-lien");
    await page.keyboard.press("Escape");

    // 10 bis. Settings > API and MCP: announced addresses (API_PUBLIC_URL, MCP_PUBLIC_URL), not the page ones.
    await page.goto(`${BASE}/app/reglages/api`);
    await page.getByTestId("api-tab").waitFor();
    const mcpShown = (await page.getByLabel(fr.apiMcp.mcpUrl, { exact: true }).textContent())?.trim();
    if (mcpShown !== `${announced.MCP_PUBLIC_URL}${API_PATHS.mcpPath}`) throw new Error(`adresse MCP affichée : ${mcpShown}`);
    const openapiHref = await page.getByTestId("api-routes").getByRole("link").first().getAttribute("href");
    if (openapiHref !== `${announced.API_PUBLIC_URL}${API_PATHS.openapiPath}`) throw new Error(`adresse OpenAPI affichée : ${openapiHref}`);
    // The OpenAPI file announces the API host.
    const doc = (await (await fetch(`${BASE}${API_PATHS.openapiPath}`)).json()) as { servers: { url: string }[] };
    if (doc.servers[0]?.url !== announced.API_PUBLIC_URL) throw new Error(`serveur OpenAPI : ${doc.servers[0]?.url}`);

    // 11. Second client workspace
    // Without a Stripe key, the plan (Plan and billing section) says payment is not open.
    // Language: ?lang= in the URL wins (and becomes the preference); the selector changes everything at once,
    // without a reload, and the choice holds after a reload.
    await page.goto(`${BASE}/app/reglages/profile?lang=en-US`);
    await page.getByRole("link", { name: en.nav.stats, exact: true }).first().waitFor();
    await page.goto(`${BASE}/app/reglages/profile`);
    await page.getByRole("link", { name: en.nav.stats, exact: true }).first().waitFor();
    await page.evaluate(() => ((window as unknown as { __e2e: number }).__e2e = 1));
    await page.getByRole("combobox", { name: en.accountTab.languageTitle, exact: true }).click();
    await page
      .getByRole("option", { name: /^français/i })
      .first()
      .click();
    await page.getByRole("link", { name: fr.nav.stats, exact: true }).first().waitFor();
    if (!(await page.evaluate(() => (window as unknown as { __e2e?: number }).__e2e === 1))) throw new Error("le changement de langue a rechargé la page");
    await page.reload();
    await page.getByRole("link", { name: fr.nav.stats, exact: true }).first().waitFor();
    // The former address of the Account tab opens the plan.
    await page.goto(`${BASE}/app/reglages/account`);
    await page.waitForURL(/\/app\/reglages\/billing$/);
    await page.getByTestId("billing-closed").waitFor();
    await shot(page, "offre-paiement-ferme");
    await page.goto(`${BASE}/app/reglages/clients`);
    await page.getByTestId("client-name").fill("Boulangerie Exemple");
    await page.getByTestId("client-add").click();
    await page.getByTestId("clients-list").getByText("Boulangerie Exemple").waitFor();
    await shot(page, "clients");
    await page.getByTestId("clients-list").locator("li", { hasText: "Boulangerie Exemple" }).getByRole("button", { name: fr.settings.clients.open }).click();
    await page.getByText(fr.onboarding.platformTitle).waitFor();
    await shot(page, "second-client-accueil");

    // 12. The invited member joins and only sees their client workspace
    const member = await newPage(browser);
    await member.goto(link);
    await member.getByRole("button", { name: fr.auth.toSignup }).click();
    await member.getByLabel(fr.auth.name).fill(MEMBER.name);
    await member.getByLabel(fr.auth.email).fill(MEMBER.email);
    await member.getByLabel(fr.auth.password).fill(MEMBER.password);
    await member.getByRole("button", { name: fr.auth.signup }).click();
    await member.getByTestId("check-inbox").waitFor();
    await member.goto(await verifyLink(MEMBER.email));
    await member.getByRole("button", { name: fr.auth.invitationAccept }).click();
    await member.waitForURL(/\/app\/newsletters/);
    await member.getByTestId("workspace-switcher").click();
    await member.getByRole("menuitem").first().waitFor();
    const visible = await member.getByRole("menuitem").allInnerTexts();
    console.log(`clients visibles par le membre : ${visible.map((v) => v.trim()).join(", ")}`);
    await shot(member, "membre-un-seul-client");
    await member.keyboard.press("Escape");

    // 13. Dark mode
    const dark = await newPage(browser, true);
    await dark.goto(`${BASE}/connexion`);
    await dark.getByLabel(fr.auth.email).fill(OWNER.email);
    await dark.getByLabel(fr.auth.password).fill(OWNER.password);
    await dark.getByRole("button", { name: fr.auth.login }).click();
    await dark.getByTestId("workspace-switcher").click();
    await dark.getByRole("menuitem", { name: "Société Exemple" }).click();
    await dark.waitForURL(/\/app\/newsletters$/);
    await dark.getByTestId("newsletter-row").first().click();
    await dark.getByTestId("preview-subject").waitFor();
    await shot(dark, "sombre-editeur");
    await dark.goto(`${BASE}/app/contacts`);
    await dark.getByTestId("graph-canvas").waitFor({ timeout: 20_000 });
    await dark.waitForTimeout(2500);
    await shot(dark, "sombre-contacts");

    if (process.env.CAPTURES_ACCOUNTS === "1") await accountCaptures(browser);

    const outbox = fs.existsSync(path.join(tmp, "outbox")) ? fs.readdirSync(path.join(tmp, "outbox")).length : 0;
    console.log(`fichiers dans la boîte simulée : ${outbox}`);
    if (errors.length) console.log(`erreurs du navigateur :\n${[...new Set(errors)].join("\n")}`);
    console.log(`${shots.length} captures dans ${CAPTURES}`);
  } finally {
    await browser.close();
  }
}

// ---------- Screenshots of the account screens (widths and themes), in recette-captures/accounts ----------
const ACCOUNT_CAPTURES_DIR = path.join(ROOT, "recette-captures", "accounts");
const WIDTHS = [360, 390, 768, 1024, 1440, 1920];

async function accountCaptures(browser: Browser) {
  fs.mkdirSync(ACCOUNT_CAPTURES_DIR, { recursive: true });
  for (const f of fs.readdirSync(ACCOUNT_CAPTURES_DIR)) if (f.endsWith(".png")) fs.rmSync(path.join(ACCOUNT_CAPTURES_DIR, f));
  const snap = async (page: Page, name: string) => {
    await page.waitForTimeout(350);
    const file = path.join(ACCOUNT_CAPTURES_DIR, `${name}.png`);
    await page.screenshot({ path: file });
    console.log(`comptes : ${path.basename(file)}`);
  };
  const contextFor = async (theme: "light" | "dark") => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: "fr-FR", colorScheme: theme });
    await ctx.addInitScript(
      ([key, value]) => {
        try {
          localStorage.setItem(key, value);
        } catch {}
      },
      [THEME_STORAGE_KEY, theme],
    );
    const page = await ctx.newPage();
    page.on("pageerror", (e) => errors.push(e.message));
    return page;
  };
  const login = async (page: Page, who: { email: string; password: string }) => {
    await page.goto(`${BASE}/connexion`);
    await page.getByLabel(fr.auth.email).fill(who.email);
    await page.getByLabel(fr.auth.password).fill(who.password);
    await page.getByRole("button", { name: fr.auth.login }).click();
    await page.waitForURL(/\/app\//);
  };
  const api = (page: Page, method: "post" | "delete" | "patch", url: string, data: unknown = {}) =>
    page.request[method](`${BASE}${url}`, { data, headers: { Origin: BASE } });

  for (const theme of ["light", "dark"] as const) {
    // Public pages, all widths.
    const pub = await contextFor(theme);
    for (const w of WIDTHS) {
      await pub.setViewportSize({ width: w, height: w < 768 ? 800 : 900 });
      await pub.goto(`${BASE}/connexion`);
      await pub.getByLabel(fr.auth.email).waitFor();
      await snap(pub, `connexion-${w}-${theme}`);
      await pub.goto(`${BASE}/inscription?lang=en`);
      await pub.getByLabel(fr.auth.name).waitFor();
      await snap(pub, `inscription-${w}-${theme}`);
    }
    await pub.setViewportSize({ width: 390, height: 800 });
    await pub.goto(`${BASE}/inscription`);
    await pub.getByLabel(fr.auth.name).fill("Alex Durand");
    await pub.getByLabel(fr.auth.email).fill(`alex-${theme}@example.com`);
    await pub.getByLabel(fr.auth.password).fill("motdepasse-exemple-3");
    await pub.getByRole("button", { name: fr.auth.signup }).click();
    await pub.getByTestId("check-inbox").waitFor();
    await snap(pub, `verifiez-votre-boite-390-${theme}`);
    await pub.goto(`${BASE}/connexion?error=TOKEN_USED`);
    await pub.getByTestId("link-error").waitFor();
    await snap(pub, `lien-deja-servi-390-${theme}`);
    await pub.goto(`${BASE}/invitation/inconnue`);
    await pub.getByTestId("invitation-invalid").waitFor();
    await snap(pub, `invitation-introuvable-390-${theme}`);
    await pub.goto(`${BASE}/mot-de-passe-oublie`);
    await pub.getByLabel(fr.auth.email).fill("personne@example.com");
    await pub.getByRole("button", { name: fr.auth.forgotSend }).click();
    await pub.getByRole("status").waitFor();
    await snap(pub, `mot-de-passe-oublie-envoye-390-${theme}`);
    // Confirmed account without an organization: organization step (sign out at the top), then onboarding.
    await pub.goto(await verifyLink(`alex-${theme}@example.com`));
    await pub.getByText(fr.auth.orgTitle).waitFor();
    await snap(pub, `organisation-390-${theme}`);
    await pub.getByLabel(fr.auth.orgName).fill("Atelier Exemple");
    await pub.getByRole("button", { name: fr.auth.createOrg }).click();
    await pub.getByText(fr.onboarding.platformTitle).waitFor();
    for (const w of [360, 1440]) {
      await pub.setViewportSize({ width: w, height: 900 });
      await snap(pub, `accueil-etape-1-${w}-${theme}`);
    }
    await pub.context().close();

    // App: owner of the agency.
    const app = await contextFor(theme);
    await login(app, OWNER);
    if (theme === "light") {
      // A few drafts and an archived newsletter for the list.
      await api(app, "post", "/api/newsletters");
      const second = (await (await api(app, "post", "/api/newsletters")).json()) as { id: string };
      await api(app, "post", `/api/newsletters/${second.id}/archive`, { archived: true });
      await api(app, "post", "/api/exclusions", { kind: "domain", values: ["concurrent-exemple.fr"], reason: "Concurrent" });
      await api(app, "post", "/api/exclusions", { kind: "email", values: ["ancien@example.com"], reason: "" });
    }
    for (const w of WIDTHS) {
      await app.setViewportSize({ width: w, height: w < 768 ? 800 : 900 });
      await app.goto(`${BASE}/app/newsletters`);
      await app.getByTestId("newsletter-list").or(app.getByText(fr.list.emptyTitle)).first().waitFor();
      await snap(app, `newsletters-${w}-${theme}`);
      await app.setViewportSize({ width: w, height: 2000 });
      await app.goto(`${BASE}/app/reglages/billing`);
      await app.getByTestId("billing").waitFor();
      await snap(app, `compte-${w}-${theme}`);
    }
    await app.setViewportSize({ width: 390, height: 800 });
    await app.goto(`${BASE}/app/newsletters`);
    await app.getByTestId("mobile-menu-open").click();
    await app.getByTestId("mobile-menu").waitFor();
    await snap(app, `menu-mobile-390-${theme}`);
    await app.getByTestId("mobile-menu").getByTestId("workspace-switcher").click();
    await app.getByRole("menuitem").first().waitFor();
    await snap(app, `menu-mobile-clients-390-${theme}`);
    await app.keyboard.press("Escape");
    await app.keyboard.press("Escape");
    for (const tab of ["team", "clients", "exclusions"]) {
      for (const w of [390, 1440]) {
        await app.setViewportSize({ width: w, height: w < 768 ? 1000 : 900 });
        await app.goto(`${BASE}/app/reglages/${tab}`);
        await app.waitForTimeout(500);
        await snap(app, `reglages-${tab}-${w}-${theme}`);
      }
    }
    await app.setViewportSize({ width: 1440, height: 900 });
    await app.goto(`${BASE}/app/reglages/clients`);
    await app.getByTestId("client-delete").first().click();
    await app.getByTestId("confirm-dialog").waitFor();
    await snap(app, `dialogue-suppression-client-1440-${theme}`);
    await app.keyboard.press("Escape");
    await app.goto(`${BASE}/app/newsletters`);
    await app.getByTestId("newsletter-actions").first().click();
    await snap(app, `liste-actions-1440-${theme}`);
    await app.keyboard.press("Escape");
    await app.goto(`${BASE}/app/reglages`);
    await app.getByTestId("settings-nav").waitFor();
    await app.context().close();
  }
}

main()
  .catch((e) => {
    console.error(`ÉCHEC : ${(e as Error).message}`);
    if (errors.length) console.error(`erreurs du navigateur :\n${[...new Set(errors)].join("\n")}`);
    console.error(`journaux : ${tmp}`);
    process.exitCode = 1;
  })
  .finally(() => {
    stopAll();
    setTimeout(() => {
      const left = [API, WEB].filter((p) => portBusy(p));
      console.log(left.length ? `Ports encore pris : ${left.join(", ")}` : "Serveurs arrêtés.");
    }, 800);
  });

// Executables folder: node_modules of the repository, or of a parent folder (git worktree).
function binDir(): string {
  for (let d = ROOT; d !== path.dirname(d); d = path.dirname(d))
    if (fs.existsSync(path.join(d, "node_modules/.bin/tsx"))) return path.join(d, "node_modules/.bin");
  throw new Error("node_modules introuvable : npm install.");
}
