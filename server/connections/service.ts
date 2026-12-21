import { trackSync } from "../analytics/events.js";
import { and, asc, desc, eq, inArray, ne } from "drizzle-orm";
import { integrationSpec, isConnectable, isExampleProvider, platformSpec, type FieldSpec } from "../../shared/integrations.js";
import { syncAddressBookInSteps } from "../subscribers/service.js";
import { refreshTimingInSteps } from "../timing/contacts.js";
import { inSyncQueue, syncStateOf, yieldToLoop } from "./sync-queue.js";
import { betaOpenFor } from "./closed-beta.js";
import { setNewsletterStatus } from "../sending/engine.js";
import { CONNECTION_ERRORS, CONNECTION_REASONS, ERR } from "../../shared/messages.js";
import { schema } from "../db/index.js";
import { BUILDING_SHOWCASES, T } from "../db/scope.js";
import { decryptJson, encryptJson } from "../security/crypto.js";
import { getPlatform, getSource } from "../connectors/registry.js";
import { ConnectorError, pullResult, type Config, type ErrorReason, type SourceEvent, type TestFacts } from "../connectors/types.js";
import { UserError, type Ctx } from "../context.js";
import { cleanName, requirePermission } from "../accounts/service.js";
import { INTEGRATIONS, LIMITS, TRUNCATE } from "../../shared/config.js";
import { recordAudit } from "../accounts/audit.js";
import { invalidateAudience } from "../audience/service.js";
import { addExclusionRows } from "../exclusions/service.js";
import { removeExampleBeforeRealTool } from "../data/example-reset.js";
import { uuidId } from "../lib/ids.js";
import { nowIso } from "../lib/time.js";

// Integrations of a workspace: a newsletter software (phase 1) and data sources (phase 2).
// The configuration is encrypted at rest; secrets never go out to the browser or to the logs.

const newId = () => uuidId("cn");

type Row = typeof schema.connections.$inferSelect;

interface ConnectionSummary extends TestFacts {
  unsubscribed?: number;
  // Audience contacts enriched by this source.
  enriched?: number;
  pastCampaigns?: number;
  // Dated events read (payments).
  events?: number;
}

// States of an integration. disconnected = key deleted, settings and history kept.
type ConnectionStatus = "new" | "ok" | "error" | "disconnected";

function stateOf(ctx: Ctx, id: string) {
  return ctx.scope.one(T.connectionState, eq(T.connectionState.connectionId, id));
}

function setState(ctx: Ctx, id: string, set: Partial<Omit<typeof schema.connectionState.$inferInsert, "workspaceId">>) {
  if (stateOf(ctx, id)) ctx.scope.update(T.connectionState, set, eq(T.connectionState.connectionId, id));
  else
    ctx.scope.insert(T.connectionState, {
      connectionId: id,
      errorSince: null,
      errorReason: null,
      lastSuccessAt: null,
      disconnectedAt: null,
      truncated: 0,
      ...set,
    });
}

function fieldsOf(provider: string): FieldSpec[] {
  const spec = integrationSpec(provider);
  if (!spec) throw new UserError(ERR.unknownIntegration);
  return spec.fields;
}

// Imported file: never decrypted for display (a CSV of 200,000 rows weighs about twenty MB, read on
// every opening of the screen); we show the number of contacts read.
function connectionView(ctx: Ctx, row: Row) {
  const specFields = fieldsOf(row.provider);
  const fileOnly = specFields.every((f) => f.type === "file");
  const config = fileOnly ? {} : decryptJson<Config>(row.configEnc, ctx.masterKey);
  const fields: Record<string, string | boolean> = {};
  for (const f of specFields) {
    if (f.type === "secret") fields[f.key] = Boolean(config[f.key]);
    else if (f.type === "file") fields[f.key] = row.recordCount ? String(row.recordCount) : "";
    else fields[f.key] = config[f.key] ?? "";
  }
  const state = stateOf(ctx, row.id);
  return {
    id: row.id,
    kind: row.kind as "platform" | "source",
    provider: row.provider,
    label: row.label,
    status: row.status as ConnectionStatus,
    lastError: row.lastError,
    lastSyncAt: row.lastSyncAt,
    recordCount: row.recordCount,
    summary: JSON.parse(row.summary) as ConnectionSummary,
    fields,
    // Since when in error, last success, disconnection, capped read.
    errorSince: state?.errorSince ?? null,
    errorReason: (state?.errorReason ?? null) as ErrorReason | null,
    lastSuccessAt: state?.lastSuccessAt ?? null,
    disconnectedAt: state?.disconnectedAt ?? null,
    truncated: !!state?.truncated,
    // Load handling: sync waiting for its turn, or in progress (null: nothing in progress).
    syncState: syncStateOf(row.id),
  };
}
export function listConnections(ctx: Ctx, kind?: "platform" | "source") {
  const rows = ctx.scope.all(T.connections, kind ? eq(T.connections.kind, kind) : undefined, [asc(T.connections.position), asc(T.connections.createdAt)]);
  return rows.map((r) => connectionView(ctx, r));
}

