import { ConnectorError, type Config, type OutgoingEmail } from "../types.js";

// Shared tools for the direct-send connectors never tried on a real account (unverified) (Postmark, SendGrid, Mailgun, Mailjet).
//
// Error classification rule, the same for all four (and for Amazon SES, server/sending/engine.ts):
// - clear refusal (4xx except 429: key, permission, domain, address): failure with no retry; "account" when the whole
//   account is affected (the send pauses, the recipients keep their place), "recipient" otherwise;
// - 429 (and 420 at Mailgun): transient, the engine waits then resumes;
// - 5xx, timeout, connection cut: "timeout", so UNCERTAIN. None of these four providers has an
//   idempotency key: the request may have gone through, it is never redone automatically.

// "Name" <address> or address alone (form produced by fromHeader in server/sending/service.ts).
export function parseAddress(raw: string): { email: string; name?: string } {
  const m = /^\s*(?:"?([^"<]*?)"?\s*)?<([^<>\s]+@[^<>\s]+)>\s*$/.exec(raw);
  if (m) return { email: m[2], ...(m[1]?.trim() ? { name: m[1].trim() } : {}) };
  return { email: raw.trim() };
}

// Newsletter of a send: the engine's idempotency key is "<newsletter>:<address>". Test sends and
// transactional templates have other keys: null (no tag, no deduplication at the provider).
export function newsletterRef(msg: Pick<OutgoingEmail, "idempotencyKey" | "to">): string | null {
  const suffix = `:${msg.to}`;
  if (!msg.idempotencyKey.endsWith(suffix)) return null;
  const ref = msg.idempotencyKey.slice(0, -suffix.length);
  return /^[A-Za-z0-9_-]{1,64}$/.test(ref) ? ref : null;
}

// One-click unsubscribe headers (RFC 8058) to our hosted page.
export function unsubscribeHeaders(msg: Pick<OutgoingEmail, "listUnsubscribe">): Record<string, string> | undefined {
  return msg.listUnsubscribe ? { "List-Unsubscribe": `<${msg.listUnsubscribe}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } : undefined;
}

export function manualRate(config: Config, fallback: number): number {
  const manual = Number(config.maxPerSecond);
  return manual > 0 ? manual : fallback;
}

// Shared classification of a send error. accountCodes: provider codes that affect the whole account.
export function classifySend(e: unknown, opts: { accountCodes?: (code: string) => boolean; rateStatuses?: number[] } = {}): unknown {
  if (!(e instanceof ConnectorError)) return e;
  const status = e.status ?? 0;
  if (e.kind === "timeout") return e;
  if (status >= 500) {
    // Provider outage: maybe sent, never resent automatically.
    e.kind = "timeout";
    e.reason = "unavailable";
    return e;
  }
  if (status === 429 || (opts.rateStatuses ?? []).includes(status)) {
    e.kind = "transient";
    e.reason = e.reason === "quota" ? "quota" : "rate";
    return e;
  }
  if (status === 401) {
    e.kind = "account";
    e.reason = "credentials";
    return e;
  }
  if (status === 403) {
    e.kind = "account";
    e.reason = "permissions";
    return e;
  }
  if (e.code && opts.accountCodes?.(e.code)) {
    e.kind = "account";
    return e;
  }
  if (status >= 400) e.kind = "recipient";
  return e;
}
