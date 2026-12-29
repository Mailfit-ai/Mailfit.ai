// Self-hosted edition (MAILFIT_EDITION=self) in a real headless browser (the Mac's Chrome via playwright-core): first
// sign-up, second sign-up refused, the AI settings against a fake OpenAI-compatible service started here (good
// answer, refused key, unusable answer), a newsletter written in versions (recorded answers), the product notice in
// the rendering, no price anywhere. Light and dark, 1440 and 390 px. Throwaway data folder and variables; no real
// email; servers stopped by their PID.
//
//   npm run e2e:self    (API_PORT and WEB_PORT: ports of this instance, 5470 and 5471 by default)
import { spawn, execSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { PORTS, PRODUCT, THEME_STORAGE_KEY } from "../shared/config.js";
import { badgeLabel } from "../server/render/badge.js";
import { encryptJson } from "../server/security/crypto.js";
import Database from "better-sqlite3";
import { fr } from "../web/src/i18n/fr.js";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const API = Number(process.env.API_PORT) || 5470;
const WEB = Number(process.env.WEB_PORT) || 5471;
const BASE = `http://${PORTS.host}:${WEB}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `${PRODUCT.slug}-e2e-self-`));
const CAPTURES = process.env.CAPTURES_DIR || path.join(tmp, "captures");
const OWNER = { name: "Camille Martin", org: "Atelier Exemple", email: "camille@example.com", password: "motdepasse-exemple-1" };
const BRIEF =
  "Annonce de nos nouveautés de décembre : les modèles partagés entre collègues et l'export CSV en un clic. Lien principal : https://example.com/nouveautes. Pas d'offre promotionnelle, pas de date limite.";
const ANSWERS =
  "Réponses : les modèles partagés sont inclus dans toutes les offres payantes, l'export CSV aussi. Rien de spécial pour les anciens clients, juste leur montrer ce qui a changé. Tu peux écrire toutes les versions maintenant.";
const WRITE_NOW = "Écris toutes les versions maintenant.";
const GOOD_KEY = "cle-de-test-locale";

function portBusy(port: number): string {
  try {
    return execSync(`lsof -nP -iTCP:${port} -sTCP:LISTEN -t`, { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

async function waitFor(url: string, ms = 40000) {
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
function start(cmd: string, args: string[], env: Record<string, string>, log: string) {
  const out = fs.openSync(path.join(tmp, log), "a");
  const child = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ["ignore", out, out] });
  children.push(child);
  return child;
}
const ours = new Set<number>();
function stopAll() {
  for (const c of children) if (c.pid && c.exitCode === null) c.kill("SIGTERM");
  for (const pid of ours) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
}

// A fake OpenAI-compatible service on 127.0.0.1 (port chosen by the system). Model "modele-local": short answers;
// model "bavard": answers cut by the length limit (unusable); any other key than GOOD_KEY: 401.
function fakeAi(): Promise<{ url: string; close: () => void; calls: number }> {
  const state = { calls: 0 };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      state.calls++;
      const send = (status: number, data: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      };
      if (req.headers.authorization !== `Bearer ${GOOD_KEY}`) return send(401, { error: { message: "Incorrect API key provided" } });
      const model = (JSON.parse(body || "{}") as { model?: string }).model;
      if (model === "bavard") return send(200, { model, choices: [{ message: { role: "assistant", content: "" }, finish_reason: "length" }] });
      if (model !== "modele-local") return send(404, { error: { message: `The model ${model} does not exist` } });
      send(200, { model, choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] });
    });
  });
  return new Promise((resolve) =>
    server.listen(0, PORTS.host, () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        url: `http://${PORTS.host}:${port}/v1`,
        close: () => server.close(),
        get calls() {
          return state.calls;
        },
      });
    }),
  );
}

const shots: string[] = [];
async function shot(page: Page, name: string) {
  await page.waitForTimeout(400);
  const file = path.join(CAPTURES, `${String(shots.length + 1).padStart(2, "0")}-${name}.png`);
  await page.screenshot({ path: file, fullPage: false });
  shots.push(file);
  console.log(`capture : ${path.basename(file)}`);
}

