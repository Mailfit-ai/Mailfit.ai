// Current time and dates in the form the database stores them (ISO 8601, UTC).
export const nowIso = (): string => new Date().toISOString();

// Day of a date in UTC (YYYY-MM-DD).
export const isoDate = (d: Date): string => d.toISOString().slice(0, 10);

// Waits ms milliseconds (the connectors and the send loops take it from their dependencies, instant in tests).
export const sleep = (ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms));

// Current time read from the clock of the dependencies (simulated in tests and in the demo).
export const clockIso = (ctx: { deps: { now(): Date } }): string => ctx.deps.now().toISOString();

// A Unix time in seconds (Stripe) as ISO 8601; nothing (0, null) gives null.
export const isoFromSeconds = (seconds: number | null | undefined): string | null => (seconds ? new Date(seconds * 1000).toISOString() : null);
