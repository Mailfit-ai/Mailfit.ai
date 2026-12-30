import { isShowcaseOrg } from "../demo/showcase.js";
import crypto from "node:crypto";
import { API, AUTOMATION, TIME } from "../../shared/config.js";
import { AUTOMATION_ERR } from "../../shared/messages.js";
import { webhookEventName, type WorkflowSettings } from "../../shared/workflow.js";
import { UserError, type Ctx, type Services } from "../context.js";
import { requirePermission, systemContext } from "../accounts/service.js";
import { featureEnabled } from "../accounts/features.js";
import { recordAudit } from "../accounts/audit.js";
import { ApiError, KeyWindow } from "../api/http.js";
import { normalizeEmail } from "../cohorts/profiles.js";
import { editionAllows } from "../env.js";
import { decrypt, encrypt } from "../security/crypto.js";
import { publicAddressView } from "../sending/local-address.js";
import { sha256Hex } from "../lib/hash.js";
import { tokenId } from "../lib/ids.js";
import { clockIso } from "../lib/time.js";
import { ingestEvent } from "./events.js";
import { kickAutomation } from "./engine.js";

// Trigger by webhook: each workflow can have its own incoming address, {API}/hooks/{hook id}/{secret}, to paste in a
// third-party tool (Zapier, Make, n8n, a back office). A JSON POST records the workflow's reserved event for one
// person, through the same path as POST /v1/events (ingestEvent: deduplication, chain depth, contact created
// WITHOUT being subscribed), then wakes the engine. The secret is long and random, compared in constant time, kept
// hashed (to check it) and encrypted (to show it again in the panel); regenerating or revoking it stops the old
// address at once. Never written in the logs (the path is masked, app.ts). The answer never says whether the person
// was known.

const H = AUTOMATION.webhookTrigger;

interface HookRow {
  workflow_id: string;
  workspace_id: string;
  hook_id: string;
  secret_hash: string | null;
  secret_enc: string | null;
  signing_enc: string | null;
  signing_required: number;
  email_path: string;
}

// What a call became, kept for the panel (latest calls).
type CallOutcome = "accepted" | "duplicate" | "inactive" | "badBody" | "noEmail" | "badSignature" | "rateLimited" | "tooLarge" | "refused";

const newSecret = () => crypto.randomBytes(H.secretBytes).toString("base64url");

const hookPath = (hookId: string, secret: string) => `${API.basePath}${H.path}/${hookId}/${secret}`;

function hookRow(ctx: Ctx, workflowId: string): HookRow | undefined {
  return ctx.scope.prepare("SELECT * FROM workflow_hooks WHERE workspace_id = @ws AND workflow_id = @wf").get<HookRow>({ wf: workflowId });
}

function workflowExists(ctx: Ctx, workflowId: string) {
  const r = ctx.scope.prepare("SELECT id, name FROM workflows WHERE workspace_id = @ws AND id = @id").get<{ id: string; name: string }>({ id: workflowId });
  if (!r) throw new UserError(AUTOMATION_ERR.workflowNotFound, 404, "notFound");
  return r;
}

// Origin the address is announced on: the API host (hosted edition), the public address of Settings > Sending (local
// edition). local: nobody outside this computer can reach it.
function announced(s: Pick<Services, "db" | "runtime">): { origin: string; local: boolean } {
  if (editionAllows("localAddressGuard")) {
    const v = publicAddressView(s);
    return { origin: new URL(v.current).origin, local: v.local };
  }
  return { origin: new URL(s.runtime.apiUrl).origin, local: false };
}

