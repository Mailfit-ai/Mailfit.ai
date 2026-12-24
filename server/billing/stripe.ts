import crypto from "node:crypto";
import { BILLING } from "../../shared/config.js";

// Minimal Stripe API client (REST, application/x-www-form-urlencoded bodies), without the SDK.
// API version pinned by BILLING.apiVersion. Every write carries an idempotency key.
// The secret key never leaves this object: not in logs, not in error messages.

export type StripeMode = "test" | "live";

export class StripeError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
    public type?: string,
  ) {
    super(message);
  }
}

// A key's mode, read from its prefix (sk_test_, rk_test_, sk_live_, rk_live_). null: unreadable key.
export function keyMode(key: string | null | undefined): StripeMode | null {
  const k = String(key ?? "");
  if (/^(sk|rk)_test_/.test(k)) return "test";
  if (/^(sk|rk)_live_/.test(k)) return "live";
  return null;
}

type Params = Record<string, unknown>;

// Stripe-style parameter encoding: a[b][0][c]=x.
function encodeForm(params: Params, prefix = ""): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (v === null) out.push(`${encodeURIComponent(key)}=`);
    else if (Array.isArray(v)) {
      v.forEach((item, i) => {
        if (item !== null && typeof item === "object") out.push(...encodeForm(item as Params, `${key}[${i}]`));
        else out.push(`${encodeURIComponent(`${key}[${i}]`)}=${encodeURIComponent(String(item))}`);
      });
    } else if (typeof v === "object") out.push(...encodeForm(v as Params, key));
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return out;
}

export class StripeClient {
  readonly mode: StripeMode;
  constructor(
    private secretKey: string,
    private fetchFn: typeof fetch = globalThis.fetch,
  ) {
    const mode = keyMode(secretKey);
    if (!mode) throw new Error("Clé Stripe illisible : elle doit commencer par sk_test_, sk_live_, rk_test_ ou rk_live_.");
    this.mode = mode;
  }

  async request<T = any>(method: "GET" | "POST" | "DELETE", path: string, params: Params = {}, idempotencyKey?: string): Promise<T> {
    const body = encodeForm(params).join("&");
    const url = `${BILLING.apiBase}${path}${method === "GET" && body ? `?${body}` : ""}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.secretKey}`,
      "Stripe-Version": BILLING.apiVersion,
    };
    if (method === "POST") {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      headers["Idempotency-Key"] = idempotencyKey ?? crypto.randomUUID();
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), BILLING.requestTimeoutMs);
    let res: Response;
    try {
      res = await this.fetchFn(url, { method, headers, body: method === "POST" ? body : undefined, signal: ctrl.signal });
    } catch (e) {
      throw new StripeError(`Stripe ne répond pas (${(e as Error).name}).`, 503);
    } finally {
      clearTimeout(timer);
    }
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const err = json?.error ?? {};
      throw new StripeError(String(err.message ?? `Stripe : erreur ${res.status}`), res.status, err.code, err.type);
    }
    return json as T;
  }

  get<T = any>(path: string, params?: Params) {
    return this.request<T>("GET", path, params);
  }
  post<T = any>(path: string, params: Params, idempotencyKey?: string) {
    return this.request<T>("POST", path, params, idempotencyKey);
  }
}

// ---------- Webhook signature ----------
// Stripe-Signature header: "t=<timestamp>,v1=<signature>[,v1=...]". The signature is the HMAC-SHA256,
// keyed with the webhook endpoint secret, of "<timestamp>.<raw body>".

export function signPayload(payload: string, secret: string, timestamp: number): string {
  const sig = crypto.createHmac("sha256", secret).update(`${timestamp}.${payload}`, "utf8").digest("hex");
  return `t=${timestamp},v1=${sig}`;
}

export function verifySignature(
  payload: string,
  header: string | undefined,
  secret: string,
  nowSeconds: number,
  tolerance: number = BILLING.webhookToleranceSeconds,
): boolean {
  if (!header || !secret) return false;
  const parts = header.split(",").map((p) => p.trim().split("="));
  const t = Number(parts.find(([k]) => k === "t")?.[1]);
  const sigs = parts.filter(([k]) => k === "v1").map(([, v]) => v ?? "");
  if (!Number.isFinite(t) || !sigs.length) return false;
  if (Math.abs(nowSeconds - t) > tolerance) return false;
  const expected = crypto.createHmac("sha256", secret).update(`${t}.${payload}`, "utf8").digest();
  return sigs.some((s) => {
    const got = Buffer.from(s, "hex");
    return got.length === expected.length && crypto.timingSafeEqual(got, expected);
  });
}
