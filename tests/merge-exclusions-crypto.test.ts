import { describe, expect, it } from "vitest";
import { buildDictionary, mergeSources } from "../server/cohorts/profiles.js";
import { ExclusionSet } from "../server/exclusions/filter.js";
import { decrypt, encrypt, generateMasterKey } from "../server/security/crypto.js";
import { makeWorld } from "./helpers/world.js";
import { mockFetch } from "./helpers/http.js";

describe("merging sources by email", () => {
  it("merges by lower-case email, the first source wins", () => {
    const res = mergeSources([
      {
        sourceLabel: "Stripe",
        records: [
          { email: " Jean@Example.com ", attrs: { plan: "Grow", city: null } },
          { email: "pas-un-email", attrs: { plan: "x" } },
        ],
      },
      {
        sourceLabel: "PostHog",
        records: [
          { email: "jean@example.com", attrs: { city: "Lyon", plan: "Start" } },
          { email: "lea@example.com", attrs: { city: "Paris" } },
        ],
      },
    ]);
    expect(res.profiles).toHaveLength(2);
    const jean = res.profiles.find((p) => p.email === "jean@example.com")!;
    expect(jean.attrs).toEqual({ plan: "Grow", city: "Lyon" });
    expect(res.conflicts).toBe(1);
    expect([...res.attrSources.get("city")!]).toEqual(["PostHog"]);
  });

  it("the dictionary only contains aggregates, and nothing for personal attributes", () => {
    const { profiles, attrSources } = mergeSources([
      {
        sourceLabel: "s",
        records: [
          { email: "a@example.com", attrs: { first_name: "Alice", plan: "Start", total_paid: 10, seen: "2026-01-02T00:00:00Z", vip: true } },
          { email: "b@example.com", attrs: { first_name: "Bob", plan: "Start", total_paid: 30, seen: "2026-03-02T00:00:00Z", vip: false } },
          { email: "c@example.com", attrs: { plan: "Grow" } },
        ],
      },
    ]);
    const dict = buildDictionary(profiles, attrSources);
    const get = (n: string) => dict.entries.find((e) => e.name === n)!;
    expect(get("first_name").pii).toBe(true);
    expect(get("first_name").topValues).toEqual([]);
    expect(get("plan").topValues[0]).toEqual({ value: "Start", count: 2 });
    expect(get("plan").fillRate).toBe(1);
    expect(get("total_paid")).toMatchObject({ type: "number", min: 10, max: 30 });
    expect(get("seen")).toMatchObject({ type: "date", min: "2026-01-02" });
    expect(get("vip").type).toBe("boolean");
    expect(JSON.stringify(dict)).not.toContain("@example.com");
    expect(JSON.stringify(dict)).not.toContain("Alice");
  });
});

describe("exclusions", () => {
  const set = new ExclusionSet(
    [
      { kind: "email", value: "Stop@Example.com" },
      { kind: "unsubscribed", value: "parti@example.com" },
      { kind: "domain", value: "concurrent.fr" },
      { kind: "domain", value: "*test*" },
    ],
    ["supprime@ses.com"],
  );
  it("addresses, unsubscribes, domains and reasons", () => {
    expect(set.has("stop@example.com")).toBe(true);
    expect(set.has("parti@example.com")).toBe(true);
    expect(set.has("x@concurrent.fr")).toBe(true);
    expect(set.has("x@mail.concurrent.fr")).toBe(true);
    expect(set.has("x@pasconcurrent.fr")).toBe(false);
    expect(set.has("x@mytesting.io")).toBe(true);
    expect(set.has("supprime@ses.com")).toBe(true);
    expect(set.has("ok@example.com")).toBe(false);
  });
});

describe("key encryption", () => {
  const key = generateMasterKey();
  it("round trip, and refusal of tampered data or a wrong key", () => {
    const enc = encrypt("sk_live_secret", key);
    expect(enc).not.toContain("sk_live_secret");
    expect(decrypt(enc, key)).toBe("sk_live_secret");
    const parts = enc.split(".");
    const tampered = [parts[0], parts[1], parts[2], Buffer.from("autre").toString("base64")].join(".");
    expect(() => decrypt(tampered, key)).toThrow();
    expect(() => decrypt(enc, generateMasterKey())).toThrow();
  });

  it("the database, the API and the log never contain the key in clear text", async () => {
    const { deps, calls } = mockFetch(() => ({ body: { data: [], has_more: false } }));
    const world = await makeWorld({ deps: { fetch: deps.fetch } });
    const logs: string[] = [];
    const spy = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    const orig = { log: console.log, error: console.error, warn: console.warn };
    Object.assign(console, { log: spy, error: spy, warn: spy });
    try {
      const c = world.client();
      await c.register("k@example.com", { name: "K" });
      const created = await c.ok("POST", "/api/connections", {
        provider: "stripe",
        label: "Stripe",
        config: { apiKey: "rk_live_tres_secret", planMapping: "" },
      });
      expect(calls.length).toBeGreaterThan(0);
      const raw = JSON.stringify(world.db.$client.prepare("SELECT * FROM connections").all());
      expect(raw).not.toContain("rk_live_tres_secret");
      const listed = await c.call("GET", "/api/connections");
      expect(listed.json[0].fields.apiKey).toBe(true);
      expect(JSON.stringify(listed.json) + JSON.stringify(created)).not.toContain("rk_live_tres_secret");
      // A secret left empty when editing keeps its value.
      await c.ok("PATCH", `/api/connections/${created.id}`, { label: "Stripe prod", config: { apiKey: "" } });
      const row = world.db.$client.prepare("SELECT config_enc FROM connections").get() as { config_enc: string };
      expect(JSON.parse(decrypt(row.config_enc, world.services.masterKey)).apiKey).toBe("rk_live_tres_secret");
      // A provider error does not leak the key.
      const failing = mockFetch(() => ({ status: 401, body: { error: { message: "Invalid API Key provided: rk_live_tres_secret" } } }));
      world.services.deps.fetch = failing.deps.fetch;
      const r = await c.call("POST", "/api/connections/test", { provider: "stripe", config: { apiKey: "rk_live_tres_secret" } });
      expect(JSON.stringify(r.json)).not.toContain("rk_live_tres_secret");
    } finally {
      Object.assign(console, orig);
      await world.close();
    }
    expect(logs.join("\n")).not.toContain("rk_live_tres_secret");
  });
});
