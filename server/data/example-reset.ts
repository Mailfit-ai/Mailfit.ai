import type Database from "better-sqlite3";
import { EXAMPLE, EXAMPLE_RESET } from "../../shared/config.js";
import { EXTRA_ERR } from "../../shared/messages.js";
import { isExampleProvider } from "../../shared/integrations.js";
import { UserError, type Ctx } from "../context.js";
import { requirePermission, removeMediaFiles } from "../accounts/service.js";
import { recordAudit } from "../accounts/audit.js";
import { invalidateAudience } from "../audience/service.js";
import { invalidateGraph } from "../graph/service.js";
import { isDemoWorkspace } from "../demo/guard.js";

// Remove the example data from a workspace ("Société Exemple", @example.com addresses): the example connections
// and everything that derives from them, in one transaction. The account, the organization, the members, the subscription, the API
// keys, the categories, the integration requests, the audit log and the other workspaces do not move.
// Option `all` (command line only, never the application's button): the workspace's own content goes too
// (newsletters, transactional emails and templates, workflows and their journeys, brand, memory, images, names given to
// fields and events) to start again from scratch. Real integrations, real contacts and real exclusions
// (unsubscribed people) always stay, as do the logs and the quotas.
//
// Every table that carries a workspace_id has a decision written here (RESET_PLAN); a test checks that no table
// is forgotten.

// Example address: reserved domain example.com or one of its subdomains (no real client has one).
export function isExampleAddress(email: string): boolean {
  const e = String(email ?? "")
    .trim()
    .toLowerCase();
  const domain = e.slice(e.lastIndexOf("@") + 1);
  return e.includes("@") && isExampleDomain(domain);
}

function isExampleDomain(domain: string): boolean {
  const d = String(domain ?? "")
    .trim()
    .toLowerCase();
  return d === EXAMPLE.domain || d.endsWith(`.${EXAMPLE.domain}`);
}

// SQL clause: the column holds an example address (or domain).
const ex = (col: string) => `(${col} LIKE '%@${EXAMPLE.domain}' OR ${col} LIKE '%.${EXAMPLE.domain}' OR ${col} = '${EXAMPLE.domain}')`;
const inList = (col: string, param: string) => `${col} IN (SELECT value FROM json_each(@${param}))`;
const NL = inList("newsletter_id", "nls");
const CONN = inList("connection_id", "conns");
const MODELS = `model_id IN (SELECT id FROM api_models WHERE workspace_id = @ws AND ${NL})`;
// Events of the sends of a template carry the template's id in newsletter_id.
const ALL_MODELS = "newsletter_id IN (SELECT id FROM api_models WHERE workspace_id = @ws)";

