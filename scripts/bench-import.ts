// Replayable import benchmark (load handling on a small machine).
//
//   npm run bench:import -- --contacts 50000 --source stripe|ses|csv|posthog [--workspaces 2] [--with-send]
//                           [--heap 512] [--latency 80] [--port N] [--dir /throwaway/path] [--out results.jsonl]
//
// Starts the server (scripts/bench-import-server.ts) in a separate process, memory bounded by --heap (MB,
// --max-old-space-size), on a throwaway SQLite database in --dir. Providers are simulated locally
// (realistic pagination, --latency ms per page): no network call. During the import, this process polls
// /api/health and one app page (integrations list) every 250 ms and records their response
// times. The server records the longest pause of its event loop and its peak memory.
// --workspaces 2: two workspaces import at the same time. --with-send: a third workspace sends a newsletter
// by direct send (simulated Resend, 20 per second) during the import; we record the longest gap between two sends.
import { fork } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { ChildOptions, ChildReady } from "./bench-import-server.js";
import { csvLines } from "./bench-import-providers.js";

type Source = "stripe" | "ses" | "csv" | "posthog";

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

const source = arg("source", "csv") as Source;
if (!["stripe", "ses", "csv", "posthog"].includes(source)) throw new Error(`--source : stripe, ses, csv ou posthog (reçu ${source})`);
const contacts = Number(arg("contacts", "10000"));
const workspaces = Number(arg("workspaces", "1"));
const withSend = flag("with-send");
// Bounded heap memory: 2 GB of memory shared with the system and Caddy. Without a setting, V8 takes about a
// quarter of physical memory, roughly 512 MB on this machine.
const heap = Number(arg("heap", "512"));
const latencyMs = Number(arg("latency", "80"));
// Free port picked at startup (5310 and 5311 are the development ones), unless --port.
const port = Number(arg("port", "0")) || (await freePort());
const dir = arg("dir", path.join(os.tmpdir(), "mailfit-bench"));
const out = arg("out", "");
fs.mkdirSync(dir, { recursive: true });

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const p = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(p));
    });
  });
}

// ---------- HTTP without timeout (an import can last several minutes) ----------
interface Res {
  status: number;
  body: string;
  ms: number;
}
function request(method: string, url: string, headers: Record<string, string>, body?: string): Promise<Res> {
  const t = performance.now();
  return new Promise((resolve) => {
    const req = http.request(
      url,
      {
        method,
        headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) } : {}) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), ms: performance.now() - t }));
      },
    );
    req.on("error", (e) => resolve({ status: 0, body: e.message, ms: performance.now() - t }));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

// ---------- Probes: health and one page, in a loop during the import ----------
interface Probe {
  n: number;
  max: number;
  over1s: number;
  failed: number;
  times: number[];
}
function probe(url: string, headers: Record<string, string>, stop: { done: boolean }): Promise<Probe> {
  const p: Probe = { n: 0, max: 0, over1s: 0, failed: 0, times: [] };
  return (async () => {
    while (!stop.done) {
      const r = await request("GET", url, headers);
      p.n++;
      p.times.push(r.ms);
      p.max = Math.max(p.max, r.ms);
      if (r.ms > 1000) p.over1s++;
      if (r.status !== 200) p.failed++;
      await new Promise((ok) => setTimeout(ok, 250));
    }
    return p;
  })();
}
const p95 = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length * 0.95)] : 0);

// ---------- Import request body ----------
function csvContent(prefix: string): string {
  const file = path.join(dir, `contacts-${prefix}-${contacts}.csv`);
  if (!fs.existsSync(file)) fs.writeFileSync(file, [...csvLines({ contacts, prefix })].join(""));
  return fs.readFileSync(file, "utf8");
}
function importBody(i: number): { provider: string; label: string; config: Record<string, string> } {
  const suffix = i === 0 ? "a" : i === 1 ? "b" : `c${i}`;
  if (source === "stripe") return { provider: "stripe", label: "Stripe", config: { apiKey: `rk_test_bench_${suffix}` } };
  if (source === "posthog")
    return { provider: "posthog", label: "PostHog", config: { apiKey: `phx_bench_${suffix}`, projectId: "1", host: "https://eu.posthog.com" } };
  if (source === "ses")
    return {
      provider: "ses",
      label: "SES",
      config: { accessKeyId: `AKIABENCH${suffix.toUpperCase()}`, secretAccessKey: "bench-secret", region: "eu-west-3", contactListName: "bench" },
    };
  return { provider: "csv", label: `contacts-${suffix}`, config: { content: csvContent(suffix) } };
}

// ---------- Run ----------
const childOptions: ChildOptions = { dir, port, contacts, latencyMs, workspaces, withSend };
const child = fork(path.join(path.dirname(new URL(import.meta.url).pathname), "bench-import-server.ts"), [JSON.stringify(childOptions)], {
  execArgv: ["--import", "tsx", `--max-old-space-size=${heap}`],
  stdio: ["ignore", "ignore", "pipe", "ipc"],
});
let stderr = "";
let oom = false;
child.stderr!.on("data", (d) => {
  stderr = (stderr + d).slice(-4000);
  if (/heap out of memory/i.test(String(d))) oom = true;
  if (process.env.BENCH_TRACE)
    process.stderr.write(
      String(d)
        .split("\n")
        .filter((l) => l.startsWith("PHASE"))
        .map((l) => `${l}\n`)
        .join(""),
    );
});
let exitInfo: string | null = null;
child.on("exit", (code, signal) => (exitInfo = `code ${code}, signal ${signal}`));

