import { OUR_UNSUBSCRIBE_TAG, SEND, TRUNCATE } from "../../shared/config.js";
import { trackNewsletterStatus, trackSendWave, type WaveTally } from "../analytics/events.js";
import { newsletterStatusChanged } from "../mail/send-alerts.js";
import { T, type Scope } from "../db/scope.js";
import type { Config, ConnectorDeps, DirectOps, InlineImage } from "../connectors/types.js";
import { backoffMs, ConnectorError } from "../connectors/types.js";
import { errorClassOf } from "../../shared/analytics.js";
import { personalize } from "../render/merge.js";
import { ExclusionSet, type ExclusionRule } from "../exclusions/filter.js";
import { categoryUnsubscribedEmails } from "../categories/service.js";
import { nowIso, sleep as realSleep } from "../lib/time.js";

// Direct sending (SES, Resend): one row per recipient, frozen at launch, unique index (newsletter, email).
// The resume only processes "pending" rows. A "sending" row found on resume becomes
// "uncertain" and is never sent again: better a missing email than a duplicate.

export interface FrozenRecipient {
  email: string;
  cohortId: string;
  versionId: string;
  // Values of the personal fields used by the version (direct sending).
  vars?: Record<string, string>;
}

// categoryId: category of the newsletter; its unsubscribers are excluded too (without a category: only the exclusions).
export function loadExclusions(scope: Scope, categoryId?: string | null): ExclusionSet {
  const rows = scope.all(T.exclusions);
  return new ExclusionSet(
    rows.map((r) => ({ kind: r.kind as ExclusionRule["kind"], value: r.value })),
    [],
    categoryUnsubscribedEmails(scope, categoryId),
  );
}

function newsletterCategoryId(scope: Scope, newsletterId: string): string | null {
  return (
    scope.prepare("SELECT category_id FROM newsletters WHERE workspace_id = @ws AND id = @nl").get<{ category_id: string | null }>({ nl: newsletterId })
      ?.category_id ?? null
  );
}

export function freezeRecipients(
  scope: Scope,
  newsletterId: string,
  recipients: FrozenRecipient[],
  exclusions: ExclusionSet,
  suppressed: Set<string>,
  status: "pending" | "delegated" = "pending",
): { pending: number; skipped: number } {
  const now = new Date().toISOString();
  let pending = 0;
  let skipped = 0;
  scope.transaction(() => {
    const existing = scope.prepare("SELECT COUNT(*) AS n FROM sends WHERE workspace_id = @ws AND newsletter_id = @nl").get<{ n: number }>({ nl: newsletterId });
    if ((existing?.n ?? 0) > 0) throw new Error("Cette newsletter a déjà été lancée");
    const insert = scope.prepare(
      "INSERT OR IGNORE INTO sends (workspace_id, newsletter_id, email, cohort_id, version_id, status, error, attempts, vars, updated_at) VALUES (@ws, @nl, @email, @cohort, @version, @status, @error, 0, @vars, @now)",
    );
    for (const r of recipients) {
      const email = r.email.trim().toLowerCase();
      const reason = exclusions.reason(email) ?? (suppressed.has(email) ? "liste de suppression du fournisseur" : null);
      const res = insert.run({
        nl: newsletterId,
        email,
        cohort: r.cohortId,
        version: r.versionId,
        status: reason ? "skipped" : status,
        error: reason,
        vars: r.vars && Object.keys(r.vars).length ? JSON.stringify(r.vars) : null,
        now,
      });
      if (res.changes === 0) continue;
      if (reason) skipped++;
      else pending++;
    }
  });
  return { pending, skipped };
}

export interface Progress {
  total: number;
  pending: number;
  sending: number;
  sent: number;
  failed: number;
  skipped: number;
  uncertain: number;
  delegated: number;
}

export function progressOf(scope: Scope, newsletterId: string): Progress {
  const rows = scope
    .prepare("SELECT status, COUNT(*) AS n FROM sends WHERE workspace_id = @ws AND newsletter_id = @nl GROUP BY status")
    .all<{ status: string; n: number }>({ nl: newsletterId });
  const p: Progress = { total: 0, pending: 0, sending: 0, sent: 0, failed: 0, skipped: 0, uncertain: 0, delegated: 0 };
  for (const r of rows) {
    (p as any)[r.status] = r.n;
    p.total += r.n;
  }
  return p;
}

