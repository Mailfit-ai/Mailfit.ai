import { afterEach, describe, expect, it } from "vitest";
import { makeWorld, type World } from "./helpers/world.js";
import { mockFetch } from "./helpers/http.js";
import { buildDictionary } from "../server/cohorts/profiles.js";
import { earliestAt } from "../server/holdout/results.js";
import { tzFormatter, validTimezone } from "../server/timing/zones.js";
import { utcOffsetHours } from "../server/connectors/sources/posthog.js";
import { slimCustomer, slimInvoice, slimSubscription, stripeSource } from "../server/connectors/sources/stripe.js";
import { parseCsvDetailed } from "../server/connectors/sources/csv.js";
import { sesPlatform, setSesClientFactory } from "../server/connectors/platforms/ses.js";
import { inSyncQueue, syncStateOf } from "../server/connections/sync-queue.js";
import { dueForAutoSync } from "../server/connections/service.js";
import { systemContext } from "../server/accounts/service.js";
import { addExclusionRows } from "../server/exclusions/service.js";
import { INTEGRATIONS, PROVIDERS, SOURCE_LIMITS } from "../shared/config.js";

// Load handling (benchmark scripts/bench-import.ts): each fix drawn from the measurements has its test.

let world: World;
afterEach(async () => world?.close());

const STEP = INTEGRATIONS.writeChunkRows;
const csv = (n: number, from = 0) =>
  ["email,ville,achats", ...Array.from({ length: n }, (_, k) => `p${from + k}@charge.example,Ville ${(from + k) % 30},${(from + k) % 17}`)].join("\n");

async function owner() {
  world = await makeWorld();
  const c = world.client();
  const acc = await c.register("o@charge.example", { name: "Charge" });
  return { c, acc, ctx: () => systemContext(world.services, acc.workspace.id, "system")! };
}

describe("computations on large volumes", () => {
  it("dictionary: 200,000 numeric values no longer overflow the stack (Math.min(...))", () => {
    const profiles = Array.from({ length: 200_000 }, (_, i) => ({ email: `p${i}@x.example`, attrs: { achats: i % 1000 } }));
    const d = buildDictionary(profiles, new Map([["achats", new Set(["csv"])]]));
    const e = d.entries.find((x) => x.name === "achats")!;
    expect(e).toMatchObject({ type: "number", min: 0, max: 999, filled: 200_000 });
  });

  it("send results: the oldest send among 200,000 without spreading", () => {
    const rows = Array.from({ length: 200_000 }, (_, i) => ({ at: 1_000_000 + ((i * 7919) % 200_000) }));
    expect(earliestAt(rows)).toBe(1_000_000);
    expect(earliestAt([])).toBe(Infinity);
  });

  it("time zones: one formatter per time zone, kept (never one per person); same answers as before", () => {
    expect(tzFormatter("Europe/Paris")).toBe(tzFormatter("Europe/Paris"));
    expect(tzFormatter("Pas/UnFuseau")).toBeNull();
    expect(validTimezone("Europe/Paris")).toBe(true);
    expect(validTimezone("UTC")).toBe(true);
    expect(validTimezone("Pas/UnFuseau")).toBe(false);
    // Valid time zone without "/" (abbreviation): refused as before.
    expect(validTimezone("EST")).toBe(false);
    expect(utcOffsetHours("Europe/Paris", new Date("2026-12-21T12:00:00Z"))).toBe(1);
    expect(utcOffsetHours("America/New_York", new Date("2026-07-01T12:00:00Z"))).toBe(-4);
    expect(utcOffsetHours("Pas/UnFuseau", new Date())).toBeNull();
  });
});