const errors: string[] = [];
// state: the session of an already signed-in page (each sign-in counts toward the attempts limit).
async function newPage(browser: Browser, opts: { dark?: boolean; width?: number; state?: Awaited<ReturnType<BrowserContext["storageState"]>> } = {}) {
  const width = opts.width ?? 1440;
  const ctx = await browser.newContext({
    viewport: { width, height: width < 768 ? 900 : 900 },
    locale: "fr-FR",
    colorScheme: opts.dark ? "dark" : "light",
    ...(opts.state ? { storageState: opts.state } : {}),
  });
  await ctx.addInitScript(
    ([key, theme]) => {
      try {
        localStorage.setItem(key, theme);
      } catch {}
    },
    [THEME_STORAGE_KEY, opts.dark ? "dark" : "light"],
  );
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && !/401|403|409|502/.test(m.text()) && errors.push(m.text()));
  return page;
}

// No price, plan or quota on what the person sees.
async function noPrice(page: Page, where: string) {
  const text = await page.locator("body").innerText();
  if (/€|\/\s?mois|HT\b/.test(text)) throw new Error(`prix visible (${where})`);
  for (const id of ["quota", "quota-line", "billing-banner", "plan-card", "version-cost"])
    if (await page.getByTestId(id).count()) throw new Error(`${id} visible (${where})`);
}

async function chat(page: Page, text: string, wait = true) {
  await page.getByTestId("chat-input").fill(text);
  await page.getByTestId("chat-send").click();
  if (!wait) return;
  await page.getByTestId("thinking").waitFor();
  await page.getByTestId("thinking").waitFor({ state: "detached", timeout: 60_000 });
}

