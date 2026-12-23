import { afterEach, describe, expect, it } from "vitest";
import { makeWorld, type World } from "./helpers/world.js";
import { mockFetch } from "./helpers/http.js";
import { runAutoSync } from "../server/connections/sync.js";

// Connect, disconnect, reconnect; revoked key; visible state; secrets never sent back.

let world: World;
afterEach(async () => world?.close());

// Simulated Resend: the key "re_bonne" is accepted, any other is refused (401, like a revoked key).
function resendFake() {
  let valid = "re_bonne";
  const fx = mockFetch((url, init) => {
    const auth = String((init.headers as Record<string, string>).Authorization ?? "");
    if (auth !== `Bearer ${valid}`) return { status: 401, body: { statusCode: 401, name: "validation_error", message: "API key is invalid" } };
    if (url.pathname === "/domains") return { body: { data: [{ id: "d1", name: "exemple.fr", status: "verified" }] } };
    if (url.pathname === "/domains/d1") return { body: { id: "d1", open_tracking: true, click_tracking: true } };
    if (url.pathname === "/contacts") return { body: { data: [{ id: "c1", email: "lea@example.com", unsubscribed: false }], has_more: false } };
    return { body: { data: [] } };
  });
  return { ...fx, revoke: () => (valid = "aucune") };
}

async function setup() {
  const fx = resendFake();
  world = await makeWorld({ deps: fx.deps });
  const c = world.client();
  const acc = await c.register("o@cycle.example", { name: "Cycle" });
  const conn = await c.ok("POST", "/api/connections", { provider: "resend", label: "Resend", config: { apiKey: "re_bonne", maxPerSecond: "5" } });
  return { fx, c, acc, conn };
}

function scheduleNewsletter(ws: string, connectionId: string, id = "nl_prog") {
  world.db.$client
    .prepare(
      "INSERT INTO newsletters (id, workspace_id, name, brief, cohorts, questions, status, scheduled_at, platform_connection_id, created_at, updated_at) VALUES (?, ?, 'Prog', '{}', '[]', '[]', 'scheduled', '2026-12-30T09:00:00Z', ?, '2026-12-21', '2026-12-21')",
    )
    .run(id, ws, connectionId);
}
const nlRow = (id: string) =>
  world.db.$client.prepare("SELECT status, pause_reason AS reason FROM newsletters WHERE id = ?").get(id) as { status: string; reason: string };