describe("Stripe: only the fields read are kept in memory", () => {
  const bloat = Object.fromEntries(Array.from({ length: 60 }, (_, k) => [`champ_${k}`, { a: k, b: `valeur ${k}` }]));
  const customer = { id: "cus_1", email: "Lea@Example.com", created: 1_700_000_000, currency: "eur", address: { country: "FR", line1: "1 rue" }, ...bloat };
  const subscription = {
    id: "sub_1",
    customer: "cus_1",
    status: "active",
    created: 1_700_000_000,
    items: {
      data: [
        {
          quantity: 2,
          price: {
            id: "price_1",
            product: { id: "prod_pro", name: "Pro", ...bloat },
            unit_amount: 1500,
            currency: "eur",
            recurring: { interval: "month", ...bloat },
          },
          ...bloat,
        },
      ],
    },
    ...bloat,
  };
  const invoice = {
    id: "in_1",
    customer: { id: "cus_1", ...bloat },
    amount_paid: 3000,
    currency: "eur",
    created: 1_766_000_000,
    billing_reason: "subscription_cycle",
    status_transitions: { paid_at: 1_766_000_000 },
    ...bloat,
  };

  it("each page is trimmed as soon as it is read: under 400 bytes per object", () => {
    for (const o of [slimCustomer(customer), slimSubscription(subscription), slimInvoice(invoice)]) expect(JSON.stringify(o).length).toBeLessThan(400);
    expect(slimSubscription(subscription).items.data[0].price!.product).toBe("prod_pro");
    expect(slimInvoice(invoice).customer).toBe("cus_1");
  });

  it("same reading as before: plan, status, amount, payments", async () => {
    const { deps } = mockFetch((url) => {
      if (url.pathname.endsWith("/customers")) return { body: { data: [customer], has_more: false } };
      if (url.pathname.endsWith("/subscriptions")) return { body: { data: [subscription], has_more: false } };
      return { body: { data: [invoice], has_more: false } };
    });
    const out = await stripeSource.pull({ apiKey: "rk_test_x", planMapping: "prod_pro=Pro" }, { ...deps, now: () => new Date("2026-12-21T00:00:00Z") });
    const r = (out as { records: any[] }).records[0];
    expect(r.email).toBe("lea@example.com");
    expect(r.attrs).toMatchObject({
      plan: "Pro",
      subscription_status: "active",
      subscription_amount: 30,
      billing_interval: "month",
      country: "FR",
      total_paid: 30,
      currency: "EUR",
    });
    expect(r.events).toEqual([{ type: "renewal", at: new Date(1_766_000_000_000).toISOString(), amount: 30, currency: "EUR", ref: "in_1" }]);
  });
});

describe("CSV: announced caps and clear refusal", () => {
  it("above the announced size: refused with the size, before any reading", () => {
    const big = `email\n${"a".repeat(SOURCE_LIMITS.csv.maxBytes)}`;
    expect(() => parseCsvDetailed(big)).toThrow(`${Math.floor(SOURCE_LIMITS.csv.maxBytes / 1024 / 1024)} Mo`);
  });

  it("above the row cap (200,000 contacts per source): refused with the number", () => {
    expect(SOURCE_LIMITS.csv.maxRows).toBe(200_000);
    const rows = ["email", ...Array.from({ length: SOURCE_LIMITS.csv.maxRows + 1 }, (_, i) => `${i}@a.fr`)].join("\n");
    expect(() => parseCsvDetailed(rows)).toThrow(/200000 lignes/);
  });
});

describe("SES: bounded contact list", () => {
  afterEach(() => setSesClientFactory(() => ({ send: async () => ({}) })));

  it("above the per-source cap: reading stopped, client warned, unsubscribes read are respected", async () => {
    const total = PROVIDERS.ses.maxContacts + 2500;
    setSesClientFactory(() => ({
      async send(cmd: any) {
        const start = Number(cmd.input?.NextToken ?? 0);
        const Contacts = Array.from({ length: Math.min(1000, total - start) }, (_, k) => ({
          EmailAddress: `p${start + k}@ses.example`,
          UnsubscribeAll: (start + k) % 100 === 0,
        }));
        return { Contacts, NextToken: start + Contacts.length < total ? String(start + Contacts.length) : undefined };
      },
    }));
    const r = await sesPlatform.readAudience!(
      { accessKeyId: "a", secretAccessKey: "b", region: "eu-west-3", contactListName: "liste" },
      mockFetch(() => ({ body: {} })).deps,
    );
    expect(r.records.length).toBe(PROVIDERS.ses.maxContacts);
    expect(r.truncated).toBe(true);
    expect(r.unsubscribed.length).toBe(PROVIDERS.ses.maxContacts / 100);
  });
});

