import type { ConnectorDeps } from "../../server/connectors/types.js";

// Simulated fetch: the responses are modeled on each provider's official documentation.
export type Handler = (url: URL, init: RequestInit) => { status?: number; body: unknown };

export function mockFetch(handler: Handler) {
  const calls: { url: URL; init: RequestInit; body: any }[] = [];
  const fn = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, init, body });
    const { status = 200, body: out } = handler(url, init);
    return new Response(out === undefined ? null : JSON.stringify(out), { status });
  }) as typeof fetch;
  // Rate-limit waits and retry waits are instant in the tests.
  const deps: ConnectorDeps = { fetch: fn, now: () => new Date("2026-12-21T00:00:00Z"), sleep: async () => {} };
  return { deps, calls };
}

export const header = (init: RequestInit, name: string) => (init.headers as Record<string, string>)[name];
