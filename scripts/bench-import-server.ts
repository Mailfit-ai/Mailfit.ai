// Import benchmark: the measured server. Started by scripts/bench-import.ts in a separate process,
// with bounded memory (--max-old-space-size). Same app as production (buildApp, SQLite database
// on disk, Better Auth), simulated providers (scripts/bench-import-providers.ts). It records the
// longest pause of its own event loop and its peak resident memory; the parent process measures
// response times as seen from outside.
import fs from "node:fs";
import path from "node:path";
import v8 from "node:v8";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { openDb } from "../server/db/index.js";
import { createAuth, migrateAuth } from "../server/auth/auth.js";
import { buildApp } from "../server/app.js";
import { DemoProvider } from "../server/ai/provider.js";
import { generateMasterKey } from "../server/security/crypto.js";
import { JournalMailer } from "../server/mail/mailer.js";
import { ProductMail } from "../server/mail/product.js";
import { setSesClientFactory } from "../server/connectors/platforms/ses.js";
import { setOrgPlan } from "../server/billing/quota.js";
import { encryptJson } from "../server/security/crypto.js";
import { systemContext } from "../server/accounts/service.js";
import { loadAudience, invalidateAudience } from "../server/audience/service.js";
import { refreshTiming } from "../server/timing/contacts.js";
import { setRule, syncAddressBook } from "../server/subscribers/service.js";
import { computeGraph, invalidateGraph } from "../server/graph/service.js";
import { loadExclusions } from "../server/sending/engine.js";
import { PLANS } from "../shared/config.js";
import type { Services } from "../server/context.js";
import { Client, OFFLINE_DNS, TEST_AUTH_SECRET, TEST_RUNTIME } from "../tests/helpers/world.js";
import { fixtures } from "../tests/helpers/fixtures.js";
import { fakeFetch, fakeSes, type FakeOptions, type SendLog } from "./bench-import-providers.js";

export interface ChildOptions {
  dir: string;
  port: number;
  contacts: number;
  latencyMs: number;
  // Workspaces that import (one per organization); withSend: one more workspace that sends during the import.
  workspaces: number;
  withSend: boolean;
}

export interface ChildReady {
  type: "ready";
  origin: string;
  importers: { cookie: string; workspaceId: string }[];
  sender: { cookie: string; newsletterId: string; recipients: number } | null;
}

const opts = JSON.parse(process.argv[2]) as ChildOptions;

// ---------- Internal measurements ----------
const eld = monitorEventLoopDelay({ resolution: 10 });
eld.enable();
let peakHeap = 0;
let peakRss = 0;
let rssAtReset = 0;
const sampler = setInterval(() => {
  peakHeap = Math.max(peakHeap, v8.getHeapStatistics().used_heap_size);
  peakRss = Math.max(peakRss, process.memoryUsage.rss());
}, 50);
sampler.unref();

function dbBytes(): number {
  let n = 0;
  for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) n += fs.existsSync(f) ? fs.statSync(f).size : 0;
  return n;
}

// ---------- Application ----------
const dbFile = path.join(opts.dir, "bench.sqlite");
for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) fs.rmSync(f, { force: true });
const db = openDb(dbFile);
const runtime = { ...TEST_RUNTIME, publicUrl: `http://127.0.0.1:${opts.port}`, allowedOrigins: [`http://127.0.0.1:${opts.port}`] };
const mail = new ProductMail(db, new JournalMailer(db), runtime.publicUrl, runtime.landingUrl);
const authOptions = {
  sqlite: db.$client,
  secret: TEST_AUTH_SECRET,
  baseURL: runtime.publicUrl,
  trustedOrigins: runtime.allowedOrigins,
  secureCookies: false,
  rateLimit: false,
  emails: mail.authEmails(),
  verifyEmail: mail.enabled,
};
await migrateAuth(authOptions);
const auth = createAuth(authOptions);

const providerOptions = (prefix: string): FakeOptions => ({ contacts: opts.contacts, latencyMs: opts.latencyMs, prefix });
const sendLog: SendLog = { at: [] };
setSesClientFactory(fakeSes({ AKIABENCHA: providerOptions("a"), AKIABENCHB: providerOptions("b") }));
const outboxDir = path.join(opts.dir, "outbox");
fs.mkdirSync(outboxDir, { recursive: true });
const services: Services = {
  db,
  auth,
  masterKey: generateMasterKey(),
  ai: new DemoProvider(fixtures()),
  runtime,
  mail,
  deps: {
    fetch: fakeFetch({ stripe: providerOptions("a"), stripe_b: providerOptions("b"), posthog: providerOptions("a"), posthog_b: providerOptions("b") }, sendLog),
    now: () => new Date(),
    outboxDir,
    dns: OFFLINE_DNS,
    checkLinks: false,
  },
} as Services;
const app = buildApp(services);
await app.listen({ host: "127.0.0.1", port: opts.port });

