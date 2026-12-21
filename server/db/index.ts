import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import * as schema from "./schema.js";
import { LIMITS } from "../../shared/config.js";
import { showcaseOn } from "../env.js";

export type Db = BetterSQLite3Database<typeof schema> & { $client: Database.Database };

// Migrations of the product tables, written by hand and applied once each.
// The account tables are created by Better Auth (server/auth/auth.ts, migrateAuth).
export const MIGRATIONS: string[] = [
  // 0: multi-account SaaS. The beta tables (a single workspace, no accounts) are replaced.
  `
  DROP TABLE IF EXISTS _migrations;
  DROP TABLE IF EXISTS workspaces; DROP TABLE IF EXISTS connections; DROP TABLE IF EXISTS source_records;
  DROP TABLE IF EXISTS brand_profiles; DROP TABLE IF EXISTS newsletters; DROP TABLE IF EXISTS versions;
  DROP TABLE IF EXISTS exclusions; DROP TABLE IF EXISTS sends; DROP TABLE IF EXISTS ai_calls;
  CREATE TABLE workspaces (
    id TEXT PRIMARY KEY, org_id TEXT NOT NULL, team_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
    from_name TEXT, from_email TEXT, reply_to TEXT, created_at TEXT NOT NULL);
  CREATE INDEX workspaces_org ON workspaces(org_id);
  CREATE TABLE org_profiles (org_id TEXT PRIMARY KEY, type TEXT NOT NULL, plan TEXT NOT NULL DEFAULT 'v10', created_at TEXT NOT NULL);
  CREATE TABLE version_usage (
    org_id TEXT NOT NULL, month TEXT NOT NULL, workspace_id TEXT NOT NULL, newsletter_id TEXT NOT NULL,
    cohort_id TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (newsletter_id, cohort_id));
  CREATE INDEX version_usage_org_month ON version_usage(org_id, month);
  CREATE TABLE session_workspaces (session_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE connections (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, kind TEXT NOT NULL, provider TEXT NOT NULL,
    label TEXT NOT NULL, config_enc TEXT NOT NULL, status TEXT NOT NULL, last_error TEXT,
    last_sync_at TEXT, record_count INTEGER NOT NULL DEFAULT 0, summary TEXT NOT NULL DEFAULT '{}',
    position INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
  CREATE INDEX connections_ws ON connections(workspace_id);
  CREATE TABLE source_records (
    workspace_id TEXT NOT NULL, connection_id TEXT NOT NULL, email TEXT NOT NULL, attrs TEXT NOT NULL,
    PRIMARY KEY (connection_id, email));
  CREATE INDEX source_records_ws ON source_records(workspace_id);
  CREATE TABLE brand_profiles (workspace_id TEXT PRIMARY KEY, data TEXT NOT NULL, samples TEXT NOT NULL,
    learned_from TEXT NOT NULL DEFAULT 'manual', updated_at TEXT NOT NULL);
  CREATE TABLE newsletters (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, name TEXT NOT NULL, brief TEXT NOT NULL,
    cohorts TEXT NOT NULL, questions TEXT NOT NULL, status TEXT NOT NULL,
    platform_connection_id TEXT, from_email TEXT, from_name TEXT, reply_to TEXT, sent_at TEXT, created_by TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE INDEX newsletters_ws ON newsletters(workspace_id);
  CREATE TABLE versions (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, newsletter_id TEXT NOT NULL, cohort_id TEXT NOT NULL,
    content TEXT NOT NULL, html TEXT NOT NULL, text_body TEXT NOT NULL,
    validated_figures TEXT NOT NULL DEFAULT '[]', updated_at TEXT NOT NULL);
  CREATE UNIQUE INDEX versions_newsletter_cohort ON versions(newsletter_id, cohort_id);
  CREATE TABLE exclusions (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL,
    reason TEXT, created_at TEXT NOT NULL);
  CREATE UNIQUE INDEX exclusions_unique ON exclusions(workspace_id, kind, value);
  CREATE TABLE sends (
    id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, newsletter_id TEXT NOT NULL,
    email TEXT NOT NULL, cohort_id TEXT NOT NULL, version_id TEXT NOT NULL, status TEXT NOT NULL,
    provider_message_id TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
  CREATE UNIQUE INDEX sends_newsletter_email ON sends(newsletter_id, email);
  CREATE INDEX sends_status ON sends(newsletter_id, status);
  CREATE TABLE campaign_sends (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, newsletter_id TEXT NOT NULL, cohort_id TEXT NOT NULL,
    status TEXT NOT NULL, list_id TEXT, campaign_id TEXT, recipients INTEGER NOT NULL DEFAULT 0,
    missing INTEGER NOT NULL DEFAULT 0, error TEXT, updated_at TEXT NOT NULL);
  CREATE UNIQUE INDEX campaign_sends_unique ON campaign_sends(newsletter_id, cohort_id);
  CREATE TABLE test_campaigns (
    workspace_id TEXT NOT NULL, newsletter_id TEXT NOT NULL, cohort_id TEXT NOT NULL, campaign_id TEXT NOT NULL,
    updated_at TEXT NOT NULL, PRIMARY KEY (newsletter_id, cohort_id));
  CREATE TABLE campaign_stats (
    workspace_id TEXT NOT NULL, newsletter_id TEXT NOT NULL, cohort_id TEXT NOT NULL, data TEXT NOT NULL,
    fetched_at TEXT NOT NULL, PRIMARY KEY (newsletter_id, cohort_id));
  CREATE TABLE chat_messages (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, newsletter_id TEXT NOT NULL, role TEXT NOT NULL,
    text TEXT NOT NULL, actions TEXT NOT NULL DEFAULT '[]', snapshot TEXT, undone INTEGER NOT NULL DEFAULT 0,
    ai_mode TEXT, created_at TEXT NOT NULL);
  CREATE INDEX chat_messages_nl ON chat_messages(newsletter_id);
  CREATE TABLE ai_calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, task TEXT NOT NULL, mode TEXT NOT NULL,
    ok INTEGER NOT NULL, error TEXT, created_at TEXT NOT NULL);
  `,
  // 1: security. Audit log, cap on AI calls, validated links, AI brand proposal.
  `
  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, org_id TEXT NOT NULL, workspace_id TEXT, user_id TEXT NOT NULL,
    action TEXT NOT NULL, target TEXT, created_at TEXT NOT NULL);
  CREATE INDEX audit_log_org ON audit_log(org_id, action, created_at);
  CREATE TABLE ai_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT, org_id TEXT NOT NULL, month TEXT NOT NULL, workspace_id TEXT NOT NULL,
    task TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE INDEX ai_usage_org_month ON ai_usage(org_id, month);
  ALTER TABLE versions ADD COLUMN validated_links TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE brand_profiles ADD COLUMN proposal TEXT;
  `,
  // 2: sending. Contact book, hosted unsubscribe, provider notifications, scheduling,
  // sender that follows the workspace, "reply to" per version, personal fields per recipient.
  `
  CREATE TABLE contacts (
    workspace_id TEXT NOT NULL, email TEXT NOT NULL, status TEXT NOT NULL, source TEXT, first_seen_at TEXT NOT NULL,
    status_changed_at TEXT NOT NULL, PRIMARY KEY (workspace_id, email));
  CREATE INDEX contacts_status ON contacts(workspace_id, status);
  CREATE TABLE contact_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, email TEXT NOT NULL, from_status TEXT,
    to_status TEXT NOT NULL, reason TEXT, at TEXT NOT NULL);
  CREATE INDEX contact_events_email ON contact_events(workspace_id, email);
  CREATE TABLE contact_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, at TEXT NOT NULL, total INTEGER NOT NULL,
    subscribed INTEGER NOT NULL, unsubscribed INTEGER NOT NULL, bounced INTEGER NOT NULL, complained INTEGER NOT NULL,
    excluded INTEGER NOT NULL, by_source TEXT NOT NULL DEFAULT '{}');
  CREATE INDEX contact_snapshots_ws ON contact_snapshots(workspace_id, at);
  CREATE TABLE unsubscribe_tokens (
    token TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, email TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE UNIQUE INDEX unsubscribe_tokens_email ON unsubscribe_tokens(workspace_id, email);
  CREATE TABLE send_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, newsletter_id TEXT NOT NULL, cohort_id TEXT NOT NULL,
    email TEXT NOT NULL, type TEXT NOT NULL, at TEXT NOT NULL, provider_event_id TEXT NOT NULL, detail TEXT);
  CREATE UNIQUE INDEX send_events_unique ON send_events(workspace_id, provider_event_id);
  CREATE INDEX send_events_nl ON send_events(workspace_id, newsletter_id, cohort_id, type);
  CREATE TABLE webhook_endpoints (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, connection_id TEXT NOT NULL, provider TEXT NOT NULL,
    secret_enc TEXT, topic_arn TEXT, confirmed_at TEXT, last_event_at TEXT, created_at TEXT NOT NULL);
  CREATE UNIQUE INDEX webhook_endpoints_conn ON webhook_endpoints(workspace_id, connection_id);
  ALTER TABLE sends ADD COLUMN vars TEXT;
  ALTER TABLE versions ADD COLUMN reply_to TEXT;
  ALTER TABLE newsletters ADD COLUMN scheduled_at TEXT;
  ALTER TABLE newsletters ADD COLUMN pause_reason TEXT;
  ALTER TABLE newsletters ADD COLUMN sender_custom INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE workspaces ADD COLUMN timezone TEXT;
  ALTER TABLE workspaces ADD COLUMN subscriber_rule TEXT;
  `,
  // 3: free plan. Sender domain and sending account fingerprint of each counted version: the free
  // quota is shared by the free organizations that share them.
  `
  ALTER TABLE version_usage ADD COLUMN from_domain TEXT;
  ALTER TABLE version_usage ADD COLUMN account_key TEXT;
  ALTER TABLE version_usage ADD COLUMN free INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX version_usage_domain ON version_usage(month, from_domain);
  CREATE INDEX version_usage_account ON version_usage(month, account_key);
  `,
  // 4: intelligence and account memory (data map, levers, memory). Numbered after sending (2)
  // and the free plan (3). IF NOT EXISTS: a database that already has these tables also passes.
  `
  CREATE TABLE IF NOT EXISTS data_maps (workspace_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, status TEXT NOT NULL, error TEXT,
    overview TEXT NOT NULL DEFAULT '', ai_mode TEXT, generated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS levers (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, key TEXT NOT NULL, origin TEXT NOT NULL, name TEXT NOT NULL,
    description TEXT NOT NULL, kind TEXT NOT NULL, fields TEXT NOT NULL, examples TEXT NOT NULL, confidence TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1, edited INTEGER NOT NULL DEFAULT 0, ambiguities TEXT NOT NULL DEFAULT '[]',
    client_text TEXT, lang TEXT NOT NULL DEFAULT 'fr', position INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE UNIQUE INDEX IF NOT EXISTS levers_ws_key ON levers(workspace_id, key);
  CREATE TABLE IF NOT EXISTS memory_items (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL,
    newsletter_id TEXT, newsletter_name TEXT, lang TEXT NOT NULL DEFAULT 'fr', proposed_by TEXT NOT NULL, created_at TEXT NOT NULL,
    validated_by TEXT, validated_by_name TEXT, validated_at TEXT, updated_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS memory_items_ws ON memory_items(workspace_id, status);
  `,
  // 5: version choice, single version, per-contact send time, journey of each email.
  `
  CREATE TABLE IF NOT EXISTS newsletter_options (newsletter_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, count_reason TEXT,
    version_target INTEGER, holdout_enabled INTEGER NOT NULL DEFAULT 1, holdout_share_pm INTEGER NOT NULL DEFAULT 100,
    holdout_seed TEXT NOT NULL, window_days INTEGER NOT NULL DEFAULT 7, timing_mode TEXT NOT NULL DEFAULT 'same',
    local_time TEXT NOT NULL DEFAULT '09:00', local_day TEXT, best_start TEXT, best_window_days INTEGER NOT NULL DEFAULT 2,
    axis TEXT, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS contact_timing (workspace_id TEXT NOT NULL, email TEXT NOT NULL, timezone TEXT NOT NULL,
    tz_source TEXT NOT NULL, best_hour INTEGER, best_days TEXT, events INTEGER NOT NULL DEFAULT 0, computed_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, email));
  CREATE TABLE IF NOT EXISTS send_plan (workspace_id TEXT NOT NULL, newsletter_id TEXT NOT NULL, email TEXT NOT NULL,
    due_at TEXT NOT NULL, wave TEXT NOT NULL, holdout INTEGER NOT NULL DEFAULT 0, origin_cohort_id TEXT NOT NULL, reason TEXT NOT NULL,
    PRIMARY KEY (newsletter_id, email));
  CREATE INDEX IF NOT EXISTS send_plan_due ON send_plan(newsletter_id, due_at);
  CREATE TABLE IF NOT EXISTS holdout_results (newsletter_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, data TEXT NOT NULL,
    final INTEGER NOT NULL DEFAULT 0, memory_proposed INTEGER NOT NULL DEFAULT 0, computed_at TEXT NOT NULL);
  `,
  // 6: integration state and history, dated source events, images.
  `
  CREATE TABLE IF NOT EXISTS connection_state (connection_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, error_since TEXT,
    error_reason TEXT, last_success_at TEXT, disconnected_at TEXT, truncated INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS connection_syncs (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, connection_id TEXT NOT NULL,
    trigger TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT NOT NULL, ok INTEGER NOT NULL, records INTEGER NOT NULL DEFAULT 0,
    truncated INTEGER NOT NULL DEFAULT 0, reason TEXT, message TEXT);
  CREATE INDEX IF NOT EXISTS connection_syncs_conn ON connection_syncs(connection_id, started_at);
  CREATE TABLE IF NOT EXISTS source_events (workspace_id TEXT NOT NULL, connection_id TEXT NOT NULL, email TEXT NOT NULL,
    type TEXT NOT NULL, at TEXT NOT NULL, amount REAL, currency TEXT, ref TEXT NOT NULL, PRIMARY KEY (connection_id, ref));
  CREATE INDEX IF NOT EXISTS source_events_ws ON source_events(workspace_id, email, at);
  CREATE TABLE IF NOT EXISTS media (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, usage TEXT NOT NULL, newsletter_id TEXT,
    cohort_id TEXT, mime TEXT NOT NULL, bytes INTEGER NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL, alt TEXT NOT NULL,
    alt_source TEXT NOT NULL, sha256 TEXT NOT NULL, storage_key TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS media_ws ON media(workspace_id, created_at);
  CREATE TABLE IF NOT EXISTS integration_interest (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, user_id TEXT NOT NULL,
    provider TEXT NOT NULL, volume TEXT, created_at TEXT NOT NULL);
  CREATE UNIQUE INDEX IF NOT EXISTS integration_interest_user ON integration_interest(user_id, provider);
  CREATE INDEX IF NOT EXISTS integration_interest_ws ON integration_interest(workspace_id);
  -- Images placées dans les versions d'une newsletter. Le texte écrit par
  -- l'IA ne les contient pas ; elles sont posées au rendu (cohorte null : toutes les versions).
  CREATE TABLE IF NOT EXISTS newsletter_images (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, newsletter_id TEXT NOT NULL,
    media_id TEXT NOT NULL, cohort_id TEXT, position TEXT NOT NULL, href TEXT, created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS newsletter_images_nl ON newsletter_images(workspace_id, newsletter_id);
  `,
];

