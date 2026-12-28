import { ENRICH } from "../../shared/config.js";
import { ENRICH_TEXT } from "../../shared/messages.js";
import type { Attributes } from "../../shared/types.js";
import { requirePermission } from "../accounts/service.js";
import { UserError, type Ctx, type Services } from "../context.js";
import { loadAudience, invalidateAudience } from "../audience/service.js";
import { invalidateGraph } from "../graph/service.js";
import { companyDomains } from "./domains.js";
import { companyAttrs, notFoundAttrs } from "./normalize.js";
import { HttpLookup, SimulatedLookup, type CompanyLookup } from "./provider.js";
import { capReached, readCache, type Limits } from "./store.js";
import { orgPlan } from "../billing/quota.js";
import { editionAllows } from "../env.js";
import { readSecret, settingStamp } from "../instance/settings.js";
import { uuidId } from "../lib/ids.js";

// Enrichment of contacts by their company: what the workspace sees and does (summary, start, status,
// setting). The background work is in runner.ts. Nothing sent to the browser names the service.

// Local edition: the enrichment service the user brings a key for. Kept on the server (never in the code sent to the
// browser) and sent only in the local edition: the hosted edition never names it.
const ENRICH_SELF_PROVIDER = { name: "Basile", url: "https://app.basile.cc" } as const;

// ---------- Enrichment of contacts by their company (server/enrich) ----------
// ENRICH_API_KEY empty: no call to the company data service; in production the button does not appear,
// locally and in the demo a simulated provider answers (made-up companies). The key is never logged.
// Address, path and header name are configurable (the service's address appears nowhere else).
export interface EnrichEnv {
  apiKey: string;
  apiUrl: string;
  path: string;
  header: string;
  pageSize: number;
  monthlyRows: number;
  dailyRequests: number;
}

// Company data service called when ENRICH_API_URL, ENRICH_API_PATH or ENRICH_API_HEADER are not set. Server side only:
// the service's name never reaches the interface (shared/ is bundled into it).
const ENRICH_SERVICE_DEFAULTS = { apiUrl: "https://api.basile.cc", path: "/companies/find", header: "Authorization" } as const;

export function readEnrichEnv(env: Record<string, string | undefined> = process.env): EnrichEnv {
  const n = (v: string | undefined, d: number) => {
    const x = Number(v);
    return Number.isFinite(x) && x > 0 ? Math.floor(x) : d;
  };
  return {
    apiKey: String(env.ENRICH_API_KEY ?? "").trim(),
    apiUrl: String(env.ENRICH_API_URL || ENRICH_SERVICE_DEFAULTS.apiUrl)
      .trim()
      .replace(/\/+$/, ""),
    path: String(env.ENRICH_API_PATH || ENRICH_SERVICE_DEFAULTS.path).trim(),
    header: String(env.ENRICH_API_HEADER || ENRICH_SERVICE_DEFAULTS.header).trim(),
    pageSize: Math.min(ENRICH.maxPageSize, n(env.ENRICH_PAGE_SIZE, ENRICH.pageSize)),
    monthlyRows: n(env.ENRICH_MONTHLY_ROWS, ENRICH.defaultMonthlyRows),
    dailyRequests: n(env.ENRICH_DAILY_REQUESTS, ENRICH.defaultDailyRequests),
  };
}

export interface EnrichRuntime {
  // Real service (key set); null: no call possible (production without a key: the button does not appear).
  lookup: CompanyLookup | null;
  // Local edition: the user's own key (Settings > Enrichment, else ENRICH_API_KEY) builds the lookup.
  userLookup?: (key: string) => CompanyLookup;
  // Simulated provider: demo (always), development and tests without a key.
  simulated: CompanyLookup;
  limits: Limits;
}

export function createEnrichRuntime(
  env: ReturnType<typeof readEnrichEnv>,
  opts: { production: boolean; fetch: typeof fetch; now?: () => Date; wait?: (ms: number) => Promise<unknown> },
): EnrichRuntime {
  const simulated = new SimulatedLookup(opts.now);
  // Local edition: only the user's key opens it; no simulated service outside the demo account.
  const simulatedWithoutKey = !opts.production && !editionAllows("userEnrichKey");
  return {
    lookup: env.apiKey ? new HttpLookup(env, opts.fetch, opts.wait) : simulatedWithoutKey ? simulated : null,
    userLookup: (key) => new HttpLookup({ ...env, apiKey: key }, opts.fetch, opts.wait),
    simulated,
    limits: { monthlyRows: env.monthlyRows, dailyRequests: env.dailyRequests },
  };
}