describe("sync queue", () => {
  it('one at a time: the next one waits its turn ("waiting" state), in order of arrival', async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const a = inSyncQueue("cn_a", async () => {
      order.push("a:début");
      await gate;
      order.push("a:fin");
    });
    const b = inSyncQueue("cn_b", async () => {
      order.push("b");
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(INTEGRATIONS.parallelSyncs).toBe(1);
    expect(syncStateOf("cn_a")).toBe("running");
    expect(syncStateOf("cn_b")).toBe("queued");
    release();
    await Promise.all([a, b]);
    expect(order).toEqual(["a:début", "a:fin", "b"]);
    expect(syncStateOf("cn_a")).toBeNull();
    expect(syncStateOf("cn_b")).toBeNull();
  });

  it("an error frees the slot: the next one goes through", async () => {
    await expect(inSyncQueue("cn_x", async () => Promise.reject(new Error("panne")))).rejects.toThrow("panne");
    expect(await inSyncQueue("cn_y", async () => 42)).toBe(42);
  });

  it('integration view: "running" during the reading, nothing after', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const { deps } = mockFetch(() => ({ body: { data: [{ id: "cus_1", email: "a@b.fr", created: 1 }], has_more: false } }));
    const slow = (async (input: any, init?: RequestInit) => {
      calls++;
      // The connection test passes; the full read waits for the go-ahead.
      if (calls > 3) await gate;
      return deps.fetch(input, init);
    }) as typeof fetch;
    world = await makeWorld({ deps: { fetch: slow } });
    const c = world.client();
    await c.register("o@file.example", { name: "File" });
    const pending = c.ok("POST", "/api/connections", { provider: "stripe", label: "Stripe", config: { apiKey: "rk_test_x" } });
    await new Promise((r) => setTimeout(r, 50));
    const during = (await c.ok("GET", "/api/connections"))[0];
    expect(during.syncState).toBe("running");
    release();
    const done = await pending;
    expect(done).toMatchObject({ status: "ok", syncState: null, recordCount: 1 });
  });
});

