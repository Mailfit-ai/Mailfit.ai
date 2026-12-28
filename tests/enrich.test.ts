import fs from "node:fs";
import zlib from "node:zlib";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeWorld, type Client, type World } from "./helpers/world.js";
import { ANALYTICS, ENRICH, PLANS } from "../shared/config.js";
import { ENRICH_PROVIDER, ENRICH_PROVIDER_NAME } from "./helpers/enrich-provider.js";
import { bareDomain, classifyDomain, companyDomains } from "../server/enrich/domains.js";
import { attachLeads } from "../server/enrich/match.js";
import { companyAttrs, sizeOf, sectorOf, typeOf } from "../server/enrich/normalize.js";
import { HttpLookup, simulatedLead } from "../server/enrich/provider.js";
import { createEnrichRuntime, latestJob, readEnrichEnv } from "../server/enrich/service.js";
import { enrichIdle, resumeInterrupted, runEnrichQueue, scheduleAutoJobs } from "../server/enrich/runner.js";
import { systemContext } from "../server/accounts/service.js";
import { ensureGraph } from "../server/graph/service.js";
import { graphForAi } from "../server/graph/ai.js";
import { flushAnalytics, startAnalytics, stopAnalytics } from "../server/analytics/index.js";

// Enrichment of contacts through their company (server/enrich). No call to the real service: a fake server
// (simulated fetch) or the simulated provider (reserved domains only).

vi.setConfig({ testTimeout: 30_000 });

let world: World;
afterEach(async () => {
  await enrichIdle();
  await world?.close();
});

const lead = (data: Record<string, unknown>) => ({ data });

// ---------- Fake server ----------
interface Fake {
  fetch: typeof fetch;
  bodies: any[];
  headers: Record<string, string>[];
  respond: (domains: string[]) => unknown[];
  fail: null | { status: number; body: unknown; headers?: Record<string, string> };
}
function fakeServer(respond: (domains: string[]) => unknown[] = (ds) => ds.map((d) => simulatedLead(d, new Date())).filter(Boolean)): Fake {
  const f: Fake = {
    bodies: [],
    headers: [],
    respond,
    fail: null,
    fetch: (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      f.bodies.push(body);
      f.headers.push(init.headers as Record<string, string>);
      if (f.fail) return new Response(JSON.stringify(f.fail.body), { status: f.fail.status, headers: f.fail.headers });
      const all = f.respond(body.filters.domain.include);
      const start = body.paginationToken ? Number(body.paginationToken) : 0;
      const page = all.slice(start, start + body.limit);
      const next = start + body.limit < all.length ? String(start + body.limit) : undefined;
      return new Response(JSON.stringify({ success: true, total: all.length, leads: page, ...(next ? { pagination: { nextToken: next } } : {}) }), {
        status: 200,
      });
    }) as unknown as typeof fetch,
  };
  return f;
}

function useService(w: World, f: Fake, env: Record<string, string> = {}) {
  w.services.enrich = createEnrichRuntime(readEnrichEnv({ ENRICH_API_KEY: "cle-de-test-secrete", ...env }), {
    production: false,
    fetch: f.fetch,
    wait: async () => {},
  });
}

async function ready(opts: Parameters<typeof makeWorld>[0] = {}, email = "owner@societe-exemple.fr") {
  world = await makeWorld(opts);
  const c = world.client();
  await c.register(email, { name: "Société Exemple" });
  await c.ok("POST", "/api/onboarding/example");
  return c;
}

async function enrich(c: Client) {
  const r = await c.ok("POST", "/api/enrich");
  await enrichIdle();
  return { started: r, state: await c.ok("GET", "/api/enrich") };
}

const wsOf = (w: World) => (w.db.$client.prepare("SELECT id FROM workspaces ORDER BY created_at DESC LIMIT 1").get() as { id: string }).id;