const defaults = new WeakMap<object, EnrichRuntime>();
// Services without settings (tests): simulated provider outside production, default caps. Never a network call.
export function enrichRuntime(s: Pick<Services, "runtime" | "deps"> & { enrich?: EnrichRuntime }): EnrichRuntime {
  if (s.enrich) return s.enrich;
  let rt = defaults.get(s.runtime);
  if (!rt) {
    rt = createEnrichRuntime(
      { ...readEnrichEnv({}), apiKey: "" },
      { production: s.runtime.production, fetch: () => Promise.reject(new Error("hors ligne")), now: () => s.deps.now() },
    );
    defaults.set(s.runtime, rt);
  }
  return rt;
}

const userLookups = new WeakMap<EnrichRuntime, { stamp: string; lookup: CompanyLookup }>();

export function lookupFor(ctx: Ctx): CompanyLookup | null {
  const rt = enrichRuntime(ctx);
  if (ctx.demo) return rt.simulated;
  if (!editionAllows("userEnrichKey") || !rt.userLookup) return rt.lookup;
  // Local edition: a key saved in Settings wins over the environment's; without any, the feature stays off.
  const stamp = settingStamp(ctx.db, "enrich");
  if (!stamp) return rt.lookup;
  const cached = userLookups.get(rt);
  if (cached?.stamp === stamp) return cached.lookup;
  const key = readSecret(ctx.db, "enrich", ctx.masterKey);
  if (!key) return rt.lookup;
  const lookup = rt.userLookup(key);
  userLookups.set(rt, { stamp, lookup });
  return lookup;
}

const isActive = (status: string) => status === "queued" || status === "running" || status === "waiting";
const newId = () => uuidId("enr");