// What becomes of each table of a workspace. `keep`: never touched. Otherwise, the clause for the deleted rows:
// `example` for removing the example data, `all` in addition with the reset option.
type Rule = { keep: string } | { example: string; all?: string };
export const RESET_PLAN: Record<string, Rule> = {
  // Example integrations and what they read.
  connections: { example: inList("id", "conns") },
  connection_state: { example: CONN },
  connection_syncs: { example: CONN },
  webhook_endpoints: { example: CONN },
  source_records: { example: `${CONN} OR ${ex("email")}` },
  source_events: { example: `${CONN} OR ${ex("email")}` },
  // Example newsletters (sent to example addresses) and everything attached to them. `all`: all of them.
  newsletters: { example: inList("id", "nls") },
  versions: { example: NL },
  newsletter_options: { example: NL },
  campaign_sends: { example: NL },
  test_campaigns: { example: NL },
  campaign_stats: { example: NL },
  chat_messages: { example: NL },
  holdout_results: { example: NL },
  newsletter_images: { example: NL },
  newsletter_archives: { example: NL },
  sends: { example: `${NL} OR ${ex("email")}` },
  send_plan: { example: `${NL} OR ${ex("email")}` },
  send_events: { example: `${NL} OR ${ex("email")}`, all: `${NL} OR ${ex("email")} OR ${ALL_MODELS}` },
  // Templates and transactional emails: those of the example newsletters; `all`: every one, including those whose source
  // newsletter was deleted, with their versions, revisions and send history.
  api_models: { example: NL, all: "1" },
  api_model_versions: { example: MODELS, all: "1" },
  api_model_sends: { example: `${MODELS} OR ${ex("email")}`, all: "1" },
  api_model_revisions: { example: MODELS, all: "1" },
  // Personalization journal: it is also a part of the organization's quota (server/billing/quota.ts) and the count of its
  // daily AI calls. Only the example people go: the rows of real people stay counted.
  personalization_log: { example: ex("email") },
  // Images: those of the example newsletters; `all`: all of them (the files are deleted from storage).
  media: { example: NL, all: "1" },
  // Example people, wherever they are. Real addresses stay (an unsubscribe is always respected).
  contacts: { example: ex("email") },
  contact_events: { example: ex("email") },
  contact_timing: { example: ex("email") },
  unsubscribe_tokens: { example: ex("email") },
  exclusions: { example: ex("value") },
  category_unsubscribes: { example: ex("email") },
  category_events: { example: ex("email") },
  graph_contact_traits: { example: ex("email") },
  graph_overrides: { example: ex("email") },
  api_contacts: { example: ex("email") },
  demo_payments: { example: ex("email") },
  // Enrichment: characteristics drawn for an example contact, example domains of a job.
  enrich_contacts: { example: ex("email") },
  enrich_job_domains: { example: ex("domain") },
  enrich_quick: { example: ex("email") },
  // Events received and journeys of an example person; `all`: every event and every journey, with the workflows.
  // Journeys still waiting (active workflow, person in a delay) are deleted with the rest, without any send: the
  // command runs with the service stopped, and the workflow and its templates go in the same transaction.
  automation_events: { example: ex("email"), all: "1" },
  workflow_log: { example: `run_id IN (SELECT id FROM workflow_runs WHERE ${ex("email")})`, all: "1" },
  workflow_runs: { example: ex("email"), all: "1" },
  workflow_hook_calls: { example: ex("email"), all: "1" },
  // Workflows written by the team, their revisions and their incoming addresses (a deleted workflow's address
  // accepts nothing any more); kept without `all`.
  workflows: { example: "0", all: "1" },
  workflow_revisions: { example: "0", all: "1" },
  workflow_hooks: { example: "0", all: "1" },
  // Names the team gave to its events and fields; kept without `all`.
  automation_event_labels: { example: "0", all: "1" },
  attribute_labels: { example: "0", all: "1" },
  // Computed on the audience that contained the example records: recomputed on the real data.
  contact_snapshots: { example: "1" },
  data_maps: { example: "1" },
  graph_runs: { example: "1" },
  graph_names: { example: "1" },
  graph_insights: { example: "1" },
  graph_rankings: { example: "1" },
  // Characteristics and levers proposed by the code or the AI; those described by the client stay (`all`: all of them).
  graph_traits: { example: "origin <> 'client'", all: "1" },
  levers: { example: "origin <> 'client'", all: "1" },
  // Graph state: the last proposal is forgotten (handled separately: the inferred gender setting stays).
  graph_meta: { example: "0", all: "1" },
  // Memory: what comes from the example newsletters and the pending AI proposals; `all`: everything.
  memory_items: { example: `${NL} OR (status = 'proposed' AND proposed_by = 'ai')`, all: "1" },
  // Brand learned from the example campaigns (handled separately); `all`: the brand, whatever it is.
  brand_profiles: { example: "0", all: "1" },
  // The home welcome screen comes back.
  workspace_onboarding: { example: "1" },
  // Kept: logs, quotas, settings, access.
  version_usage: { keep: "quota de personnalisations de l'organisation (une version envoyée reste comptée)" },
  ai_usage: { keep: "plafond mensuel d'IA de l'organisation" },
  ai_calls: { keep: "journal des appels à l'IA" },
  audit_log: { keep: "journal d'audit (une ligne est ajoutée)" },
  integration_interest: { keep: "demandes d'intégration" },
  categories: { keep: "catégories de désinscription" },
  api_keys: { keep: "clés d'API" },
  automation_state: { keep: "pause des envois automatiques (disjoncteur)" },
  automation_sources: { keep: "sources d'événements activées et leur curseur (le passé n'est jamais rejoué)" },
  api_idempotency: { keep: "réponses gardées des clés d'API" },
  api_webhooks: { keep: "webhooks sortants" },
  api_events: { keep: "événements des webhooks sortants" },
  api_deliveries: { keep: "livraisons des webhooks sortants" },
  session_workspaces: { keep: "espace ouvert de chaque session" },
  enrich_jobs: { keep: "journal des tâches d'enrichissement (consommation déjà comptée)" },
  enrich_settings: { keep: "réglage de l'enrichissement de l'espace" },
  demo_workspaces: { keep: "marque d'un espace de démonstration (jamais retiré ici)" },
};