interface EmailParts {
  subject: string;
  html: string;
  text: string;
  // "Reply to" specific to this version (otherwise the newsletter's).
  replyTo?: string;
  // Language of the version (unsubscribe page) and texts that must appear in its HTML (the free plan notice
  // in this language). Without a value: those of the send.
  lang?: string;
  mustContain?: string[];
}

export interface RunOptions {
  scope: Scope;
  newsletterId: string;
  direct: DirectOps;
  config: Config;
  deps: ConnectorDeps;
  from: string;
  replyTo?: string;
  // Unsubscribe link of this recipient (our hosted page, the newsletter's category included).
  // Replaces OUR_UNSUBSCRIBE_TAG.
  unsubscribeUrl?: (email: string, lang?: string) => string;
  // SES: contact list (native unsubscribe handling).
  contactListName?: string;
  // Local edition without a public address: the provider's unsubscribe tag replaces OUR_UNSUBSCRIBE_TAG (the
  // provider writes the link and the headers), and uploaded images are embedded (once per version).
  hostedUnsubscribe?: string;
  inline?: (html: string) => Promise<{ html: string; attachments: InlineImage[] }>;
  versionsById: Map<string, EmailParts>;
  // Texts that must appear in each outgoing HTML (product notice): otherwise, pause.
  mustContain?: string[];
  sleep?: (ms: number) => Promise<void>;
  // For tests: interrupts after N sends (simulates a hard stop).
  crashAfter?: number;
  // Measurement (PostHog): sending tool and workspace, for the aggregated send_wave event of this pass.
  telemetry?: { provider: string; userId?: string | null; orgId?: string | null; workspaceId: string };
}

export function newsletterStatus(scope: Scope, newsletterId: string): string | undefined {
  return scope.prepare("SELECT status FROM newsletters WHERE workspace_id = @ws AND id = @nl").get<{ status: string }>({ nl: newsletterId })?.status;
}

// pauseReason: code of the reason (PAUSE_REASONS), possibly followed by "|" and a short message.
export function setNewsletterStatus(scope: Scope, newsletterId: string, status: string, onlyIf?: string, pauseReason?: string | null) {
  const before = newsletterStatus(scope, newsletterId);
  const res = scope
    .prepare(
      `UPDATE newsletters SET status = @status, pause_reason = @reason, updated_at = @now WHERE workspace_id = @ws AND id = @nl${onlyIf ? " AND status = @onlyIf" : ""}`,
    )
    .run({ status, reason: pauseReason ?? null, now: new Date().toISOString(), nl: newsletterId, ...(onlyIf ? { onlyIf } : {}) });
  // Email alert (pause, send finished, to check).
  if (res.changes && before !== status) newsletterStatusChanged(scope.db, scope.workspaceId, newsletterId, status, pauseReason);
  // Audience measurement: pause (reason), end, to check.
  if (res.changes && before !== status) trackNewsletterStatus(scope.db, scope.workspaceId, newsletterId, status, pauseReason);
}

// Pauses the send for a reason that affects the whole account (quota, sender, rate limit): the remaining
// recipients keep their place and will go out on resume.
function pauseFor(scope: Scope, newsletterId: string, reason: string) {
  setNewsletterStatus(scope, newsletterId, "paused", "sending", reason.slice(0, 300));
}

export async function runSend(o: RunOptions): Promise<Progress> {
  // One pass of the engine = one wave: aggregated counters, a single event at the end (never one per email).
  const tally: WaveTally = {
    started: Date.now(),
    sent: 0,
    failed: 0,
    uncertain: 0,
    skipped: 0,
    retried: 0,
    classes: new Set(),
    paused: null,
    http: null,
    lastError: null,
    unexpected: null,
  };
  try {
    return await runSendInner(o, tally);
  } finally {
    if (o.telemetry) trackSendWave(o.telemetry, tally);
  }
}