describe("domain extraction", () => {
  it("bare domain, lowercase; mailbox providers, disposable and education domains set aside", () => {
    expect(bareDomain("Jean.Dupont@ACME.fr")).toBe("acme.fr");
    expect(bareDomain("https://www.Acme.fr/contact?x=1")).toBe("acme.fr");
    expect(bareDomain("pas un domaine")).toBeNull();
    for (const d of ["gmail.com", "yahoo.com.ar", "hotmail.co.jp", "outlook.de", "orange.fr", "web.de", "mail.ru", "qq.com", "libero.it", "uol.com.br"])
      expect(classifyDomain(d)).toBe("personal");
    for (const d of ["yopmail.com", "mailinator.com"]) expect(classifyDomain(d)).toBe("disposable");
    for (const d of ["harvard.edu", "ox.ac.uk", "ac-paris.fr", "etu.univ-lyon1.fr"]) expect(classifyDomain(d)).toBe("education");
    for (const d of ["acme.fr", "orange.com", "atelier.example.org"]) expect(classifyDomain(d)).toBe("company");
    const s = companyDomains(["a@acme.fr", "b@acme.fr", "c@gmail.com", "d@qonto.com", "bad"]);
    expect(s.contacts).toBe(5);
    expect(s.ignored).toBe(2);
    expect([...s.companies.keys()]).toEqual(["acme.fr", "qonto.com"]);
  });
});

describe("safe matching", () => {
  it("trap 1: record returned under another domain, matched by its Google site", () => {
    const r = attachLeads(["doctolib.fr"], [lead({ company_name: "Doctolib", domain: "doctolib.com", x_gmb: { website: "https://www.doctolib.fr/" } })]);
    expect(r.matched.get("doctolib.fr")?.company_name).toBe("Doctolib");
    expect(r.discarded).toBe(0);
  });

  it("trap 2: an unrelated record is matched to nothing (doubt reported, no invented data)", () => {
    const leads = [
      lead({ company_name: "Doctolib", domain: "doctolib.com", x_gmb: { website: "doctolib.fr" } }),
      lead({ company_name: "Qonto", domain: "qonto.com" }),
      lead({ company_name: "GROUPE MTM", domain: "groupe-mtm.com" }),
    ];
    const r = attachLeads(["doctolib.fr", "qonto.com", "gmail.com", "boulangerie-inconnue-xyz.fr"], leads);
    expect(r.matched.get("gmail.com")).toBeNull();
    expect(r.matched.get("boulangerie-inconnue-xyz.fr")).toBeNull();
    expect(r.discarded).toBe(1);
    // After the last sure record, nothing bounds the order: never attached by order.
    expect(r.ambiguous.sort()).toEqual(["boulangerie-inconnue-xyz.fr", "gmail.com"]);
  });

  it("domain order: only between two safe records, with equal counts", () => {
    const leads = [
      lead({ domain: "a.fr", company_name: "A" }),
      lead({ domain: "propre-b.com", company_name: "B" }),
      lead({ domain: "c.fr", company_name: "C" }),
    ];
    const r = attachLeads(["a.fr", "b.fr", "c.fr"], leads);
    expect(r.matched.get("b.fr")?.company_name).toBe("B");
    // Two open domains for one record: ambiguous, nothing is attached.
    const r2 = attachLeads(["a.fr", "b.fr", "x.fr", "c.fr"], leads);
    expect(r2.matched.get("b.fr")).toBeNull();
    expect(r2.matched.get("x.fr")).toBeNull();
    expect(r2.ambiguous.sort()).toEqual(["b.fr", "x.fr"]);
  });

  it("doubt cleared by a call for a single domain, within the budget", async () => {
    const f = fakeServer((ds) =>
      ds.length > 1
        ? [lead({ domain: "a.fr", company_name: "A" }), lead({ domain: "autre.com", company_name: "B propre" })]
        : ds[0] === "b.fr"
          ? [lead({ domain: "autre.com", company_name: "B propre" })]
          : [],
    );
    const h = new HttpLookup({ ...readEnrichEnv({ ENRICH_API_KEY: "k" }) }, f.fetch, async () => {});
    const budget = { left: 1 };
    const used = { requests: 0, rows: 0 };
    const out = await h.lookupCompanies(["a.fr", "b.fr", "c.fr"], (u) => ((used.requests += u.requests), (used.rows += u.rows)), { verifyBudget: budget });
    expect(out.get("a.fr")?.company_name).toBe("A");
    expect(out.get("b.fr")?.company_name).toBe("B propre");
    expect(out.get("c.fr")).toBeNull();
    expect(budget.left).toBe(0);
    expect(f.bodies.length).toBe(2);
    expect(used).toEqual({ requests: 2, rows: 3 });
  });

  it("pages of 200 and 1,000 records: all read, one row per record, one call per page", async () => {
    const domains = Array.from({ length: 450 }, (_, i) => `societe-${i}.example.org`);
    for (const size of [200, 1000]) {
      const f = fakeServer((ds) => ds.map((d) => lead({ domain: d, company_name: d })));
      const h = new HttpLookup(readEnrichEnv({ ENRICH_API_KEY: "k", ENRICH_PAGE_SIZE: String(size) }), f.fetch, async () => {});
      const used = { requests: 0, rows: 0 };
      const out = await h.lookupCompanies(domains, (u) => ((used.requests += u.requests), (used.rows += u.rows)));
      expect([...out.values()].filter(Boolean).length).toBe(450);
      expect(used).toEqual({ requests: Math.ceil(450 / size), rows: 450 });
      expect(f.bodies.every((b) => b.limit === size)).toBe(true);
    }
    expect(readEnrichEnv({ ENRICH_PAGE_SIZE: "5000" }).pageSize).toBe(ENRICH.maxPageSize);
  });
});