// ---------- Accounts ----------
const PAID = PLANS.find((p) => !p.free)!.id;
async function account(email: string) {
  const c = new Client(app, undefined, runtime.publicUrl, db);
  await c.register(email, { name: `Banc ${email}` });
  const acc = await c.ok("GET", "/api/account");
  setOrgPlan(db, acc.organization.id, PAID);
  return { c, acc };
}

const importers: ChildReady["importers"] = [];
for (let i = 0; i < opts.workspaces; i++) {
  const { c, acc } = await account(`banc${i}@bench.example`);
  importers.push({ cookie: c.cookieHeader, workspaceId: acc.workspace.id });
}

let sender: ChildReady["sender"] = null;
if (opts.withSend) {
  // Sending workspace: example data (3000 contacts), direct send through simulated Resend at 20 per second.
  const { c, acc } = await account("envoi@bench.example");
  await c.ok("POST", "/api/onboarding/example");
  await c.ok("POST", "/api/brand/proposal/accept");
  db.$client
    .prepare("UPDATE connections SET provider = ?, config_enc = ? WHERE workspace_id = ? AND kind = 'platform'")
    .run("resend", encryptJson({ apiKey: "re_bench", maxPerSecond: "20" }, services.masterKey), acc.workspace.id);
  const source = (await c.ok("GET", "/api/connections?kind=source"))[0];
  await c.ok("PUT", "/api/subscribers/rule", { connectionId: source.id });
  const nl = await c.ok("POST", "/api/newsletters", { name: "Décembre" });
  await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "On annonce les modèles partagés et l'export." });
  await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Oui, inclus dans l'offre Équipe. 30 est juste." });
  await c.ok("POST", `/api/newsletters/${nl.id}/versions/actifs/figures`, { figures: ["30"] });
  const pf = await c.ok("GET", `/api/newsletters/${nl.id}/preflight`);
  sender = { cookie: c.cookieHeader, newsletterId: nl.id, recipients: pf.recipientCount };
}

// ---------- Cost of the computations that follow an import (called after the import) ----------
function time<T>(fn: () => T): { ms: number; value: T } {
  const t = performance.now();
  const value = fn();
  return { ms: Math.round(performance.now() - t), value };
}

function costs(workspaceId: string) {
  const ctx = systemContext(services, workspaceId, "system")!;
  invalidateAudience(workspaceId);
  invalidateGraph(workspaceId);
  const out: Record<string, number> = {};
  const aud = time(() => loadAudience(ctx));
  out.profiles = aud.value.profiles.length;
  out.audienceMs = aud.ms;
  out.exclusionsMs = time(() => loadExclusions(ctx.scope)).ms;
  out.timingMs = time(() => refreshTiming(ctx)).ms;
  out.addressBookMs = time(() => syncAddressBook(ctx)).ms;
  out.graphMs = time(() => computeGraph(ctx, true)).ms;
  // Direct send: set the imported integration as the subscriber list (first alignment of the contact book).
  const conn = db.$client.prepare("SELECT id FROM connections WHERE workspace_id = ? ORDER BY created_at LIMIT 1").get(workspaceId) as
    { id: string } | undefined;
  if (conn) out.subscribeRuleMs = time(() => setRule(ctx, { connectionId: conn.id })).ms;
  return out;
}

process.on("message", (m: any) => {
  if (m?.type === "reset") {
    eld.reset();
    peakHeap = 0;
    peakRss = process.memoryUsage.rss();
    rssAtReset = peakRss;
    sendLog.at.length = 0;
    process.send!({ type: "reset" });
  } else if (m?.type === "stats") {
    const sends = sendLog.at;
    let maxGap = 0;
    for (let i = 1; i < sends.length; i++) maxGap = Math.max(maxGap, sends[i] - sends[i - 1]);
    process.send!({
      type: "stats",
      eldMaxMs: Math.round(eld.max / 1e6),
      eldP99Ms: Math.round(eld.percentile(99) / 1e6),
      peakRss: Math.max(peakRss, process.memoryUsage.rss()),
      // Peak over the whole life of the process (ru_maxrss), including during a loop pause.
      maxRss: process.resourceUsage().maxRSS * 1024,
      peakHeap,
      rssAtReset,
      heapLimit: v8.getHeapStatistics().heap_size_limit,
      dbBytes: dbBytes(),
      sends: sends.length,
      sendMaxGapMs: maxGap,
    });
  } else if (m?.type === "costs") {
    try {
      process.send!({ type: "costs", value: costs(m.workspaceId) });
    } catch (e) {
      process.send!({
        type: "costs",
        error: String((e as Error).stack)
          .split("\n")
          .slice(0, 8)
          .join(" | "),
      });
    }
  } else if (m?.type === "stop") {
    void app.close().then(() => process.exit(0));
  }
});

process.send!({ type: "ready", origin: runtime.publicUrl, importers, sender } satisfies ChildReady);
