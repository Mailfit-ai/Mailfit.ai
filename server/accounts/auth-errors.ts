import { AUTH_ERRORS } from "../../shared/messages.js";

// Better Auth refusals (in English) rendered in French, by code. An unknown code gets a generic message,
// never the English text.

export function authErrorMessage(code: string, minutes?: number): string {
  const m = AUTH_ERRORS[code] ?? AUTH_ERRORS.fallback;
  return m.replace("{minutes}", String(minutes ?? 1));
}

// Better Auth X-Retry-After header (seconds): minutes rounded up, at least 1.
export function authRetryMinutes(header: string | null): number {
  const sec = Number(header);
  return Number.isFinite(sec) && sec > 0 ? Math.max(1, Math.ceil(sec / 60)) : 1;
}

// Body of a Better Auth error response: { code, message } (or plain text for rate limiting).
export function translateAuthBody(text: string, status: number, minutes: number): string {
  let body: { code?: string; message?: string } = {};
  try {
    body = JSON.parse(text);
  } catch {
    body = {};
  }
  const code = body.code ?? (status === 429 ? "TOO_MANY_REQUESTS" : "");
  const message = authErrorMessage(code, minutes);
  return JSON.stringify({ ...body, code: code || undefined, message, error: message });
}