// ---------- Migration 7 ----------
// Preferences, product email log, single-use links, plan requests, archives. Written at its own
// index (gaps are skipped by forEach) and with IF NOT EXISTS: it passes on any database.
MIGRATIONS[7] = `
  CREATE TABLE IF NOT EXISTS user_prefs (user_id TEXT PRIMARY KEY, locale TEXT, last_org_id TEXT, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS product_mail_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, to_email TEXT NOT NULL, lang TEXT NOT NULL, subject TEXT NOT NULL,
    html TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS used_links (hash TEXT PRIMARY KEY, kind TEXT NOT NULL, used_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS plan_requests (
    id TEXT PRIMARY KEY, org_id TEXT NOT NULL, requested_by TEXT NOT NULL, from_plan TEXT NOT NULL, to_plan TEXT NOT NULL,
    status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS plan_requests_org ON plan_requests(org_id, status);
  CREATE TABLE IF NOT EXISTS newsletter_archives (
    newsletter_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, archived_at TEXT NOT NULL, archived_by TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS newsletter_archives_ws ON newsletter_archives(workspace_id);
`;

// ---------- Contact graph (migration 8) ----------
// Assigned at its own index: migrations 5 to 7 are added to the array without shifting it (a gap
// in the array is skipped). IF NOT EXISTS: a database that already has these tables passes.
MIGRATIONS[8] = `
  CREATE TABLE IF NOT EXISTS graph_traits (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, key TEXT NOT NULL, origin TEXT NOT NULL, name TEXT NOT NULL,
    description TEXT NOT NULL, kind TEXT NOT NULL, method TEXT NOT NULL, spec TEXT NOT NULL, confidence TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1, edited INTEGER NOT NULL DEFAULT 0, client_text TEXT, lang TEXT NOT NULL DEFAULT 'fr',
    position INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE UNIQUE INDEX IF NOT EXISTS graph_traits_ws_key ON graph_traits(workspace_id, key);
  CREATE TABLE IF NOT EXISTS graph_meta (workspace_id TEXT PRIMARY KEY, gender_enabled INTEGER NOT NULL DEFAULT 0,
    traits_fingerprint TEXT, traits_status TEXT, traits_error TEXT, traits_generated_at TEXT, traits_ai_mode TEXT, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS graph_runs (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, at TEXT NOT NULL, trigger TEXT NOT NULL, contacts INTEGER NOT NULL,
    stamp TEXT NOT NULL, axes TEXT NOT NULL, crossings TEXT NOT NULL, movements TEXT NOT NULL, duration_ms INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX IF NOT EXISTS graph_runs_ws ON graph_runs(workspace_id, at);
  CREATE TABLE IF NOT EXISTS graph_contact_traits (
    workspace_id TEXT NOT NULL, email TEXT NOT NULL, traits TEXT NOT NULL, run_id TEXT NOT NULL, PRIMARY KEY (workspace_id, email));
  CREATE TABLE IF NOT EXISTS graph_names (
    workspace_id TEXT NOT NULL, name_key TEXT NOT NULL, gender TEXT NOT NULL, confidence REAL NOT NULL, at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, name_key));
  CREATE TABLE IF NOT EXISTS graph_overrides (
    workspace_id TEXT NOT NULL, email TEXT NOT NULL, trait_key TEXT NOT NULL, value TEXT NOT NULL, by_name TEXT, at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, email, trait_key));
  CREATE TABLE IF NOT EXISTS graph_insights (
    workspace_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, signature TEXT NOT NULL, status TEXT NOT NULL, error TEXT,
    items TEXT NOT NULL DEFAULT '[]', ai_mode TEXT, lang TEXT NOT NULL DEFAULT 'fr', generated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS graph_rankings (
    workspace_id TEXT NOT NULL, key TEXT NOT NULL, result TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (workspace_id, key));
  `;