// The panel of the workflow: address (null without a secret), reading of the address, signature, latest calls.
export function hookView(ctx: Ctx, workflowId: string) {
  workflowExists(ctx, workflowId);
  const r = hookRow(ctx, workflowId);
  const { origin, local } = announced(ctx);
  const calls = ctx.scope
    .prepare(
      "SELECT received_at, status, outcome, email, event_id FROM workflow_hook_calls WHERE workspace_id = @ws AND workflow_id = @wf ORDER BY id DESC LIMIT @n",
    )
    .all<{ received_at: string; status: number; outcome: string; email: string | null; event_id: string | null }>({ wf: workflowId, n: H.callsKept })
    .map((c) => ({ receivedAt: c.received_at, status: c.status, outcome: c.outcome, email: c.email, eventId: c.event_id }));
  return {
    url: r?.secret_enc ? `${origin}${hookPath(r.hook_id, decrypt(r.secret_enc, ctx.masterKey))}` : null,
    local,
    emailPath: r?.email_path ?? H.emailPathDefault,
    signing: { required: r?.signing_required === 1, secret: r?.signing_enc ? decrypt(r.signing_enc, ctx.masterKey) : null },
    headers: { signature: H.signatureHeader, timestamp: H.timestampHeader, id: H.idHeader },
    calls,
  };
}

// Creates the address of a workflow whose trigger is a webhook, if it has none yet (called on saving).
function ensureHook(ctx: Ctx, workflowId: string) {
  if (hookRow(ctx, workflowId)) return;
  const secret = newSecret();
  const at = clockIso(ctx);
  ctx.scope
    .prepare(
      "INSERT INTO workflow_hooks (workflow_id, workspace_id, hook_id, secret_hash, secret_enc, email_path, created_at, updated_at) VALUES (@wf, @ws, @hook, @hash, @enc, @path, @at, @at)",
    )
    .run({ wf: workflowId, hook: tokenId("wh"), hash: sha256Hex(secret), enc: encrypt(secret, ctx.masterKey), path: H.emailPathDefault, at });
}

// New secret: the previous address stops working at once. Also gives back an address revoked before.
export function rotateHook(ctx: Ctx, workflowId: string) {
  requirePermission(ctx.role, "editNewsletters");
  const wf = workflowExists(ctx, workflowId);
  ensureHook(ctx, workflowId);
  const secret = newSecret();
  ctx.scope
    .prepare("UPDATE workflow_hooks SET secret_hash = @hash, secret_enc = @enc, updated_at = @at WHERE workspace_id = @ws AND workflow_id = @wf")
    .run({ wf: workflowId, hash: sha256Hex(secret), enc: encrypt(secret, ctx.masterKey), at: clockIso(ctx) });
  recordAudit(ctx, "workflow.hook", `${wf.name} : rotated`);
  return hookView(ctx, workflowId);
}

// No address any more: every call is refused like an unknown address, until a new secret.
export function revokeHook(ctx: Ctx, workflowId: string) {
  requirePermission(ctx.role, "editNewsletters");
  const wf = workflowExists(ctx, workflowId);
  ctx.scope
    .prepare("UPDATE workflow_hooks SET secret_hash = NULL, secret_enc = NULL, updated_at = @at WHERE workspace_id = @ws AND workflow_id = @wf")
    .run({ wf: workflowId, at: clockIso(ctx) });
  recordAudit(ctx, "workflow.hook", `${wf.name} : revoked`);
  return hookView(ctx, workflowId);
}