async function runSendInner(o: RunOptions, tally: WaveTally): Promise<Progress> {
  const sleep = o.sleep ?? o.deps.sleep ?? realSleep;
  const q = (sql: string) => o.scope.prepare(sql);
  // Resume: what was being sent at the time of the interruption is never sent again.
  q(
    "UPDATE sends SET status = 'uncertain', error = 'interrompu pendant l''envoi', updated_at = @now WHERE workspace_id = @ws AND newsletter_id = @nl AND status = 'sending'",
  ).run({
    now: nowIso(),
    nl: o.newsletterId,
  });
  const rate = Math.max(0.1, await o.direct.ratePerSecond(o.config, o.deps));
  const interval = 1000 / rate;
  let sentThisRun = 0;
  const inlined = new Map<string, Promise<{ html: string; attachments: InlineImage[] }>>();
  const running = () => newsletterStatus(o.scope, o.newsletterId) === "sending";
  outer: for (;;) {
    if (!running()) break;
    // Only the recipients whose time has come (each recipient's own send time); without a plan, right away.
    const batch = q(
      `SELECT s.id, s.email, s.version_id, s.vars FROM sends s LEFT JOIN send_plan p ON p.newsletter_id = s.newsletter_id AND p.email = s.email WHERE s.workspace_id = @ws AND s.newsletter_id = @nl AND s.status = 'pending' AND (p.due_at IS NULL OR p.due_at <= @at) ORDER BY s.id LIMIT ${SEND.batchSize}`,
    ).all<{
      id: number;
      email: string;
      version_id: string;
      vars: string | null;
    }>({ nl: o.newsletterId, at: (o.deps.now?.() ?? new Date()).toISOString() });
    if (batch.length === 0) {
      // Waves remain to come: the send stays "in progress"; the server restarts it at the time of the next one.
      const left =
        q("SELECT COUNT(*) AS n FROM sends WHERE workspace_id = @ws AND newsletter_id = @nl AND status = 'pending'").get<{ n: number }>({ nl: o.newsletterId })
          ?.n ?? 0;
      if (left === 0) setNewsletterStatus(o.scope, o.newsletterId, "done", "sending");
      break;
    }
    // Exclusions read again for each batch: someone who unsubscribes during the send (from everything, or from this
    // newsletter's category) receives nothing.
    const exclusions = loadExclusions(o.scope, newsletterCategoryId(o.scope, o.newsletterId));
    for (const row of batch) {
      // The pause takes effect at the next recipient.
      if (!running()) break outer;
      const reason = exclusions.reason(row.email);
      if (reason) {
        q("UPDATE sends SET status = 'skipped', error = @reason, updated_at = @now WHERE workspace_id = @ws AND id = @id AND status = 'pending'").run({
          reason,
          now: nowIso(),
          id: row.id,
        });
        tally.skipped++;
        continue;
      }
      const parts = o.versionsById.get(row.version_id);
      if (!parts) {
        q("UPDATE sends SET status = 'failed', error = 'version introuvable', updated_at = @now WHERE workspace_id = @ws AND id = @id").run({
          now: nowIso(),
          id: row.id,
        });
        continue;
      }
      const vars = row.vars ? (JSON.parse(row.vars) as Record<string, string>) : {};
      const unsub = o.hostedUnsubscribe ?? o.unsubscribeUrl?.(row.email, parts.lang);
      const link = (t: string) => (unsub ? t.split(OUR_UNSUBSCRIBE_TAG).join(unsub) : t);
      let source = parts.html;
      let attachments: InlineImage[] | undefined;
      if (o.inline) {
        if (!inlined.has(row.version_id)) inlined.set(row.version_id, o.inline(parts.html));
        try {
          ({ html: source, attachments } = await inlined.get(row.version_id)!);
        } catch {
          // An embedded image that cannot be read: nothing goes out with a broken image.
          pauseFor(o.scope, o.newsletterId, "images");
          tally.paused = "images";
          break outer;
        }
      }
      const html = link(personalize(source, vars, true));
      const text = link(personalize(parts.text, vars, false));
      const subject = personalize(parts.subject, vars, false);
      // Check just before the send: the imposed notice and the unsubscribe link are in what goes out.
      if ((parts.mustContain ?? o.mustContain ?? []).some((m) => !html.includes(m))) {
        pauseFor(o.scope, o.newsletterId, "badge");
        tally.paused = "badge";
        break outer;
      }
      if (unsub && !html.includes(unsub)) {
        pauseFor(o.scope, o.newsletterId, "unsubscribe");
        tally.paused = "unsubscribe";
        break outer;
      }
      const claimed = q("UPDATE sends SET status = 'sending', updated_at = @now WHERE workspace_id = @ws AND id = @id AND status = 'pending'").run({
        now: nowIso(),
        id: row.id,
      });
      if (claimed.changes !== 1) continue;
      if (o.crashAfter !== undefined && sentThisRun >= o.crashAfter) throw new Error("arrêt simulé");
      let attempt = 0;
      for (;;) {
        attempt++;
        const started = Date.now();
        try {
          const res = await o.direct.send(
            o.config,
            {
              to: row.email,
              from: o.from,
              replyTo: parts.replyTo || o.replyTo,
              subject,
              html,
              text,
              idempotencyKey: `${o.newsletterId}:${row.email}`,
              listUnsubscribe: o.hostedUnsubscribe ? undefined : unsub,
              contactListName: o.contactListName,
              ...(o.hostedUnsubscribe ? { hostedUnsubscribe: true } : {}),
              ...(attachments?.length ? { attachments } : {}),
            },
            o.deps,
          );
          q(
            "UPDATE sends SET status = 'sent', provider_message_id = @mid, attempts = @attempt, error = NULL, updated_at = @now WHERE workspace_id = @ws AND id = @id",
          ).run({
            mid: res.messageId,
            attempt,
            now: nowIso(),
            id: row.id,
          });
          sentThisRun++;
          tally.sent++;
          const wait = interval - (Date.now() - started);
          if (wait > 0) await sleep(wait);
          break;
        } catch (e) {
          // Unexpected exception (not a classified connector error: a bug reading a response, for example):
          // the request may have gone out. Never "failed" (replayable): uncertain, never sent again.
          if (!(e instanceof ConnectorError)) tally.unexpected ??= e;
          const ce =
            e instanceof ConnectorError ? e : new ConnectorError(String((e as Error)?.message ?? e), "timeout", undefined, undefined, undefined, "unavailable");
          const message = String(ce.message).slice(0, TRUNCATE.errorChars);
          tally.http = ce.status ?? tally.http;
          tally.lastError = ce;
          // Provider outage (5xx) without an idempotency key: the request may have succeeded, treated as a timeout.
          if (!o.direct.idempotent && ce.kind === "transient" && ((ce.status ?? 0) >= 500 || ce.reason === "unavailable")) ce.kind = "timeout";
          // Timeout: retried only if the provider protects against duplicates (idempotency key).
          const retryable = ce.kind === "transient" || (ce.kind === "timeout" && o.direct.idempotent);
          if (retryable && attempt < SEND.maxRetries) {
            tally.retried++;
            await sleep(backoffMs(attempt, ce));
            continue;
          }
          if (retryable || ce.kind === "account") {
            // Account error, or a rate limit that persists: nothing is lost, the row gets its place back.
            q("UPDATE sends SET status = 'pending', attempts = @attempt, error = @error, updated_at = @now WHERE workspace_id = @ws AND id = @id").run({
              attempt,
              error: message,
              now: nowIso(),
              id: row.id,
            });
            pauseFor(o.scope, o.newsletterId, `${ce.kind === "account" ? "account" : "rate"}|${message}`);
            tally.paused = ce.kind === "account" ? "account" : "rate";
            tally.classes.add(errorClassOf(ce));
            break outer;
          }
          if (ce.kind === "timeout") {
            // SES: maybe sent. Never sent again automatically.
            q("UPDATE sends SET status = 'uncertain', attempts = @attempt, error = @error, updated_at = @now WHERE workspace_id = @ws AND id = @id").run({
              attempt,
              error: message,
              now: nowIso(),
              id: row.id,
            });
            tally.uncertain++;
            tally.classes.add(errorClassOf(ce));
            break;
          }
          q("UPDATE sends SET status = 'failed', attempts = @attempt, error = @error, updated_at = @now WHERE workspace_id = @ws AND id = @id").run({
            attempt,
            error: message,
            now: nowIso(),
            id: row.id,
          });
          tally.failed++;
          tally.classes.add(errorClassOf(ce));
          break;
        }
      }
    }
  }
  const p = progressOf(o.scope, o.newsletterId);
  // End: uncertain rows remain to check, never a silent "finished".
  if (newsletterStatus(o.scope, o.newsletterId) === "done" && p.uncertain > 0)
    setNewsletterStatus(o.scope, o.newsletterId, "attention", undefined, "uncertain");
  return p;
}

// Makes the failures replayable: the "failed" rows go back to "pending".
export function requeueFailed(scope: Scope, newsletterId: string): number {
  return scope
    .prepare("UPDATE sends SET status = 'pending', error = NULL, updated_at = @now WHERE workspace_id = @ws AND newsletter_id = @nl AND status = 'failed'")
    .run({ now: new Date().toISOString(), nl: newsletterId }).changes;
}
