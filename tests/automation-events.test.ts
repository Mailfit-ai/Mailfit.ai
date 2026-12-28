import { afterEach, describe, expect, it } from "vitest";
import { Client as McpClient, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { DemoProvider } from "../server/ai/provider.js";
import { createEnrichRuntime, readEnrichEnv } from "../server/enrich/service.js";
import { simulatedLead } from "../server/enrich/provider.js";
import { enrichIdle, runEnrichQueue } from "../server/enrich/runner.js";
import { addressType } from "../server/enrich/domains.js";
import { enrichContactNow } from "../server/enrich/quick.js";
import { systemContext } from "../server/accounts/service.js";
import { buildPosthogEventsQuery, posthogEvents, stripeEvents, type SourceRow } from "../server/automation/sources.js";
import { API, AUTOMATION } from "../shared/config.js";
import { makeWorld, type Client, type World } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";
import { apiClient, injectFetch } from "./helpers/api.js";

// Workflows, batch 2: events (API, MCP, Stripe, PostHog, internal), turning on a source without replaying the
// past, deduplication; added on 23/12: shared address type, enrichment of one contact (fast lane),
// automatic enrichment of new contacts, suggestion, plan cap. No real network call.

let world: World;
afterEach(async () => {
  await enrichIdle();
  await world?.close();
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const offline = (async () => json({}, 404)) as unknown as typeof fetch;

let clock = Date.parse("2026-12-23T10:00:00Z");
const now = () => new Date(clock);

async function ready(o: { feature?: boolean } = {}) {
  clock = Date.parse("2026-12-23T10:00:00Z");
  world = await makeWorld({
    ai: new DemoProvider(fixtures()),
    deps: { fetch: offline, now },
    runtime: { featuresForce: o.feature === false ? [] : ["automation"] },
  });
  const c = world.client();
  await c.register("owner@societe-exemple.fr", { name: "Société Exemple" });
  await c.ok("POST", "/api/onboarding/example");
  const acc = await c.ok("GET", "/api/account");
  return { c, acc };
}

async function key(c: Client, scopes: string[]) {
  return (await c.ok("POST", "/api/api-keys", { name: "Produit", scopes })).key as string;
}

const ws = (acc: any) => acc.workspace.id as string;
const ctxOf = (acc: any) => systemContext(world.services, ws(acc), "system")!;

describe("events through the API", () => {
  it("feature off (free plan): 403 planRequired everywhere, MCP tool refused", async () => {
    const { c } = await ready({ feature: false });
    const k = await key(c, ["lecture", "ecriture"]);
    const api = apiClient(world, k);
    expect((await api.call("POST", "/v1/events", { name: "user.signed_up", email: "jeanne@atelier.example" })).json.error.code).toBe("planRequired");
    expect((await c.call("GET", "/api/automation/events")).status).toBe(403);
    const client = new McpClient({ name: "test", version: "1.0.0" }, { versionNegotiation: { mode: "legacy" } });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${world.services.runtime.publicUrl}${API.mcpPath}`), {
        fetch: injectFetch(world),
        requestInit: { headers: { authorization: `Bearer ${k}` } },
      }),
    );
    const refused: any = await client.callTool({ name: "mailfit_track_event", arguments: { name: "user.signed_up", email: "jeanne@atelier.example" } });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused)).toContain("planRequired");
    await client.close();
  });

  it('an "Événements" key emits; the person enters without being subscribed; duplicates; dates', async () => {
    const { c, acc } = await ready();
    const api = apiClient(world, await key(c, ["evenements"]));
    const r = await api.call("POST", "/v1/events", {
      name: "user.signed_up",
      email: "Jeanne@Atelier-Lumiere.example",
      properties: { plan: "free", nested: { a: 1 } },
      traits: { prenom: "Jeanne" },
      dedupKey: "u_1",
    });
    expect(r.status).toBe(202);
    expect(r.json).toMatchObject({ duplicate: false, personCreated: true });
    // Not subscribed (empty address book for her), but known (contacts received through the API).
    expect(world.db.$client.prepare("SELECT COUNT(*) AS n FROM contacts WHERE email = ?").get("jeanne@atelier-lumiere.example")).toEqual({ n: 0 });
    expect(
      JSON.parse((world.db.$client.prepare("SELECT attrs FROM api_contacts WHERE email = ?").get("jeanne@atelier-lumiere.example") as { attrs: string }).attrs),
    ).toEqual({ prenom: "Jeanne" });
    // Same identifier: a single row.
    const again = await api.ok("POST", "/v1/events", { name: "user.signed_up", email: "jeanne@atelier-lumiere.example", dedupKey: "u_1" });
    expect(again).toMatchObject({ duplicate: true, id: r.json.id, personCreated: false });
    // Without an identifier: same name, same person, same properties within the minute = the same event.
    const a = await api.ok("POST", "/v1/events", { name: "project.created", email: "jeanne@atelier-lumiere.example", properties: { n: 1 } });
    const b = await api.ok("POST", "/v1/events", { name: "project.created", email: "jeanne@atelier-lumiere.example", properties: { n: 1 } });
    expect(b).toMatchObject({ duplicate: true, id: a.id });
    // Date in the future: the receipt time prevails; a past date is kept.
    const fut = await api.ok("POST", "/v1/events", { name: "x.future", email: "jeanne@atelier-lumiere.example", occurredAt: "2027-01-10T00:00:00Z" });
    expect(fut.occurredAt).toBe(now().toISOString());
    const old = await api.ok("POST", "/v1/events", { name: "x.past", email: "jeanne@atelier-lumiere.example", occurredAt: "2026-12-20T00:00:00Z" });
    expect(old.occurredAt).toBe("2026-12-20T00:00:00.000Z");
    // Refusals: name, address, permission.
    expect((await api.call("POST", "/v1/events", { name: "bad<name>", email: "jeanne@atelier-lumiere.example" })).status).toBe(400);
    expect((await api.call("POST", "/v1/events", { name: "ok" })).status).toBe(400);
    expect((await apiClient(world, await key(c, ["lecture"])).call("POST", "/v1/events", { name: "ok", email: "a@b.example" })).status).toBe(403);
    // Screen: names seen and latest events.
    const st = await c.ok("GET", "/api/automation/events");
    expect(st.names.map((n: any) => n.name)).toEqual(expect.arrayContaining(["user.signed_up", "project.created"]));
    // The engine may already have read it (no workflow: no entry).
    expect(["new", "processing", "done"]).toContain(st.recent[0].status);
    expect(st.recent[0].outcome).toEqual([]);
    expect(st.recent.find((e: any) => e.name === "user.signed_up").properties).toEqual({ plan: "free", nested: '{"a":1}' });
    expect(ws(acc)).toBeTruthy();
  });

  it('MCP tool mailfit_track_event ("Modèles" and "Événements" key)', async () => {
    const { c } = await ready();
    const k = await key(c, ["modeles", "evenements"]);
    const client = new McpClient({ name: "test", version: "1.0.0" }, { versionNegotiation: { mode: "legacy" } });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${world.services.runtime.publicUrl}${API.mcpPath}`), {
        fetch: injectFetch(world),
        requestInit: { headers: { authorization: `Bearer ${k}` } },
      }),
    );
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["mailfit_track_event", "mailfit_send_template"]));
    expect(names).not.toContain("mailfit_search_contacts");
    const res: any = await client.callTool({ name: "mailfit_track_event", arguments: { name: "user.signed_up", email: "paul@forge.example", dedupKey: "m1" } });
    expect(JSON.parse(res.content[0].text)).toMatchObject({ duplicate: false });
    const res2: any = await client.callTool({
      name: "mailfit_track_event",
      arguments: { name: "user.signed_up", email: "paul@forge.example", dedupKey: "m1" },
    });
    expect(JSON.parse(res2.content[0].text)).toMatchObject({ duplicate: true });
    await client.close();
  });
});

