import { afterEach, describe, expect, it } from "vitest";
import { currentEdition, readEdition } from "../server/env.js";
import { EDITION_CAPABILITIES } from "../shared/config.js";
import { makeWorld, type World } from "./helpers/world.js";

// Hosted edition (the suite's default, vitest.config.ts): none of the local edition's routes or settings.

let world: World;
afterEach(async () => world?.close());

describe("hosted edition", () => {
  it("read from MAILFIT_EDITION; self by default; unknown value refused", () => {
    expect(currentEdition()).toBe("cloud");
    expect(readEdition({})).toBe("self");
    expect(readEdition({ MAILFIT_EDITION: "cloud" })).toBe("cloud");
    expect(() => readEdition({ MAILFIT_EDITION: "cluod" })).toThrow(/MAILFIT_EDITION/);
  });

  it("the interface receives the edition and its capabilities; no installation setting", async () => {
    world = await makeWorld();
    const c = world.client();
    const meta = await c.ok("GET", "/api/meta");
    expect(meta.edition).toBe("cloud");
    expect(meta.capabilities).toEqual(Object.fromEntries(Object.entries(EDITION_CAPABILITIES).map(([k, v]) => [k, v.cloud])));
    expect(meta.plans.length).toBeGreaterThan(0);
    await c.register("owner@example.com", { name: "Exemple SAS" });
    expect((await c.call("GET", "/api/instance")).status).toBe(404);
    expect((await c.call("PUT", "/api/instance/ai", { kind: "demo" })).status).toBe(404);
    expect((await c.ok("GET", "/api/enrich")).provider).toBeNull();
  });
});