// ---------- Migration 9 (Stripe subscriptions) ----------
// Written at its own index (gaps are skipped by forEach) and with IF NOT EXISTS: it passes on any database.
// billing_accounts: one Stripe customer and one subscription per organization (state copied from verified webhooks).
// billing_events: Stripe events already processed (a replayed event has no effect).
// billing_invoices: invoices received by webhook (links to the Stripe pages).
MIGRATIONS[9] = `
  CREATE TABLE IF NOT EXISTS billing_accounts (
    org_id TEXT PRIMARY KEY, customer_id TEXT UNIQUE, subscription_id TEXT, status TEXT, price_id TEXT, plan_id TEXT,
    period_start TEXT, period_end TEXT, cancel_at_period_end INTEGER NOT NULL DEFAULT 0, cancel_at TEXT,
    pending_plan_id TEXT, pending_at TEXT, past_due_since TEXT, last_paid_period_end TEXT,
    checkout_session_id TEXT, updated_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS billing_accounts_sub ON billing_accounts(subscription_id);
  CREATE TABLE IF NOT EXISTS billing_events (
    id TEXT PRIMARY KEY, type TEXT NOT NULL, org_id TEXT, created INTEGER NOT NULL, outcome TEXT NOT NULL, processed_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS billing_invoices (
    id TEXT PRIMARY KEY, org_id TEXT NOT NULL, number TEXT, status TEXT, total INTEGER NOT NULL DEFAULT 0, currency TEXT,
    created TEXT NOT NULL, hosted_url TEXT, pdf_url TEXT, updated_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS billing_invoices_org ON billing_invoices(org_id, created);
`;

