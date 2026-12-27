import { afterEach, describe, expect, it } from "vitest";
import { DemoProvider } from "../server/ai/provider.js";
import { EXAMPLE } from "../shared/config.js";
import { isExampleAddress } from "../server/data/example-reset.js";
import { makeWorld, type World } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";

// A workspace started on the example data then connects a real sending software (the founder's
// journey: example on the home screen, example platform forgotten, then a real tool). Before the automatic removal,
// the fake records stayed mixed with the real ones and a real send could target the example addresses.

let world: World;
afterEach(async () => world?.close());

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function resendFetch() {
  const sent: string[] = [];
  const fn = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.host !== "api.resend.com") return json({}, 404);
    if (url.pathname === "/domains") return json({ data: [{ name: EXAMPLE.domain, status: "verified" }] });
    if (url.pathname === "/contacts") return json({ data: [], has_more: false });
    if (url.pathname === "/emails" && init.method === "POST") {
      sent.push(...[JSON.parse(String(init.body)).to].flat());
      return json({ id: `re_${sent.length}` });
    }
    return json({}, 404);
  }) as typeof fetch;
  return { fn, sent };
}

const count = (sql: string, ...args: unknown[]) => (world.db.$client.prepare(sql).get(...args) as { n: number }).n;

describe("example data then a real sending software", { timeout: 60_000 }, () => {
  it("connecting a real sending software removes the example data: no real send to an example address", async () => {
    const resend = resendFetch();
    world = await makeWorld({ ai: new DemoProvider(fixtures()), deps: { fetch: resend.fn } });
    const c = world.client();
    const acc = await c.register("fondateur@vrai-client.fr", { name: "Vrai client" });
    const ws = acc.workspace.id;
    await c.ok("POST", "/api/onboarding/example");
    const platforms = await c.ok("GET", "/api/connections?kind=platform");
    const exampleSource = (await c.ok("GET", "/api/connections?kind=source"))[0];
    expect(exampleSource.provider).toBe("example_source");
    // The founder forgets the example platform: the example source and everything that comes from it stay.
    await c.ok("DELETE", `/api/connections/${platforms[0].id}`);
    expect(count("SELECT COUNT(*) AS n FROM source_records WHERE workspace_id = ?", ws)).toBeGreaterThan(1000);
    expect(count("SELECT COUNT(*) AS n FROM exclusions WHERE workspace_id = ?", ws)).toBeGreaterThan(0);
    expect(count("SELECT COUNT(*) AS n FROM newsletters WHERE workspace_id = ? AND status = 'done'", ws)).toBe(3);

    // A real sending software (Resend, simulated responses): the example data leave with the connection.
    await c.ok("POST", "/api/connections", { provider: "resend", label: "Resend", config: { apiKey: "re_vraie_cle" } });
    expect(count("SELECT COUNT(*) AS n FROM connections WHERE workspace_id = ? AND provider LIKE 'example%'", ws)).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM source_records WHERE workspace_id = ?", ws)).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM exclusions WHERE workspace_id = ?", ws)).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM newsletters WHERE workspace_id = ?", ws)).toBe(0);
    const knowledge = await c.ok("GET", "/api/knowledge");
    expect(knowledge.total).toBe(0);
    // The example source no longer exists: impossible to make it the subscriber list.
    expect((await c.put("/api/subscribers/rule", { connectionId: exampleSource.id })).status).toBe(404);
    // The example sender (newsletter@example.com) does not stay the workspace's sender.
    const after = await c.ok("GET", "/api/account");
    expect(after.workspace.fromEmail ?? "").not.toContain(EXAMPLE.domain);
    expect(after.exampleData).toBe(false);
    // The example data no longer reload in a workspace that has a real tool.
    expect((await c.post("/api/onboarding/example")).status).toBe(409);
    expect(resend.sent.filter(isExampleAddress)).toEqual([]);
  });

  it("state left by the old code (real sending software AND example source): a real send targeted the example addresses, the removal prevents it", async () => {
    const resend = resendFetch();
    world = await makeWorld({ ai: new DemoProvider(fixtures()), deps: { fetch: resend.fn } });
    const c = world.client();
    const acc = await c.register("ancien@vrai-client.fr", { name: "Ancien" });
    const ws = acc.workspace.id;
    await c.ok("POST", "/api/onboarding/example");
    await c.ok("POST", "/api/brand/proposal/accept");
    // What the old code allowed: the example platform replaced by a real sending software, the example
    // source kept (reproduced here in the database, as a previous version would leave it).
    world.db.$client.prepare("UPDATE connections SET provider = 'resend' WHERE workspace_id = ? AND kind = 'platform'").run(ws);
    const exampleSource = (await c.ok("GET", "/api/connections?kind=source"))[0];
    await c.ok("PUT", "/api/subscribers/rule", { connectionId: exampleSource.id });
    const nl = await c.ok("POST", "/api/newsletters", { name: "Mélange" });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "On annonce les modèles partagés et l'export." });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Oui, inclus dans l'offre Équipe. 30 est juste." });
    await c.ok("POST", `/api/newsletters/${nl.id}/versions/actifs/figures`, { figures: ["30"] });
    const pf = await c.ok("GET", `/api/newsletters/${nl.id}/preflight`);
    // The recipients of a send through a real software are the fake @example.com records.
    expect(pf.recipientCount).toBeGreaterThan(100);
    const exclusions = count("SELECT COUNT(*) AS n FROM exclusions WHERE workspace_id = ?", ws);
    expect(exclusions).toBeGreaterThan(0);
    // The "Retirer les données d'exemple" (Remove example data) button resets the workspace: no recipient left, no example
    // sender, the real sending software stays.
    const preview = await c.ok("GET", "/api/workspace/example-data");
    expect(preview.present).toBe(true);
    await c.ok("POST", "/api/workspace/example-data/remove", { confirm: true });
    expect(count("SELECT COUNT(*) AS n FROM contacts WHERE workspace_id = ?", ws)).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM exclusions WHERE workspace_id = ?", ws)).toBe(0);
    expect((await c.ok("GET", "/api/connections?kind=platform"))[0].provider).toBe("resend");
    expect(resend.sent.filter(isExampleAddress)).toEqual([]);
  });
});