// Field of the person's address, signature required or not (a signing secret is made when it is turned on;
// turning it off forgets it).
export function setHookOptions(ctx: Ctx, workflowId: string, input: { emailPath?: unknown; signing?: unknown }) {
  requirePermission(ctx.role, "editNewsletters");
  const wf = workflowExists(ctx, workflowId);
  ensureHook(ctx, workflowId);
  const r = hookRow(ctx, workflowId)!;
  let path = r.email_path;
  if (input.emailPath !== undefined) {
    path = String(input.emailPath ?? "")
      .trim()
      .slice(0, H.emailPathChars);
    if (!H.emailPathPattern.test(path)) throw new UserError(AUTOMATION_ERR.workflowInvalid.replace("{detail}", "emailPath"), 400, "workflowInvalid");
  }
  let signingEnc = r.signing_enc;
  let required = r.signing_required;
  if (input.signing !== undefined) {
    required = input.signing === true ? 1 : 0;
    signingEnc = required ? (signingEnc ?? encrypt(newSecret(), ctx.masterKey)) : null;
  }
  ctx.scope
    .prepare(
      "UPDATE workflow_hooks SET email_path = @path, signing_enc = @sig, signing_required = @req, updated_at = @at WHERE workspace_id = @ws AND workflow_id = @wf",
    )
    .run({ wf: workflowId, path, sig: signingEnc, req: required, at: clockIso(ctx) });
  if (required !== r.signing_required) recordAudit(ctx, "workflow.hook", `${wf.name} : signature ${required ? "on" : "off"}`);
  return hookView(ctx, workflowId);
}

// Has the workflow a working address (checklist before activation)?
export function hookReady(ctx: Ctx, workflowId: string): boolean {
  return !!hookRow(ctx, workflowId)?.secret_hash;
}

// ---------- Calls received ----------

const sameHex = (a: string, b: string) => {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
};

// Hash compared when the hook id is unknown: the same work is done, an unknown address answers in the same time.
const DUMMY_HASH = sha256Hex("mailfit-unknown-hook");

// The value at a dot path, own properties only (never the prototype).
function readPath(body: Record<string, unknown>, path: string): unknown {
  let cur: unknown = body;
  for (const key of path.split(".")) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur) || !Object.prototype.hasOwnProperty.call(cur, key)) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

export interface HookReply {
  status: number;
  body: Record<string, unknown>;
}

// Per workflow: the calls of the current minute, and whether a refusal for rate was already written in its log.
const perWorkflow = new KeyWindow(TIME.minuteMs);
const limitLogged = new Map<string, number>();