describe("batch writing", () => {
  it("contacts written in batches; a new reading removes those that disappeared; file never decrypted for display", async () => {
    const { c } = await owner();
    const n = STEP * 2 + 300;
    const conn = await c.ok("POST", "/api/connections", { provider: "csv", label: "Fichier", config: { content: csv(n) } });
    expect(conn).toMatchObject({ status: "ok", recordCount: n });
    // The help text shows the number of contacts read (the file is not reread on each display).
    expect(conn.fields.content).toBe(String(n));
    const count = () => (world.db.$client.prepare("SELECT COUNT(*) AS n FROM source_records WHERE connection_id = ?").get(conn.id) as { n: number }).n;
    const timing = () => (world.db.$client.prepare("SELECT COUNT(*) AS n FROM contact_timing").get() as { n: number }).n;
    expect(count()).toBe(n);
    expect(timing()).toBe(n);
    // New file: 1000 fewer contacts, 10 new ones.
    const after = await c.ok("PATCH", `/api/connections/${conn.id}`, {
      config: { content: csv(n - 1000, 1000) + `\n${csv(10, 900_000).split("\n").slice(1).join("\n")}` },
    });
    expect(after.recordCount).toBe(n - 1000 + 10);
    expect(count()).toBe(n - 1000 + 10);
    expect(world.db.$client.prepare("SELECT 1 FROM source_records WHERE email = 'p0@charge.example'").get()).toBeUndefined();
    expect(world.db.$client.prepare("SELECT 1 FROM source_records WHERE email = 'p900005@charge.example'").get()).toBeTruthy();
    // Each person's time: the people who left the audience are removed too.
    expect(timing()).toBe(n - 1000 + 10);
    const knowledge = await c.ok("GET", "/api/knowledge");
    expect(knowledge.total).toBe(n - 1000 + 10);
  });

  it('address book: a subscriber list designated in batches; an excluded person is never "subscribed"', async () => {
    const { c, ctx } = await owner();
    const n = STEP * 2 + 50;
    const conn = await c.ok("POST", "/api/connections", { provider: "csv", label: "Abonnés", config: { content: csv(n) } });
    // Excluded before the designation, in the first and the last batch.
    addExclusionRows(ctx(), "unsubscribed", ["p3@charge.example", `p${n - 2}@charge.example`], "désinscrit");
    addExclusionRows(ctx(), "bounced", ["p10@charge.example"], "rebond");
    const counts = await c.ok("PUT", "/api/subscribers/rule", { connectionId: conn.id });
    expect(counts).toMatchObject({ subscribed: n - 3, unsubscribed: 2, bounced: 1, total: n });
    const statusOf = (e: string) => (world.db.$client.prepare("SELECT status FROM contacts WHERE email = ?").get(e) as { status: string }).status;
    expect(statusOf("p3@charge.example")).toBe("unsubscribed");
    expect(statusOf("p10@charge.example")).toBe("bounced");
    // History: each change is written (entry through the rule, then the exclusion, in the same batch).
    const events = world.db.$client.prepare("SELECT to_status FROM contact_events WHERE email = 'p3@charge.example' ORDER BY id").all() as {
      to_status: string;
    }[];
    expect(events.map((e) => e.to_status)).toEqual(["subscribed", "unsubscribed"]);
    // A second pass changes nothing and resubscribes nobody.
    const again = await c.ok("PUT", "/api/subscribers/rule", { connectionId: conn.id });
    expect(again).toMatchObject({ subscribed: n - 3, unsubscribed: 2, bounced: 1 });
  });

  it("integration disconnected during the writing: nothing is rewritten behind it", async () => {
    const { c, ctx } = await owner();
    const conn = await c.ok("POST", "/api/connections", { provider: "csv", label: "Fichier", config: { content: csv(STEP * 3) } });
    // The next sync writes in batches; the disconnection happens between two batches.
    const sync = c.ok("POST", `/api/connections/${conn.id}/sync`).catch((e: Error) => e);
    await new Promise((r) => setImmediate(r));
    const { disconnectConnection } = await import("../server/connections/service.js");
    disconnectConnection(ctx(), conn.id);
    await sync;
    expect((world.db.$client.prepare("SELECT COUNT(*) AS n FROM source_records WHERE connection_id = ?").get(conn.id) as { n: number }).n).toBe(0);
    expect((await c.ok("GET", "/api/connections"))[0].status).toBe("disconnected");
  });
});

describe("automatic sync", () => {
  it("an imported file is never reread; an interrupted first sync is resumed", async () => {
    const { c, acc } = await owner();
    const file = await c.ok("POST", "/api/connections", { provider: "csv", label: "Fichier", config: { content: csv(5) } });
    world.db.$client.prepare("UPDATE connections SET last_sync_at = '2026-01-01T00:00:00Z' WHERE id = ?").run(file.id);
    // Restart during the first read: the integration stayed "new", never synced.
    world.db.$client
      .prepare(
        "INSERT INTO connections (id, workspace_id, kind, provider, label, config_enc, status, record_count, summary, position, created_at) SELECT 'cn_coupee', workspace_id, 'source', 'stripe', 'Stripe', config_enc, 'new', 0, '{}', 9, created_at FROM connections WHERE id = ?",
      )
      .run(file.id);
    const due = dueForAutoSync(world.db, new Date()).filter((d) => d.workspaceId === acc.workspace.id);
    expect(due.map((d) => d.id)).toEqual(["cn_coupee"]);
    // Already in this process's queue: not picked up a second time.
    let release!: () => void;
    const held = inSyncQueue("cn_coupee", () => new Promise<void>((r) => (release = r)));
    expect(dueForAutoSync(world.db, new Date()).some((d) => d.id === "cn_coupee")).toBe(false);
    release();
    await held;
  });
});