export interface ResetPlan {
  present: boolean;
  all: boolean;
  // Deleted rows, per table (only the tables touched).
  tables: Record<string, number>;
  // Workspace settings reset to empty (example sender, subscriber list on an example integration).
  settings: string[];
  connections: number;
  newsletters: number;
  contacts: number;
  files: number;
}

interface Selection {
  conns: string[];
  nls: string[];
  brand: boolean;
  settings: { fromName: boolean; fromEmail: boolean; replyTo: boolean; rule: boolean };
}

function select(db: Database.Database, ws: string, all: boolean): Selection {
  const conns = (db.prepare("SELECT id, provider FROM connections WHERE workspace_id = ?").all(ws) as { id: string; provider: string }[])
    .filter((c) => isExampleProvider(c.provider))
    .map((c) => c.id);
  // Example newsletters: sent through an example integration, or whose sends ALL targeted example
  // addresses (a newsletter also sent to real addresses stays; its example rows go).
  const nls = all
    ? (db.prepare("SELECT id FROM newsletters WHERE workspace_id = ?").all(ws) as { id: string }[]).map((r) => r.id)
    : (
        db
          .prepare(
            `SELECT n.id FROM newsletters n WHERE n.workspace_id = @ws AND (${inList("n.platform_connection_id", "conns")}
              OR (EXISTS (SELECT 1 FROM sends s WHERE s.workspace_id = @ws AND s.newsletter_id = n.id AND ${ex("s.email")})
                  AND NOT EXISTS (SELECT 1 FROM sends s WHERE s.workspace_id = @ws AND s.newsletter_id = n.id AND NOT ${ex("s.email")})))`,
          )
          .all({ ws, conns: JSON.stringify(conns) }) as { id: string }[]
      ).map((r) => r.id);
  const w = db
    .prepare("SELECT from_name AS fromName, from_email AS fromEmail, reply_to AS replyTo, subscriber_rule AS rule FROM workspaces WHERE id = ?")
    .get(ws) as {
    fromName: string | null;
    fromEmail: string | null;
    replyTo: string | null;
    rule: string | null;
  };
  let ruleConn = "";
  try {
    ruleConn = w.rule ? String(JSON.parse(w.rule).connectionId ?? "") : "";
  } catch {
    ruleConn = "";
  }
  // Brand learned from the campaigns of a sending software while no real sending software is connected:
  // it comes from the example campaigns.
  const realPlatform = (db.prepare("SELECT provider FROM connections WHERE workspace_id = ? AND kind = 'platform'").all(ws) as { provider: string }[]).some(
    (c) => !isExampleProvider(c.provider),
  );
  const brandRow = db.prepare("SELECT learned_from AS learnedFrom FROM brand_profiles WHERE workspace_id = ?").get(ws) as { learnedFrom: string } | undefined;
  const fromExample = !!w.fromEmail && isExampleAddress(w.fromEmail);
  return {
    conns,
    nls,
    brand: !!brandRow && (all || (brandRow.learnedFrom === "platform" && !realPlatform)),
    settings: {
      fromName: fromExample && w.fromName === EXAMPLE.companyName,
      fromEmail: fromExample,
      replyTo: !!w.replyTo && isExampleAddress(w.replyTo),
      rule: !!ruleConn && conns.includes(ruleConn),
    },
  };
}

function whereOf(table: string, rule: Rule, sel: Selection, all: boolean): string | null {
  if ("keep" in rule) return null;
  if (table === "brand_profiles") return sel.brand ? "1" : null;
  const clause = all && rule.all ? rule.all : rule.example;
  return clause === "0" ? null : clause;
}