function getConnectionRow(ctx: Ctx, id: string): Row {
  const row = ctx.scope.one(T.connections, eq(T.connections.id, id));
  if (!row) throw new UserError(ERR.connectionNotFound, 404);
  return row;
}

// The sending software in service (a disconnected integration is no longer one).
export function platformRow(ctx: Ctx): Row | undefined {
  return ctx.scope.one(T.connections, and(eq(T.connections.kind, "platform"), ne(T.connections.status, "disconnected"))!);
}

export function configOf(ctx: Ctx, row: Row): Config {
  return decryptJson<Config>(row.configEnc, ctx.masterKey);
}

function readConfig(provider: string, input: Record<string, unknown> | undefined, previous: Config = {}): Config {
  const config: Config = { ...previous };
  const fields = fieldsOf(provider);
  for (const f of fields) {
    const raw = input?.[f.key];
    // A secret left empty keeps its value.
    if (raw === undefined || (f.type === "secret" && raw === "" && previous[f.key])) {
      if (config[f.key] === undefined) config[f.key] = f.default ?? "";
    } else config[f.key] = String(raw);
    const value = String(config[f.key] ?? "");
    // Closed choice and format: checked here, whatever the interface offers.
    if (value && f.options && !f.options.includes(value)) throw new UserError(`${ERR.invalidOption}${f.key}`, 400, "invalidOption");
    if (value && f.pattern && !new RegExp(f.pattern).test(value)) throw new UserError(`${ERR.invalidOption}${f.key}`, 400, "invalidOption");
    if (f.type !== "file" && f.type !== "textarea" && value.length > LIMITS.brandFieldChars) throw new UserError(`${ERR.tooLong}${f.key}`);
    // The code carries the field key: the interface shows its label (never the technical name).
    if (f.required && !value.trim()) throw new UserError(ERR.requiredFieldGeneric, 400, `requiredField:${f.key}`);
  }
  // A saved key never goes to another destination: if a field that decides where the
  // requests go changes, every secret must be entered again.
  if (Object.keys(previous).length) {
    const moved = fields.some((f) => f.destination && config[f.key] !== (previous[f.key] ?? f.default ?? ""));
    if (moved && fields.some((f) => f.type === "secret" && !String(input?.[f.key] ?? ""))) throw new UserError(ERR.secretRequired, 400, "secretRequired");
  }
  return config;
}

// A provider error message can copy the key: we mask it before displaying or saving it.
// Error message of an integration: in French, without raw technical detail (network codes, provider JSON).
export function safeError(provider: string, config: Config, e: unknown): string {
  let msg = e instanceof Error ? e.message : String(e);
  const raw = `${(e as { code?: string })?.code ?? ""} ${msg}`;
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(raw)) return CONNECTION_ERRORS.hostNotFound;
  if (/ECONNREFUSED|ECONNRESET|EHOSTUNREACH|socket hang up/i.test(raw)) return CONNECTION_ERRORS.unreachable;
  if (/ETIMEDOUT|TimeoutError|timed out|délai dépassé/i.test(raw)) return CONNECTION_ERRORS.timeout;
  if (/certificate|SSL|TLS/i.test(raw)) return CONNECTION_ERRORS.tls;
  if (/Authentication failed|bad auth|InvalidClientTokenId|SignatureDoesNotMatch|UnrecognizedClient/i.test(raw)) return CONNECTION_ERRORS.badCredentials;
  if (/AccessDenied|not authorized/i.test(raw)) return CONNECTION_ERRORS.forbidden;
  // A message already written for the client (without ":") is kept; otherwise the known cause gives the message.
  if (e instanceof ConnectorError && e.reason && !/ : /.test(msg)) return maskSecrets(provider, config, msg).slice(0, TRUNCATE.errorChars);
  if (e instanceof ConnectorError && e.reason && e.reason !== "invalid" && CONNECTION_REASONS[e.reason]) return CONNECTION_REASONS[e.reason];
  // A raw response (JSON, HTML) is never shown.
  msg = msg.replace(/\s*[{<][\s\S]*$/, "").trim() || CONNECTION_ERRORS.generic;
  return maskSecrets(provider, config, msg).slice(0, TRUNCATE.errorChars);
}