// ---------- API and MCP: migration 10 ----------
// api_keys: API keys of a workspace (SHA-256 fingerprint, never the key). api_idempotency: responses kept
// for an Idempotency-Key header. api_contacts: contacts received through the API (one audience source).
// api_models and api_model_versions: transactional email templates with versions (frozen versions).
// api_model_sends: sends of a template. api_webhooks, api_events, api_deliveries: outgoing webhooks.
MIGRATIONS[10] = `
  CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, org_id TEXT NOT NULL, created_by TEXT NOT NULL, name TEXT NOT NULL,
    prefix TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT);
  CREATE INDEX IF NOT EXISTS api_keys_ws ON api_keys(workspace_id);
  CREATE TABLE IF NOT EXISTS api_idempotency (
    workspace_id TEXT NOT NULL, key_id TEXT NOT NULL, idem_key TEXT NOT NULL, method TEXT NOT NULL, path TEXT NOT NULL,
    body_hash TEXT NOT NULL, status INTEGER, response TEXT, created_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, key_id, idem_key));
  CREATE TABLE IF NOT EXISTS api_contacts (
    workspace_id TEXT NOT NULL, email TEXT NOT NULL, attrs TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, email));
  CREATE TABLE IF NOT EXISTS api_models (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, newsletter_id TEXT NOT NULL, name TEXT NOT NULL, cohorts TEXT NOT NULL,
    from_email TEXT NOT NULL, from_name TEXT NOT NULL, reply_to TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL,
    archived_at TEXT);
  CREATE INDEX IF NOT EXISTS api_models_ws ON api_models(workspace_id, created_at);
  CREATE TABLE IF NOT EXISTS api_model_versions (
    workspace_id TEXT NOT NULL, model_id TEXT NOT NULL, cohort_id TEXT NOT NULL, cohort_name TEXT NOT NULL, lang TEXT NOT NULL,
    subject TEXT NOT NULL, content TEXT NOT NULL, text_body TEXT NOT NULL, reply_to TEXT,
    PRIMARY KEY (workspace_id, model_id, cohort_id));
  CREATE TABLE IF NOT EXISTS api_model_sends (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, model_id TEXT NOT NULL, cohort_id TEXT NOT NULL, email TEXT NOT NULL,
    status TEXT NOT NULL, provider_message_id TEXT, error TEXT, created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS api_model_sends_model ON api_model_sends(workspace_id, model_id, created_at);
  CREATE TABLE IF NOT EXISTS api_webhooks (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, url TEXT NOT NULL, events TEXT NOT NULL, secret_enc TEXT NOT NULL,
    created_by TEXT NOT NULL, created_at TEXT NOT NULL, disabled_at TEXT);
  CREATE INDEX IF NOT EXISTS api_webhooks_ws ON api_webhooks(workspace_id);
  CREATE TABLE IF NOT EXISTS api_events (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS api_events_ws ON api_events(workspace_id, created_at);
  CREATE TABLE IF NOT EXISTS api_deliveries (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, webhook_id TEXT NOT NULL, event_id TEXT NOT NULL, type TEXT NOT NULL,
    status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at TEXT, last_status INTEGER, last_error TEXT,
    created_at TEXT NOT NULL, delivered_at TEXT, UNIQUE (webhook_id, event_id));
  CREATE INDEX IF NOT EXISTS api_deliveries_due ON api_deliveries(status, next_at);
`;
// ---------- end of API and MCP ----------
// ---------- Migration 11 ----------
// Demo organizations, free text of integration requests, daily digests sent.
MIGRATIONS[11] = `
  CREATE TABLE IF NOT EXISTS demo_orgs (org_id TEXT PRIMARY KEY, reference_at TEXT NOT NULL, contacts INTEGER NOT NULL DEFAULT 3200, created_at TEXT NOT NULL);
  ALTER TABLE integration_interest ADD COLUMN note TEXT;
  CREATE TABLE IF NOT EXISTS demo_payments (workspace_id TEXT NOT NULL, email TEXT NOT NULL, at TEXT NOT NULL, amount REAL NOT NULL, ref TEXT NOT NULL, PRIMARY KEY (workspace_id, ref));
  CREATE TABLE IF NOT EXISTS interest_digests (day TEXT PRIMARY KEY, requests INTEGER NOT NULL, sent_at TEXT NOT NULL);
`;