// Workspace tables that carry a workspace_id (the list follows the schema, tables added later included).
export function workspaceTables(db: Database.Database): string[] {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
  return tables
    .map((t) => t.name)
    .filter((t) => t !== "workspaces" && (db.prepare(`PRAGMA table_info("${t}")`).all() as { name: string }[]).some((c) => c.name === "workspace_id"))
    .sort();
}

function unclassified(db: Database.Database): string[] {
  return workspaceTables(db).filter((t) => !RESET_PLAN[t]);
}

function compute(db: Database.Database, ws: string, all: boolean) {
  const missing = unclassified(db);
  // A new table without a decision: we do not guess (the test flags it before any release).
  if (missing.length) throw new Error(`Retrait des données d'exemple : tables sans décision : ${missing.join(", ")}`);
  const sel = select(db, ws, all);
  const params = { ws, conns: JSON.stringify(sel.conns), nls: JSON.stringify(sel.nls) };
  // With `all`, sel.nls holds every newsletter: the example ones are counted on their own selection.
  const exampleRows =
    sel.conns.length +
    (all ? select(db, ws, false) : sel).nls.length +
    (["contacts", "source_records", "exclusions", "contact_timing", "sends"] as const).reduce(
      (n, t) =>
        n +
        (db.prepare(`SELECT COUNT(*) AS n FROM "${t}" WHERE workspace_id = @ws AND ${ex(t === "exclusions" ? "value" : "email")}`).get({ ws }) as { n: number })
          .n,
      0,
    ) +
    (sel.settings.fromEmail || sel.settings.rule ? 1 : 0);
  const present = exampleRows > 0;
  const steps: { table: string; where: string; n: number }[] = [];
  // Without example data, nothing is recomputed (a real workspace keeps its graph); `all` empties anyway.
  if (present || all) {
    for (const table of workspaceTables(db)) {
      const where = whereOf(table, RESET_PLAN[table], sel, all);
      if (!where) continue;
      const n = (db.prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE workspace_id = @ws AND (${where})`).get(params) as { n: number }).n;
      if (n) steps.push({ table, where, n });
    }
  }
  const settings = present
    ? (Object.entries(sel.settings)
        .filter(([, v]) => v)
        .map(([k]) => k) as string[])
    : [];
  const metaReset = present && !all && !!db.prepare("SELECT 1 FROM graph_meta WHERE workspace_id = ? AND traits_fingerprint IS NOT NULL").get(ws);
  return { sel, params, steps, settings, present, metaReset };
}

function summary(db: Database.Database, ws: string, c: ReturnType<typeof compute>, all: boolean): ResetPlan {
  const tables = Object.fromEntries(c.steps.map((s) => [s.table, s.n]));
  return {
    present: c.present,
    all,
    tables,
    settings: c.settings,
    connections: tables.connections ?? 0,
    newsletters: tables.newsletters ?? 0,
    contacts: Math.max(tables.contacts ?? 0, tables.source_records ?? 0),
    files: c.steps.some((s) => s.table === "media")
      ? (
          db.prepare(`SELECT COUNT(*) AS n FROM media WHERE workspace_id = @ws AND (${c.steps.find((s) => s.table === "media")!.where})`).get(c.params) as {
            n: number;
          }
        ).n
      : 0,
  };
}

// What would be deleted (nothing is touched): confirmation screen and `--dry-run`.
export function previewReset(ctx: Ctx, opts: { all?: boolean } = {}): ResetPlan {
  const db = ctx.db.$client;
  return summary(db, ctx.workspace.id, compute(db, ctx.workspace.id, !!opts.all), !!opts.all);
}

function hasExampleData(ctx: Ctx): boolean {
  return previewReset(ctx).present;
}

// The removal itself, in one transaction. Refused during a send in progress (the engine is still writing) and in a
// demo workspace (it is recreated with its command). The send guard looks at the newsletters only: with `all`,
// workflow journeys (even waiting ones) are deleted with their workflow (see RESET_PLAN), which is why `all` is only
// offered by the command line, run with the service stopped.
export async function resetWorkspace(ctx: Ctx, opts: { all?: boolean; force?: boolean } = {}): Promise<ResetPlan> {
  requirePermission(ctx.role, "manageIntegrations");
  const db = ctx.db.$client;
  const ws = ctx.workspace.id;
  const all = !!opts.all;
  if (isDemoWorkspace(ctx.db, ws)) throw new UserError(EXTRA_ERR.exampleDemo, 409, "demoWorkspace");
  const before = compute(db, ws, all);
  if (!before.present && !all) throw new UserError(EXTRA_ERR.exampleNone, 409, "noExampleData");
  const busy = db
    .prepare(
      `SELECT COUNT(*) AS n FROM newsletters WHERE workspace_id = @ws AND status IN (${EXAMPLE_RESET.busyStatuses.map((s) => `'${s}'`).join(",")}) AND ${inList("id", "nls")}`,
    )
    .get(before.params) as { n: number };
  if (busy.n) throw new UserError(EXTRA_ERR.exampleBusy, 409, "sending");
  let plan: ResetPlan | null = null;
  let files: string[] = [];
  db.transaction(() => {
    // Recomputed inside the transaction: what is deleted is exactly what is counted.
    const c = compute(db, ws, all);
    plan = summary(db, ws, c, all);
    const media = c.steps.find((s) => s.table === "media");
    files = media
      ? (db.prepare(`SELECT storage_key AS k FROM media WHERE workspace_id = @ws AND (${media.where})`).all(c.params) as { k: string }[]).map((r) => r.k)
      : [];
    // The tables that reference newsletters or templates first (send_events reads api_models with `all`), the
    // templates next, the newsletters and the integrations last.
    const order = (t: string) => (t === "api_models" ? 1 : t === "newsletters" || t === "connections" ? 2 : 0);
    for (const s of [...c.steps].sort((a, b) => order(a.table) - order(b.table)))
      db.prepare(`DELETE FROM "${s.table}" WHERE workspace_id = @ws AND (${s.where})`).run(c.params);
    if (c.metaReset)
      db.prepare(
        "UPDATE graph_meta SET traits_fingerprint = NULL, traits_status = NULL, traits_error = NULL, traits_generated_at = NULL, traits_ai_mode = NULL, updated_at = ? WHERE workspace_id = ?",
      ).run(new Date().toISOString(), ws);
    const set = c.sel.settings;
    if (c.present && (set.fromName || set.fromEmail || set.replyTo || set.rule)) {
      db.prepare(
        `UPDATE workspaces SET ${[set.fromName && "from_name = NULL", set.fromEmail && "from_email = NULL", set.replyTo && "reply_to = NULL", set.rule && "subscriber_rule = NULL"].filter(Boolean).join(", ")} WHERE id = ?`,
      ).run(ws);
    }
    recordAudit(
      ctx,
      all ? "workspace.reset" : "example.remove",
      Object.entries(plan.tables)
        .map(([t, n]) => `${t}:${n}`)
        .join(" ")
        .slice(0, 500),
    );
  })();
  if (ctx.workspace.fromEmail && isExampleAddress(ctx.workspace.fromEmail)) {
    ctx.workspace.fromEmail = null;
    if (ctx.workspace.fromName === EXAMPLE.companyName) ctx.workspace.fromName = null;
  }
  invalidateAudience(ws);
  invalidateGraph(ws);
  await removeMediaFiles(ctx, files);
  return plan!;
}

// Connecting a real tool in a workspace with example data: the example data goes first, so that no
// fake record mixes with the real ones (nor with a real send). Does nothing in a workspace without example data.
export async function removeExampleBeforeRealTool(ctx: Ctx): Promise<boolean> {
  if (isDemoWorkspace(ctx.db, ctx.workspace.id) || !hasExampleData(ctx)) return false;
  await resetWorkspace(ctx);
  return true;
}

// Example data does not load in a workspace that already has a real tool (even disconnected).
export function assertNoRealTool(ctx: Ctx) {
  const real = (ctx.db.$client.prepare("SELECT provider FROM connections WHERE workspace_id = ?").all(ctx.workspace.id) as { provider: string }[]).some(
    (c) => !isExampleProvider(c.provider),
  );
  if (real) throw new UserError(EXTRA_ERR.exampleAfterReal, 409, "realToolConnected");
}