function maskSecrets(provider: string, config: Config, msg: string): string {
  for (const f of fieldsOf(provider)) {
    const v = String(config[f.key] ?? "");
    if (f.type === "secret" && v.length >= 4) msg = msg.split(v).join("•••");
  }
  return msg;
}

// Cause of an error, for the visible state and the pause of scheduled sends.
function errorReason(e: unknown): ErrorReason | null {
  if (e instanceof ConnectorError) return e.reason ?? null;
  const raw = `${(e as { code?: string })?.code ?? ""} ${(e as { name?: string })?.name ?? ""} ${(e as Error)?.message ?? ""}`;
  if (/ENOTFOUND|ECONNREFUSED|EHOSTUNREACH/i.test(raw)) return "network";
  if (/ETIMEDOUT|TimeoutError/i.test(raw)) return "timeout";
  return null;
}

async function runTest(ctx: Ctx, provider: string, kind: "platform" | "source", config: Config): Promise<TestFacts> {
  return kind === "platform" ? getPlatform(provider, ctx).test(config, ctx.deps) : getSource(provider, ctx).test(config, ctx.deps);
}

// Creation: the configuration is tested, then the integration is saved and synced.
// exampleData: for a source, "remove" first removes the workspace's example data (offered by the connection
// screen); a real sending software always removes it (no fake address in a real send).
export async function createConnection(ctx: Ctx, input: { provider: string; label?: string; config?: Record<string, unknown>; exampleData?: string }) {
  requirePermission(ctx.role, "manageIntegrations");
  const spec = integrationSpec(String(input.provider));
  // A "coming soon" provider has no connector: it does not connect, even through a direct call.
  if (!spec || !isConnectable(spec, { betaOpen: betaOpenFor(ctx.runtime, ctx.orgId) })) throw new UserError(ERR.unknownIntegration);
  // The example sending software does not block: a real one replaces it (example data removed below).
  const current = platformRow(ctx);
  if (spec.kind === "platform" && current && !(integrationSpec(current.provider)?.example && !spec.example)) throw new UserError(ERR.onePlatform, 409);
  // The same sending software, disconnected: we reconnect it (settings and history restored).
  const previous = ctx.scope.one(T.connections, and(eq(T.connections.provider, spec.id), eq(T.connections.status, "disconnected"))!);
  if (previous && spec.kind === "platform") return reconnectConnection(ctx, previous.id, { config: input.config, label: input.label });
  const config = readConfig(spec.id, input.config);
  const facts = await runTest(ctx, spec.id, spec.kind, config).catch((e) => {
    throw new UserError(safeError(spec.id, config, e), 422, "testFailed");
  });
  // The test passed: a real tool is coming in, the example data goes first (nothing is removed if the test fails).
  if (!spec.example && (spec.kind === "platform" || input.exampleData === "remove")) await removeExampleBeforeRealTool(ctx);
  const id = newId();
  ctx.scope.insert(T.connections, {
    id,
    kind: spec.kind,
    provider: spec.id,
    label: cleanName(input.label) || spec.id,
    configEnc: encryptJson(config, ctx.masterKey),
    status: "new",
    lastError: null,
    lastSyncAt: null,
    recordCount: 0,
    summary: JSON.stringify(facts),
    position: ctx.scope.all(T.connections).length,
    createdAt: nowIso(),
  });
  recordAudit(ctx, "integration.connect", `${spec.id} (${cleanName(input.label) || spec.id})`);
  return syncConnection(ctx, id, "connect");
}

