import { afterEach, describe, expect, it } from "vitest";
import { encryptJson } from "../server/security/crypto.js";
import { automationIdle } from "../server/automation/engine.js";
import { EXAMPLE } from "../shared/config.js";
import { makeWorld, type World } from "./helpers/world.js";

// Transactional emails screen, "New email" from what the email must say: the AI writes the versions, its questions and
// the figures to confirm come back to the screen, then the template is created. Without a direct sending tool,
// creation is refused with templateNotDirect (the versions are finalized for that tool).

let world: World;
afterEach(async () => {
  await automationIdle();
  await world?.close();
});

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const fetchFake = (async (input: any) => {
  const url = new URL(String(input));
  if (url.pathname === "/domains") return json({ data: [{ name: EXAMPLE.domain, status: "verified" }] });
  return json({ data: [] });
}) as typeof fetch;

async function ready(direct: boolean) {
  world = await makeWorld({ deps: { fetch: fetchFake }, runtime: { featuresForce: ["automation"] } });
  const c = world.client();
  await c.register("owner@example.com", { name: "Exemple SAS" });
  await c.ok("POST", "/api/onboarding/example");
  await c.ok("POST", "/api/brand/proposal/accept");
  const acc = await c.ok("GET", "/api/account");
  if (direct)
    world.db.$client
      .prepare("UPDATE connections SET provider = 'resend', config_enc = ? WHERE workspace_id = ? AND kind = 'platform'")
      .run(encryptJson({ apiKey: "re_test" }, world.services.masterKey), acc.workspace.id);
  return c;
}

describe("new single email from a text", () => {
  it("brief, the AI's question answered, figures confirmed: the template exists, never a newsletter step", async () => {
    const c = await ready(true);
    const first = await c.ok("POST", "/api/unit-emails/write", {
      name: "Bienvenue",
      kind: "transactional",
      brief: "On annonce les modèles partagés et l'export.",
    });
    expect(first.status).toBe("questions");
    expect(first.draftId).toBeTruthy();
    expect(first.questions.length + (first.message ? 1 : 0)).toBeGreaterThan(0);
    let next = await c.ok("POST", "/api/unit-emails/write", {
      name: "Bienvenue",
      kind: "transactional",
      draftId: first.draftId,
      answer: "Oui, inclus dans l'offre Équipe. 30 est juste.",
    });
    if (next.status === "questions") {
      expect(next.blocking.length).toBeGreaterThan(0);
      expect(next.blocking[0].name).toBeTruthy();
      next = await c.ok("POST", "/api/unit-emails/write", { name: "Bienvenue", kind: "transactional", draftId: first.draftId, confirm: true });
    }
    expect(next.status).toBe("created");
    expect(next.template.name).toBe("Bienvenue");
    expect(next.template.kind).toBe("transactional");
    const list = await c.ok("GET", "/api/unit-emails");
    expect(list.data.map((m: any) => m.id)).toContain(next.template.id);
  });

  it("a text is required, a kind too", async () => {
    const c = await ready(true);
    expect((await c.call("POST", "/api/unit-emails/write", { kind: "marketing", brief: " " })).status).toBe(400);
    expect((await c.call("POST", "/api/unit-emails/write", { brief: "Bonjour" })).status).toBe(400);
  });

  it("without a direct sending tool: the screen says so on opening, creation is refused with templateNotDirect", async () => {
    const c = await ready(false);
    const list = await c.ok("GET", "/api/unit-emails");
    expect(list.direct).toBe(false);
    const before = (await c.ok("GET", "/api/newsletters")).length;
    const r = await c.call("POST", "/api/unit-emails/write", { kind: "transactional", brief: "On annonce les modèles partagés et l'export." });
    expect([r.status, r.json.code]).toEqual([409, "templateNotDirect"]);
    // Nothing written for nothing: no draft newsletter was created.
    expect((await c.ok("GET", "/api/newsletters")).length).toBe(before);
  });
});