child.on("error", () => undefined);

function ask<T>(msg: object, type: string): Promise<T> {
  return new Promise((resolve, reject) => {
    if (exitInfo || (Object.keys(msg).length && !child.connected)) return reject(new Error(`serveur arrêté (${exitInfo}) : ${stderr.slice(-1500)}`));
    const onMsg = (m: any) => {
      if (m?.type !== type) return;
      child.off("message", onMsg);
      child.off("exit", onExit);
      resolve(m);
    };
    const onExit = () => reject(new Error(`serveur arrêté (${exitInfo}) : ${stderr.slice(-1500)}`));
    child.on("message", onMsg);
    child.once("exit", onExit);
    if (Object.keys(msg).length) child.send(msg);
  });
}

const t0 = performance.now();
const ready = await ask<ChildReady>({}, "ready");
const setupMs = performance.now() - t0;
const base = `http://127.0.0.1:${port}`;
const headersOf = (cookie: string) => ({ cookie, origin: ready.origin, "accept-language": "fr-FR" });
const bodies = ready.importers.map((_, i) => JSON.stringify(importBody(i)));

await ask({ type: "reset" }, "reset");
const stop = { done: false };
const viewer = ready.importers[0];
const probes = [probe(`${base}/api/health`, {}, stop), probe(`${base}/api/connections`, headersOf(viewer.cookie), stop)];

let sendStart: Res | null = null;
if (ready.sender) {
  const s = ready.sender;
  sendStart = await request(
    "POST",
    `${base}/api/newsletters/${s.newsletterId}/send`,
    headersOf(s.cookie),
    JSON.stringify({ confirm: true, expectedCount: s.recipients }),
  );
}

const tImport = performance.now();
const results = await Promise.all(
  ready.importers.map(async (imp, i) => {
    // Like the interface: "Tester" (Test) then "Connecter" (Connect) (the CSV is read twice).
    const test = source === "csv" ? await request("POST", `${base}/api/connections/test`, headersOf(imp.cookie), bodies[i]) : null;
    const r = await request("POST", `${base}/api/connections`, headersOf(imp.cookie), bodies[i]);
    let records: number | null = null;
    let status: string | null = null;
    try {
      const j = JSON.parse(r.body);
      records = j.recordCount ?? null;
      status = j.status ?? j.error ?? null;
    } catch {
      status = r.body.slice(0, 120);
    }
    return { http: r.status, ms: Math.round(r.ms + (test?.ms ?? 0)), records, status, testHttp: test?.status ?? null };
  }),
);
const importMs = performance.now() - tImport;

// Deferred computations after the response (graph, findings): we keep probing for 3 seconds.
await new Promise((ok) => setTimeout(ok, 3000));
stop.done = true;
const [health, page] = await Promise.all(probes);
// After the import, when idle: the integrations list (every screen reads it) and the contacts screen.
const after: Record<string, { ms: number; status: number }> = {};
for (const url of ["/api/connections", "/api/account", "/api/knowledge"]) {
  let best = Infinity;
  let status = 0;
  for (let k = 0; k < 3; k++) {
    const r = await request("GET", `${base}${url}`, headersOf(viewer.cookie));
    best = Math.min(best, r.ms);
    status = r.status;
  }
  after[url] = { ms: Math.round(best), status };
}
let stats: any = null;
let costs: any = null;
try {
  stats = await ask<any>({ type: "stats" }, "stats");
  const c = await ask<any>({ type: "costs", workspaceId: viewer.workspaceId }, "costs");
  costs = c.value ?? { error: c.error };
} catch (e) {
  stats = { crashed: oom ? `mémoire épuisée (${exitInfo})` : (e as Error).message.slice(0, 400) };
}
if (child.connected) child.send({ type: "stop" });
await new Promise((ok) => (exitInfo ? ok(null) : child.once("exit", ok)));

const mb = (n: number) => Math.round(n / 1024 / 1024);
const report = {
  at: new Date().toISOString(),
  load: os.loadavg().map((x) => Math.round(x * 10) / 10),
  source,
  contacts,
  workspaces,
  withSend,
  heapMb: heap,
  latencyMs,
  setupMs: Math.round(setupMs),
  importMs: Math.round(importMs),
  imports: results,
  crashed: stats?.crashed ?? null,
  rssBeforeMb: stats?.rssAtReset ? mb(stats.rssAtReset) : null,
  rssPeakMb: stats?.maxRss ? mb(stats.maxRss) : null,
  heapPeakMb: stats?.peakHeap ? mb(stats.peakHeap) : null,
  heapLimitMb: stats?.heapLimit ? mb(stats.heapLimit) : null,
  eldMaxMs: stats?.eldMaxMs ?? null,
  dbMb: stats?.dbBytes ? Math.round(stats.dbBytes / 1024 / 102.4) / 10 : null,
  health: { n: health.n, maxMs: Math.round(health.max), p95Ms: Math.round(p95(health.times)), over1s: health.over1s, failed: health.failed },
  page: { n: page.n, maxMs: Math.round(page.max), p95Ms: Math.round(p95(page.times)), over1s: page.over1s, failed: page.failed },
  after,
  send: ready.sender
    ? { started: sendStart?.status, recipients: ready.sender.recipients, sentDuringImport: stats?.sends ?? null, maxGapMs: stats?.sendMaxGapMs ?? null }
    : null,
  costs,
};
console.log(JSON.stringify(report));
if (out) fs.appendFileSync(out, `${JSON.stringify(report)}\n`);
process.exit(0);
