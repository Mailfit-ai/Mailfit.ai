import http from "node:http";
import https from "node:https";
import { assertPublicHost, BlockedHostError, safeLookup } from "./hosts.js";

// Outgoing request to an address supplied by a client (links of a newsletter, outgoing webhooks).
// Protections: http(s) only, no credentials in the address, public host checked before each hop,
// redirects followed by hand (each new address is checked again), and the connection is made to the IP address
// checked at the very moment of connecting (safeLookup: no second resolution that would change the address).
//
// The real network goes through node:http with safeLookup. A replaced fetch (tests) receives the same hops, one by one,
// with redirect: "manual".

export interface PublicFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
  // 0: no redirect followed (the 3xx status is returned as is).
  maxRedirects: number;
  allow?: string[];
  // Read the response body (a shop's API), at most maxBytes: beyond that, the request is cut and refused.
  readBody?: { maxBytes: number };
}

export interface PublicFetchResult {
  status: number;
  url: string;
  // Present only with readBody.
  body?: string;
  headers?: Record<string, string>;
}

export class BodyTooLargeError extends Error {}

function checkUrl(url: URL) {
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new BlockedHostError(url.protocol);
  if (url.username || url.password) throw new BlockedHostError(url.hostname);
}

type HopResult = { status: number; location: string | null; body?: string; headers?: Record<string, string> };

function nodeRequest(url: URL, o: PublicFetchOptions): Promise<HopResult> {
  const lib = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(
      url,
      { method: o.method ?? "GET", lookup: safeLookup(o.allow ?? []) as any, headers: o.headers ?? {}, timeout: o.timeoutMs },
      (res) => {
        const status = res.statusCode ?? 0;
        const location = status >= 300 && status < 400 && res.headers.location ? String(res.headers.location) : null;
        if (!o.readBody || location) {
          // Only the status matters: the body is not read.
          res.resume();
          resolve({ status, location });
          res.destroy();
          return;
        }
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > o.readBody!.maxBytes) {
            req.destroy(new BodyTooLargeError(url.hostname));
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => resolve({ status, location: null, body: Buffer.concat(chunks).toString("utf8"), headers }));
        res.on("error", reject);
      },
    );
    const timeoutError = () => Object.assign(new Error("délai dépassé"), { name: "TimeoutError" });
    const timer = setTimeout(() => req.destroy(timeoutError()), o.timeoutMs);
    req.on("timeout", () => req.destroy(timeoutError()));
    req.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    req.on("close", () => clearTimeout(timer));
    if (o.body !== undefined) req.write(o.body);
    req.end();
  });
}

export async function fetchPublic(fetchImpl: typeof fetch, raw: string, o: PublicFetchOptions): Promise<PublicFetchResult> {
  let url = new URL(raw);
  const real = fetchImpl === globalThis.fetch;
  for (let hop = 0; ; hop++) {
    checkUrl(url);
    await assertPublicHost(url.hostname, o.allow ?? []);
    let hopResult: HopResult;
    if (real) hopResult = await nodeRequest(url, o);
    else {
      const res = await fetchImpl(url.toString(), {
        method: o.method ?? "GET",
        headers: o.headers,
        body: o.body,
        redirect: "manual",
        signal: AbortSignal.timeout(o.timeoutMs),
      });
      const status = res.status;
      const location = status >= 300 && status < 400 ? res.headers.get("location") : null;
      hopResult = { status, location };
      if (o.readBody && !location) {
        const body = await res.text();
        if (Buffer.byteLength(body) > o.readBody.maxBytes) throw new BodyTooLargeError(url.hostname);
        hopResult.body = body;
        hopResult.headers = Object.fromEntries([...res.headers.entries()].map(([k, v]) => [k.toLowerCase(), v]));
      }
    }
    const { status, location } = hopResult;
    if (!location || hop >= o.maxRedirects)
      return { status, url: url.toString(), ...(o.readBody ? { body: hopResult.body ?? "", headers: hopResult.headers ?? {} } : {}) };
    url = new URL(location, url);
  }
}