async function main() {
  for (const port of [API, WEB]) if (portBusy(port)) throw new Error(`Port ${port} déjà pris.`);
  fs.mkdirSync(CAPTURES, { recursive: true });
  const ai = await fakeAi();
  console.log(`faux service compatible OpenAI : ${ai.url}`);
  const ports = { API_PORT: String(API), WEB_PORT: String(WEB), PUBLIC_URL: BASE };
  // Every setting that could come from a local .env is set here: the first launch of a fresh installation.
  const env: Record<string, string> = {
    ...ports,
    MAILFIT_EDITION: "self",
    MASTER_KEY: crypto.randomBytes(32).toString("base64"),
    BETTER_AUTH_SECRET: crypto.randomBytes(32).toString("base64url"),
    DB_FILE: path.join(tmp, "self.sqlite"),
    OUTBOX_DIR: path.join(tmp, "outbox"),
    MEDIA_DIR: path.join(tmp, "media"),
    AI_MODE: "",
    ANTHROPIC_API_KEY: "",
    OPENROUTER_API_KEY: "",
    AI_BASE_URL: "",
    AI_API_KEY: "",
    AI_MODEL: "",
    POSTHOG_KEY: "",
    STRIPE_SECRET_KEY: "",
    ENRICH_API_KEY: "",
    INTEREST_POSTHOG_KEY: "",
    INTEREST_ALERT_WEBHOOK: "",
    INTEREST_DIGEST_TO: "",
    ADMIN_EMAILS: "",
    MAIL_DRIVER: "",
    LINKS_PUBLIC_URL: "",
  };
  start(path.join(binDir(), "tsx"), ["server/index.ts"], env, "api.log");
  start(path.join(binDir(), "vite"), ["--config", "web/vite.config.ts", "--bypass-lock"], ports, "web.log");
  await waitFor(`http://${PORTS.host}:${API}/api/meta`);
  await waitFor(BASE);
  for (const port of [API, WEB]) for (const pid of portBusy(port).split("\n").filter(Boolean)) ours.add(Number(pid));
  const meta = (await (await fetch(`http://${PORTS.host}:${API}/api/meta`)).json()) as { edition: string; aiMode: string; plans: unknown[] };
  console.log(`édition : ${meta.edition}, IA : ${meta.aiMode}, offres annoncées : ${meta.plans.length}`);
  if (meta.edition !== "self" || meta.plans.length) throw new Error("pas l'édition locale");

  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  try {
    const page = await newPage(browser);

    // 1. First sign-up: owner, organization and workspace, no address to confirm.
    await page.goto(BASE);
    await page.waitForURL(/\/connexion/);
    await page.getByRole("link", { name: fr.auth.toSignup }).click();
    await page.getByLabel(fr.auth.name).fill(OWNER.name);
    await page.getByLabel(fr.auth.orgName).fill(OWNER.org);
    await page.getByLabel(fr.auth.email).fill(OWNER.email);
    await page.getByLabel(fr.auth.password).fill(OWNER.password);
    await shot(page, "inscription-1440-clair");
    await page.getByRole("button", { name: fr.auth.signup }).click();
    await page.getByText(fr.onboarding.platformTitle).waitFor();
    await shot(page, "accueil-1440-clair");
    await page.getByTestId("try-example").click();
    await page.getByText(fr.onboarding.sourcesTitle).waitFor({ timeout: 30_000 });
    await page.getByTestId("onboarding-finish").click();
    await page.waitForURL(/\/app\/bienvenue\/arrivee$/);
    await page.getByTestId("arrival-skip").click();
    await page.waitForURL(/\/app\/newsletters$/);
    await noPrice(page, "newsletters");
    await shot(page, "newsletters-1440-clair");

    // 2. Second sign-up refused (screen and server).
    const other = await newPage(browser);
    await other.goto(`${BASE}/connexion`);
    await other.getByLabel(fr.auth.email).waitFor();
    if (await other.getByRole("link", { name: fr.auth.toSignup }).count()) throw new Error("lien d'inscription encore proposé");
    await shot(other, "connexion-sans-inscription-1440-clair");
    await other.goto(`${BASE}/inscription`);
    await other.getByTestId("signup-closed").waitFor();
    await shot(other, "inscription-fermee-1440-clair");
    const refused = await fetch(`${BASE}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE },
      body: JSON.stringify({ name: "Autre", email: "autre@example.com", password: "motdepasse-exemple-2", organizationName: "Autre" }),
    });
    console.log(`seconde inscription : ${refused.status}`);
    if (refused.status !== 403) throw new Error(`seconde inscription acceptée (${refused.status})`);
    await other.context().close();

    // 3. Settings > AI against the fake service: good answer, refused key, unusable answer.
    await page.goto(`${BASE}/app/reglages/ai`);
    await page.getByTestId("ai-card").waitFor();
    await shot(page, "reglages-ia-1440-clair");
    const card = page.getByTestId("ai-card");
    // OpenRouter is offered first: the fake service is reached as "another OpenAI-compatible service".
    await page.locator("#ai-kind").click();
    await page.getByRole("option", { name: fr.edition.kinds["openai-compatible"] }).click();
    await card.getByLabel(fr.edition.baseUrl).fill(ai.url);
    await card.getByLabel(fr.edition.model, { exact: true }).fill("modele-local");
    await card.getByLabel(fr.edition.apiKey).fill(GOOD_KEY);
    await page.getByTestId("ai-test").click();
    await page.getByTestId("ai-test-result").getByText(fr.edition.testOk.replace("{model}", "modele-local")).waitFor();
    await shot(page, "ia-test-bonne-reponse");
    await card.getByLabel(fr.edition.apiKey).fill("mauvaise-cle");
    await page.getByTestId("ai-test").click();
    await page.getByTestId("ai-test-result").getByText(/clé/i).waitFor();
    console.log(`clé refusée : ${(await page.getByTestId("ai-test-result").innerText()).trim()}`);
    await shot(page, "ia-test-cle-refusee");
    await card.getByLabel(fr.edition.model, { exact: true }).fill("bavard");
    await card.getByLabel(fr.edition.apiKey).fill(GOOD_KEY);
    await page.getByTestId("ai-save").click();
    await page.getByTestId("ai-active").getByText("bavard").waitFor();
    if ((await page.content()).includes(GOOD_KEY)) throw new Error("clé renvoyée au navigateur");
    // A task with the unusable model: a clear message naming it, never a broken screen.
    await page.goto(`${BASE}/app/newsletters`);
    await page.getByTestId("new-newsletter").click();
    await page.getByTestId("chat-input").waitFor();
    await chat(page, BRIEF, false);
    await page
      .getByText(/bavard/)
      .first()
      .waitFor({ timeout: 60_000 });
    console.log(
      `réponse inutilisable : ${(
        await page
          .getByText(/bavard/)
          .first()
          .innerText()
      )
        .trim()
        .slice(0, 200)}`,
    );
    await shot(page, "ia-reponse-inutilisable");
    // Back to the demo mode (recorded answers) for the writing.
    await page.goto(`${BASE}/app/reglages/ai`);
    await page.getByRole("button", { name: fr.edition.useEnvironment }).click();
    await page.getByTestId("ai-active").getByText(fr.edition.kinds.demo).waitFor();

    // 4. A newsletter written in versions; the product notice in the rendering.
    await page.goto(`${BASE}/app/newsletters`);
    await page.getByTestId("new-newsletter").click();
    await page.getByTestId("chat-input").waitFor();
    await chat(page, BRIEF);
    await chat(page, ANSWERS);
    await page.getByRole("tab", { name: fr.editor.tabs.preview }).click();
    if ((await page.getByTestId("preview-subject").count()) === 0) await chat(page, WRITE_NOW);
    await page.getByTestId("preview-subject").waitFor({ timeout: 60_000 });
    const chips = page.getByTestId("version-picker").locator("button");
    console.log(`versions : ${await chips.count()}`);
    const label = badgeLabel("fr");
    const frames = page.frames().map((f) => f.content().catch(() => ""));
    const rendered = (await Promise.all(frames)).join("\n");
    if (!rendered.includes(label)) throw new Error(`mention absente du rendu : ${label}`);
    console.log(`mention dans le rendu : « ${label} »`);
    await noPrice(page, "éditeur");
    await shot(page, "version-1440-clair");
    await page.getByTestId("open-send").click();
    await page.getByRole("dialog").waitFor();
    await page.waitForTimeout(800);
    await noPrice(page, "envoi");
    await shot(page, "envoi-1440-clair");
    await page.keyboard.press("Escape");

    // 5. Sending settings (public address), account (no plan), in light.
    await page.goto(`${BASE}/app/reglages/sending`);
    await page.getByTestId("public-address-card").waitFor();
    await shot(page, "reglages-envoi-adresse-publique-1440-clair");
    await page.goto(`${BASE}/app/reglages/account`);
    await page.waitForTimeout(800);
    await noPrice(page, "compte");
    await shot(page, "reglages-compte-1440-clair");
    const url = page.url().replace(/\/app\/.*/, "");

    // 6. Settings: the column of sections, a section beside it; on a phone, the column alone then the section.
    await page.goto(`${BASE}/app/reglages`);
    await page.getByTestId("settings-nav").waitFor();
    await shot(page, "reglages-menu-1440-clair");
    // No offer in this edition; the team is there (invitations by link).
    if (await page.getByTestId("settings-billing").count()) throw new Error("section billing affichée dans l'édition locale");
    if (!(await page.getByTestId("settings-team").count())) throw new Error("section team absente de l'édition locale");
    for (const dark of [false, true]) {
      const p = await newPage(browser, { dark, width: 375, state: await page.context().storageState() });
      const theme = dark ? "sombre" : "clair";
      await p.goto(`${BASE}/app/reglages`);
      await p.getByTestId("settings-sending").waitFor();
      await shot(p, `reglages-menu-375-${theme}`);
      await p.getByTestId("settings-sending").click();
      await p.getByTestId("settings-back").waitFor();
      if (await p.getByTestId("settings-nav").isVisible()) throw new Error("menu des réglages encore visible sur téléphone");
      await shot(p, `reglages-envoi-375-${theme}`);
      await p.getByTestId("settings-back").click();
      await p.getByTestId("settings-sending").waitFor();
      await p.context().close();
    }

    // 7. Workflows: a new draft opens on its trigger card; a webhook trigger, its address called; a workflow with a
    // branch, a step panel; light and dark, 1440 and 375.
    const api = (method: "post" | "patch" | "get", url: string, data?: unknown) =>
      page.request[method](`${BASE}${url}`, { ...(data === undefined ? {} : { data }), headers: { Origin: BASE } }).then((r) => r.json());
    await page.goto(`${BASE}/app/workflows`);
    await page.getByTestId("wf-new").click();
    await page.getByTestId("wf-trigger-picker").waitFor();
    await page.getByTestId("wf-node-trigger").getByText(fr.automation.wf.trigger.choose).waitFor();
    await shot(page, "workflow-vide-1440-clair");
    const draftId = page.url().split("/").pop()!;
    // The draft saves without a trigger and cannot be activated.
    const draft = (await api("get", `/api/workflows/${draftId}`)) as { checklist: { items: { id: string; ok: boolean }[] } };
    if (draft.checklist.items.find((i) => i.id === "trigger")?.ok !== false) throw new Error("brouillon sans déclencheur prêt à activer");
    await page.getByTestId("wf-trigger-webhook").click();
    // Saved by itself: the incoming address appears.
    await page.locator('[data-testid="wf-save-state"][data-state="saved"]').waitFor();
    await page.getByTestId("wf-hook").waitFor();
    const hookUrl = (await page.getByTestId("wf-hook").locator("pre").first().innerText()).trim();
    console.log(`adresse du webhook : ${hookUrl.replace(/[^/]+$/, "…")}`);
    const call = await fetch(hookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "lea@example.com", plan: "pro" }),
    });
    if (call.status !== 202) throw new Error(`appel du webhook : ${call.status}`);
    const wrong = await fetch(hookUrl.replace(/[^/]+$/, "faux"), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    if (wrong.status !== 404) throw new Error(`webhook, mauvais secret : ${wrong.status}`);
    await page.getByTestId("wf-hook").getByRole("button", { name: fr.automation.wf.hook.refresh }).click();
    await page.getByTestId("wf-hook-calls").waitFor();
    await shot(page, "workflow-webhook-1440-clair");

    // A workflow with a branch, built through the API (a template when the newsletter allows one).
    const unit = (await api("get", "/api/unit-emails")) as { candidates: { id: string }[]; direct: boolean };
    let templateId = "";
    if (unit.candidates[0] && unit.direct) {
      const made = (await api("post", "/api/unit-emails", { newsletterId: unit.candidates[0].id, name: "Bienvenue", kind: "marketing" })) as { id?: string };
      templateId = made.id ?? "";
    }
    console.log(`modèle pour le workflow : ${templateId ? "oui" : "non"}`);
    if (unit.candidates[0]) {
      // A transactional email's page opens on the email itself: change group, see it as one person, open a passage to adaptation.
      // A transactional email needs a direct sending tool: one is written in the database for these steps only (nothing is sent:
      // the page only renders), then the connection goes back as it was.
      const db = new Database(env.DB_FILE);
      const before = db.prepare("SELECT workspace_id, provider, config_enc FROM connections WHERE kind = 'platform'").all() as {
        workspace_id: string;
        provider: string;
        config_enc: string;
      }[];
      db.prepare("UPDATE connections SET provider = 'resend', config_enc = ? WHERE kind = 'platform'").run(encryptJson({ apiKey: "re_test" }, env.MASTER_KEY));
      const made = (await api("post", "/api/unit-emails", { newsletterId: unit.candidates[0].id, name: "Confirmation", kind: "transactional" })) as {
        id?: string;
      };
      if (!made.id) throw new Error(`e-mail transactionnel non créé : ${JSON.stringify(made)}`);
      await page.goto(`${BASE}/app/e-mails-transactionnels/${made.id}`);
      const viewer = page.getByTestId("email-viewer");
      await viewer.locator("iframe").waitFor();
      await page.getByTestId("viewer-subject").waitFor();
      const groups = page.getByTestId("unit-groups").locator("button");
      if ((await groups.count()) > 1) await groups.nth(1).click();
      const person = page.getByTestId("see-as").getByRole("combobox").last();
      await person.click();
      const option = page.getByRole("option").first();
      if (await option.isVisible().catch(() => false)) {
        await option.click();
        await page.getByTestId("viewer-person").waitFor();
      } else await page.keyboard.press("Escape");
      await shot(page, "email-unitaire-1440-clair");
      await page.getByTestId("unit-tab-personalization").click();
      await page.getByTestId("pz-tab").waitFor();
      const on = page.getByTestId("pz-enabled");
      if ((await on.getAttribute("data-state")) !== "checked") await on.click();
      // The email is shown again with its passages clickable.
      await page.waitForTimeout(1500);
      const block = page.getByTestId("pz-tab").getByTestId("email-viewer").frameLocator("iframe").locator("[data-mf-block]").first();
      await block.waitFor();
      await block.click();
      await page.getByTestId("pz-open-list").locator('[data-testid^="pz-open-"]').first().waitFor();
      await shot(page, "email-unitaire-adapter-1440-clair");
      const restore = db.prepare("UPDATE connections SET provider = ?, config_enc = ? WHERE workspace_id = ? AND kind = 'platform'");
      for (const r of before) restore.run(r.provider, r.config_enc, r.workspace_id);
      db.close();
      console.log("e-mail transactionnel : vu, groupe changé, personne choisie, passage ouvert");
    }
    const full = (await api("post", "/api/workflows", {
      name: "Accueil des nouveaux clients",
      settings: { trigger: { event: "mailfit.contact_created", conditions: [] } },
      graph: {
        start: "send1",
        steps: [
          { id: "send1", type: "send", label: "E-mail de bienvenue", templateId, variables: {}, next: "wait1" },
          { id: "wait1", type: "wait", wait: { mode: "duration", amount: 2, unit: "days" }, next: "cond1" },
          {
            id: "cond1",
            type: "condition",
            label: "A ouvert le premier e-mail ?",
            branches: [{ label: "Ouvert", conditions: [{ id: "openedJourney", params: {} }], next: "send2" }],
            defaultNext: "wait2",
          },
          { id: "send2", type: "send", label: "Guide de démarrage", templateId, variables: {}, next: "exit1" },
          {
            id: "wait2",
            type: "wait",
            label: "Attendre une visite",
            wait: { mode: "event", event: "posthog.pageview", amount: 3, unit: "days" },
            next: "send2",
            timeoutNext: "send3",
          },
          { id: "send3", type: "send", label: "Relance", templateId, variables: {}, next: null },
          { id: "exit1", type: "exit" },
        ],
      },
    })) as { id: string };
    const openFull = async (p: Page) => {
      await p.goto(`${BASE}/app/workflows/${full.id}`);
      await p.getByTestId("wf-node-cond1").waitFor();
    };
    await openFull(page);
    await shot(page, "workflow-complet-1440-clair");
    // Keyboard: Tab reaches the cards, Enter opens the panel of the card.
    await page.getByTestId("wf-node-cond1").focus();
    await page.keyboard.press("Enter");
    await page.getByTestId("wf-step-cond1").waitFor();
    await shot(page, "workflow-etape-1440-clair");
    await page.keyboard.press("Escape");
    await page.getByTestId("wf-tab-settings").waitFor();
    // The "+" at the end of a path adds a step, the "+" between two steps inserts one; both saved by themselves.
    type Graph = { steps: { id: string; next?: string | null; branches?: { next: string | null }[] }[] };
    const saved = () => page.locator('[data-testid="wf-save-state"][data-state="saved"]').waitFor();
    const graphNow = async () => (await api("get", `/api/workflows/${full.id}`)) as { graph: Graph; name: string; version: string };
    await page.getByTestId("wf-plus-send3-next").click();
    await page.getByTestId("wf-add-waitDuration").click();
    await page.getByTestId("wf-step-wait3").waitFor();
    await page.getByTestId("wf-insert-send1-next").click();
    await page.getByTestId("wf-add-update").click();
    await page.getByTestId("wf-step-update1").waitFor();
    await saved();
    let g = (await graphNow()).graph;
    const byId = (id: string) => g.steps.find((x) => x.id === id);
    if (byId("send3")?.next !== "wait3" || byId("send1")?.next !== "update1" || byId("update1")?.next !== "wait1")
      throw new Error(`ajout et insertion mal enregistrés : ${JSON.stringify(g.steps.map((x) => [x.id, x.next]))}`);
    // Removing the condition: the dialog asks which path goes on and says what goes with it; then undo.
    await page.getByTestId("wf-node-cond1").hover();
    await page.getByTestId("wf-menu-cond1").click();
    await page.getByTestId("wf-menu-remove").click();
    await page.getByTestId("wf-remove-dialog").waitFor();
    await shot(page, "workflow-retrait-1440-clair");
    await page.getByTestId("wf-keep-branch:0").click();
    await page.getByTestId("wf-remove-confirm").click();
    await page.getByTestId("wf-node-cond1").waitFor({ state: "detached" });
    await saved();
    g = (await graphNow()).graph;
    if (byId("cond1") || byId("wait2") || byId("send3") || !byId("send2") || byId("wait1")?.next !== "send2")
      throw new Error(`retrait de la condition mal enregistré : ${JSON.stringify(g.steps.map((x) => x.id))}`);
    await page.getByTestId("wf-canvas").click({ position: { x: 20, y: 300 } });
    await page.keyboard.press("ControlOrMeta+z");
    await page.getByTestId("wf-node-cond1").waitFor();
    await saved();
    g = (await graphNow()).graph;
    if (!byId("cond1") || !byId("wait2") || !byId("send3")) throw new Error("annulation du retrait non enregistrée");
    // Saved meanwhile elsewhere (another tab): the next change asks which version to keep, nothing is overwritten.
    await api("patch", `/api/workflows/${full.id}`, { name: "Renommé ailleurs" });
    await page.getByTestId("wf-node-wait1").click();
    await page.getByTestId("wf-menu-wait1").click();
    await page.getByTestId("wf-menu-duplicate").click();
    await page.getByTestId("wf-conflict").waitFor();
    await page.getByTestId("wf-conflict-load").click();
    await page.getByRole("heading", { name: "Renommé ailleurs" }).waitFor();
    if ((await graphNow()).name !== "Renommé ailleurs") throw new Error("conflit : la version enregistrée ailleurs a été écrasée");
    for (const [width, dark] of [
      [1440, true],
      [375, false],
      [375, true],
    ] as const) {
      const p = await newPage(browser, { dark, width, state: await page.context().storageState() });
      const theme = dark ? "sombre" : "clair";
      await p.goto(`${BASE}/app/workflows/${draftId}`);
      await p.getByTestId("wf-node-trigger").click();
      await p.getByTestId("wf-hook").waitFor();
      await shot(p, `workflow-webhook-${width}-${theme}`);
      await openFull(p);
      await shot(p, `workflow-complet-${width}-${theme}`);
      await p.getByTestId("wf-node-cond1").click();
      await p.getByTestId("wf-step-cond1").waitFor();
      await shot(p, `workflow-etape-${width}-${theme}`);
      await p.context().close();
    }
    // The event field (goal of the workflow) open: the names known, grouped by source, in light and dark.
    for (const dark of [false, true]) {
      const p = await newPage(browser, { dark, width: 1440, state: await page.context().storageState() });
      await openFull(p);
      await p.locator("#wf-goal").scrollIntoViewIfNeeded();
      await p.locator("#wf-goal").click();
      await p.getByRole("listbox").waitFor();
      await shot(p, `workflow-champ-evenement-1440-${dark ? "sombre" : "clair"}`);
      await p.context().close();
    }

    // 8. Dark, 1440 and 390.
    for (const width of [1440, 390]) {
      for (const dark of [true, false]) {
        if (width === 1440 && !dark) continue;
        const p = await newPage(browser, { dark, width });
        const theme = dark ? "sombre" : "clair";
        await p.goto(`${url}/connexion`);
        await p.getByLabel(fr.auth.email).fill(OWNER.email);
        await p.getByLabel(fr.auth.password).fill(OWNER.password);
        await p.getByRole("button", { name: fr.auth.login }).click();
        await p.waitForURL(/\/app\/newsletters$/);
        await shot(p, `newsletters-${width}-${theme}`);
        await p.getByTestId("newsletter-row").first().click();
        await p.getByTestId("chat-input").waitFor();
        await shot(p, `editeur-${width}-${theme}`);
        await p.goto(`${url}/app/reglages/ai`);
        await p.getByTestId("ai-card").waitFor();
        await noPrice(p, `réglages IA ${width}`);
        await shot(p, `reglages-ia-${width}-${theme}`);
        await p.goto(`${url}/app/reglages/sending`);
        await p.getByTestId("public-address-card").waitFor();
        await shot(p, `reglages-envoi-${width}-${theme}`);
        await p.context().close();
      }
    }
    const mobile = await newPage(browser, { width: 390 });
    await mobile.goto(`${url}/inscription`);
    await mobile.getByTestId("signup-closed").waitFor();
    await shot(mobile, "inscription-fermee-390-clair");
    await mobile.context().close();

    console.log(`appels reçus par le faux service : ${ai.calls}`);
    if (errors.length) throw new Error(`erreurs du navigateur :\n${[...new Set(errors)].join("\n")}`);
    console.log(`Parcours de l'édition locale réussi : ${shots.length} captures dans ${CAPTURES}`);
  } finally {
    await browser.close();
    ai.close();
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

function binDir(): string {
  for (let d = ROOT; d !== path.dirname(d); d = path.dirname(d))
    if (fs.existsSync(path.join(d, "node_modules/.bin/tsx"))) return path.join(d, "node_modules/.bin");
  throw new Error("node_modules introuvable : npm install.");
}