describe("normalized traits", () => {
  it("sector, size, type, ranges", () => {
    const now = new Date("2026-12-22T00:00:00Z");
    expect(sectorOf({ x_lki: { industry_main: "Software Development" }, naf_code: "47.11A" })).toBe("tech");
    expect(sectorOf({ naf_code: "43.22A" })).toBe("construction");
    expect(sectorOf({ naf_code: "58.29C" })).toBe("tech");
    expect(sizeOf({ x_lki: { companies_headcount_range: "51-200" } })).toBe("medium");
    expect(sizeOf({ headcount_min: 50, headcount_max: 99 })).toBe("medium");
    expect(sizeOf({ headcount_min: 0, headcount_max: 0 })).toBe("micro");
    expect(typeOf({ legal_form: "Association déclarée" })).toBe("nonprofit");
    expect(typeOf({ legal_form: "SAS, société par actions simplifiée" })).toBe("company");
    expect(typeOf({ x_lki: { companies_company_type: "Government Agency" } })).toBe("public");
    const a = companyAttrs(
      {
        company_name: "Acme",
        creation_date: "2019-03-01",
        revenue: 3_000_000,
        revenue_year: 2025,
        headquarters_country_code: "FR",
        headquarters_region_code: "84",
        headquarters_city: "LYON",
        tech_stack: ["WordPress", "Shopify"],
      },
      now,
    );
    expect(a).toMatchObject({
      company: "Acme",
      company_age: "y5_10",
      company_turnover: "m1_10",
      company_country: "FR",
      company_region: "Auvergne-Rhône-Alpes",
      company_city: "Lyon",
      company_tech: "Shopify",
      company_identified: true,
    });
  });

  it("the simulated provider invents nothing for a real domain", () => {
    expect(simulatedLead("doctolib.fr", new Date())).toBeNull();
    expect(simulatedLead("gmail.com", new Date())).toBeNull();
  });
});

