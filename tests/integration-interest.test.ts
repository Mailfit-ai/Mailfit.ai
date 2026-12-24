import { afterEach, describe, expect, it } from "vitest";
import { makeWorld, type World } from "./helpers/world.js";
import { interestReport, prepareInterestNotice } from "../server/interest/service.js";
import { readRuntime } from "../server/env.js";

// "Me prévenir" (Notify me) for an upcoming integration.

let world: World;
afterEach(async () => world?.close());

function capture() {
  const calls: { url: string; body: any }[] = [];
  const fetch = (async (url: any, init: RequestInit = {}) => {
    calls.push({ url: String(url), body: init.body ? JSON.parse(String(init.body)) : null });
    return new Response("{}", { status: 200 });
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

describe("requests for upcoming integrations", () => {
  it("without configuration: saved only once, nothing goes out on the network", async () => {
    const net = capture();
    world = await makeWorld({ deps: { fetch: net.fetch } });
    const c = world.client();
    await c.register("o@interet.example", { name: "Intérêt" });
    expect(await c.ok("POST", "/api/interests", { provider: "loops" })).toMatchObject([{ provider: "loops", volume: null }]);
    expect(await c.ok("POST", "/api/interests", { provider: "loops", volume: "10k-100k" })).toMatchObject([{ provider: "loops", volume: "10k-100k" }]);
    expect((world.db.$client.prepare("SELECT count(*) n FROM integration_interest").get() as any).n).toBe(1);
    expect(net.calls).toHaveLength(0);
  });

  it("with a PostHog key and a webhook: one event without personal data and a short message, only once", async () => {
    const net = capture();
    world = await makeWorld({ deps: { fetch: net.fetch }, runtime: { interestPosthogKey: "phc_x", interestAlertWebhook: "https://hooks.exemple.test/t" } });
    const c = world.client();
    const acc = await c.register("o@alerte.example", { name: "Alerte" });
    await c.ok("POST", "/api/interests", { provider: "loops", volume: "gt1m" });
    await c.ok("POST", "/api/interests", { provider: "loops" });
    expect(net.calls).toHaveLength(2);
    const ph = net.calls.find((x) => x.url.includes("posthog"))!;
    expect(ph.body).toMatchObject({ api_key: "phc_x", event: "integration_interest", properties: { provider: "loops", volume: "gt1m" } });
    expect(JSON.stringify(ph.body)).not.toContain("o@alerte.example");
    const hook = net.calls.find((x) => x.url === "https://hooks.exemple.test/t")!;
    expect(hook.body.text).toBe(`Demande d'intégration : Loops, compte ${acc.organization.id}, volume plus d'un million par mois`);
  });

  it("cancellation; isolation per workspace; upcoming providers only", async () => {
    world = await makeWorld();
    const a = world.client();
    await a.register("a@cloison.example", { name: "A" });
    const b = world.client();
    await b.register("b@cloison.example", { name: "B" });
    await a.ok("POST", "/api/interests", { provider: "loops" });
    expect(await b.ok("GET", "/api/interests")).toEqual([]);
    await b.ok("DELETE", "/api/interests/loops");
    expect(await a.ok("GET", "/api/interests")).toHaveLength(1);
    expect(await a.ok("DELETE", "/api/interests/loops")).toEqual([]);
    expect((await a.post("/api/interests", { provider: "resend" })).status).toBe(400);
    // Opened to everyone on 22/12/2026: no request possible anymore, they connect.
    expect((await a.post("/api/interests", { provider: "sendgrid" })).status).toBe(400);
    expect((await a.post("/api/interests", { provider: "inconnu" })).status).toBe(400);
  });

  it("internal view and prepared announcement without sending", async () => {
    world = await makeWorld();
    const a = world.client();
    await a.register("a@vue.example", { name: "Vue" });
    await a.ok("POST", "/api/interests", { provider: "loops" });
    expect(interestReport(world.db).counts).toEqual([{ provider: "loops", n: 1 }]);
    const n = prepareInterestNotice(world.db, "loops");
    expect(n.recipients).toEqual(["a@vue.example"]);
    expect(n.text).toMatch(/Loops/);
  });

  it("environment variables read, empty by default", () => {
    expect(readRuntime({})).toMatchObject({ interestPosthogKey: "", interestAlertWebhook: "" });
    expect(readRuntime({ INTEREST_POSTHOG_KEY: "k", INTEREST_ALERT_WEBHOOK: "https://h" })).toMatchObject({
      interestPosthogKey: "k",
      interestAlertWebhook: "https://h",
    });
  });
});
