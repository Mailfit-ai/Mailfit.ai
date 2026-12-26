import http from "node:http";
import dns from "node:dns";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { brokenLinks, clearLinkCache } from "../server/sending/checks.js";
import { assertPublicHost } from "../server/security/hosts.js";
import { fetchPublic } from "../server/security/safe-fetch.js";

// Secrets, data, injections: checking links before the send.
// Redirects followed by hand and checked again, connection to the checked IP address (server/security/safe-fetch.ts).

const servers: http.Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  clearLinkCache();
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

function listen(handler: http.RequestListener): Promise<number> {
  const s = http.createServer(handler);
  servers.push(s);
  return new Promise((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));
}

describe("SSRF: checking a newsletter's links (send/checks.ts brokenLinks)", () => {
  it("a redirect to an internal address is checked again and refused", async () => {
    // "Internal": a service only the machine itself can reach (on AWS: 169.254.169.254, the Node API, etc.).
    const hits: string[] = [];
    const internal = await listen((req, res) => {
      hits.push(req.url ?? "");
      res.end("ami-id");
    });
    // The check does refuse the internal address directly...
    await expect(assertPublicHost("127.0.0.1")).rejects.toThrow();
    // ... and an accepted host that answers 302 to it no longer leads there: the new address is checked again.
    // ("localhost" is allowed here only to play the role of the attacker's public site.)
    const redirector = await listen((_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${internal}/latest/meta-data/` });
      res.end();
    });
    const out = await brokenLinks([`http://localhost:${redirector}/clic`], {
      fetch: globalThis.fetch,
      now: () => new Date(),
      allowPrivateHosts: ["localhost"],
    });
    expect(hits).toEqual([]);
    // The link is reported unreachable: no more oracle on the status of the internal service.
    expect(out).toEqual([{ url: `http://localhost:${redirector}/clic`, status: "injoignable" }]);
  });

  it("the connection goes to the address checked at that very moment (no DNS rebinding)", async () => {
    const hits: string[] = [];
    const internal = await listen((req, res) => {
      hits.push(req.url ?? "");
      res.end("ok");
    });
    // The check sees a public address (first round of the attacker's DNS)...
    vi.spyOn(dns.promises, "lookup").mockResolvedValue([{ address: "93.184.216.34", family: 4 }] as any);
    // ... the connection redoes the check on the address it is about to reach (internal) and stops.
    const out = await brokenLinks([`http://localhost:${internal}/interne`], { fetch: globalThis.fetch, now: () => new Date(), allowPrivateHosts: [] });
    expect(hits).toEqual([]);
    expect(out).toEqual([{ url: `http://localhost:${internal}/interne`, status: "injoignable" }]);
  });

  it("outgoing webhooks, same path (no redirect followed, no rebinding)", async () => {
    const hits: string[] = [];
    const internal = await listen((req, res) => {
      hits.push(req.url ?? "");
      res.end("ok");
    });
    const redirector = await listen((_req, res) => {
      res.writeHead(307, { location: `http://127.0.0.1:${internal}/interne` });
      res.end();
    });
    const o = { method: "POST", body: "{}", timeoutMs: 3000, maxRedirects: 0 };
    // Redirect: returned as is, never followed.
    expect((await fetchPublic(globalThis.fetch, `http://localhost:${redirector}/hook`, { ...o, allow: ["localhost"] })).status).toBe(307);
    // Rebinding: refused at connection time.
    vi.spyOn(dns.promises, "lookup").mockResolvedValue([{ address: "93.184.216.34", family: 4 }] as any);
    await expect(fetchPublic(globalThis.fetch, `http://localhost:${internal}/hook`, o)).rejects.toThrow();
    expect(hits).toEqual([]);
  });
});