export interface JobRow {
  id: string;
  workspace_id: string;
  org_id: string;
  trigger: string;
  status: string;
  total_domains: number;
  done_domains: number;
  found_domains: number;
  contacts: number;
  wait_reason: string | null;
  wait_until: string | null;
  errors: number;
  result: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export function latestJob(ctx: Ctx): JobRow | undefined {
  return ctx.scope.prepare("SELECT * FROM enrich_jobs WHERE workspace_id = @ws ORDER BY created_at DESC, rowid DESC LIMIT 1").get<JobRow>();
}

// Audience contacts (addresses only).
const audienceEmails = (ctx: Ctx) => loadAudience(ctx).profiles.map((p) => p.email);

function enrichedEmails(ctx: Ctx): Set<string> {
  return new Set(
    ctx.scope
      .prepare("SELECT email FROM enrich_contacts WHERE workspace_id = @ws")
      .all<{ email: string }>()
      .map((r) => r.email),
  );
}

export function autoEnabled(ctx: Ctx): boolean {
  return !!ctx.scope.prepare("SELECT auto FROM enrich_settings WHERE workspace_id = @ws").get<{ auto: number }>()?.auto;
}

// Summary with figures before starting: contacts, identifiable companies (distinct professional domains),
// personal addresses ignored, share already known (contacts already enriched IN THIS WORKSPACE: the shared cache
// never tells a client what others have requested).
function enrichSummary(ctx: Ctx) {
  const emails = audienceEmails(ctx);
  const sum = companyDomains(emails);
  const done = enrichedEmails(ctx);
  let professional = 0;
  let known = 0;
  for (const list of sum.companies.values())
    for (const e of list) {
      professional++;
      if (done.has(e)) known++;
    }
  return {
    contacts: sum.contacts,
    companies: sum.companies.size,
    professional,
    ignored: sum.ignored,
    known,
    knownShare: professional ? known / professional : 0,
  };
}

// Position in the shared queue (1 = the next one), for a job waiting for its turn.
function queuePosition(ctx: Ctx, job: JobRow): number {
  const r = ctx.db.$client.prepare("SELECT COUNT(*) AS n FROM enrich_jobs WHERE status IN ('queued', 'running') AND created_at < ?").get(job.created_at) as {
    n: number;
  };
  return r.n + 1;
}

export interface EnrichResult {
  contacts: number;
  professional: number;
  companies: number;
  enriched: number;
  traits: { attr: string; values: number }[];
}

// Status seen by the client. Never the technical cause of a hold nor the service's name: "on hold".
export function enrichState(ctx: Ctx) {
  const available = !!lookupFor(ctx);
  const job = latestJob(ctx);
  const view = job
    ? {
        id: job.id,
        trigger: job.trigger,
        status: job.status === "running" ? "running" : job.status === "queued" || job.status === "waiting" ? "waiting" : job.status,
        // Waiting for its turn (shared queue) or put on hold (cap, service unavailable): same word.
        position: job.status === "queued" ? queuePosition(ctx, job) : null,
        total: job.total_domains,
        done: job.done_domains,
        found: job.found_domains,
        createdAt: job.created_at,
        finishedAt: job.finished_at,
        result: job.result ? (JSON.parse(job.result) as EnrichResult) : null,
      }
    : null;
  const auto = autoEnabled(ctx);
  const summary = available ? enrichSummary(ctx) : null;
  // Plan cap reached for the month: said clearly, with the resume date. The platform's cap or a
  // refusal from the service stay "on hold" (technical cause, never shown).
  const cap =
    available && !ctx.demo ? capReached(ctx.db, ctx.orgId, orgPlan(ctx.db, ctx.orgId, ctx.deps.now()).id, enrichRuntime(ctx).limits, ctx.deps.now()) : null;
  // Suggestion of automatic enrichment: contacts with a professional address not enriched yet (real account).
  const pending = summary ? summary.professional - summary.known : 0;
  const quick = ctx.scope.prepare("SELECT COUNT(*) AS n FROM enrich_quick WHERE workspace_id = @ws AND status IN ('queued', 'waiting')").get<{ n: number }>()!
    .n;
  return {
    available,
    auto,
    summary,
    job: view,
    capped: cap?.reason === "org" ? { until: cap.until.toISOString() } : null,
    suggestAuto: !auto && pending > 0 ? pending : 0,
    quickPending: quick,
    sourceLabel: ENRICH_TEXT.sourceLabel,
    pollMs: ENRICH.uiPollMs,
    // Local edition only: the service is named, with where to get a key. Never in the hosted edition.
    provider: editionAllows("userEnrichKey") ? { ...ENRICH_SELF_PROVIDER, keySet: available } : null,
  };
}

// Creates a job (only one active per workspace). onlyNew: only contacts not enriched yet (after an
// import). Returns null if there is no company domain to read.
export function createJob(ctx: Ctx, trigger: "manual" | "auto", opts: { onlyNew?: boolean; by?: string | null } = {}): JobRow | null {
  const active = latestJob(ctx);
  if (active && isActive(active.status)) return active;
  const done = opts.onlyNew ? enrichedEmails(ctx) : null;
  const emails = audienceEmails(ctx).filter((e) => !done || !done.has(e));
  const sum = companyDomains(emails);
  if (sum.companies.size === 0) return null;
  const now = new Date().toISOString();
  const id = newId();
  ctx.scope.transaction(() => {
    ctx.scope
      .prepare(
        "INSERT INTO enrich_jobs (id, workspace_id, org_id, trigger, status, total_domains, contacts, created_by, created_at) VALUES (@id, @ws, @org, @trigger, 'queued', @total, @contacts, @by, @now)",
      )
      .run({ id, org: ctx.orgId, trigger, total: sum.companies.size, contacts: sum.contacts, by: opts.by ?? null, now });
    const ins = ctx.scope.prepare("INSERT OR IGNORE INTO enrich_job_domains (workspace_id, job_id, domain) VALUES (@ws, @job, @d)");
    for (const d of sum.companies.keys()) ins.run({ job: id, d });
  });
  return latestJob(ctx)!;
}

export function startEnrich(ctx: Ctx) {
  requirePermission(ctx.role, "manageIntegrations");
  if (!lookupFor(ctx)) throw new UserError(ENRICH_TEXT.unavailable, 409, "enrichUnavailable");
  const job = createJob(ctx, "manual", { by: ctx.userId });
  if (!job) throw new UserError(ENRICH_TEXT.nothingToDo, 400, "enrichNothingToDo");
  return job;
}

export function cancelEnrich(ctx: Ctx) {
  requirePermission(ctx.role, "manageIntegrations");
  const job = latestJob(ctx);
  if (!job || !isActive(job.status)) return false;
  ctx.scope
    .prepare("UPDATE enrich_jobs SET status = 'cancelled', finished_at = @now WHERE workspace_id = @ws AND id = @id")
    .run({ id: job.id, now: new Date().toISOString() });
  return true;
}

export function setAuto(ctx: Ctx, on: boolean) {
  requirePermission(ctx.role, "manageIntegrations");
  ctx.scope
    .prepare(
      "INSERT INTO enrich_settings (workspace_id, auto, checked_at) VALUES (@ws, @auto, @now) ON CONFLICT(workspace_id) DO UPDATE SET auto = excluded.auto, checked_at = excluded.checked_at",
    )
    .run({ auto: on ? 1 : 0, now: new Date().toISOString() });
}

// Writes the traits of each contact on a company domain whose record is in cache (found:
// traits; not found: "company identified: no"). Contacts that left the audience are forgotten,
// except those enriched one by one (quick path: person who came in through an event, not necessarily subscribed).
export function applyResults(ctx: Ctx, now: Date): EnrichResult {
  const emails = audienceEmails(ctx);
  const sum = companyDomains(emails);
  const cache = readCache(ctx.db, [...sum.companies.keys()], now);
  const rows: { email: string; attrs: Attributes }[] = [];
  let companies = 0;
  let enriched = 0;
  const values = new Map<string, Set<string>>();
  for (const [domain, list] of sum.companies) {
    const entry = cache.get(domain);
    if (!entry) continue;
    const attrs = entry.record ? companyAttrs(entry.record, now) : notFoundAttrs();
    if (entry.record) {
      companies++;
      enriched += list.length;
      for (const [k, v] of Object.entries(attrs)) {
        if (k === ENRICH.attrs.identified || v === null || v === undefined) continue;
        if (!values.has(k)) values.set(k, new Set());
        values.get(k)!.add(String(v));
      }
    }
    for (const email of list) rows.push({ email, attrs });
  }
  const keep = new Set(emails);
  for (const r of ctx.scope.prepare("SELECT email FROM enrich_quick WHERE workspace_id = @ws").all<{ email: string }>()) keep.add(r.email);
  const stamp = now.toISOString();
  ctx.scope.transaction(() => {
    const ins = ctx.scope.prepare(
      "INSERT INTO enrich_contacts (workspace_id, email, attrs, updated_at) VALUES (@ws, @email, @attrs, @at) ON CONFLICT(workspace_id, email) DO UPDATE SET attrs = excluded.attrs, updated_at = excluded.updated_at WHERE enrich_contacts.attrs <> excluded.attrs",
    );
    for (const r of rows) ins.run({ email: r.email, attrs: JSON.stringify(r.attrs), at: stamp });
    const del = ctx.scope.prepare("DELETE FROM enrich_contacts WHERE workspace_id = @ws AND email = @email");
    for (const r of ctx.scope.prepare("SELECT email FROM enrich_contacts WHERE workspace_id = @ws").all<{ email: string }>())
      if (!keep.has(r.email)) del.run({ email: r.email });
  });
  invalidateAudience(ctx.workspace.id);
  invalidateGraph(ctx.workspace.id);
  const order = Object.values(ENRICH.attrs) as string[];
  return {
    contacts: sum.contacts,
    professional: [...sum.companies.values()].reduce((a, l) => a + l.length, 0),
    companies,
    enriched,
    traits: [...values.entries()].map(([attr, v]) => ({ attr, values: v.size })).sort((a, b) => order.indexOf(a.attr) - order.indexOf(b.attr)),
  };
}

// Enriched contacts of the workspace, for the audience (a source like the others).
export function enrichRecords(ctx: Pick<Ctx, "scope">): { email: string; attrs: Attributes }[] {
  return ctx.scope
    .prepare("SELECT email, attrs FROM enrich_contacts WHERE workspace_id = @ws ORDER BY email")
    .all<{ email: string; attrs: string }>()
    .map((r) => ({ email: r.email, attrs: JSON.parse(r.attrs) as Attributes }));
}