export async function receiveHookCall(
  s: Services,
  input: { hookId: string; secret: string; raw: string; headers: Record<string, string | undefined>; tooLarge?: boolean },
): Promise<HookReply> {
  const notFound: HookReply = { status: 404, body: { error: "not found", code: "notFound" } };
  const row = /^[A-Za-z0-9_-]{1,64}$/.test(input.hookId)
    ? (s.db.$client.prepare("SELECT * FROM workflow_hooks WHERE hook_id = ?").get(input.hookId) as HookRow | undefined)
    : undefined;
  const ok = sameHex(sha256Hex(input.secret), row?.secret_hash ?? DUMMY_HASH);
  if (!row || !row.secret_hash || !ok) return notFound;
  const ctx = systemContext(s, row.workspace_id, "system");
  // The shared showcase only ever shows its address: a call never writes into it.
  if (!ctx || isShowcaseOrg(s.db, ctx.orgId) || !(await featureEnabled(s, ctx.orgId, "automation"))) return notFound;
  const wfId = row.workflow_id;
  const log = (status: number, outcome: CallOutcome, email: string | null = null, eventId: string | null = null) => {
    ctx.scope
      .prepare(
        "INSERT INTO workflow_hook_calls (workspace_id, workflow_id, received_at, status, outcome, email, event_id) VALUES (@ws, @wf, @at, @status, @outcome, @email, @event)",
      )
      .run({ wf: wfId, at: ctx.deps.now().toISOString(), status, outcome, email, event: eventId });
    ctx.scope
      .prepare(
        "DELETE FROM workflow_hook_calls WHERE workspace_id = @ws AND workflow_id = @wf AND id NOT IN (SELECT id FROM workflow_hook_calls WHERE workspace_id = @ws AND workflow_id = @wf ORDER BY id DESC LIMIT @n)",
      )
      .run({ wf: wfId, n: H.callsKept });
  };
  const reply = (
    status: number,
    outcome: CallOutcome,
    body: Record<string, unknown>,
    email: string | null = null,
    eventId: string | null = null,
  ): HookReply => {
    log(status, outcome, email, eventId);
    return { status, body };
  };
  const now = s.deps.now().getTime();
  const rate = perWorkflow.take(wfId, H.perMinute, now);
  if (!rate.ok) {
    // Written once per minute at most: a burst never fills the database.
    const body = { error: "rate limited", code: "rateLimited", retryAfter: rate.resetSeconds };
    if ((limitLogged.get(wfId) ?? 0) > now) return { status: 429, body };
    limitLogged.set(wfId, now + rate.resetSeconds * 1000);
    return reply(429, "rateLimited", body);
  }
  if (input.tooLarge) return reply(413, "tooLarge", { error: "body too large", code: "bodyTooLarge" });
  // Optional signature: "sha256=" + HMAC-SHA256("{timestamp}.{body}"), timestamp close to the server's clock. With a
  // signature, the same signed call is recorded once (its signature is its id).
  let signature: string | null = null;
  if (row.signing_required === 1) {
    const ts = Number(input.headers[H.timestampHeader]);
    const got = String(input.headers[H.signatureHeader] ?? "").replace(/^sha256=/, "");
    const secret = row.signing_enc ? decrypt(row.signing_enc, ctx.masterKey) : "";
    const expected = crypto
      .createHmac("sha256", secret)
      .update(`${input.headers[H.timestampHeader] ?? ""}.${input.raw}`)
      .digest("hex");
    const fresh = Number.isFinite(ts) && Math.abs(now / 1000 - ts) <= H.toleranceSeconds;
    if (!secret || !fresh || !/^[0-9a-f]{64}$/.test(got) || !sameHex(got, expected))
      return reply(401, "badSignature", { error: AUTOMATION_ERR.hookSignature, code: "badSignature" });
    signature = got;
  }
  let body: unknown;
  try {
    body = JSON.parse(input.raw);
  } catch {
    body = null;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return reply(400, "badBody", { error: AUTOMATION_ERR.hookBody, code: "invalidBody" });
  const record = body as Record<string, unknown>;
  const rawEmail = readPath(record, row.email_path);
  const email = typeof rawEmail === "string" ? normalizeEmail(rawEmail) : null;
  if (!email) return reply(400, "noEmail", { error: AUTOMATION_ERR.hookEmail.replace("{path}", row.email_path), code: "invalidEmail" });
  // A workflow in pause, archived or still a draft answers without starting anything (and without adding the person).
  const wf = ctx.scope
    .prepare("SELECT status, archived_at FROM workflows WHERE workspace_id = @ws AND id = @id")
    .get<{ status: string; archived_at: string | null }>({
      id: wfId,
    });
  if (!wf || wf.status !== "active" || wf.archived_at) return reply(202, "inactive", { accepted: true }, email);
  // The other fields become the event's properties (the address field itself excepted when it is at the top).
  const properties = Object.fromEntries(Object.entries(record).filter(([k]) => k !== row.email_path));
  const idHeader = String(input.headers[H.idHeader] ?? "").slice(0, AUTOMATION.events.dedupChars - wfId.length - 8);
  const dedupKey = signature ? `${wfId}:sig:${signature}` : idHeader ? `${wfId}:${idHeader}` : null;
  try {
    const r = ingestEvent(ctx, { name: webhookEventName(wfId), email, properties, dedupKey }, "webhook");
    void kickAutomation(ctx);
    return reply(202, r.duplicate ? "duplicate" : "accepted", { accepted: true }, email, r.id);
  } catch (e) {
    if (e instanceof ApiError) return reply(400, "refused", { error: e.message, code: e.code }, email);
    throw e;
  }
}

// The hook of a webhook trigger exists as soon as the workflow is saved with it.
export function syncHook(ctx: Ctx, workflowId: string, settings: WorkflowSettings) {
  if (settings.trigger.source === "webhook") ensureHook(ctx, workflowId);
}