// ---------- Languages: migration 12 (workspace language) ----------
// Workspace language (with region, "fr-FR"): default language of its newsletters and of the data the code
// writes for it (graph). Separate from each user's language. Existing workspaces were in French.
MIGRATIONS[12] = `
  ALTER TABLE workspaces ADD COLUMN language TEXT;
  UPDATE workspaces SET language = 'fr-FR' WHERE language IS NULL;
`;

// ---------- Migration 13 (home arrival screen, shown once per workspace) ----------
MIGRATIONS[13] = `
  CREATE TABLE IF NOT EXISTS workspace_onboarding (workspace_id TEXT PRIMARY KEY, arrival_seen_at TEXT);
`;

// ---------- Categories: migration 14 (unsubscribe per category) ----------
// Existing unsubscribes stay full unsubscribes (exclusions table, unchanged).
MIGRATIONS[14] = `
  CREATE TABLE IF NOT EXISTS categories (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
    position INTEGER NOT NULL DEFAULT 0, archived_at TEXT, created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS categories_ws ON categories(workspace_id, position);
  CREATE TABLE IF NOT EXISTS category_unsubscribes (
    workspace_id TEXT NOT NULL, email TEXT NOT NULL, category_id TEXT NOT NULL, reason TEXT, created_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, email, category_id));
  CREATE INDEX IF NOT EXISTS category_unsubscribes_cat ON category_unsubscribes(workspace_id, category_id);
  CREATE TABLE IF NOT EXISTS category_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, email TEXT NOT NULL, category_id TEXT NOT NULL,
    action TEXT NOT NULL, reason TEXT, at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS category_events_cat ON category_events(workspace_id, category_id, at);
  ALTER TABLE newsletters ADD COLUMN category_id TEXT;
`;

// ---------- Legal pages: migration 15 (terms acceptance at signup) ----------
// One row per account and per terms version (LEGAL.termsVersion), with its date. New table only.
MIGRATIONS[15] = `
  CREATE TABLE IF NOT EXISTS terms_acceptances (
    user_id TEXT NOT NULL, version TEXT NOT NULL, accepted_at TEXT NOT NULL, PRIMARY KEY (user_id, version));
`;

// ---------- Product badge: migration 16 (workspace setting, shown by default) ----------
// New column only: each existing workspace keeps the badge (default value).
MIGRATIONS[16] = `
  ALTER TABLE workspaces ADD COLUMN show_badge INTEGER NOT NULL DEFAULT 1;
`;

// ---------- Send safety: migration 17 (who launched, confirmed recipient count) ----------
// New columns only. launched_by: the person who scheduled, launched or resumed the send (permissions re-checked at
// the scheduled time). confirmed_count: recipient count confirmed at scheduling.
MIGRATIONS[17] = `
  ALTER TABLE newsletters ADD COLUMN launched_by TEXT;
  ALTER TABLE newsletters ADD COLUMN confirmed_count INTEGER;
`;

// ---------- Demo client workspace: migration 18 (a simulated workspace in a real organization) ----------
// New table only.
MIGRATIONS[18] = `
  CREATE TABLE IF NOT EXISTS demo_workspaces (workspace_id TEXT PRIMARY KEY, reference_at TEXT NOT NULL, contacts INTEGER NOT NULL DEFAULT 3200, created_at TEXT NOT NULL);
`;