describe("integration lifecycle", () => {
  it("connected: visible state, secret never sent back, history written", async () => {
    const { c, conn } = await setup();
    expect(conn).toMatchObject({ status: "ok", recordCount: 1, errorSince: null, truncated: false });
    expect(conn.lastSuccessAt).toBeTruthy();
    expect(conn.fields.apiKey).toBe(true);
    expect(JSON.stringify(await c.ok("GET", "/api/connections"))).not.toContain("re_bonne");
    const h = await c.ok("GET", `/api/connections/${conn.id}/history`);
    expect(h).toMatchObject([{ trigger: "connect", ok: true, records: 1 }]);
  });

  it("key revoked at the provider: seen at sync, scheduled sends paused with the reason", async () => {
    const { fx, c, acc, conn } = await setup();
    scheduleNewsletter(acc.workspace.id, conn.id);
    fx.revoke();
    const after = await c.ok("POST", `/api/connections/${conn.id}/sync`);
    expect(after).toMatchObject({ status: "error", errorReason: "credentials" });
    expect(after.errorSince).toBeTruthy();
    expect(after.lastError).toMatch(/clé est refusée/);
    expect(nlRow("nl_prog")).toEqual({ status: "paused", reason: "integrationRevoked" });
    // A second error keeps the start date of the streak.
    const again = await c.ok("POST", `/api/connections/${conn.id}/sync`);
    expect(again.errorSince).toBe(after.errorSince);
  });

  it("automatic sync: the revocation is seen without the client opening the screen", async () => {
    const { fx, acc, conn } = await setup();
    scheduleNewsletter(acc.workspace.id, conn.id);
    world.db.$client.prepare("UPDATE connections SET last_sync_at = '2026-01-01T00:00:00Z' WHERE id = ?").run(conn.id);
    fx.revoke();
    expect(await runAutoSync(world.services)).toBe(1);
    expect(nlRow("nl_prog").status).toBe("paused");
    // Just synced: nothing to redo.
    expect(await runAutoSync(world.services)).toBe(0);
  });

  it("replacing the key keeps the settings; a bad key is refused before being saved", async () => {
    const { c, conn } = await setup();
    const bad = await c.patch(`/api/connections/${conn.id}`, { config: { apiKey: "re_fausse" } });
    expect(bad.status).toBe(422);
    const ok = await c.ok("PATCH", `/api/connections/${conn.id}`, { config: { apiKey: "re_bonne" } });
    expect(ok.fields.maxPerSecond).toBe("5");
    expect(ok.status).toBe("ok");
  });

  it("disconnecting erases the key and the contacts read, keeps settings, history and unsubscribes; reconnecting gets them back", async () => {
    const { c, acc, conn } = await setup();
    scheduleNewsletter(acc.workspace.id, conn.id, "nl_2");
    world.db.$client
      .prepare(
        "INSERT INTO exclusions (id, workspace_id, kind, value, reason, created_at) VALUES ('ex1', ?, 'unsubscribed', 'parti@example.com', 'x', '2026-12-21')",
      )
      .run(acc.workspace.id);
    const policy = await c.ok("GET", "/api/connections/policy");
    expect(policy.erased).toContain("secrets");
    const off = await c.ok("POST", `/api/connections/${conn.id}/disconnect`);
    expect(off).toMatchObject({ status: "disconnected", recordCount: 0 });
    expect(off.fields.apiKey).toBe(false);
    expect(off.fields.maxPerSecond).toBe("5");
    expect(nlRow("nl_2")).toEqual({ status: "paused", reason: "integrationDisconnected" });
    expect((world.db.$client.prepare("SELECT count(*) n FROM source_records WHERE connection_id = ?").get(conn.id) as any).n).toBe(0);
    expect((world.db.$client.prepare("SELECT count(*) n FROM exclusions WHERE value = 'parti@example.com'").get() as any).n).toBe(1);
    // Syncing a disconnected integration: refused.
    expect((await c.post(`/api/connections/${conn.id}/sync`)).status).toBe(409);
    // Reconnect without a key: refused; with the key: same integration, settings and history are back.
    expect((await c.post(`/api/connections/${conn.id}/reconnect`, { config: {} })).status).toBe(400);
    const back = await c.ok("POST", `/api/connections/${conn.id}/reconnect`, { config: { apiKey: "re_bonne" } });
    expect(back).toMatchObject({ id: conn.id, status: "ok", recordCount: 1 });
    expect(back.fields.maxPerSecond).toBe("5");
    const h = await c.ok("GET", `/api/connections/${conn.id}/history`);
    expect(h.map((x: any) => x.trigger)).toEqual(["reconnect", "connect"]);
  });

  it("connecting the same sending tool again resumes the disconnected integration", async () => {
    const { c, conn } = await setup();
    await c.ok("POST", `/api/connections/${conn.id}/disconnect`);
    const again = await c.ok("POST", "/api/connections", { provider: "resend", config: { apiKey: "re_bonne" } });
    expect(again.id).toBe(conn.id);
  });

  it("forgetting erases everything, history included; isolated per workspace", async () => {
    const { c, conn } = await setup();
    const other = world.client();
    await other.register("autre@cycle.example", { name: "Autre" });
    expect((await other.post(`/api/connections/${conn.id}/disconnect`)).status).toBe(404);
    expect((await other.get(`/api/connections/${conn.id}/history`)).status).toBe(404);
    await c.ok("DELETE", `/api/connections/${conn.id}`);
    expect((world.db.$client.prepare("SELECT count(*) n FROM connection_syncs").get() as any).n).toBe(0);
  });

  it("an upcoming provider cannot be connected or tested through a direct call", async () => {
    const { c } = await setup();
    await c.ok("POST", `/api/connections/${(await c.ok("GET", "/api/connections"))[0].id}/disconnect`);
    expect((await c.post("/api/connections", { provider: "loops", config: { apiKey: "x" } })).status).toBe(400);
    expect((await c.post("/api/connections/test", { provider: "loops", config: { apiKey: "x" } })).status).toBe(400);
  });

  it("bounded source: the reached limit is reported; payment events kept", async () => {
    const fx = mockFetch((url) => {
      const T = (d: string) => Date.parse(d) / 1000;
      if (url.pathname.endsWith("/customers")) return { body: { data: [{ id: "cus_1", email: "a@example.com", created: 1 }], has_more: false } };
      if (url.pathname.endsWith("/subscriptions")) return { body: { data: [], has_more: false } };
      return {
        body: {
          data: [{ id: "in_1", customer: "cus_1", amount_paid: 1000, currency: "eur", status_transitions: { paid_at: T("2026-12-01") } }],
          has_more: false,
        },
      };
    });
    world = await makeWorld({ deps: fx.deps });
    const c = world.client();
    await c.register("o@stripe.example", { name: "S" });
    const conn = await c.ok("POST", "/api/connections", { provider: "stripe", config: { apiKey: "rk_live_x" } });
    expect(conn.summary.events).toBe(1);
    expect(world.db.$client.prepare("SELECT email, amount, currency FROM source_events").all()).toEqual([
      { email: "a@example.com", amount: 10, currency: "EUR" },
    ]);
  });
});