// Test without saving: for the connection screen.
export async function testConnection(ctx: Ctx, input: { provider: string; config?: Record<string, unknown>; connectionId?: string }) {
  requirePermission(ctx.role, "manageIntegrations");
  const spec = integrationSpec(String(input.provider));
  if (!spec || !isConnectable(spec, { betaOpen: betaOpenFor(ctx.runtime, ctx.orgId) })) throw new UserError(ERR.unknownIntegration);
  let previous: Config = {};
  if (input.connectionId) {
    const row = getConnectionRow(ctx, input.connectionId);
    // The saved configuration (secrets included) only serves the provider of this integration.
    if (row.provider !== spec.id) throw new UserError(ERR.providerChanged, 400, "providerChanged");
    previous = configOf(ctx, row);
  }
  const config = readConfig(spec.id, input.config, previous);
  try {
    return { ok: true as const, facts: await runTest(ctx, spec.id, spec.kind, config) };
  } catch (e) {
    return { ok: false as const, error: safeError(spec.id, config, e) };
  }
}

// Settings or key changed. A new key (replacement) is tested before being saved, then
// the integration is synced: the other settings are kept.
export async function updateConnection(ctx: Ctx, id: string, input: { provider?: string; label?: string; config?: Record<string, unknown> }) {
  requirePermission(ctx.role, "manageIntegrations");
  const row = getConnectionRow(ctx, id);
  if (row.status === "disconnected") throw new UserError(ERR.connectionDisconnected, 409, "disconnected");
  if (input.provider !== undefined && input.provider !== row.provider) throw new UserError(ERR.providerChanged, 400, "providerChanged");
  const config = readConfig(row.provider, input.config, configOf(ctx, row));
  const newKey = fieldsOf(row.provider).some((f) => (f.type === "secret" || f.type === "file") && String(input.config?.[f.key] ?? ""));
  if (newKey) {
    await runTest(ctx, row.provider, row.kind as "platform" | "source", config).catch((e) => {
      throw new UserError(safeError(row.provider, config, e), 422, "testFailed");
    });
  }
  ctx.scope.update(T.connections, { label: cleanName(input.label) || row.label, configEnc: encryptJson(config, ctx.masterKey) }, eq(T.connections.id, row.id));
  if (newKey) {
    recordAudit(ctx, "integration.key", `${row.provider} (${row.label})`);
    return syncConnection(ctx, row.id, "key");
  }
  return connectionView(ctx, getConnectionRow(ctx, row.id));
}

// What a disconnection deletes and keeps (shown before confirming).
export const DISCONNECT_POLICY = {
  erased: ["secrets", "records", "events"],
  kept: ["settings", "history", "unsubscribed", "newsletters"],
} as const;

// Disconnect: the key (and the content of an imported file) is deleted, the contacts read too; the
// settings without secrets, the history, the unsubscribed people and the newsletters stay. The scheduled sends
// on this sending software are paused with the reason.
export function disconnectConnection(ctx: Ctx, id: string) {
  requirePermission(ctx.role, "manageIntegrations");
  const row = getConnectionRow(ctx, id);
  if (row.status === "disconnected") return connectionView(ctx, row);
  const config = configOf(ctx, row);
  const kept: Config = {};
  for (const f of fieldsOf(row.provider)) if (f.type !== "secret" && f.type !== "file") kept[f.key] = config[f.key] ?? "";
  ctx.scope.transaction(() => {
    ctx.scope.delete(T.sourceRecords, eq(T.sourceRecords.connectionId, row.id));
    ctx.scope.delete(T.sourceEvents, eq(T.sourceEvents.connectionId, row.id));
    ctx.scope.update(
      T.connections,
      { status: "disconnected", lastError: null, recordCount: 0, configEnc: encryptJson(kept, ctx.masterKey) },
      eq(T.connections.id, row.id),
    );
    setState(ctx, row.id, { disconnectedAt: nowIso(), errorSince: null, errorReason: null });
  });
  if (row.kind === "platform") pauseScheduled(ctx, row.id, "integrationDisconnected");
  recordAudit(ctx, "integration.disconnect", `${row.provider} (${row.label})`);
  invalidateAudience(ctx.workspace.id);
  return connectionView(ctx, getConnectionRow(ctx, row.id));
}