describe("sources: never the past", () => {
  it("simulated Stripe: the first activation replays nothing; after that, each event once", async () => {
    const { c } = await ready();
    // A fake Stripe event BEFORE activation.
    await c.ok("POST", "/api/automation/dev/emit", { source: "stripe", type: "customer.created", email: "ancien@forge.example" });
    clock += 60_000;
    const on = await c.ok("PUT", "/api/automation/sources/stripe", { enabled: true, events: ["customer.created", "customer.subscription.created"] });
    expect(on.find((s: any) => s.id === "stripe")).toMatchObject({ enabled: true, simulated: true });
    clock += 60_000;
    const first = await c.ok("POST", "/api/automation/sources/stripe/poll");
    expect(first.added).toBe(0);
    // After activation: a new customer.
    clock += 60_000;
    const r = await c.ok("POST", "/api/automation/dev/emit", { source: "stripe", type: "customer.created", email: "nouveau@forge.example" });
    expect(r.polled.added).toBe(1);
    clock += 60_000;
    expect((await c.ok("POST", "/api/automation/sources/stripe/poll")).added).toBe(0);
    const st = await c.ok("GET", "/api/automation/events");
    expect(st.recent.map((e: any) => e.email)).toEqual(["nouveau@forge.example"]);
    expect(st.recent[0].name).toBe("stripe.customer_created");
    // Turned off then back on: what arrived while it was off is not replayed.
    await c.ok("PUT", "/api/automation/sources/stripe", { enabled: false });
    clock += 60_000;
    await c.ok("POST", "/api/automation/dev/emit", { source: "stripe", type: "customer.created", email: "pendant@forge.example" });
    clock += 60_000;
    await c.ok("PUT", "/api/automation/sources/stripe", { enabled: true });
    expect((await c.ok("POST", "/api/automation/sources/stripe/poll")).added).toBe(0);
  });

  it("internal source: nothing from before activation; contact created, open", async () => {
    const { c, acc } = await ready();
    const before = (world.db.$client.prepare("SELECT COUNT(*) AS n FROM send_events WHERE workspace_id = ?").get(ws(acc)) as { n: number }).n;
    await c.ok("PUT", "/api/automation/sources/internal", { enabled: true });
    expect((await c.ok("POST", "/api/automation/sources/internal/poll")).added).toBe(0);
    // Contact created through the contacts API: event right away.
    const api = apiClient(world, await key(c, ["lecture", "ecriture"]));
    await api.ok("POST", "/v1/contacts", { contacts: [{ email: "lea@forge.example" }] });
    // An email opened after activation.
    world.db.$client
      .prepare(
        "INSERT INTO send_events (workspace_id, newsletter_id, cohort_id, email, type, at, provider_event_id) VALUES (?, 'nl_x', 'c1', 'lea@forge.example', 'opened', ?, 'p1')",
      )
      .run(ws(acc), now().toISOString());
    clock += 60_000;
    expect((await c.ok("POST", "/api/automation/sources/internal/poll")).added).toBe(1);
    const st = await c.ok("GET", "/api/automation/events");
    expect(st.recent.map((e: any) => e.name).sort()).toEqual([AUTOMATION.sources.internal.contactCreated, AUTOMATION.sources.internal.opened].sort());
    expect(before).toBeGreaterThanOrEqual(0);
    // The contact picked up at the poll (address book) does not make a second "contact created".
    expect((await c.ok("POST", "/api/automation/sources/internal/poll")).added).toBe(0);
  });
});