// ---------- Enrichment: migration 19 (company records per domain, jobs, counters) ----------
// company_cache: records per domain, SHARED by all clients (reference data, not personal), "not found"
// included (found = 0). enrich_jobs and enrich_job_domains: background jobs (one at a time for the whole
// platform, resumed after a restart). enrich_contacts: traits derived for each contact, specific to the
// workspace (a source like the others). enrich_usage: calls and rows used, per day and per month, per
// organization and in total (org_id = '*'). enrich_alerts: alerts already sent (one per threshold and per period).
// enrich_state: service state for the whole platform (blocked until a date announced by a refusal).
// enrich_settings: workspace setting (enrich after each import) and last check.
MIGRATIONS[19] = `
  CREATE TABLE IF NOT EXISTS company_cache (
    domain TEXT PRIMARY KEY, found INTEGER NOT NULL, data TEXT, fetched_at TEXT NOT NULL, expires_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS enrich_jobs (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, org_id TEXT NOT NULL, trigger TEXT NOT NULL, status TEXT NOT NULL,
    total_domains INTEGER NOT NULL DEFAULT 0, done_domains INTEGER NOT NULL DEFAULT 0, found_domains INTEGER NOT NULL DEFAULT 0,
    contacts INTEGER NOT NULL DEFAULT 0, wait_reason TEXT, wait_until TEXT, errors INTEGER NOT NULL DEFAULT 0, result TEXT,
    created_by TEXT, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT);
  CREATE INDEX IF NOT EXISTS enrich_jobs_ws ON enrich_jobs(workspace_id, created_at);
  CREATE INDEX IF NOT EXISTS enrich_jobs_status ON enrich_jobs(status, created_at);
  CREATE TABLE IF NOT EXISTS enrich_job_domains (
    workspace_id TEXT NOT NULL, job_id TEXT NOT NULL, domain TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (job_id, domain));
  CREATE INDEX IF NOT EXISTS enrich_job_domains_todo ON enrich_job_domains(job_id, done);
  CREATE TABLE IF NOT EXISTS enrich_contacts (
    workspace_id TEXT NOT NULL, email TEXT NOT NULL, attrs TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, email));
  CREATE TABLE IF NOT EXISTS enrich_usage (
    org_id TEXT NOT NULL, period TEXT NOT NULL, requests INTEGER NOT NULL DEFAULT 0, rows_used INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (org_id, period));
  CREATE TABLE IF NOT EXISTS enrich_alerts (
    kind TEXT NOT NULL, period TEXT NOT NULL, threshold TEXT NOT NULL, sent_at TEXT NOT NULL, PRIMARY KEY (kind, period, threshold));
  CREATE TABLE IF NOT EXISTS enrich_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS enrich_settings (
    workspace_id TEXT PRIMARY KEY, auto INTEGER NOT NULL DEFAULT 0, checked_at TEXT);
`;

// ---------- Versions written by the client's AI: migration 20 (who wrote the current content) ----------
// New column only. author: "mailfit" (our AI, or a version from before this migration) or "client"
// (the client's AI, through MCP or the API). A version written by the client's AI does not use the quota.
MIGRATIONS[20] = `
  ALTER TABLE versions ADD COLUMN author TEXT NOT NULL DEFAULT 'mailfit';
`;

// ---------- Workflows and transactional emails: migration 21 (templates, API send safety) ----------
// New columns and tables only. api_models: kind (transactional or marketing), declared variables, allowed link
// domains, own category, revision. api_model_revisions: each state of a template (the history stays).
// api_model_sends: origin (api, mcp, workflow, test), key and IP address, revision, choice reason, anti-duplicate
// fingerprint, internal idempotency key (unique), journey and step of a workflow. api_keys: allowed templates and
// allowed IP addresses (optional). automation_state: circuit breaker for the workspace's automated sends.
MIGRATIONS[21] = `
  ALTER TABLE api_models ADD COLUMN kind TEXT NOT NULL DEFAULT 'marketing';
  ALTER TABLE api_models ADD COLUMN variables TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE api_models ADD COLUMN allowed_domains TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE api_models ADD COLUMN category_id TEXT;
  ALTER TABLE api_models ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE api_models ADD COLUMN updated_at TEXT;
  CREATE TABLE IF NOT EXISTS api_model_revisions (
    workspace_id TEXT NOT NULL, model_id TEXT NOT NULL, revision INTEGER NOT NULL, snapshot TEXT NOT NULL, note TEXT,
    created_by TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (workspace_id, model_id, revision));
  ALTER TABLE api_model_sends ADD COLUMN source TEXT NOT NULL DEFAULT 'api';
  ALTER TABLE api_model_sends ADD COLUMN key_id TEXT;
  ALTER TABLE api_model_sends ADD COLUMN ip TEXT;
  ALTER TABLE api_model_sends ADD COLUMN revision INTEGER;
  ALTER TABLE api_model_sends ADD COLUMN reason TEXT;
  ALTER TABLE api_model_sends ADD COLUMN dedup_hash TEXT;
  ALTER TABLE api_model_sends ADD COLUMN idem_key TEXT;
  ALTER TABLE api_model_sends ADD COLUMN run_id TEXT;
  ALTER TABLE api_model_sends ADD COLUMN step_key TEXT;
  ALTER TABLE api_model_sends ADD COLUMN kind TEXT;
  CREATE UNIQUE INDEX IF NOT EXISTS api_model_sends_idem ON api_model_sends(workspace_id, idem_key) WHERE idem_key IS NOT NULL;
  CREATE INDEX IF NOT EXISTS api_model_sends_email ON api_model_sends(workspace_id, email, created_at);
  CREATE INDEX IF NOT EXISTS api_model_sends_day ON api_model_sends(workspace_id, created_at);
  ALTER TABLE api_keys ADD COLUMN template_ids TEXT;
  ALTER TABLE api_keys ADD COLUMN allowed_ips TEXT;
  CREATE TABLE IF NOT EXISTS automation_state (
    workspace_id TEXT PRIMARY KEY, paused_at TEXT, reason TEXT, detail TEXT, resumed_at TEXT, resumed_by TEXT, updated_at TEXT NOT NULL);
`;