// Reconnect a disconnected integration: same settings, new key, history restored.
export async function reconnectConnection(ctx: Ctx, id: string, input: { config?: Record<string, unknown>; label?: string }) {
  requirePermission(ctx.role, "manageIntegrations");
  const row = getConnectionRow(ctx, id);
  if (row.status !== "disconnected") throw new UserError(ERR.connectionNotDisconnected, 409, "notDisconnected");
  // Closed beta: an organization removed from the beta does not reconnect.
  const spec = integrationSpec(row.provider);
  if (!spec || !isConnectable(spec, { betaOpen: betaOpenFor(ctx.runtime, ctx.orgId) })) throw new UserError(ERR.unknownIntegration);
  const current = platformRow(ctx);
  if (row.kind === "platform" && current && !integrationSpec(current.provider)?.example) throw new UserError(ERR.onePlatform, 409);
  const config = readConfig(row.provider, input.config, configOf(ctx, row));
  await runTest(ctx, row.provider, row.kind as "platform" | "source", config).catch((e) => {
    throw new UserError(safeError(row.provider, config, e), 422, "testFailed");
  });
  if (row.kind === "platform" && !integrationSpec(row.provider)?.example) await removeExampleBeforeRealTool(ctx);
  ctx.scope.update(
    T.connections,
    { status: "new", label: cleanName(input.label) || row.label, configEnc: encryptJson(config, ctx.masterKey) },
    eq(T.connections.id, row.id),
  );
  setState(ctx, row.id, { disconnectedAt: null });
  recordAudit(ctx, "integration.reconnect", `${row.provider} (${row.label})`);
  return syncConnection(ctx, row.id, "reconnect");
}

// Forget: everything is deleted, history included. Unsubscribed people stay (always respected).
export function deleteConnection(ctx: Ctx, id: string) {
  requirePermission(ctx.role, "manageIntegrations");
  const row = getConnectionRow(ctx, id);
  if (row.kind === "platform" && row.status !== "disconnected") pauseScheduled(ctx, row.id, "integrationDisconnected");
  ctx.scope.transaction(() => {
    ctx.scope.delete(T.sourceRecords, eq(T.sourceRecords.connectionId, row.id));
    ctx.scope.delete(T.sourceEvents, eq(T.sourceEvents.connectionId, row.id));
    ctx.scope.delete(T.connectionSyncs, eq(T.connectionSyncs.connectionId, row.id));
    ctx.scope.delete(T.connectionState, eq(T.connectionState.connectionId, row.id));
    ctx.scope.delete(T.connections, eq(T.connections.id, row.id));
  });
  recordAudit(ctx, "integration.forget", `${row.provider} (${row.label})`);
  invalidateAudience(ctx.workspace.id);
}

// Scheduled sends on this sending software: paused, with the reason shown to the client.
function pauseScheduled(ctx: Ctx, connectionId: string, reason: string): number {
  let n = 0;
  for (const nl of ctx.scope.all(T.newsletters, eq(T.newsletters.status, "scheduled"))) {
    if (nl.platformConnectionId && nl.platformConnectionId !== connectionId) continue;
    // Through setNewsletterStatus: the send alert by email goes out too (revoked key).
    setNewsletterStatus(ctx.scope, nl.id, "paused", "scheduled", reason);
    n++;
  }
  return n;
}

// Sync history (most recent first).
export function connectionHistory(ctx: Ctx, id: string) {
  getConnectionRow(ctx, id);
  return ctx.scope
    .all(T.connectionSyncs, eq(T.connectionSyncs.connectionId, id), [desc(T.connectionSyncs.startedAt)])
    .slice(0, INTEGRATIONS.historyKept)
    .map((h) => ({
      trigger: h.trigger,
      startedAt: h.startedAt,
      finishedAt: h.finishedAt,
      ok: !!h.ok,
      records: h.records,
      truncated: !!h.truncated,
      reason: h.reason,
      message: h.message,
    }));
}

