import crypto from "node:crypto";
import { and, eq, lt } from "drizzle-orm";
import { z } from "zod";
import { API, TIME, TRUNCATE, UNLIMITED_PLAN } from "../../shared/config.js";
import { API_ERR } from "../../shared/messages.js";
import { T } from "../db/scope.js";
import { UserError, type Ctx } from "../context.js";
import { AiTaskError } from "../ai/tasks.js";
import { ConnectorError } from "../connectors/types.js";

// HTTP building blocks of the public API: uniform errors, per-key rate limiting, idempotency, cursor pagination.

// ---------- Errors: { error: { code, message, details? } } ----------

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

const CODE_OF_STATUS: Record<number, string> = {
  400: "invalidInput",
  401: "unauthenticated",
  403: "forbidden",
  404: "notFound",
  409: "conflict",
  413: "bodyTooLarge",
  422: "unprocessable",
  429: "rateLimited",
  502: "upstreamError",
};

export function errorBody(code: string, message: string, details?: unknown) {
  return { error: { code, message, ...(details !== undefined ? { details } : {}) } };
}

// Every error returned by a service takes the same shape, with a stable code.
// Public code of an internal code (API.publicCodes): the stable name seen by developers.
export function publicCode(code: string): string {
  return API.publicCodes[code] ?? code;
}

// A body that can take several shapes (z.union): the issues of the shape it is closest to (fewest issues), with their
// own paths, instead of one issue without a path.
type Issue = { path: PropertyKey[]; message: string; code?: string; errors?: Issue[][] };
function leafIssues(issues: readonly Issue[], prefix: PropertyKey[] = []): Issue[] {
  return issues.flatMap((i) => {
    const path = [...prefix, ...i.path];
    if (i.code !== "invalid_union" || !i.errors?.length) return [{ ...i, path }];
    const closest = [...i.errors].sort((a, b) => a.length - b.length)[0];
    return closest.length ? leafIssues(closest, path) : [{ ...i, path }];
  });
}

export function toApiError(err: unknown): ApiError | null {
  if (err instanceof ApiError) return err;
  if (err instanceof UserError) return new ApiError(err.status, publicCode(err.code ?? CODE_OF_STATUS[err.status] ?? "error"), err.message);
  if (err instanceof z.ZodError) {
    const details = leafIssues(err.issues)
      .slice(0, 20)
      .map((i) => ({ path: i.path.join("."), message: i.message }));
    return new ApiError(400, "invalidInput", `${API_ERR.invalidInput}${[...new Set(details.map((d) => d.path))].slice(0, 5).join(", ")}`, details);
  }
  const e = err as { statusCode?: number; code?: string; name?: string; message?: string };
  if (e.statusCode === 413 || e.code === "FST_ERR_CTP_BODY_TOO_LARGE") return new ApiError(413, "bodyTooLarge", API_ERR.bodyTooLarge);
  if (err instanceof AiTaskError || err instanceof ConnectorError)
    return new ApiError(502, "upstreamError", String(e.message ?? "").slice(0, TRUNCATE.errorChars));
  if (typeof e.statusCode === "number" && e.statusCode < 500)
    return new ApiError(e.statusCode, CODE_OF_STATUS[e.statusCode] ?? "error", String(e.message ?? "").slice(0, TRUNCATE.errorChars));
  return null;
}

// ---------- Per-key rate limiting: fixed window, in memory, bounded ----------

export interface RateResult {
  ok: boolean;
  limit: number;
  remaining: number;
  resetSeconds: number;
}

export class KeyWindow {
  private hits = new Map<string, { count: number; start: number }>();
  constructor(
    private windowMs: number,
    private maxKeys = 50_000,
  ) {}

  take(key: string, max: number, now = Date.now()): RateResult {
    let e = this.hits.get(key);
    if (!e || now - e.start >= this.windowMs) {
      if (!e && this.hits.size >= this.maxKeys) this.prune(now);
      e = { count: 0, start: now };
      this.hits.set(key, e);
    }
    const resetSeconds = Math.max(1, Math.ceil((e.start + this.windowMs - now) / 1000));
    if (e.count >= max) return { ok: false, limit: max, remaining: 0, resetSeconds };
    e.count++;
    return { ok: true, limit: max, remaining: max - e.count, resetSeconds };
  }

  private prune(now: number) {
    for (const [k, e] of this.hits) if (now - e.start >= this.windowMs) this.hits.delete(k);
    while (this.hits.size >= this.maxKeys) this.hits.delete(this.hits.keys().next().value!);
  }
}