// Workflows, batch 2: events (what triggers), event sources (Stripe, PostHog, internal) with their
// cursor (set at activation: the past is never replayed), fast lane for enriching a contact.
MIGRATIONS[22] = `
  CREATE TABLE automation_events (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    name TEXT NOT NULL,
    email TEXT,
    properties TEXT NOT NULL DEFAULT '{}',
    source TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    received_at TEXT NOT NULL,
    dedup_key TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'new',
    outcome TEXT NOT NULL DEFAULT '[]',
    processed_at TEXT
  );
  CREATE UNIQUE INDEX automation_events_dedup ON automation_events (workspace_id, dedup_key);
  CREATE INDEX automation_events_recent ON automation_events (workspace_id, received_at);
  CREATE INDEX automation_events_name ON automation_events (workspace_id, name, received_at);
  CREATE INDEX automation_events_person ON automation_events (workspace_id, email, occurred_at);
  CREATE INDEX automation_events_todo ON automation_events (status, received_at);
  CREATE TABLE automation_sources (
    workspace_id TEXT NOT NULL,
    source TEXT NOT NULL,
    connection_id TEXT,
    enabled INTEGER NOT NULL DEFAULT 0,
    events TEXT NOT NULL DEFAULT '[]',
    cursor TEXT,
    activated_at TEXT,
    last_poll_at TEXT,
    last_count INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, source)
  );
  CREATE TABLE enrich_quick (
    workspace_id TEXT NOT NULL,
    org_id TEXT NOT NULL,
    email TEXT NOT NULL,
    domain TEXT NOT NULL,
    status TEXT NOT NULL,
    reason TEXT,
    wait_until TEXT,
    created_at TEXT NOT NULL,
    done_at TEXT,
    PRIMARY KEY (workspace_id, email)
  );
  CREATE INDEX enrich_quick_todo ON enrich_quick (status, created_at);
`;

// Workflows, batch 3: workflows and their revisions (a journey finishes on the revision it entered with), journeys
// (only one in progress per person and per workflow, lease against two overlapping passes) and step log.
MIGRATIONS[23] = `
  CREATE TABLE workflows (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft',
    revision INTEGER NOT NULL DEFAULT 1, active_revision INTEGER, tested_revision INTEGER,
    settings TEXT NOT NULL, graph TEXT NOT NULL, paused_reason TEXT, description TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, activated_at TEXT, archived_at TEXT);
  CREATE INDEX workflows_ws ON workflows(workspace_id, status);
  CREATE TABLE workflow_revisions (
    workspace_id TEXT NOT NULL, workflow_id TEXT NOT NULL, revision INTEGER NOT NULL, settings TEXT NOT NULL, graph TEXT NOT NULL,
    note TEXT, created_by TEXT, created_at TEXT NOT NULL, PRIMARY KEY (workspace_id, workflow_id, revision));
  CREATE TABLE workflow_runs (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, workflow_id TEXT NOT NULL, revision INTEGER NOT NULL, email TEXT NOT NULL,
    status TEXT NOT NULL, step_id TEXT, visits TEXT NOT NULL DEFAULT '{}', wake_at TEXT, waiting TEXT,
    lease_until TEXT, lease_owner TEXT, event_id TEXT, traits TEXT NOT NULL DEFAULT '{}', attempts INTEGER NOT NULL DEFAULT 0,
    sends INTEGER NOT NULL DEFAULT 0, entered_at TEXT NOT NULL, finished_at TEXT, exit_reason TEXT);
  CREATE UNIQUE INDEX workflow_runs_one ON workflow_runs(workspace_id, workflow_id, email) WHERE status = 'running';
  CREATE INDEX workflow_runs_due ON workflow_runs(status, wake_at);
  CREATE INDEX workflow_runs_wf ON workflow_runs(workspace_id, workflow_id, entered_at);
  CREATE INDEX workflow_runs_person ON workflow_runs(workspace_id, email, entered_at);
  CREATE TABLE workflow_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, workflow_id TEXT NOT NULL, run_id TEXT NOT NULL,
    step_id TEXT, kind TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '{}', at TEXT NOT NULL);
  CREATE INDEX workflow_log_run ON workflow_log(workspace_id, run_id, id);
  CREATE INDEX workflow_log_step ON workflow_log(workspace_id, workflow_id, step_id, kind);
`;

// Workflows: depth of a workflow chain (an internal event produced by a journey carries that journey's
// depth plus one). The "evenements" (events) scope is split from "modeles" (templates): a "modeles" key
// without a template restriction keeps it (it already emitted events), a restricted key does not.
MIGRATIONS[24] = `
  ALTER TABLE automation_events ADD COLUMN depth INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE workflow_runs ADD COLUMN depth INTEGER NOT NULL DEFAULT 0;
  UPDATE api_keys SET scopes = json_insert(scopes, '$[#]', 'evenements')
    WHERE template_ids IS NULL AND json_valid(scopes)
      AND EXISTS (SELECT 1 FROM json_each(api_keys.scopes) WHERE value = 'modeles')
      AND NOT EXISTS (SELECT 1 FROM json_each(api_keys.scopes) WHERE value = 'evenements');
`;

// Personalization per person at send time (docs/personalization.md): the zones a template opens to the AI (off for
// every existing template), and the journal of each send (personalized or the group's version with its reason, credits,
// text of the adapted zones). One row per key: a replayed send or journey step never calls the AI twice.
MIGRATIONS[25] = `
  ALTER TABLE api_models ADD COLUMN personalization TEXT NOT NULL DEFAULT '{}';
  CREATE TABLE personalization_log (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, org_id TEXT NOT NULL, idem_key TEXT NOT NULL, send_id TEXT,
    model_id TEXT NOT NULL, cohort_id TEXT NOT NULL, email TEXT NOT NULL, source TEXT NOT NULL, run_id TEXT, step_key TEXT,
    status TEXT NOT NULL, reason TEXT, credits INTEGER NOT NULL DEFAULT 0, ai_called INTEGER NOT NULL DEFAULT 0,
    adapted TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE UNIQUE INDEX personalization_log_key ON personalization_log(workspace_id, idem_key);
  CREATE INDEX personalization_log_org ON personalization_log(org_id, created_at);
  CREATE INDEX personalization_log_model ON personalization_log(workspace_id, model_id, created_at);
  CREATE INDEX personalization_log_send ON personalization_log(workspace_id, send_id);
`;