// Help choosing fields (MongoDB): collections and fields seen on a sample.
export async function discoverConnection(ctx: Ctx, input: { provider: string; config?: Record<string, unknown>; connectionId?: string }) {
  requirePermission(ctx.role, "manageIntegrations");
  const spec = integrationSpec(String(input.provider));
  if (!spec || spec.kind !== "source" || !spec.discover) throw new UserError(ERR.unknownIntegration);
  let previous: Config = {};
  if (input.connectionId) {
    const row = getConnectionRow(ctx, input.connectionId);
    if (row.provider !== spec.id) throw new UserError(ERR.providerChanged, 400, "providerChanged");
    previous = configOf(ctx, row);
  }
  // An empty collection and mapping do not block discovery.
  const raw: Record<string, unknown> = { ...(input.config ?? {}) };
  if (!raw.collection && !previous.collection) raw.collection = "_";
  if (!raw.mapping && !previous.mapping) raw.mapping = "email=email";
  const config = readConfig(spec.id, raw, previous);
  config.collection = String(input.config?.collection ?? previous.collection ?? "");
  try {
    return { ok: true as const, ...(await getSource(spec.id, ctx).discover!(config, ctx.deps)) };
  } catch (e) {
    return { ok: false as const, error: safeError(spec.id, config, e) };
  }
}

// Writing of the contacts read, in batches (INTEGRATIONS.writeChunkRows): each batch in a short transaction,
// the event loop gets control back between two batches. Each record is replaced whole (old or
// new version, never a mix), then the records that disappeared at the source are removed.
// An integration disconnected or forgotten during the write stops everything (nothing is rewritten behind it).
async function storeRecords(ctx: Ctx, connectionId: string, records: { email: string; attrs: object; events?: SourceEvent[] }[]): Promise<number> {
  const alive = () => {
    const r = ctx.scope.one(T.connections, eq(T.connections.id, connectionId));
    if (!r || r.status === "disconnected") throw new UserError(ERR.connectionDisconnected, 409, "disconnected");
  };
  const oldEmails = new Set(
    ctx.scope
      .prepare("SELECT email FROM source_records WHERE workspace_id = @ws AND connection_id = @cid")
      .all<{ email: string }>({ cid: connectionId })
      .map((r) => r.email),
  );
  const oldRefs = new Set(
    ctx.scope
      .prepare("SELECT ref FROM source_events WHERE workspace_id = @ws AND connection_id = @cid")
      .all<{ ref: string }>({ cid: connectionId })
      .map((r) => r.ref),
  );
  const ins = ctx.scope.prepare("INSERT OR REPLACE INTO source_records (workspace_id, connection_id, email, attrs) VALUES (@ws, @cid, @email, @attrs)");
  const ev = ctx.scope.prepare(
    "INSERT OR REPLACE INTO source_events (workspace_id, connection_id, email, type, at, amount, currency, ref) VALUES (@ws, @cid, @email, @type, @at, @amount, @currency, @ref)",
  );
  const step = INTEGRATIONS.writeChunkRows;
  let events = 0;
  for (let i = 0; i < records.length; i += step) {
    if (i > 0) await yieldToLoop();
    ctx.scope.transaction(() => {
      alive();
      for (const r of records.slice(i, i + step)) {
        oldEmails.delete(r.email);
        ins.run({ cid: connectionId, email: r.email, attrs: JSON.stringify(r.attrs) });
        for (const e of r.events ?? []) {
          oldRefs.delete(e.ref);
          ev.run({ cid: connectionId, email: r.email, type: e.type, at: e.at, amount: e.amount ?? null, currency: e.currency ?? null, ref: e.ref });
          events++;
        }
      }
    });
  }
  // Records and events absent from this read: removed, in batches too.
  const delRec = ctx.scope.prepare("DELETE FROM source_records WHERE workspace_id = @ws AND connection_id = @cid AND email = @email");
  const delEv = ctx.scope.prepare("DELETE FROM source_events WHERE workspace_id = @ws AND connection_id = @cid AND ref = @ref");
  const gone = [...oldEmails];
  const goneRefs = [...oldRefs];
  for (let i = 0; i < Math.max(gone.length, goneRefs.length); i += step) {
    await yieldToLoop();
    ctx.scope.transaction(() => {
      alive();
      for (const email of gone.slice(i, i + step)) delRec.run({ cid: connectionId, email });
      for (const ref of goneRefs.slice(i, i + step)) delEv.run({ cid: connectionId, ref });
    });
  }
  return events;
}