describe("full journey", () => {
  it("only domain names go out; shared cache; traits in the graph and the profile", async () => {
    const c = await ready();
    const f = fakeServer();
    useService(world, f);
    const before = await c.ok("GET", "/api/enrich");
    expect(before.available).toBe(true);
    expect(before.summary.companies).toBeGreaterThan(5);
    expect(before.summary.ignored).toBeGreaterThan(0);
    expect(before.summary.known).toBe(0);
    const { state } = await enrich(c);
    expect(state.job.status).toBe("done");
    expect(state.job.result.companies).toBeGreaterThan(0);
    expect(state.job.result.traits.map((t: any) => t.attr)).toContain("company_sector");
    // Only bare domains: no address, no name, no other field.
    const sent = JSON.stringify(f.bodies);
    expect(sent).not.toContain("@");
    for (const b of f.bodies) {
      expect(Object.keys(b).sort()).toEqual(["filters", "limit"]);
      expect(Object.keys(b.filters)).toEqual(["domain"]);
      for (const d of b.filters.domain.include) expect(d).toMatch(/^[a-z0-9.-]+$/);
    }
    expect(f.headers[0].Authorization).toBe("cle-de-test-secrete");
    // Graph: the company's traits go into it (source "Enrichissement", Enrichment).
    const g = await c.ok("GET", "/api/graph");
    expect(g.traits.map((t: any) => t.key)).toEqual(expect.arrayContaining(["f-company_sector", "f-company_size"]));
    const table = await c.ok("GET", "/api/graph/contacts?limit=500");
    const enrichedEmail = world.db.$client.prepare("SELECT email FROM enrich_contacts WHERE attrs LIKE '%company_sector%' LIMIT 1").get() as { email: string };
    const card = await c.ok("GET", `/api/graph/contact?email=${encodeURIComponent(enrichedEmail.email)}`);
    expect(card.sources).toContain("Enrichissement");
    expect(card.traits.find((t: any) => t.key === "f-company_sector")?.value).toBeTruthy();
    expect(table).toBeTruthy();
    // Second pass: everything comes from the cache, no call.
    const calls = f.bodies.length;
    const again = await enrich(c);
    expect(again.state.job.status).toBe("done");
    expect(f.bodies.length).toBe(calls);
    expect((await c.ok("GET", "/api/enrich")).summary.knownShare).toBe(1);
    // The "not found" results are cached too.
    expect((world.db.$client.prepare("SELECT COUNT(*) AS n FROM company_cache WHERE found = 0").get() as { n: number }).n).toBeGreaterThan(0);
  });

  it("a value goes to the AI only if at least 5 records share it", async () => {
    const c = await ready();
    useService(world, fakeServer());
    await enrich(c);
    const ws = wsOf(world);
    const ctx = systemContext(world.services, ws, "system")!;
    const { g } = ensureGraph(ctx);
    const forAi = graphForAi(g!.summaries, [], [], g!.emails.length) as any;
    const text = JSON.stringify(forAi);
    for (const s of g!.summaries.filter((x) => x.fields.some((f) => f.startsWith("company")))) {
      for (const v of s.values) if (v.count < 5) expect(text).not.toContain(`"libelle":${JSON.stringify(v.label)}`);
    }
  });

  it("isolation: the cache is shared, the traits are not", async () => {
    const a = await ready();
    const f = fakeServer();
    useService(world, f);
    await enrich(a);
    const calls = f.bodies.length;
    expect(calls).toBeGreaterThan(0);
    const b = world.client();
    await b.register("owner@autre-societe.fr", { name: "Autre Société" });
    await b.ok("POST", "/api/onboarding/example");
    // B started nothing: no company trait on its side.
    const gb = await b.ok("GET", "/api/graph");
    expect(gb.traits.map((t: any) => t.key)).not.toContain("f-company_sector");
    expect((await b.ok("GET", "/api/enrich")).summary.known).toBe(0);
    // B starts: the same domains come from the shared cache, without a call.
    await enrich(b);
    expect(f.bodies.length).toBe(calls);
    expect((await b.ok("GET", "/api/graph")).traits.map((t: any) => t.key)).toContain("f-company_sector");
  });
});