// Workflow trigger by webhook: one incoming address per workflow (hook id and secret in the address; the secret kept
// hashed to check it, encrypted to show it again; optional signing secret, encrypted), and the latest calls received.
// New tables only: existing workflows are untouched.
MIGRATIONS[26] = `
  CREATE TABLE IF NOT EXISTS workflow_hooks (
    workflow_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, hook_id TEXT NOT NULL UNIQUE,
    secret_hash TEXT, secret_enc TEXT, signing_enc TEXT, signing_required INTEGER NOT NULL DEFAULT 0,
    email_path TEXT NOT NULL DEFAULT 'email', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS workflow_hooks_ws ON workflow_hooks (workspace_id);
  CREATE TABLE IF NOT EXISTS workflow_hook_calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, workflow_id TEXT NOT NULL, received_at TEXT NOT NULL,
    status INTEGER NOT NULL, outcome TEXT NOT NULL, email TEXT, event_id TEXT);
  CREATE INDEX IF NOT EXISTS workflow_hook_calls_wf ON workflow_hook_calls (workspace_id, workflow_id, id);
`;

// The shared showcase (server/demo/showcase.ts): its data set and content hash on demo_orgs, and the sessions that opened it.
MIGRATIONS[27] = `
  ALTER TABLE demo_orgs ADD COLUMN dataset TEXT;
  ALTER TABLE demo_orgs ADD COLUMN content_hash TEXT;
  CREATE TABLE IF NOT EXISTS showcase_sessions (session_id TEXT PRIMARY KEY, created_at TEXT NOT NULL);
`;

// Provider feedback found by its message (every webhook, every replay); the circuit breaker's bounces and complaints;
// the showcase build lock, held by one process at a time, kept alive by its heartbeat.
MIGRATIONS[28] = `
  CREATE INDEX IF NOT EXISTS sends_provider_message ON sends (workspace_id, provider_message_id);
  CREATE INDEX IF NOT EXISTS api_model_sends_provider_message ON api_model_sends (workspace_id, provider_message_id);
  CREATE INDEX IF NOT EXISTS send_events_type_at ON send_events (workspace_id, type, at);
  CREATE TABLE IF NOT EXISTS showcase_build_lock (id INTEGER PRIMARY KEY CHECK (id = 1), holder TEXT NOT NULL, heartbeat_at TEXT NOT NULL);
`;

// Names shown instead of the technical names of the events received through the API or a webhook.
MIGRATIONS[29] = `
  CREATE TABLE IF NOT EXISTS automation_event_labels (
    workspace_id TEXT NOT NULL,
    name TEXT NOT NULL,
    label TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, name)
  );
`;

// Names a workspace gives its own fields (Contacts tab), shown everywhere instead of the technical names.
MIGRATIONS[30] = `
  CREATE TABLE IF NOT EXISTS attribute_labels (
    workspace_id TEXT NOT NULL,
    name TEXT NOT NULL,
    label TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, name)
  );
`;

export function openDb(file: string): Db {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const sqlite = new Database(file);
  sqlite.pragma("journal_mode = WAL");
  // Two processes on the same file (the server and the showcase builder): a write waits for the other's instead of failing.
  sqlite.pragma(`busy_timeout = ${LIMITS.dbBusyTimeoutMs}`);
  sqlite.pragma("foreign_keys = ON");
  // Shared demo on or off (MAILFIT_DEMO), read by the background loops' queries (server/db/scope.ts, BUILDING_SHOWCASES).
  sqlite.function("showcase_on", { deterministic: false }, () => (showcaseOn() ? 1 : 0));
  writeLockFirst(sqlite);
  migrate(sqlite);
  return drizzle(sqlite, { schema }) as Db;
}

// A transaction that reads, then writes, while another process has written in between, fails at once in WAL mode
// (its snapshot is stale: waiting would not help). Every transaction therefore takes the write lock when it begins,
// and waits for its turn: ours (better-sqlite3, Drizzle's included, which asks for "deferred") and Better Auth's
// (Kysely sends a plain "begin"). Nested ones stay savepoints.
function writeLockFirst(sqlite: Database.Database) {
  const transaction = sqlite.transaction.bind(sqlite);
  sqlite.transaction = ((fn: (...args: unknown[]) => unknown) => {
    const t = transaction(fn);
    const variants = { default: t.immediate, deferred: t.immediate, immediate: t.immediate, exclusive: t.exclusive, database: sqlite };
    return Object.assign((...args: unknown[]) => t.immediate(...args), variants);
  }) as unknown as typeof sqlite.transaction;
  const prepare = sqlite.prepare.bind(sqlite) as (source: string, ...rest: unknown[]) => Database.Statement;
  sqlite.prepare = ((source: string, ...rest: unknown[]) =>
    prepare(/^\s*begin(\s+transaction)?\s*;?\s*$/i.test(source) ? "BEGIN IMMEDIATE" : source, ...rest)) as typeof sqlite.prepare;
}

function migrate(sqlite: Database.Database) {
  sqlite.exec("CREATE TABLE IF NOT EXISTS _app_migrations (n INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  const done = new Set((sqlite.prepare("SELECT n FROM _app_migrations").all() as { n: number }[]).map((r) => r.n));
  MIGRATIONS.forEach((sql, i) => {
    if (done.has(i)) return;
    sqlite.transaction(() => {
      sqlite.exec(sql);
      sqlite.prepare("INSERT INTO _app_migrations (n, applied_at) VALUES (?, ?)").run(i, new Date().toISOString());
    })();
  });
}

export { schema };
