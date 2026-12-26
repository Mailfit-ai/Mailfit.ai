import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { DEMO, HOLDOUT, LOCALES, TIME } from "../../shared/config.js";
import { withLocale } from "../i18n.js";
import { buildApp } from "../app.js";
import { systemContext, deleteOrganization } from "../accounts/service.js";
import type { Ctx, Services } from "../context.js";
import { schema } from "../db/index.js";
import { T } from "../db/scope.js";
import { journal } from "../mail/mailer.js";
import { saveBrand } from "../brand/service.js";
import { addMemory } from "../intelligence/memory.js";
import { createConnection, syncConnection } from "../connections/service.js";
import { setRule } from "../subscribers/service.js";
import { updateSenderDefaults } from "../accounts/service.js";
import { updateWebhook } from "../sending/provider-webhooks.js";
import { receiveWebhook } from "../sending/provider-webhooks.js";
import {
  cohortMembers,
  createNewsletter,
  getNlRow,
  parsed,
  saveNl,
  saveVersion,
  listVersions,
  validateFigures,
  validateLinks,
} from "../newsletters/service.js";
import { holdoutState } from "../holdout/state.js";
import { setOptions } from "../sending/options.js";
import { axisSummaryOf } from "../graph/branches.js";
import { launchSend, scheduleSend, runDueWaves, waitForRunner, nextWaveOf } from "../sending/service.js";
import { tokenFor, unsubscribePost } from "../unsubscribe/service.js";
import { uploadImage } from "../media/service.js";
import { computeGraph, ensureGraph } from "../graph/service.js";
import { proposeTraits, refreshInsights } from "../graph/ai.js";
import { installClock, type DemoClock } from "./clock.js";
import { createApiKey } from "../api/keys.js";
import { createModel, sendModel } from "../api/models.js";
import { createWorkflow, simulateWorkflow } from "../automation/workflows.js";
import { createWebhook, webhookTick } from "../api/webhooks.js";
import { DemoStripe } from "./billing.js";
import type { BrandProfile } from "../../shared/types.js";
import {
  DEMO_BRAND,
  DEMO_CATEGORIES,
  DEMO_CATEGORY_UNSUB_SHARE,
  DEMO_MEMORY,
  DEMO_NEWSLETTERS,
  demoChat,
  type DemoNewsletter,
  type DemoRates,
} from "./content.js";
import { createCategory, findActiveCategory, setNewsletterCategory } from "../categories/service.js";
import { uuidId } from "../lib/ids.js";
import { isoDate } from "../lib/time.js";
import { seededRandom, seedOf } from "../lib/random.js";

// Building the demo account (`npm run demo`).
// Everything goes through the repository's services (signup, organization, integrations, newsletters, sends, webhooks,
// unsubscribes, billing); a simulated clock dates each step over the last three months.

const here = path.dirname(fileURLToPath(import.meta.url));

interface DemoCredentials {
  email: string;
  password: string;
}

export interface SeedResult {
  created: boolean;
  orgId: string;
  workspaceId: string;
  credentials: DemoCredentials | null;
  stats: { contacts: number; newsletters: number; sends: number };
}

const demoEmail = (local: string) => `${local}@${DEMO.domain}`;

export function findDemoOrg(s: Pick<Services, "db">): { orgId: string; referenceAt: string } | null {
  const row = s.db.$client
    .prepare(
      'SELECT d.org_id AS orgId, d.reference_at AS referenceAt FROM demo_orgs d JOIN "organization" o ON o.id = d.org_id WHERE d.dataset IS NULL ORDER BY d.created_at DESC LIMIT 1',
    )
    .get() as { orgId: string; referenceAt: string } | undefined;
  return row ?? null;
}

// ---------- Internal HTTP client (signup, organization, team: the real path, cookies included) ----------