describe("quotas, alerts, refusals, resume", () => {
  it("threshold crossed: one email to admins, only once; cap: waiting, then resume", async () => {
    const c = await ready({ runtime: { adminEmails: ["equipe@mailfit.test"] } });
    const f = fakeServer();
    const rows = (world.db.$client.prepare("SELECT 1").get(), 0);
    void rows;
    useService(world, f, { ENRICH_MONTHLY_ROWS: "10", ENRICH_DAILY_REQUESTS: "1000" });
    const { state } = await enrich(c);
    // The first batch exceeds the cap (10 rows): the rest waits for next month.
    const alerts = world.emails("equipe@mailfit.test").filter((m) => m.kind === "enrichAlert");
    expect(alerts.length).toBe(1);
    expect(alerts[0].subject).toContain("90");
    expect(alerts[0].html).not.toMatch(ENRICH_PROVIDER);
    const job = latestJob(systemContext(world.services, wsOf(world), "system")!)!;
    expect(["waiting", "done"]).toContain(job.status);
    expect(JSON.stringify(state)).not.toMatch(/quota|402|cap-|platform/);
    // A second job does not send the alert again.
    await runEnrichQueue(world.services);
    expect(world.emails("equipe@mailfit.test").filter((m) => m.kind === "enrichAlert").length).toBe(1);
  });

  it('organization cap (plan): waiting, the interface says "en attente" (waiting)', async () => {
    const c = await ready();
    useService(world, fakeServer());
    // Free plan: PLANS (provisional value). We already use up the whole month.
    const org = (world.db.$client.prepare("SELECT org_id AS o FROM workspaces LIMIT 1").get() as { o: string }).o;
    const month = `m:${new Date().toISOString().slice(0, 7)}`;
    world.db.$client.prepare("INSERT INTO enrich_usage (org_id, period, requests, rows_used) VALUES (?, ?, 1, ?)").run(org, month, PLANS[0].enrichRowsPerMonth);
    const { state } = await enrich(c);
    expect(state.job.status).toBe("waiting");
    expect(JSON.stringify(state)).not.toMatch(/cap-|org|plafond/i);
  });

  it("402 refusal: all jobs wait until the announced date, one alert, then resume on their own", async () => {
    let clock = new Date();
    const c = await ready({ runtime: { adminEmails: ["equipe@mailfit.test"] }, deps: { now: () => clock } });
    const f = fakeServer();
    useService(world, f);
    const resetsAt = new Date(clock.getTime() + 3 * 86_400_000).toISOString();
    f.fail = { status: 402, body: { error: "quota_exhausted", quota: { monthlyLimit: 100000, remaining: 0, resetsAt } } };
    const { state } = await enrich(c);
    expect(state.job.status).toBe("waiting");
    const job = latestJob(systemContext(world.services, wsOf(world), "system")!)!;
    expect(job.wait_until).toBe(resetsAt);
    expect(world.emails("equipe@mailfit.test").filter((m) => m.kind === "enrichRefused").length).toBe(1);
    // Before the date: nothing goes out again.
    f.fail = null;
    const calls = f.bodies.length;
    await runEnrichQueue(world.services);
    expect(f.bodies.length).toBe(calls);
    // After: the job resumes and finishes.
    clock = new Date(Date.parse(resetsAt) + 1000);
    await runEnrichQueue(world.services);
    expect((await c.ok("GET", "/api/enrich")).job.status).toBe("done");
  });

  it("429 refusal: waits for the announced delay (Retry-After)", async () => {
    const c = await ready();
    const f = fakeServer();
    useService(world, f);
    f.fail = { status: 429, body: { error: "rate_limit_exceeded", scope: "second", retryAfterSeconds: 120 }, headers: { "retry-after": "120" } };
    const { state } = await enrich(c);
    expect(state.job.status).toBe("waiting");
    const job = latestJob(systemContext(world.services, wsOf(world), "system")!)!;
    const wait = Date.parse(job.wait_until!) - Date.now();
    expect(wait).toBeGreaterThan(60_000);
    expect(wait).toBeLessThan(181_000);
  });

  it("resume after a restart: only the remaining domains go out", async () => {
    const c = await ready();
    const f = fakeServer();
    useService(world, f);
    const ws = wsOf(world);
    // A job interrupted in the middle of its work: half of the domains already done.
    await c.ok("POST", "/api/enrich/cancel");
    world.db.$client.prepare("DELETE FROM enrich_jobs").run();
    const ctx = systemContext(world.services, ws, "system")!;
    const { createJob } = await import("../server/enrich/service.js");
    const job = createJob(ctx, "manual")!;
    const domains = (world.db.$client.prepare("SELECT domain FROM enrich_job_domains WHERE job_id = ?").all(job.id) as { domain: string }[]).map(
      (r) => r.domain,
    );
    const half = domains.slice(0, Math.floor(domains.length / 2));
    for (const d of half) world.db.$client.prepare("UPDATE enrich_job_domains SET done = 1 WHERE job_id = ? AND domain = ?").run(job.id, d);
    world.db.$client.prepare("UPDATE enrich_jobs SET status = 'running', done_domains = ? WHERE id = ?").run(half.length, job.id);
    expect(resumeInterrupted(world.services)).toBe(1);
    await runEnrichQueue(world.services);
    const sent = f.bodies.flatMap((b) => b.filters.domain.include);
    for (const d of half) expect(sent).not.toContain(d);
    expect(sent.length).toBe(domains.length - half.length);
    expect((await c.ok("GET", "/api/enrich")).job).toMatchObject({ status: "done", done: domains.length });
  });

  it("one job at a time: the second waits its turn; cancellation", async () => {
    const a = await ready();
    useService(world, fakeServer());
    const b = world.client();
    await b.register("owner@autre-societe.fr", { name: "Autre Société" });
    await b.ok("POST", "/api/onboarding/example");
    const ctxA = systemContext(
      world.services,
      (world.db.$client.prepare("SELECT id FROM workspaces ORDER BY created_at LIMIT 1").get() as { id: string }).id,
      "system",
    )!;
    const { createJob } = await import("../server/enrich/service.js");
    createJob(ctxA, "manual");
    // B starts while A is ahead of it: B is "en attente" (waiting), in second place.
    world.db.$client.prepare("UPDATE enrich_jobs SET created_at = '2000-01-01T00:00:00.000Z'").run();
    const rb = await b.ok("POST", "/api/enrich");
    expect(rb.job.status).toBe("waiting");
    await enrichIdle();
    expect((await b.ok("GET", "/api/enrich")).job.status).toBe("done");
    expect((await a.ok("GET", "/api/enrich")).job.status).toBe("done");
    // Cancelling a waiting job.
    world.db.$client
      .prepare(
        "UPDATE enrich_jobs SET status = 'waiting', wait_until = '2999-01-01T00:00:00.000Z' WHERE id = (SELECT id FROM enrich_jobs ORDER BY created_at DESC LIMIT 1)",
      )
      .run();
    const cancelled = await b.ok("POST", "/api/enrich/cancel");
    expect(cancelled.job.status).toBe("cancelled");
  });

  it("enrich automatically after an import (off by default)", async () => {
    const c = await ready();
    useService(world, fakeServer());
    expect((await c.ok("GET", "/api/enrich")).auto).toBe(false);
    expect(scheduleAutoJobs(world.services)).toBe(0);
    await c.ok("PUT", "/api/enrich/auto", { enabled: true });
    // An import after the setting: one job on the new contacts.
    world.db.$client.prepare("UPDATE connections SET last_sync_at = ?").run(new Date(Date.now() + 60_000).toISOString());
    // A workspace sync still in progress (import queue): nothing goes out during the write.
    const { inSyncQueue } = await import("../server/connections/sync-queue.js");
    const connId = (world.db.$client.prepare("SELECT id FROM connections LIMIT 1").get() as { id: string }).id;
    let release!: () => void;
    const busy = inSyncQueue(connId, () => new Promise<void>((r) => (release = r)));
    await new Promise((r) => setImmediate(r));
    expect(scheduleAutoJobs(world.services)).toBe(0);
    release();
    await busy;
    expect(scheduleAutoJobs(world.services)).toBe(1);
    await runEnrichQueue(world.services);
    expect((await c.ok("GET", "/api/enrich")).job).toMatchObject({ trigger: "auto", status: "done" });
  });
});