// Dated events (payments...) read from the connected sources, to measure the results of a send:
// filtered by type, by period and, if needed, by addresses.
export function sourceEventsFor(ctx: Ctx, input: { type?: string; since: string; until?: string; emails?: string[] }) {
  const rows = ctx.scope.all(
    T.sourceEvents,
    and(input.type ? eq(T.sourceEvents.type, input.type) : undefined, input.emails ? inArray(T.sourceEvents.email, input.emails) : undefined),
  );
  return rows.filter((r) => r.at >= input.since && (!input.until || r.at < input.until));
}

function recordSync(
  ctx: Ctx,
  connectionId: string,
  entry: { trigger: string; startedAt: string; ok: boolean; records: number; truncated: boolean; reason?: string | null; message?: string | null },
  error?: unknown,
) {
  trackSync(ctx, connectionId, entry, error);
  ctx.scope.insert(T.connectionSyncs, {
    id: uuidId("sy"),
    connectionId,
    trigger: entry.trigger,
    startedAt: entry.startedAt,
    finishedAt: nowIso(),
    ok: entry.ok ? 1 : 0,
    records: entry.records,
    truncated: entry.truncated ? 1 : 0,
    reason: entry.reason ?? null,
    message: entry.message ?? null,
  });
  // Capped history: the oldest rows go.
  const old = ctx.scope
    .all(T.connectionSyncs, eq(T.connectionSyncs.connectionId, connectionId), [desc(T.connectionSyncs.startedAt)])
    .slice(INTEGRATIONS.historyKept);
  for (const o of old) ctx.scope.delete(T.connectionSyncs, eq(T.connectionSyncs.id, o.id));
}

// Sync: the newsletter software gives the audience and the unsubscribed people; a source enriches.
// A refused key (revoked at the provider) shows up here: the integration goes into error with its cause,
// and the scheduled sends on this sending software are paused with the reason.
// Load handling: one sync at a time in the process (sync-queue.ts), the next ones wait.
// The example data and the demo (small, generated on the spot) do not wait behind a big import.
export async function syncConnection(ctx: Ctx, id: string, trigger = "manual") {
  const row = getConnectionRow(ctx, id);
  if (row.status === "disconnected") throw new UserError(ERR.connectionDisconnected, 409, "disconnected");
  if (isExampleProvider(row.provider) || ctx.demo) await runSync(ctx, id, trigger);
  else await inSyncQueue(id, () => runSync(ctx, id, trigger));
  // View read again outside the queue: it no longer says "in progress".
  return connectionView(ctx, getConnectionRow(ctx, id));
}

