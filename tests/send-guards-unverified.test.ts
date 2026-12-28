import { afterEach, describe, expect, it } from "vitest";
import { DemoProvider } from "../server/ai/provider.js";
import { encryptJson } from "../server/security/crypto.js";
import { waitForRunner } from "../server/sending/service.js";
import type { Config } from "../server/connectors/types.js";
import { EXAMPLE } from "../shared/config.js";
import { platformSpec } from "../shared/integrations.js";
import { makeWorld, type Client, type World } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";

// The seven sending tools opened to everyone on 22/12/2026, never tried on a real account: through the real path
// (routes, preparation, engine), same safeguards as the others. Simulated responses; no network call.
// - confirmation and confirmed number of recipients required, with no write at the provider before that;
// - exclusions applied before the send (at launch, and at each resume in campaign mode);
// - direct send: a single recipient per request, never the same one twice.

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

interface Req {
  method: string;
  url: URL;
  body: any;
}

interface Tool {
  id: string;
  config: Config;
  // Direct send: recipient(s) of a send request (null: it is not a send).
  to?: (r: Req) => string[] | null;
  // Simulated response. phase 1: the list is not created (429); phase 2: it is created, the import is refused (403).
  answer: (r: Req, phase: number) => Response;
}

const EMAILS = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const emailsIn = (body: unknown) =>
  (body instanceof FormData ? [...body.entries()].map(([, v]) => String(v)).join(" ") : JSON.stringify(body ?? "")).match(EMAILS) ?? [];

let n = 0;
const TOOLS: Tool[] = [
  {
    id: "postmark",
    config: { serverToken: "pm", messageStream: "broadcast" },
    to: (r) => (r.url.pathname === "/email" ? [r.body.To] : null),
    answer: (r) =>
      r.method === "POST"
        ? json({ To: r.body.To, MessageID: `pm-${++n}`, ErrorCode: 0 })
        : r.url.pathname.endsWith("/suppressions/dump")
          ? json({ Suppressions: [] })
          : r.url.pathname === "/server"
            ? json({ DeliveryType: "Live", TrackOpens: true, TrackLinks: "HtmlAndText" })
            : json({}, 404),
  },
  {
    id: "sendgrid",
    config: { apiKey: "SG.x", region: "global" },
    to: (r) => (r.url.pathname === "/v3/mail/send" ? r.body.personalizations.flatMap((p: any) => p.to.map((t: any) => t.email)) : null),
    answer: (r) => (r.method === "POST" ? new Response(null, { status: 202, headers: { "x-message-id": `sg-${++n}` } }) : json({}, 404)),
  },
  {
    id: "mailgun",
    config: { apiKey: "key", domain: EXAMPLE.domain, region: "eu" },
    to: (r) => (r.url.pathname.endsWith("/messages") ? (r.body as FormData).getAll("to").map(String) : null),
    answer: (r) => (r.method === "POST" ? json({ id: `<mg-${++n}@${EXAMPLE.domain}>`, message: "Queued" }) : json({}, 404)),
  },
  {
    id: "mailjet",
    config: { apiKey: "mj", secretKey: "mjs" },
    to: (r) => (r.url.pathname === "/v3.1/send" ? r.body.Messages.flatMap((m: any) => m.To.map((t: any) => t.Email)) : null),
    answer: (r) => (r.method === "POST" ? json({ Messages: [{ Status: "success", To: [{ MessageID: String(++n) }] }] }) : json({}, 404)),
  },
  {
    id: "klaviyo",
    config: { apiKey: "pk_test" },
    answer: (r, phase) => {
      if (r.url.pathname === "/api/lists" && r.method === "GET") return json({ data: [] });
      if (r.url.pathname === "/api/lists" && r.method === "POST")
        return phase === 1 ? json({ errors: [{ code: "throttled" }] }, 429) : json({ data: { id: "LST1" } }, 201);
      if (r.url.pathname === "/api/profile-bulk-import-jobs") return json({ errors: [{ code: "permission_denied" }] }, 403);
      return json({ errors: [{ code: "not_found" }] }, 404);
    },
  },
  {
    id: "activecampaign",
    config: { apiUrl: "https://compte.api-us1.com", apiKey: "k", listId: "1" },
    answer: (r, phase) => {
      if (r.url.pathname === "/api/3/lists" && r.method === "POST") return phase === 1 ? json({ message: "Too many" }, 429) : json({ list: { id: "7" } }, 201);
      if (r.url.pathname === "/api/3/import/bulk_import") return json({ message: "Forbidden" }, 403);
      return json({ message: "No Result found" }, 404);
    },
  },
  {
    id: "customerio",
    config: { appApiKey: "sk", siteId: "site", trackApiKey: "trk", region: "eu" },
    answer: (r, phase) => {
      if (r.url.pathname === "/v1/segments" && r.method === "POST")
        return phase === 1 ? json({ errors: [{ detail: "rate" }] }, 429) : json({ segment: { id: 12 } });
      if (r.url.pathname === "/api/v1/segments/12/add_customers") return json({ meta: { error: "forbidden" } }, 403);
      return json({ errors: [{ detail: "not found" }] }, 404);
    },
  },
];

let world: World;
afterEach(async () => world?.close());

function fakeFor(tool: Tool) {
  const reqs: Req[] = [];
  const state = { phase: 1 };
  const fn = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const body = init.body instanceof FormData ? init.body : init.body ? JSON.parse(String(init.body)) : null;
    const r = { method: String(init.method ?? "GET").toUpperCase(), url, body };
    reqs.push(r);
    return tool.answer(r, state.phase);
  }) as typeof fetch;
  return { fn, reqs, state, writes: () => reqs.filter((r) => r.method !== "GET") };
}