const row = (source: string, cursor: string, events: string[] = []): SourceRow => ({
  workspace_id: "ws",
  source,
  connection_id: "cn",
  enabled: 1,
  events: JSON.stringify(events),
  cursor,
  activated_at: cursor,
  last_poll_at: null,
  last_count: 0,
  last_error: null,
});

describe("real readers (simulated network)", () => {
  // Fake Stripe: the list of events from newest to oldest, with types[], created[gt|lte], limit,
  // starting_after (older than) and ending_before (newer than, the closest ones), as in
  // docs.stripe.com/api/pagination.
  function fakeStripe() {
    const events: any[] = [];
    const urls: URL[] = [];
    const order = (a: any, b: any) => b.created - a.created || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
    const fetchFn = (async (u: string) => {
      const url = new URL(u);
      urls.push(url);
      const cus = url.pathname.match(/^\/v1\/customers\/(.+)$/);
      if (cus) return json({ id: cus[1], email: `${cus[1]}@Forge.example` });
      if (url.pathname !== "/v1/events") return json({}, 404);
      const q = url.searchParams;
      const types = q.getAll("types[]");
      const gt = q.get("created[gt]");
      const lte = q.get("created[lte]");
      const limit = Number(q.get("limit") ?? 10);
      const list = events
        .filter((e) => (!types.length || types.includes(e.type)) && (!gt || e.created > Number(gt)) && (!lte || e.created <= Number(lte)))
        .sort(order);
      const ref = (id: string) => events.find((e) => e.id === id)!;
      if (q.get("ending_before")) {
        const x = ref(q.get("ending_before")!);
        const newer = list.filter((e) => order(e, x) < 0);
        return json({ has_more: newer.length > limit, data: newer.slice(-limit) });
      }
      const older = q.get("starting_after") ? list.filter((e) => order(e, ref(q.get("starting_after")!)) > 0) : list;
      return json({ has_more: older.length > limit, data: older.slice(0, limit) });
    }) as unknown as typeof fetch;
    return { events, urls, ctx: { deps: { fetch: fetchFn, now: () => new Date("2026-12-23T12:00:00Z"), sleep: async () => {} } } as any };
  }
  const since = Date.parse("2026-12-23T08:00:00.000Z") / 1000;
  const customer = (id: string, created: number, email: string | null = `${id}@forge.example`) => ({
    id,
    type: "customer.created",
    created,
    data: { object: { id: `cus_${id}`, object: "customer", email } },
  });
  // Poll until exhausted: each pass resumes at the previous one's cursor.
  async function drain(f: ReturnType<typeof fakeStripe>, cursor: string, passes = 20) {
    const seen: string[] = [];
    let empty = 0;
    for (let i = 0; i < passes && empty < 2; i++) {
      const res = await stripeEvents.read(f.ctx, row("stripe", cursor), { apiKey: "rk_test_fake" }, []);
      seen.push(...res.events.map((e) => e.dedupKey.replace("stripe:", "")));
      empty = res.events.length ? 0 : empty + 1;
      cursor = res.cursor;
    }
    return { seen, cursor };
  }

  it("Stripe: tracked types, customer address, properties, chronological order; nothing from before activation", async () => {
    const f = fakeStripe();
    f.events.push(customer("avant", since - 5), customer("meme_seconde", since));
    f.events.push(customer("ana", since + 1), customer("sans", since + 2, null));
    f.events.push({
      id: "sub",
      type: "customer.subscription.created",
      created: since + 3,
      data: {
        object: {
          id: "sub_1",
          object: "subscription",
          customer: "marc",
          status: "trialing",
          items: { data: [{ price: { id: "price_1", nickname: "Équipe", unit_amount: 4900, currency: "eur", recurring: { interval: "month" } } }] },
        },
      },
    });
    const res = await stripeEvents.read(f.ctx, row("stripe", "2026-12-23T08:00:00.000Z"), { apiKey: "rk_test_fake" }, [
      "customer.created",
      "customer.subscription.created",
    ]);
    expect(f.urls[0].searchParams.getAll("types[]")).toEqual(["customer.created", "customer.subscription.created"]);
    expect(res.events.map((e) => [e.name, e.email, e.dedupKey])).toEqual([
      ["stripe.customer_created", "ana@forge.example", "stripe:ana"],
      ["stripe.subscription_started", "marc@forge.example", "stripe:sub"],
    ]);
    expect(res.events[1].properties).toMatchObject({ plan: "Équipe", amount: 49, status: "trialing", interval: "month" });
    expect(res.skipped).toBe(1);
    expect(JSON.parse(res.cursor)).toEqual({ at: "2026-12-23T08:00:00.000Z", id: "sub" });
    // Next poll: nothing new, nothing replayed.
    expect((await stripeEvents.read(f.ctx, row("stripe", res.cursor), { apiKey: "rk_test_fake" }, [])).events).toEqual([]);
  });

  it("Stripe: far more than one page and than the per-poll cap, cap on customers read again: nothing is lost, each event once, in order", async () => {
    const f = fakeStripe();
    f.events.push(customer("avant", since - 60));
    const n = 3 * AUTOMATION.sources.maxPerPoll + 37;
    for (let i = 1; i <= n; i++) {
      // One in four asks to re-read the customer (subscription): the cap of reads per poll is exceeded.
      if (i % 4 === 0)
        f.events.push({
          id: `e${String(i).padStart(5, "0")}`,
          type: "customer.subscription.created",
          created: since + Math.ceil(i / 3),
          data: { object: { id: `sub_${i}`, object: "subscription", customer: `c${i}`, status: "active", items: { data: [] } } },
        });
      else f.events.push(customer(`e${String(i).padStart(5, "0")}`, since + Math.ceil(i / 3)));
    }
    const first = await stripeEvents.read(f.ctx, row("stripe", "2026-12-23T08:00:00.000Z"), { apiKey: "rk_test_fake" }, []);
    expect(first.events.length).toBeLessThanOrEqual(AUTOMATION.sources.maxPerPoll);
    expect(f.urls.filter((u) => u.pathname.startsWith("/v1/customers/")).length).toBeLessThanOrEqual(AUTOMATION.sources.stripeCustomersPerPoll);
    // Events arrive during the poll: picked up too.
    const mid = await drain(f, first.cursor, 2);
    for (let i = n + 1; i <= n + 5; i++) f.events.push(customer(`e${String(i).padStart(5, "0")}`, since + 10_000 + i));
    const rest = await drain(f, mid.cursor);
    const seen = [...first.events.map((e) => e.dedupKey.replace("stripe:", "")), ...mid.seen, ...rest.seen];
    const expected = f.events
      .filter((e) => e.created > since)
      .sort((a, b) => a.created - b.created || a.id.localeCompare(b.id))
      .map((e) => e.id);
    expect(seen.length).toBe(n + 5);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual(expected);
  });

  it("Stripe: with no event from before activation, bounded descent down to the oldest, then polling without loss", async () => {
    const f = fakeStripe();
    const n = AUTOMATION.sources.stripeWalkPages * AUTOMATION.sources.stripePageSize * 2 + 345;
    for (let i = 1; i <= n; i++) f.events.push(customer(`w${String(i).padStart(5, "0")}`, since + i));
    const first = await stripeEvents.read(f.ctx, row("stripe", "2026-12-23T08:00:00.000Z"), { apiKey: "rk_test_fake" }, []);
    // First pass: descent only (bounded), nothing processed, nothing lost.
    expect(first.events).toEqual([]);
    expect(JSON.parse(first.cursor).walk).toBeTruthy();
    expect(f.urls.filter((u) => u.pathname === "/v1/events").length).toBeLessThanOrEqual(AUTOMATION.sources.stripeWalkPages + 1);
    const rest = await drain(f, first.cursor, 30);
    expect(rest.seen).toEqual(f.events.map((e) => e.id));
  });

  it("PostHog: chosen events, bounded between the cursor and now minus the delay, application properties", async () => {
    const bodies: any[] = [];
    const fetchFn = (async (_u: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return json({
        columns: ["uuid", "event", "timestamp", "email", "properties"],
        results: [
          ["0193-uuid", "signed_up", "2026-12-23T09:00:00Z", "zoe@forge.example", JSON.stringify({ plan: "free", $browser: "x" })],
          ["0194-uuid", "signed_up", "2026-12-23T09:01:00Z", "", "{}"],
        ],
      });
    }) as unknown as typeof fetch;
    const ctx = { deps: { fetch: fetchFn, now: () => new Date("2026-12-23T10:00:00Z"), sleep: async () => {} } } as any;
    const res = await posthogEvents.read(
      ctx,
      row("posthog", "2026-12-23T08:00:00.000Z"),
      { apiKey: "phx_fake", projectId: "1", host: "https://eu.posthog.com" },
      ["signed_up"],
    );
    expect(bodies[0].query.query).toBe(
      buildPosthogEventsQuery(["signed_up"], "2026-12-23T08:00:00.000Z", "2026-12-23T09:58:00.000Z", AUTOMATION.sources.maxPerPoll),
    );
    expect(bodies[0].query.query).toContain("event IN ('signed_up')");
    expect(res.events).toEqual([
      {
        name: "posthog.signed_up",
        email: "zoe@forge.example",
        properties: { plan: "free" },
        occurredAt: "2026-12-23T09:00:00.000Z",
        dedupKey: "posthog:0193-uuid",
      },
    ]);
    expect(res.skipped).toBe(1);
    expect(res.cursor).toBe("2026-12-23T09:58:00.000Z");
    // No event chosen: no call.
    const none = await posthogEvents.read(ctx, row("posthog", "2026-12-23T08:00:00.000Z"), { apiKey: "phx_fake", projectId: "1" }, []);
    expect(none.events).toEqual([]);
    expect(bodies.length).toBe(1);
  });
});