class Http {
  cookies = new Map<string, string>();
  constructor(
    private app: FastifyInstance,
    private origin: string,
    private lang: string = DEMO_LANGS[0],
  ) {}
  async call(method: string, url: string, body?: unknown) {
    const res = await this.app.inject({
      method: method as "GET",
      url,
      headers: {
        origin: this.origin,
        [LOCALES.header]: this.lang,
        ...(this.cookies.size ? { cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });
    const set = res.headers["set-cookie"];
    for (const line of Array.isArray(set) ? set : set ? [set] : []) {
      const [pair] = line.split(";");
      const i = pair.indexOf("=");
      const value = pair.slice(i + 1);
      if (/max-age=0/i.test(line) || value === "") this.cookies.delete(pair.slice(0, i));
      else this.cookies.set(pair.slice(0, i), value);
    }
    let json: any = null;
    try {
      json = res.body ? JSON.parse(res.body) : null;
    } catch {
      json = res.body;
    }
    if (res.statusCode >= 400) throw new Error(`${method} ${url} : ${res.statusCode} ${JSON.stringify(json).slice(0, 300)}`);
    return json;
  }
  async signUp(s: Services, email: string, name: string, password: string) {
    await this.call("POST", "/api/auth/sign-up/email", { email, password, name });
    const m = journal(s.db, 500).find((r) => r.toEmail === email.toLowerCase() && r.kind === "verifyEmail");
    const href = m?.html.match(/href="([^"]+)"/)?.[1]?.replace(/&amp;/g, "&");
    if (!href) throw new Error(`Lien de vérification introuvable pour ${email}`);
    const u = new URL(href);
    await this.app.inject({ method: "GET", url: u.pathname + u.search, headers: { origin: this.origin, [LOCALES.header]: this.lang } }).then((res) => {
      const set = res.headers["set-cookie"];
      for (const line of Array.isArray(set) ? set : set ? [set] : []) {
        const [pair] = line.split(";");
        const i = pair.indexOf("=");
        this.cookies.set(pair.slice(0, i), pair.slice(i + 1));
      }
    });
  }
  signIn(email: string, password: string) {
    return this.call("POST", "/api/auth/sign-in/email", { email, password });
  }
}

const password = () => crypto.randomBytes(32).toString("base64url").slice(0, DEMO.passwordChars);

// ---------- Deletion (--reset option) ----------

async function removeDemo(s: Services) {
  for (;;) {
    const found = findDemoOrg(s);
    if (!found) break;
    const ws = s.db.select().from(schema.workspaces).where(eq(schema.workspaces.orgId, found.orgId)).get();
    // The simulated subscription ends first (a subscribed organization cannot be deleted).
    s.db.update(schema.billingAccounts).set({ status: "canceled", subscriptionId: null }).where(eq(schema.billingAccounts.orgId, found.orgId)).run();
    if (ws) {
      const ctx = systemContext(s, ws.id, "system")!;
      s.db.$client
        .prepare("UPDATE newsletters SET status = 'done' WHERE status = 'sending' AND workspace_id IN (SELECT id FROM workspaces WHERE org_id = ?)")
        .run(found.orgId);
      const name = (s.db.$client.prepare('SELECT name FROM "organization" WHERE id = ?').get(found.orgId) as { name: string }).name;
      await deleteOrganization(ctx, name);
    } else {
      s.db.$client.prepare('DELETE FROM "member" WHERE organizationId = ?').run(found.orgId);
      s.db.$client.prepare('DELETE FROM "organization" WHERE id = ?').run(found.orgId);
    }
    s.db.$client.prepare("DELETE FROM demo_orgs WHERE org_id = ?").run(found.orgId);
  }
  s.db.$client.prepare('DELETE FROM demo_orgs WHERE dataset IS NULL AND org_id NOT IN (SELECT id FROM "organization")').run();
  // Demo team accounts (demo's reserved domain only).
  const users = s.db.$client.prepare('SELECT id FROM "user" WHERE email LIKE ?').all(`%@${DEMO.domain}`) as { id: string }[];
  const db = s.db.$client;
  db.transaction(() => {
    for (const u of users) {
      db.prepare('DELETE FROM "teamMember" WHERE userId = ?').run(u.id);
      db.prepare('DELETE FROM "member" WHERE userId = ?').run(u.id);
      db.prepare('DELETE FROM "invitation" WHERE inviterId = ?').run(u.id);
      db.prepare('DELETE FROM session_workspaces WHERE session_id IN (SELECT id FROM "session" WHERE userId = ?)').run(u.id);
      db.prepare('DELETE FROM "session" WHERE userId = ?').run(u.id);
      db.prepare('DELETE FROM "account" WHERE userId = ?').run(u.id);
      db.prepare("DELETE FROM user_prefs WHERE user_id = ?").run(u.id);
      db.prepare('DELETE FROM "user" WHERE id = ?').run(u.id);
    }
    db.prepare('DELETE FROM "invitation" WHERE email LIKE ?').run(`%@${DEMO.domain}`);
  })();
}

// ---------- Building ----------

export interface SeedOptions {
  reset?: boolean;
  // Reference date (today by default): the three months of history end there.
  now?: Date;
  // Number of contacts (tests use fewer).
  contacts?: number;
  log?: (line: string) => void;
  // Demo language: workspace, brand, newsletters and account interface. Only French is written.
  lang?: string;
}

// Languages in which the demo texts are written (brand, memory, newsletters).
export const DEMO_LANGS = ["fr-FR"] as const;

export async function seedDemo(s: Services, opts: SeedOptions = {}): Promise<SeedResult> {
  const log = opts.log ?? (() => {});
  const lang = opts.lang ?? DEMO_LANGS[0];
  if (!(DEMO_LANGS as readonly string[]).includes(lang)) throw new Error(`Langue de démonstration non écrite : ${lang} (écrites : ${DEMO_LANGS.join(", ")})`);
  const existing = findDemoOrg(s);
  if (existing && !opts.reset) {
    const ws = s.db.select().from(schema.workspaces).where(eq(schema.workspaces.orgId, existing.orgId)).get();
    return { created: false, orgId: existing.orgId, workspaceId: ws?.id ?? "", credentials: null, stats: counts(s, ws?.id ?? "") };
  }
  if (existing) {
    log("Suppression de l'ancienne démonstration");
    await removeDemo(s);
  }
  const ref = (opts.now ?? new Date()).getTime();
  const start = ref - 95 * TIME.dayMs;
  const clock = installClock(start);
  try {
    // Everything the code writes (graph labels, findings, product emails) is written in the demo language.
    return await withLocale(lang, () => build(s, { ...opts, lang }, ref, clock, log));
  } finally {
    clock.restore();
  }
}

function counts(s: Services, workspaceId: string) {
  const q = (sql: string) => (s.db.$client.prepare(sql).get(workspaceId) as { n: number }).n;
  return {
    contacts: q("SELECT COUNT(*) AS n FROM contacts WHERE workspace_id = ?"),
    newsletters: q("SELECT COUNT(*) AS n FROM newsletters WHERE workspace_id = ?"),
    sends: q("SELECT COUNT(*) AS n FROM sends WHERE workspace_id = ?"),
  };
}

// Approximate Paris time (UTC + 1 in winter, + 2 until the last Sunday of October).
function parisHour(ref: number, day: number, hour: number) {
  const d = new Date(ref + day * TIME.dayMs);
  const utc = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour, 0, 0);
  const offset =
    new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Paris", timeZoneName: "shortOffset" })
      .formatToParts(new Date(utc))
      .find((p) => p.type === "timeZoneName")?.value ?? "GMT+1";
  return utc - Number(offset.replace("GMT", "") || 0) * TIME.hourMs;
}

async function build(s0: Services, opts: SeedOptions, ref: number, clock: DemoClock, log: (l: string) => void): Promise<SeedResult> {
  const stripe = new DemoStripe();
  const s: Services = { ...s0 };
  const app = buildApp(s);
  await app.ready();
  try {
    const owner = new Http(app, s.runtime.publicUrl, opts.lang);
    const creds = { email: demoEmail(DEMO.team.owner.local), password: password() };
    log("Compte propriétaire et organisation");
    await owner.signUp(s, creds.email, DEMO.team.owner.name, creds.password);
    // Account interface in the demo language.
    await owner.call("PATCH", "/api/account/prefs", { locale: opts.lang });
    const org = await owner.call("POST", "/api/account/organization", { type: "agency", name: DEMO.organizationName, firstWorkspaceName: DEMO.companyName });
    const orgId: string = org.organizationId;
    const wsId: string = org.workspaceId;
    // Safeguard set before any integration: simulated connectors, no network call, no email.
    s.db
      .insert(schema.demoOrgs)
      .values({ orgId, referenceAt: new Date(ref).toISOString(), contacts: opts.contacts ?? DEMO.contacts, createdAt: new Date().toISOString() })
      .run();
    const second = await owner.call("POST", "/api/clients", { name: DEMO.secondWorkspaceName });
    const ws2Id: string = second.id ?? second.workspaceId;

    // Team: one admin, one member (the pending invitation is set at the end, at today's date).
    const ownerId = (s.db.$client.prepare('SELECT id FROM "user" WHERE email = ?').get(creds.email) as { id: string }).id;
    for (const [who, role] of [
      [DEMO.team.admin, "admin"],
      [DEMO.team.member, "member"],
    ] as const) {
      const email = demoEmail(who.local);
      const inv = await owner.call("POST", "/api/team/invitations", { email, role, workspaceId: wsId });
      const c = new Http(app, s.runtime.publicUrl, opts.lang);
      await c.signUp(s, email, who.name, password());
      await c.call("PATCH", "/api/account/prefs", { locale: opts.lang });
      await c.call("POST", `/api/invitations/${inv.id}/accept`);
    }

    const ctxOf = (id: string): Ctx => ({ ...systemContext(s, id, ownerId)!, userName: DEMO.team.owner.name });

    // Simulated paid plan: v50 subscription from the start (monthly), a payment declined then paid, move to
    // v100 11 days ago (current period: versions sent since then count in the month's usage).
    clock.set(clock.now() + 2 * TIME.hourMs);
    const customer = DemoStripe.customerFor(s, orgId);
    const subId = `sub_demo_${orgId.slice(-10)}`;
    let invoiceNo = 1;
    stripe.subscription(subId, customer, "v50", "active", clock.now(), orgId);
    await stripe.event(s, "checkout.session.completed", { mode: "subscription", customer, client_reference_id: orgId, subscription: subId });
    await stripe.event(s, "invoice.paid", stripe.invoice(customer, subId, "v50", "paid", invoiceNo++));

    // Second workspace (agency mode): a sister brand, set up, with no send.
    const ctx2 = ctxOf(ws2Id);
    saveBrand(
      ctx2,
      { ...DEMO_BRAND, brandName: DEMO.secondWorkspaceName, colors: { ...DEMO_BRAND.colors, accent: "#8a5a19", calloutBg: "#f7f0e6" } },
      [],
      "manual",
    );
    addMemory(ctx2, { kind: "fact", text: "Nordaline Formation organise des formations courtes au logiciel, en atelier et à distance." });

    // Steps specific to the demo organization (subscription, API): mixed into the workspace's three months.
    const extra: Step[] = [];
    // Payment declined then paid (Mailfit subscription), move to the higher plan.
    extra.push({
      at: ref - 35 * TIME.dayMs,
      run: async () => {
        stripe.subscription(subId, customer, "v50", "past_due", clock.now(), orgId);
        await stripe.event(s, "invoice.payment_failed", { ...stripe.invoice(customer, subId, "v50", "open", invoiceNo), status: "open" });
      },
    });
    extra.push({
      at: ref - 32 * TIME.dayMs,
      run: async () => {
        stripe.subscription(subId, customer, "v50", "active", clock.now() - 3 * TIME.dayMs, orgId);
        await stripe.event(s, "invoice.paid", stripe.invoice(customer, subId, "v50", "paid", invoiceNo++));
      },
    });
    for (const d of [-65])
      extra.push({
        at: ref + d * TIME.dayMs,
        run: async () => void (await stripe.event(s, "invoice.paid", stripe.invoice(customer, subId, "v50", "paid", invoiceNo++))),
      });
    extra.push({
      at: ref - 11 * TIME.dayMs,
      run: async () => {
        stripe.subscription(subId, customer, "v100", "active", clock.now(), orgId);
        await stripe.event(s, "customer.subscription.updated", { id: subId });
        await stripe.event(s, "invoice.paid", stripe.invoice(customer, subId, "v100", "paid", invoiceNo++));
      },
    });

    // API and MCP: a read-only key (never shown or written), an outgoing webhook to a reserved
    // domain (simulated deliveries), then a transactional template taken from "Bien démarrer" and its sends.
    extra.push({
      at: ref - 24 * TIME.dayMs,
      run: async () => {
        await createApiKey(ctxOf(wsId), { name: DEMO.api.keyName, scopes: [...DEMO.api.keyScopes] });
        await createWebhook(ctxOf(wsId), { url: `https://${DEMO.api.webhookHost}${DEMO.api.webhookPath}`, events: [...DEMO.api.webhookEvents] });
      },
    });
    let modelId = "";
    const modelFrom = DEMO_NEWSLETTERS.find((n) => n.key === DEMO.api.modelFrom)!;
    extra.push({
      at: parisHour(ref, modelFrom.day, modelFrom.hour) + 6 * TIME.hourMs,
      run: async () => {
        const c = ctxOf(wsId);
        const nl = s.db
          .select()
          .from(schema.newsletters)
          .where(eq(schema.newsletters.workspaceId, wsId))
          .all()
          .find((n) => n.name === modelFrom.name)!;
        modelId = createModel(c, { newsletterId: nl.id, name: DEMO.api.modelName, kind: "transactional" }).id;
        // Sample workflow around this template: simulated draft, never turned on (no automatic send).
        const W = DEMO.api.workflow;
        const wf = createWorkflow(c, {
          name: W.name,
          settings: { trigger: { event: W.trigger, conditions: [] }, entry: { mode: "once" } },
          graph: {
            start: "s1",
            steps: [
              { id: "s1", type: "send", label: W.labels.welcome, templateId: modelId, next: "w1" },
              {
                id: "w1",
                type: "wait",
                label: W.labels.wait,
                wait: { mode: "event", event: W.waitEvent, amount: W.waitDays, unit: "days" },
                next: "x1",
                timeoutNext: "c1",
              },
              {
                id: "c1",
                type: "condition",
                label: W.labels.pro,
                branches: [{ label: W.labels.pro, conditions: [{ id: "addressType", params: { types: ["professional"] } }], next: "u1" }],
                defaultNext: "x1",
              },
              { id: "u1", type: "update", label: W.labels.follow, trait: W.followTrait, value: W.followValue, next: "x1" },
              { id: "x1", type: "exit", label: W.labels.end },
            ],
          },
        });
        await simulateWorkflow(c, wf.id, { email: W.simulatedEmail }).catch(() => undefined);
      },
    });
    for (let d = modelFrom.day + 1; d <= -1; d++)
      extra.push({
        at: ref + d * TIME.dayMs + 10 * TIME.hourMs,
        run: async () => {
          const c = ctxOf(wsId);
          // Today's new signups (drawn at random among subscribers): the app calls the API on signup.
          const r = seededRandom(DEMO.seed + d * 7);
          const subs = s.db.$client.prepare("SELECT email FROM contacts WHERE workspace_id = ? AND status = 'subscribed' ORDER BY email").all(wsId) as {
            email: string;
          }[];
          for (let i = 0; i < DEMO.api.modelSendsPerDay; i++) {
            const email = subs[Math.floor(r() * subs.length)]?.email;
            if (email) await sendModel(c, modelId, { email, allowDuplicate: true }, { source: "api" }).catch(() => undefined);
          }
        },
      });
    // Outgoing webhooks: collection and delivery each day, then a retry one hour later.
    for (let d = -24; d <= -1; d++)
      for (const h of [7, 8]) extra.push({ at: ref + d * TIME.dayMs + h * TIME.hourMs, run: async () => void (await webhookTick(s)) });

    await populate(s, { wsId, ctxOf, ref, clock, log, extra });

    // Pending invitation, set today (an invitation has an expiry date).
    const fresh = new Http(app, s.runtime.publicUrl, opts.lang);
    await fresh.signIn(creds.email, creds.password);
    await fresh.call("POST", "/api/team/invitations", { email: demoEmail(DEMO.team.invited.local), role: DEMO.team.invited.role, workspaceId: wsId });
    // Build sessions closed: the person signs in with their credentials.
    s.db.$client.prepare('DELETE FROM "session" WHERE userId IN (SELECT id FROM "user" WHERE email LIKE ?)').run(`%@${DEMO.domain}`);
    return { created: true, orgId, workspaceId: wsId, credentials: creds, stats: counts(s, wsId) };
  } finally {
    await app.close();
  }
}

export type Step = { at: number; run: () => Promise<void> };

// What a demo workspace is made of: the Atelier Nordaline data set (npm run demo, npm run demo:client) or the
// showcase's. Same build, different content.
export interface DemoDataset {
  // Root of every draw of the build (single version, opens, clicks, payments, bounces, unsubscribes): two builds
  // give the same figures, and both languages of a data set the same readers and responses.
  seed: number;
  brand: BrandProfile;
  // Logo file (server/demo/assets or the data set's own folder) and its size in the email (null: half the image).
  logoFile: string;
  logoSize: { width: number; height: number } | null;
  sender: { fromName: string; fromEmail: string; replyTo: string };
  memory: { kind: "fact" | "answer" | "vocabulary" | "rule"; text: string }[];
  categories: { key: string; name: string; description: string }[];
  categoryUnsubShare: number;
  newsletters: DemoNewsletter[];
  // Languages of the briefs (the versions are written in them).
  languages: string[];
  holdoutShare: number;
  // Simulated integrations (the sending tool first): created with a fake key, served by the simulators.
  connect: (ctx: Ctx) => Promise<{ platformId: string }>;
  chat: (nl: DemoNewsletter) => { role: "user" | "assistant"; text: string }[];
  // Amounts of the purchases made within the measurement window.
  amounts: number[];
  // Rates held exactly in each arm (single version, versions) instead of drawn person by person: a small
  // audience then shows the rates of the data set rather than the luck of the draw.
  steadyRates?: boolean;
  // Fewest readers of the single version at each send: its draw is redone (another seed) until it reaches this
  // number, so the statistics page can show it send after send. Same share, same rates: only who is drawn changes.
  holdoutMin?: number;
}

const NORDALINE: DemoDataset = {
  seed: DEMO.seed,
  brand: DEMO_BRAND,
  logoFile: path.join(here, "assets", "logo.png"),
  logoSize: null,
  sender: { fromName: DEMO.companyName, fromEmail: `bonjour@${DEMO.domain}`, replyTo: `support@${DEMO.domain}` },
  memory: DEMO_MEMORY,
  categories: DEMO_CATEGORIES,
  categoryUnsubShare: DEMO_CATEGORY_UNSUB_SHARE,
  newsletters: DEMO_NEWSLETTERS,
  languages: ["fr"],
  holdoutShare: DEMO.holdoutShare,
  async connect(ctx) {
    const platform = await createConnection(ctx, { provider: DEMO.platform, label: "Resend", config: { apiKey: DEMO.fakeSecret } });
    await createConnection(ctx, { provider: "stripe", label: "Stripe", config: { apiKey: DEMO.fakeSecret } });
    await createConnection(ctx, { provider: "posthog", label: "PostHog", config: { apiKey: DEMO.fakeSecret, projectId: "24816" } });
    await createConnection(ctx, {
      provider: "mongodb",
      label: "Base produit",
      config: {
        uri: `mongodb://${DEMO.fakeSecret}@base.${DEMO.domain}/atelier`,
        database: "atelier",
        collection: "comptes",
        mapping:
          "email=email\nmetier=metier\ntaille_equipe=taille_equipe\nmodules=modules\ndevis_30_jours=devis_30_jours\nprojets_actifs=projets_actifs\nlangue=langue",
      },
    });
    return { platformId: platform.id };
  },
  chat: demoChat,
  amounts: [60, 80, 90, 120],
};

// The content of a demo workspace: brand, memory, simulated integrations, three months of sends, then the
// scheduled newsletter and today's draft. Shared by the demo organization and the demo
// client of a real organization (extra: steps specific to the demo organization). The safeguard
// (demo_orgs or demo_workspaces) is set BEFORE: simulated connectors, no network call, no email.
export async function populate(
  s: Services,
  p: {
    wsId: string;
    ctxOf: (id: string) => Ctx;
    ref: number;
    clock: DemoClock;
    log: (l: string) => void;
    extra: Step[];
    data?: DemoDataset;
    // Secret of the simulated provider's webhook (the extra steps that replay provider events need it).
    whSecret?: string;
  },
) {
  const { wsId, ctxOf, ref, clock, log } = p;
  const data = p.data ?? NORDALINE;
  let ctx = ctxOf(wsId);
  {
    // Brand, logo, sender, memory.
    log("Marque, mémoire et intégrations");
    const brand = { ...data.brand };
    if (fs.existsSync(data.logoFile)) {
      const alt = brand.brandName;
      const img = await uploadImage(ctx, { data: fs.readFileSync(data.logoFile).toString("base64"), alt, usage: "logo" });
      const size = data.logoSize ?? { width: Math.round(img.width / 2), height: Math.round(img.height / 2) };
      Object.assign(brand, { logoUrl: img.url, logoWidth: size.width, logoHeight: size.height, logoAlt: alt });
    }
    saveBrand(ctx, brand, [], "manual");
    updateSenderDefaults(ctx, data.sender);
    ctx = ctxOf(wsId);
    for (const m of data.memory) addMemory(ctx, m);
    // Unsubscribe categories: each newsletter carries one.
    for (const c of data.categories) createCategory(ctx, { name: c.name, description: c.description });

    // Simulated integrations.
    const { platformId } = await data.connect(ctx);
    setRule(ctx, { connectionId: platformId, field: null, values: [] });
    const whSecret = p.whSecret ?? webhookSecret();
    updateWebhook(ctx, { secret: whSecret });
    await proposeTraits(ctx, { force: true });

    // ---------- The three months, in order ----------
    const syncAll = async () => {
      for (const c of s.db.select().from(schema.connections).where(eq(schema.connections.workspaceId, wsId)).all())
        await syncConnection(ctxOf(wsId), c.id, "auto");
    };
    const steps: Step[] = [];
    for (let t = ref - 91 * TIME.dayMs; t <= ref - TIME.dayMs; t += 7 * TIME.dayMs)
      steps.push({
        at: t + 6 * TIME.hourMs,
        run: async () => {
          await syncAll();
          ensureGraph(ctxOf(wsId), { trigger: "weekly", forceRun: true });
        },
      });
    steps.push(...p.extra);
    for (const nl of data.newsletters.filter((n) => n.status === "sent"))
      steps.push({
        at: parisHour(ref, nl.day, nl.hour) - (nl.timing === "same" ? 0 : TIME.hourMs),
        run: () => sendPast(s, ctxOf, wsId, nl, clock, ref, whSecret, log, data),
      });
    steps.sort((a, b) => a.at - b.at);
    for (const st of steps) {
      if (st.at > clock.now()) clock.set(st.at);
      await st.run();
    }

    // Today: last sync, today's snapshot, findings, scheduled newsletter, draft.
    clock.set(ref - TIME.minuteMs);
    await syncAll();
    ctx = ctxOf(wsId);
    for (const nl of data.newsletters.filter((n) => n.status !== "sent")) await prepareNewsletter(ctxOf(wsId), nl, ref, data);
    clock.restore();
    // This week's snapshot, taken at the real time (date brackets follow the time): its movements
    // compare with the one from a week ago, and the findings read on it are not "changed since".
    ctx = ctxOf(wsId);
    ensureGraph(ctx, { trigger: "weekly", forceRun: true });
    await refreshInsights(ctx, { force: true });
  }
}

/** @public Also used by the showcase of the hosted edition (server/demo/showcase.ts). */
export const webhookSecret = () => `whsec_${crypto.randomBytes(24).toString("base64")}`;

// What the provider reports after sends (delivered, opened, clicked, bounced), through the real webhook route with
// a valid signature, dated by the simulated clock. rows: the sends (address, provider message id, send date).
/** @public Also used by the showcase of the hosted edition (server/demo/showcase.ts). */
export async function replayProviderEvents(
  s: Services,
  wsId: string,
  rows: { email: string; mid: string; at: string; rates: Pick<DemoRates, "open" | "click" | "bounce"> }[],
  o: { clock: DemoClock; whSecret: string; link: string; seed: number; tag: string },
) {
  const r = seededRandom(o.seed % 2_147_483_647);
  const events: { at: number; type: string; email: string; mid: string; link?: string }[] = [];
  for (const row of rows) {
    const t0 = Date.parse(row.at);
    if (r() < row.rates.bounce) {
      events.push({ at: t0 + 40_000, type: "email.bounced", email: row.email, mid: row.mid });
      continue;
    }
    events.push({ at: t0 + 20_000, type: "email.delivered", email: row.email, mid: row.mid });
    if (r() < row.rates.open) {
      const openAt = t0 + Math.round(r() * 20 * TIME.minuteMs) + TIME.minuteMs;
      events.push({ at: openAt, type: "email.opened", email: row.email, mid: row.mid });
      if (r() < row.rates.click / row.rates.open)
        events.push({ at: openAt + Math.round(r() * 120_000) + 5_000, type: "email.clicked", email: row.email, mid: row.mid, link: o.link });
    }
  }
  events.sort((a, b) => a.at - b.at);
  const endpoint = s.db.$client.prepare("SELECT id FROM webhook_endpoints WHERE workspace_id = ? AND provider = 'resend'").get(wsId) as
    { id: string } | undefined;
  if (!endpoint) return;
  const key = Buffer.from(o.whSecret.replace(/^whsec_/, ""), "base64");
  let n = 0;
  for (const e of events) {
    if (e.at > o.clock.now()) o.clock.set(e.at);
    const svixId = `msg_demo_${o.tag}_${n++}`;
    const ts = String(Math.floor(e.at / 1000));
    const body = JSON.stringify({
      type: e.type,
      created_at: new Date(e.at).toISOString(),
      data: { email_id: e.mid, to: [e.email], ...(e.link ? { click: { link: e.link } } : {}) },
    });
    const sig = crypto.createHmac("sha256", key).update(`${svixId}.${ts}.${body}`).digest("base64");
    await receiveWebhook(s, "resend", endpoint.id, body, { "svix-id": svixId, "svix-timestamp": ts, "svix-signature": `v1,${sig}` });
  }
}

// Brief, groups, options and versions of a newsletter, then figures and links approved as a client would do.
/** @public Also used by the showcase of the hosted edition (server/demo/showcase.ts). */
export async function prepareNewsletter(ctx: Ctx, nl: DemoNewsletter, ref: number, data: DemoDataset = NORDALINE) {
  const { id } = createNewsletter(ctx, { name: nl.name });
  const known = data.categories.find((c) => c.key === nl.category);
  const category = known ? findActiveCategory(ctx.scope, known.name) : null;
  if (category) setNewsletterCategory(ctx, id, category.id);
  saveNl(ctx, id, { brief: { text: nl.brief, mainLink: nl.mainLink, languages: data.languages }, cohorts: nl.cohorts, questions: [] });
  // The editor thread: the request and the answers, text only (no action to undo).
  const chat = data.chat(nl);
  chat.forEach((m, i) =>
    ctx.scope.insert(T.chatMessages, {
      id: uuidId("cm"),
      newsletterId: id,
      role: m.role,
      text: m.text,
      actions: "[]",
      snapshot: null,
      undone: 0,
      aiMode: m.role === "assistant" ? ctx.ai.mode : null,
      createdAt: new Date(Date.now() - (chat.length - i) * 150_000).toISOString(),
    }),
  );
  // The split axis, as the AI thread records it ("Split by" banner, statistics per branch): an
  // axis missing from the demo graph stops the build rather than showing a raw identifier.
  // Read-only access to the graph (no extra snapshot: the weekly snapshots keep their dates).
  if (nl.axis) {
    const g = computeGraph(ctx);
    const missing = nl.axis.ids.filter((a) => !g || !axisSummaryOf(g, a));
    if (missing.length) throw new Error(`Démonstration : axe inconnu du graphe pour « ${nl.name} » : ${missing.join(", ")}`);
  }
  setOptions(ctx, id, {
    axis: nl.axis ? { ids: nl.axis.ids, reason: nl.axis.reason, by: "ai", alternatives: [] } : null,
    // Holdout group a bit larger than the default setting (within the allowed bounds): the difference can be measured.
    holdout: { enabled: nl.holdout, share: data.holdoutShare },
    timing: { mode: nl.timing, ...(nl.timing === "local" ? { localTime: `${String(nl.hour).padStart(2, "0")}:00` } : {}) },
    ...(nl.cohorts.length > 1 ? { versionTarget: nl.cohorts.length } : {}),
  });
  if (nl.holdout) holdoutDraw(ctx, id, `demo:${data.seed}:${nl.key}`, data.holdoutMin ?? 0);
  for (const [cohortId, content] of Object.entries(nl.versions)) {
    if (cohortId === HOLDOUT.cohortId && !nl.holdout) continue;
    saveVersion(ctx, id, cohortId, content, []);
  }
  for (const item of listVersions(ctx, id)) {
    if (!item.version) continue;
    if (item.version.blockingFigures.length) validateFigures(ctx, id, item.cohort.id, item.version.blockingFigures);
  }
  for (const item of listVersions(ctx, id)) {
    if (item.version?.blockingLinks.length) validateLinks(ctx, id, item.cohort.id, item.version.unknownLinks);
  }
  if (nl.status === "scheduled") {
    const d = new Date(ref + nl.day * TIME.dayMs);
    const local = `${isoDate(d)}T${String(nl.hour).padStart(2, "0")}:00`;
    await scheduleSend(ctx, id, { confirm: true, expectedCount: -1, at: local });
  }
  return id;
}

// The single version of a demo newsletter: drawn from a seed named after the data set and the newsletter (not its id),
// so the same at every build and in both languages; drawn again ("<seed>:<n>") until it has at least `min` readers,
// within DEMO.holdoutDraws tries. A client's newsletter keeps its own random draw (server/sending/options.ts).
function holdoutDraw(ctx: Ctx, newsletterId: string, seed: string, min: number) {
  const row = getNlRow(ctx, newsletterId);
  const members = cohortMembers(ctx, parsed(row).cohorts, row.categoryId);
  const set = (s: string) => ctx.scope.update(T.newsletterOptions, { holdoutSeed: s }, eq(T.newsletterOptions.newsletterId, newsletterId));
  set(seed);
  for (let n = 0; n < DEMO.holdoutDraws && holdoutState(ctx, newsletterId, members).count < min; n++) set(`${seed}:${n + 1}`);
}

// A newsletter sent in the past: prepared, launched, waves sent, then what followed (provider
// events, unsubscribes through the page, purchases in the measurement window).
async function sendPast(
  s: Services,
  ctxOf: (id: string) => Ctx,
  wsId: string,
  nl: DemoNewsletter,
  clock: DemoClock,
  ref: number,
  whSecret: string,
  log: (l: string) => void,
  data: DemoDataset,
) {
  log(`Newsletter « ${nl.name} »`);
  let ctx = ctxOf(wsId);
  const id = await prepareNewsletter(ctx, nl, ref, data);
  await launchSend(ctx, id, { confirm: true, expectedCount: -1 });
  await waitForRunner(id);
  for (let guard = 0; guard < 400; guard++) {
    ctx = ctxOf(wsId);
    const next = nextWaveOf(ctx, id);
    const status = ctx.scope.one(T.newsletters, eq(T.newsletters.id, id))!.status;
    if (status !== "sending") break;
    if (next && Date.parse(next) > clock.now()) clock.set(Date.parse(next));
    else if (!next) clock.set(clock.now() + 30 * TIME.minuteMs);
    await runDueWaves(s, wsId);
    await waitForRunner(id);
  }
  // What followed the send.
  const rows = ctx.scope
    .prepare(
      "SELECT s.email, s.cohort_id AS cohort, s.provider_message_id AS mid, COALESCE(p.due_at, n.sent_at) AS at FROM sends s JOIN newsletters n ON n.id = s.newsletter_id LEFT JOIN send_plan p ON p.newsletter_id = s.newsletter_id AND p.email = s.email WHERE s.workspace_id = @ws AND s.newsletter_id = @nl AND s.status = 'sent' ORDER BY at, s.email",
    )
    .all<{ email: string; cohort: string; mid: string; at: string }>({ nl: id });
  const r = seededRandom(seedOf(`demo:${data.seed}:${nl.key}:events`));
  type Ev = { at: number; type: string; email: string; mid: string; link?: string };
  const events: Ev[] = [];
  const unsubs: { at: number; email: string }[] = [];
  const payments: { email: string; at: string; amount: number; ref: string }[] = [];
  const windowDays = HOLDOUT.windowDays;
  // Steady rates: a running total per arm and outcome, starting at a drawn offset (error diffusion).
  const totals = new Map<string, number>();
  const hit = (key: string, p: number) => {
    if (!data.steadyRates) return r() < p;
    const v = (totals.get(key) ?? r()) + p;
    totals.set(key, v >= 1 ? v - 1 : v);
    return v >= 1;
  };
  for (const row of rows) {
    const arm = row.cohort === HOLDOUT.cohortId ? "single" : "versions";
    const rates: DemoRates = arm === "single" ? nl.rates.single : nl.rates.versions;
    const t0 = Date.parse(row.at);
    if (hit(`${arm}.bounce`, rates.bounce)) {
      events.push({ at: t0 + 40_000, type: "email.bounced", email: row.email, mid: row.mid });
      continue;
    }
    events.push({ at: t0 + 20_000, type: "email.delivered", email: row.email, mid: row.mid });
    if (hit(`${arm}.open`, rates.open)) {
      const openAt = t0 + Math.round(-Math.log(1 - r() * 0.98) * 4 * TIME.hourMs) + TIME.minuteMs;
      events.push({ at: openAt, type: "email.opened", email: row.email, mid: row.mid });
      if (hit(`${arm}.click`, rates.click / rates.open))
        events.push({ at: openAt + Math.round(r() * 300_000) + 5_000, type: "email.clicked", email: row.email, mid: row.mid, link: nl.mainLink });
      if (hit(`${arm}.unsub`, rates.unsub / rates.open)) unsubs.push({ at: openAt + 90_000, email: row.email });
    }
    if (hit(`${arm}.pay`, rates.pay)) {
      const amount = data.amounts[Math.floor(r() * data.amounts.length)];
      payments.push({
        email: row.email,
        at: new Date(t0 + Math.round((0.1 + r() * (windowDays - 1.2)) * TIME.dayMs)).toISOString(),
        amount,
        ref: `in_demo_${id.slice(-6)}_${payments.length}`,
      });
    }
  }
  events.sort((a, b) => a.at - b.at);
  const endpoint = s.db.$client.prepare("SELECT id FROM webhook_endpoints WHERE workspace_id = ? AND provider = 'resend'").get(wsId) as
    { id: string } | undefined;
  const key = Buffer.from(whSecret.replace(/^whsec_/, ""), "base64");
  let n = 0;
  const unsubQueue = [...unsubs].sort((a, b) => a.at - b.at);
  // Some readers leave only this email's category (separate draw: the other draws do not move).
  const categoryId = ctx.scope.one(T.newsletters, eq(T.newsletters.id, id))!.categoryId;
  const pick = seededRandom(seedOf(`demo:${data.seed}:${nl.key}:category`));
  const leave = (email: string) =>
    categoryId && pick() < data.categoryUnsubShare
      ? unsubscribePost(s.db, tokenFor(ctx.scope, email), "action=unsubscribe-category", { category: categoryId })
      : unsubscribePost(s.db, tokenFor(ctx.scope, email), "action=unsubscribe");
  for (const e of events) {
    while (unsubQueue.length && unsubQueue[0].at <= e.at) {
      const u = unsubQueue.shift()!;
      clock.set(u.at);
      leave(u.email);
    }
    if (!endpoint) break;
    clock.set(e.at);
    const svixId = `msg_demo_${id.slice(-6)}_${n++}`;
    const ts = String(Math.floor(e.at / 1000));
    const body = JSON.stringify({
      type: e.type,
      created_at: new Date(e.at).toISOString(),
      data: {
        email_id: e.mid,
        to: [e.email],
        ...(e.type === "email.bounced" ? { bounce: { type: "Permanent" } } : {}),
        ...(e.link ? { click: { link: e.link } } : {}),
      },
    });
    const sig = crypto.createHmac("sha256", key).update(`${svixId}.${ts}.${body}`).digest("base64");
    await receiveWebhook(s, "resend", endpoint.id, body, { "svix-id": svixId, "svix-timestamp": ts, "svix-signature": `v1,${sig}` });
  }
  for (const u of unsubQueue) {
    clock.set(u.at);
    leave(u.email);
  }
  if (payments.length)
    s.db
      .insert(schema.demoPayments)
      .values(payments.map((p) => ({ workspaceId: wsId, ...p })))
      .onConflictDoNothing()
      .run();
}