async function runSync(ctx: Ctx, id: string, trigger: string) {
  // Read again on its turn: the integration may have been disconnected or forgotten during the wait.
  const row = getConnectionRow(ctx, id);
  if (row.status === "disconnected") throw new UserError(ERR.connectionDisconnected, 409, "disconnected");
  const config = configOf(ctx, row);
  const summary: ConnectionSummary = JSON.parse(row.summary);
  const startedAt = nowIso();
  let truncated = false;
  // Large volume: the event loop gets control back between steps (a small read keeps its pace).
  let big = false;
  try {
    let count = 0;
    if (row.kind === "platform") {
      const platform = getPlatform(row.provider, ctx);
      if (platform.readAudience) {
        const audience = await platform.readAudience(config, ctx.deps);
        big = audience.records.length > INTEGRATIONS.writeChunkRows;
        if (big) await yieldToLoop();
        await storeRecords(ctx, row.id, audience.records);
        count = audience.records.length;
        truncated = !!audience.truncated;
        summary.contacts = count;
        summary.unsubscribed = audience.unsubscribed.length;
        // The provider's unsubscribed people are always respected: they join the exclusions.
        addExclusionRows(ctx, "unsubscribed", audience.unsubscribed, row.provider);
      }
      const spec = platformSpec(row.provider);
      if (platform.pastCampaigns && spec?.capabilities.pastCampaigns !== "no") {
        summary.pastCampaigns = (await platform.pastCampaigns(config, ctx.deps).catch(() => [])).length;
      }
    } else {
      const result = pullResult(await getSource(row.provider, ctx).pull(config, ctx.deps));
      big = result.records.length > INTEGRATIONS.writeChunkRows;
      if (big) await yieldToLoop();
      const events = await storeRecords(ctx, row.id, result.records);
      count = result.records.length;
      truncated = !!result.truncated;
      summary.records = count;
      if (events) summary.events = events;
      else delete summary.events;
    }
    ctx.scope.update(
      T.connections,
      { status: "ok", lastError: null, lastSyncAt: nowIso(), recordCount: count, summary: JSON.stringify(summary) },
      eq(T.connections.id, row.id),
    );
    setState(ctx, row.id, { errorSince: null, errorReason: null, lastSuccessAt: nowIso(), truncated: truncated ? 1 : 0 });
    recordSync(ctx, row.id, { trigger, startedAt, ok: true, records: count, truncated });
  } catch (e) {
    // Disconnected or forgotten during the read: nothing to save behind it.
    if (e instanceof UserError && e.code === "disconnected") throw e;
    const message = safeError(row.provider, config, e);
    const reason = errorReason(e);
    ctx.scope.update(T.connections, { status: "error", lastError: message, lastSyncAt: nowIso() }, eq(T.connections.id, row.id));
    setState(ctx, row.id, { errorSince: stateOf(ctx, row.id)?.errorSince ?? nowIso(), errorReason: reason });
    recordSync(ctx, row.id, { trigger, startedAt, ok: false, records: 0, truncated: false, reason, message }, e);
    // Key revoked or rights withdrawn at the sending software: the scheduled sends wait.
    if (row.kind === "platform" && (reason === "credentials" || reason === "permissions")) pauseScheduled(ctx, row.id, "integrationRevoked");
  }
  invalidateAudience(ctx.workspace.id);
  // Between two heavy steps, the event loop gets control back.
  if (big) await yieldToLoop();
  // Contact book (direct send) aligned and snapshotted for the chart, on every sync.
  try {
    await syncAddressBookInSteps(ctx, yieldToLoop);
  } catch (e) {
    console.error("Carnet de contacts :", (e as Error).message);
  }
  if (big) await yieldToLoop();
  // Time zone and usage slot of each person, recomputed on every sync (in batches).
  try {
    await refreshTimingInSteps(ctx, yieldToLoop);
  } catch (e) {
    console.error("Heure de chacun :", (e as Error).message);
  }
  // The AI speaks first: first snapshot of the graph and its findings, in the background after the response.
  void import("../graph/ai.js").then((ai) => ai.autoReadInsights(ctx, { defer: true })).catch(() => undefined);
}

// Automatic sync: every integration in service whose last sync is older than
// INTEGRATIONS.autoSyncEveryMs. A revoked key is thus seen without the client opening the screen.
// - An imported file (CSV) does not change at a source: it is never read again (a CSV of 200,000 rows
//   cost a few seconds of computation every six hours, for nothing).
// - An interrupted first sync (restart, update) leaves the integration "new", never
//   synced: it is resumed here, unless it is already in this process's queue.
export function dueForAutoSync(db: Ctx["db"], now: Date): { id: string; workspaceId: string }[] {
  const limit = new Date(now.getTime() - INTEGRATIONS.autoSyncEveryMs).toISOString();
  const building = new Set((db.$client.prepare(`SELECT id FROM ${BUILDING_SHOWCASES}`).all() as { id: string }[]).map((r) => r.id));
  return db
    .select({
      id: schema.connections.id,
      workspaceId: schema.connections.workspaceId,
      provider: schema.connections.provider,
      lastSyncAt: schema.connections.lastSyncAt,
      status: schema.connections.status,
    })
    .from(schema.connections)
    .all()
    .filter((c) => {
      if (syncStateOf(c.id) || building.has(c.workspaceId)) return false;
      if (integrationSpec(c.provider)?.fields.some((f) => f.type === "file")) return false;
      if (c.status === "new") return true;
      return (c.status === "ok" || c.status === "error") && (!c.lastSyncAt || c.lastSyncAt < limit);
    })
    .map(({ id, workspaceId }) => ({ id, workspaceId }));
}