// ---------- Added on 23/12: enrichment ----------
interface Fake {
  fetch: typeof fetch;
  bodies: any[];
}
function fakeEnrich(): Fake {
  const f: Fake = {
    bodies: [],
    fetch: (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      f.bodies.push(body);
      const leads = (body.filters.domain.include as string[]).map((d) => simulatedLead(d, new Date())).filter(Boolean);
      return new Response(JSON.stringify({ success: true, total: leads.length, leads }), { status: 200 });
    }) as unknown as typeof fetch,
  };
  return f;
}
const useEnrich = (f: Fake) =>
  (world.services.enrich = createEnrichRuntime(readEnrichEnv({ ENRICH_API_KEY: "cle-de-test" }), { production: false, fetch: f.fetch, wait: async () => {} }));

describe("address type (a single function, enrichment and conditions)", () => {
  it("business, role-based, personal, disposable, unreadable", () => {
    expect(addressType("jeanne@atelier-lumiere.fr")).toBe("professional");
    expect(addressType("contact@atelier-lumiere.fr")).toBe("role");
    expect(addressType("info+news@atelier-lumiere.fr")).toBe("role");
    expect(addressType("jeanne@gmail.com")).toBe("personal");
    expect(addressType("jeanne@hotmail.fr")).toBe("personal");
    expect(addressType("jeanne@outlook.com")).toBe("personal");
    expect(addressType("x@mailinator.com")).toBe("disposable");
    expect(addressType("pas-une-adresse")).toBe("invalid");
  });
});