describe("the service name appears nowhere in front of the client", () => {
  it("API responses, emails and interface code", async () => {
    const c = await ready({ runtime: { adminEmails: ["equipe@mailfit.test"] } });
    useService(world, fakeServer(), { ENRICH_MONTHLY_ROWS: "5" });
    const bodies: string[] = [];
    bodies.push(JSON.stringify(await c.ok("GET", "/api/enrich")));
    bodies.push(JSON.stringify(await c.ok("POST", "/api/enrich")));
    await enrichIdle();
    for (const url of ["/api/enrich", "/api/meta", "/api/graph", "/api/knowledge", "/api/graph/contacts?limit=100", "/api/account"])
      bodies.push(JSON.stringify(await c.ok("GET", url)));
    const email = (world.db.$client.prepare("SELECT email FROM enrich_contacts LIMIT 1").get() as { email: string }).email;
    bodies.push(JSON.stringify(await c.ok("GET", `/api/graph/contact?email=${encodeURIComponent(email)}`)));
    for (const m of world.emails()) bodies.push(m.subject + m.html);
    for (const b of bodies) expect(b).not.toMatch(ENRICH_PROVIDER);
    // Code sent to the browser: interface and shared texts.
    const scan = (dir: string): string[] =>
      fs
        .readdirSync(dir, { withFileTypes: true })
        .flatMap((e) => (e.isDirectory() ? scan(path.join(dir, e.name)) : /\.(tsx?|css|html|json)$/.test(e.name) ? [path.join(dir, e.name)] : []));
    for (const f of [...scan("web"), ...scan("shared")].filter((f) => !f.includes("node_modules")))
      expect(fs.readFileSync(f, "utf8"), f).not.toMatch(ENRICH_PROVIDER);
  });

  it("audience analytics (PostHog): not the service name, nor its key, nor an enriched domain, on success as on failure", async () => {
    const sent: string[] = [];
    const ph = (async (_input: any, init: RequestInit = {}) => {
      const b: any = init.body;
      let buf =
        typeof b === "string"
          ? Buffer.from(b)
          : b instanceof Uint8Array
            ? Buffer.from(b)
            : b && typeof b.arrayBuffer === "function"
              ? Buffer.from(await b.arrayBuffer())
              : Buffer.from(String(b ?? ""));
      if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
      sent.push(buf.toString("utf8"));
      return new Response(JSON.stringify({ status: 1 }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      const c = await ready();
      expect(
        startAnalytics({ key: "phc_cleDeTestEnrich0123456789abcdef", host: ANALYTICS.ingestHost, environment: "test", db: world.db, fetch: ph, flushAt: 1 }),
      ).toBe(true);
      const f = fakeServer();
      useService(world, f);
      await enrich(c);
      const domains = f.bodies.flatMap((b) => b.filters.domain.include as string[]);
      expect(domains.length).toBeGreaterThan(0);
      // Service failure: the error message and the logs do not mention the service any further.
      f.fail = { status: 500, body: { error: `panne chez ${ENRICH_PROVIDER_NAME}` } };
      await c.call("POST", "/api/enrich");
      await enrichIdle();
      await c.call("GET", "/api/enrich");
      for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 20));
      await flushAnalytics();
      const all = sent.join("\n");
      expect(sent.length).toBeGreaterThan(0);
      expect(all).not.toMatch(ENRICH_PROVIDER);
      expect(all).not.toContain("cle-de-test-secrete");
      for (const d of domains) expect(all, d).not.toContain(d);
    } finally {
      await stopAnalytics();
    }
  });

  it("usage: route reserved for the product team, not found for others", async () => {
    const c = await ready({ runtime: { adminEmails: ["owner@societe-exemple.fr"] } });
    useService(world, fakeServer());
    await enrich(c);
    const r = await c.ok("GET", "/api/admin/enrich");
    expect(r.total.month.rows).toBeGreaterThan(0);
    expect(r.total.month.requests).toBeGreaterThan(0);
    expect(r.orgs.length).toBe(1);
    const other = world.client();
    await other.register("autre@societe-exemple.fr", { name: "Autre" });
    expect((await other.get("/api/admin/enrich")).status).toBe(404);
  });

  it("the key is never sent back or written", async () => {
    const c = await ready();
    useService(world, fakeServer());
    const r = await enrich(c);
    expect(JSON.stringify(r)).not.toContain("cle-de-test-secrete");
    const dump =
      JSON.stringify(world.db.$client.prepare("SELECT * FROM enrich_jobs").all()) +
      JSON.stringify(world.db.$client.prepare("SELECT * FROM enrich_state").all());
    expect(dump).not.toContain("cle-de-test-secrete");
  });
});
