import type { World } from "./world.js";

// API and MCP: calls to /v1 and /mcp with an API key, without a cookie or a browser origin.

export interface ApiCall {
  status: number;
  json: any;
  headers: Record<string, any>;
}

export function apiClient(world: World, key: string | null, opts: { ip?: string } = {}) {
  async function call(method: string, url: string, body?: unknown, extra: Record<string, string> = {}): Promise<ApiCall> {
    const res = await world.app.inject({
      method: method as any,
      url,
      ...(opts.ip ? { remoteAddress: opts.ip } : {}),
      headers: {
        ...(key ? { authorization: `Bearer ${key}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...extra,
      },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });
    let json: any = null;
    try {
      json = res.body ? JSON.parse(res.body) : null;
    } catch {
      json = res.body;
    }
    return { status: res.statusCode, json, headers: res.headers };
  }
  return {
    call,
    async ok(method: string, url: string, body?: unknown, extra: Record<string, string> = {}) {
      const r = await call(method, url, body, extra);
      if (r.status >= 400) throw new Error(`${method} ${url} : ${r.status} ${JSON.stringify(r.json)}`);
      return r.json;
    },
  };
}

// MCP client from the official SDK plugged into app.inject (no port opened).
export function injectFetch(world: World): typeof fetch {
  return (async (input: any, init: RequestInit = {}) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const headers: Record<string, string> = {};
    new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined)).forEach((v, k) => (headers[k] = v));
    const body = init.body ?? (input instanceof Request ? await input.text() : undefined);
    const res = await world.app.inject({
      method: (init.method ?? "GET") as any,
      url: url.pathname + url.search,
      headers,
      ...(body ? { payload: String(body) } : {}),
    });
    const out = new Headers();
    for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) out.set(k, Array.isArray(v) ? v.join(", ") : String(v));
    return new Response(res.statusCode === 204 || res.statusCode === 202 ? null : res.body, { status: res.statusCode, headers: out });
  }) as typeof fetch;
}