describe("enrichment of one contact and of new contacts", () => {
  it("contact profile: fast lane; a personal address is never sent", async () => {
    const { c } = await ready();
    const f = fakeEnrich();
    useEnrich(f);
    expect((await c.ok("POST", "/api/enrich/contact", { email: "jeanne@gmail.com" })).status).toBe("personal");
    const q = await c.ok("POST", "/api/enrich/contact", { email: "lea@boulangerie-martin.example" });
    expect(q.status).toBe("queued");
    await runEnrichQueue(world.services);
    expect(JSON.stringify(f.bodies)).not.toContain("gmail");
    expect(JSON.stringify(f.bodies)).not.toContain("@");
    expect((await c.ok("GET", "/api/enrich/contact?email=lea@boulangerie-martin.example")).quick.status).toBe("done");
    // Second contact from the same domain: served from the cache, without a call.
    const calls = f.bodies.length;
    expect((await c.ok("POST", "/api/enrich/contact", { email: "paul@boulangerie-martin.example" })).status).toBe("done");
    expect(f.bodies.length).toBe(calls);
  });

  it("automatic: a new contact (API, event) is enriched; suggestion with a real account", async () => {
    const { c, acc } = await ready();
    useEnrich(fakeEnrich());
    const st0 = await c.ok("GET", "/api/enrich");
    expect(st0.auto).toBe(false);
    expect(st0.suggestAuto).toBe(st0.summary.professional - st0.summary.known);
    await c.ok("PUT", "/api/enrich/auto", { enabled: true });
    expect((await c.ok("GET", "/api/enrich")).suggestAuto).toBe(0);
    const api = apiClient(world, await key(c, ["lecture", "ecriture", "modeles"]));
    await api.ok("POST", "/v1/contacts", { contacts: [{ email: "nora@menuiserie-roux.example" }, { email: "nora@gmail.com" }] });
    await api.ok("POST", "/v1/events", { name: "user.signed_up", email: "ines@cabinet-vidal.example" });
    const queued = world.db.$client.prepare("SELECT email FROM enrich_quick WHERE workspace_id = ? ORDER BY email").all(ws(acc)) as { email: string }[];
    expect(queued.map((r) => r.email)).toEqual(["ines@cabinet-vidal.example", "nora@menuiserie-roux.example"]);
    await enrichIdle();
    await runEnrichQueue(world.services);
    const done = world.db.$client
      .prepare("SELECT email FROM enrich_contacts WHERE workspace_id = ? AND email IN ('ines@cabinet-vidal.example', 'nora@menuiserie-roux.example')")
      .all(ws(acc));
    expect(done.length).toBe(2);
  });

  it("fast lane ahead of a big file; plan cap: clear state, contact waiting", async () => {
    const { c, acc } = await ready();
    const f = fakeEnrich();
    useEnrich(f);
    // One contact in the fast queue and a big file job: the contact goes out on the first call.
    expect(enrichContactNow(ctxOf(acc), "sam@garage-petit.example")).toBe("queued");
    await c.ok("POST", "/api/enrich");
    await enrichIdle();
    await runEnrichQueue(world.services);
    expect(f.bodies.length).toBeGreaterThan(1);
    expect(f.bodies[0].filters.domain.include).toEqual(["garage-petit.example"]);
    // Organization cap reached: the screen says so, the contact waits without an error.
    const month = `m:${now().toISOString().slice(0, 7)}`;
    world.db.$client
      .prepare(
        "INSERT INTO enrich_usage (org_id, period, requests, rows_used) VALUES (?, ?, 0, 100000000) ON CONFLICT(org_id, period) DO UPDATE SET rows_used = 100000000",
      )
      .run(acc.organization?.id ?? ctxOf(acc).orgId, month);
    const st = await c.ok("GET", "/api/enrich");
    expect(st.capped?.until).toBeTruthy();
    expect((await c.ok("POST", "/api/enrich/contact", { email: "eva@studio-blanc.example" })).status).toBe("queued");
    await enrichIdle();
    await runEnrichQueue(world.services);
    expect((await c.ok("GET", "/api/enrich/contact?email=eva@studio-blanc.example")).quick).toMatchObject({ status: "waiting", reason: "cap-org" });
  });
});