async function ready(fetch: typeof globalThis.fetch, tool: Tool) {
  world = await makeWorld({ ai: new DemoProvider(fixtures()), deps: { fetch } });
  const c = world.client();
  await c.register("owner@example.com", { name: "Exemple SAS" });
  await c.ok("POST", "/api/onboarding/example");
  await c.ok("POST", "/api/brand/proposal/accept");
  const acc = await c.ok("GET", "/api/account");
  world.db.$client
    .prepare("UPDATE connections SET provider = ?, config_enc = ? WHERE workspace_id = ? AND kind = 'platform'")
    .run(tool.id, encryptJson(tool.config, world.services.masterKey), acc.workspace.id);
  const source = (await c.ok("GET", "/api/connections?kind=source"))[0];
  await c.ok("PUT", "/api/subscribers/rule", { connectionId: source.id });
  return c;
}

async function newsletter(c: Client) {
  const nl = await c.ok("POST", "/api/newsletters", { name: "Décembre" });
  await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "On annonce les modèles partagés et l'export." });
  await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Oui, inclus dans l'offre Équipe. 30 est juste." });
  await c.ok("POST", `/api/newsletters/${nl.id}/versions/actifs/figures`, { figures: ["30"] });
  return nl.id as string;
}

const rowOf = (nl: string, email: string) =>
  world.db.$client.prepare("SELECT status FROM sends WHERE newsletter_id = ? AND email = ?").get(nl, email) as { status: string } | undefined;

describe.each(TOOLS.map((t) => [t.id, t] as const))("%s: send safeguards through the real path", (_id, tool) => {
  it("confirmation and confirmed number required; exclusions applied; never two sends to the same contact", { timeout: 120_000 }, async () => {
    expect(platformSpec(tool.id)!.unverified).toBe(true);
    const f = fakeFor(tool);
    const c = await ready(f.fn, tool);
    const id = await newsletter(c);
    // A contact who would receive the newsletter is excluded before the launch: the displayed number drops by one.
    const initial = (await c.ok("GET", `/api/newsletters/${id}/preflight`)).recipientCount as number;
    const candidates = (world.db.$client.prepare("SELECT email FROM source_records ORDER BY email LIMIT 50").all() as { email: string }[]).map((r) => r.email);
    let first = "";
    for (const email of candidates) {
      await c.ok("POST", "/api/exclusions", { kind: "email", values: [email] });
      if ((await c.ok("GET", `/api/newsletters/${id}/preflight`)).recipientCount === initial - 1) {
        first = email;
        break;
      }
      const ex = (await c.ok("GET", "/api/exclusions")).find((x: any) => x.value === email);
      await c.ok("DELETE", `/api/exclusions/${ex.id}`);
    }
    expect(first).not.toBe("");
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect(pf.problems).toEqual([]);
    // Without confirmation, or with a number other than the displayed one: refused, nothing is written at the provider.
    expect((await c.call("POST", `/api/newsletters/${id}/send`, { expectedCount: pf.recipientCount })).status).toBe(400);
    expect((await c.call("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount + 1 })).status).toBe(409);
    expect(f.writes()).toEqual([]);
    await c.ok("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    await waitForRunner(id);
    // Excluded before the launch: removed from the frozen list (no row) or a "skipped" row, never sent.
    expect([undefined, "skipped"]).toContain(rowOf(id, first)?.status);
    if (tool.to) {
      // Direct send: one address per request, each recipient only once, never the excluded one.
      const sent = f
        .writes()
        .map((r) => tool.to!(r))
        .filter((x): x is string[] => !!x);
      expect(sent.every((x) => x.length === 1)).toBe(true);
      const flat = sent.flat();
      expect(new Set(flat).size).toBe(flat.length);
      expect(flat).not.toContain(first);
      expect(flat.length).toBe(pf.recipientCount);
      expect((world.db.$client.prepare("SELECT COUNT(*) AS n FROM sends WHERE newsletter_id = ? AND status = 'sent'").get(id) as { n: number }).n).toBe(
        flat.length,
      );
      return;
    }
    // Campaign mode: the list was not created (429), send paused, nothing imported.
    expect(f.writes().some((r) => emailsIn(r.body).length > 0)).toBe(false);
    expect((await c.ok("GET", `/api/newsletters/${id}`)).status).toBe("paused");
    // A second person, among the frozen recipients, is excluded during the pause: the resume never adds them
    // to the list.
    const second = (
      world.db.$client.prepare("SELECT email FROM sends WHERE newsletter_id = ? AND status = 'delegated' ORDER BY email LIMIT 1").get(id) as { email: string }
    ).email;
    await c.ok("POST", "/api/exclusions", { kind: "email", values: [second] });
    f.state.phase = 2;
    const before = f.reqs.length;
    await c.ok("POST", `/api/newsletters/${id}/resume`, {});
    await waitForRunner(id);
    const imported = f.reqs.slice(before).flatMap((r) => emailsIn(r.body));
    expect(imported.length).toBeGreaterThan(0);
    expect(imported).not.toContain(first);
    expect(imported).not.toContain(second);
    expect(rowOf(id, second)?.status).toBe("skipped");
    // The import refused (403): no send order is ever given.
    expect(f.reqs.some((r) => /send-jobs|\/enable$|\/send$/.test(r.url.pathname))).toBe(false);
  });
});