// override: API_REQUESTS_PER_MINUTE and API_TEMPLATE_SENDS_PER_HOUR (runtime.apiRate), for an installation without
// plans only (self edition, plan "unlimited").
export function rateFor(planId: string, override?: { requestsPerMinute?: number; modelSendsPerHour?: number }) {
  const base = API.rateLimits[planId] ?? API.rateLimits.free;
  if (planId !== UNLIMITED_PLAN.id || !override) return base;
  return { requestsPerMinute: override.requestsPerMinute ?? base.requestsPerMinute, modelSendsPerHour: override.modelSendsPerHour ?? base.modelSendsPerHour };
}

// ---------- Idempotency (Idempotency-Key header) ----------

const IDEM_RE = new RegExp(`^[\\x21-\\x7e]{1,${API.idempotencyKeyChars}}$`);

export function readIdempotencyKey(header: string | string[] | undefined): string | null {
  const v = Array.isArray(header) ? header[0] : header;
  if (v === undefined || v === "") return null;
  if (!IDEM_RE.test(v)) throw new ApiError(400, "idempotencyInvalid", API_ERR.idempotencyInvalid.replace("{n}", String(API.idempotencyKeyChars)));
  return v;
}

export function bodyHash(method: string, path: string, body: unknown): string {
  return crypto
    .createHash("sha256")
    .update(`${method} ${path}\n${JSON.stringify(body ?? null)}`)
    .digest("hex");
}

export type IdemStart = { kind: "fresh" } | { kind: "replay"; status: number; body: unknown };

// Reserves the idempotency key (one row, set in a synchronous block) or returns the response already given.
export function idempotencyBegin(ctx: Ctx, keyId: string, idemKey: string, method: string, path: string, hash: string): IdemStart {
  const limit = new Date(ctx.deps.now().getTime() - API.idempotencyTtlHours * TIME.hourMs).toISOString();
  return ctx.scope.transaction(() => {
    ctx.scope.delete(T.apiIdempotency, and(eq(T.apiIdempotency.keyId, keyId), lt(T.apiIdempotency.createdAt, limit))!);
    const inserted = ctx.scope.insert(
      T.apiIdempotency,
      { keyId, idemKey, method, path, bodyHash: hash, status: null, response: null, createdAt: ctx.deps.now().toISOString() },
      { ignoreConflict: true },
    );
    if (inserted === 1) return { kind: "fresh" } as const;
    const row = ctx.scope.one(T.apiIdempotency, and(eq(T.apiIdempotency.keyId, keyId), eq(T.apiIdempotency.idemKey, idemKey))!)!;
    if (row.bodyHash !== hash) throw new ApiError(422, "idempotencyConflict", API_ERR.idempotencyConflict);
    if (row.status === null) throw new ApiError(409, "idempotencyInFlight", API_ERR.idempotencyInFlight);
    return { kind: "replay", status: row.status, body: row.response ? JSON.parse(row.response) : null } as const;
  });
}

// Response kept, except on a transient error (rate limit, internal or provider error): a new attempt starts
// over. An uncertain outcome (keep: the email may have gone out) is always kept: a new attempt never resends the email.
export function idempotencyFinish(ctx: Ctx, keyId: string, idemKey: string, status: number, body: unknown, keep = false) {
  const where = and(eq(T.apiIdempotency.keyId, keyId), eq(T.apiIdempotency.idemKey, idemKey))!;
  if (!keep && (status === 429 || status >= 500)) ctx.scope.delete(T.apiIdempotency, where);
  else ctx.scope.update(T.apiIdempotency, { status, response: JSON.stringify(body ?? null) }, where);
}

// ---------- Cursor pagination ----------

function encodeCursor(after: string): string {
  return Buffer.from(JSON.stringify({ a: after }), "utf8").toString("base64url");
}

function decodeCursor(cursor: string | undefined): string | null {
  if (!cursor) return null;
  try {
    const v = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { a?: unknown };
    if (typeof v.a !== "string") throw new Error();
    return v.a;
  } catch {
    throw new ApiError(400, "invalidCursor", API_ERR.invalidCursor);
  }
}

// Page of a list sorted by a unique key (ascending order of `keyOf`).
export function paginate<T>(items: T[], keyOf: (t: T) => string, cursor: string | undefined, limit: number | undefined) {
  const after = decodeCursor(cursor);
  const size = Math.min(API.pageMax, Math.max(1, Math.floor(Number(limit) || API.pageDefault)));
  const sorted = [...items].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0));
  const rest = after === null ? sorted : sorted.filter((t) => keyOf(t) > after);
  const data = rest.slice(0, size);
  const more = rest.length > size;
  return { data, nextCursor: more && data.length ? encodeCursor(keyOf(data[data.length - 1])) : null };
}
