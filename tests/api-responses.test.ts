import { expect, it, onTestFinished } from "vitest";
import { DemoProvider } from "../server/ai/provider.js";
import { OPERATIONS } from "../server/api/operations.js";
import { RESPONSES } from "../server/api/responses.js";
import { encryptJson } from "../server/security/crypto.js";
import { waitForRunner } from "../server/sending/service.js";
import { webhookTick } from "../server/api/webhooks.js";
import { API, EXAMPLE } from "../shared/config.js";
import { makeWorld } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";
import { apiClient } from "./helpers/api.js";
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "content-type": "application/json" } });

// Public API responses: every operation is really called and its response validated against the documented
// schema (server/api/responses.ts). A field added, removed or changed without documentation makes the test fail.
it("every operation answers according to its documented schema", async () => {
  // More calls than one minute allows: rate limit raised for this test only.
  const limits = (API as any).rateLimits.free;
  const saved = limits.requestsPerMinute;
  limits.requestsPerMinute = 10_000;
  onTestFinished(() => void (limits.requestsPerMinute = saved));
  const ai = new DemoProvider(fixtures());
  const generate = ai.generate.bind(ai);
  // Edit by our AI: fixed response.
  ai.generate = async <T>(req: any): Promise<T> =>
    req.task === "retouch"
      ? ({ subject: "Retouchée", preheader: "", blocks: [{ type: "paragraph", text: "Plus court.", title: "", url: "", items: [] }] } as T)
      : generate<T>(req);
  const fn = (async (input: any, _init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.host === "hooks.example.test") return new Response("ok");
    if (url.pathname === "/domains") return json({ data: [{ name: EXAMPLE.domain, status: "verified" }] });
    if (url.pathname === "/contacts") return json({ data: [], has_more: false });
    if (url.pathname === "/emails") return json({ id: "re_1" });
    return json({}, 404);
  }) as typeof fetch;
  const world = await makeWorld({ ai, deps: { fetch: fn }, runtime: { allowPrivateHosts: ["hooks.example.test"], featuresForce: ["automation"] } });
  const c = world.client();
  await c.register("owner@example.com", { name: "Exemple SAS" });
  await c.ok("POST", "/api/onboarding/example");
  await c.ok("POST", "/api/brand/proposal/accept");
  const acc = await c.ok("GET", "/api/account");
  world.db.$client
    .prepare("UPDATE connections SET provider = ?, config_enc = ? WHERE workspace_id = ? AND kind = 'platform'")
    .run("resend", encryptJson({ apiKey: "re_test" }, world.services.masterKey), acc.workspace.id);
  const source = (await c.ok("GET", "/api/connections?kind=source"))[0];
  await c.ok("PUT", "/api/subscribers/rule", { connectionId: source.id });
  const key = (await c.ok("POST", "/api/api-keys", { name: "x", scopes: ["lecture", "ecriture", "envoi"] })).key;
  const api = apiClient(world, key);
  const seen = new Set<string>();
  const r = async (name: string, m: string, u: string, b?: any, h?: any) => {
    const x = await api.call(m, u, b, h);
    if (!RESPONSES[name]) {
      expect(x.json?.error?.code, name).toBeTruthy();
      return x.json;
    }
    expect(x.status, `${name} ${JSON.stringify(x.json).slice(0, 300)}`).toBeLessThan(300);
    const parsed = RESPONSES[name].safeParse(x.json);
    expect(parsed.success, `${name} : ${parsed.success ? "" : JSON.stringify(parsed.error.issues.slice(0, 5))}`).toBe(true);
    seen.add(name);
    return x.json;
  };
  await r("getMe", "GET", "/v1/me");
  const cs = await r("listContacts", "GET", "/v1/contacts?limit=2");
  await r("getContact", "GET", `/v1/contacts/${encodeURIComponent(cs.data[0].email)}`);
  await r("upsertContacts", "POST", "/v1/contacts", { contacts: [{ email: "n@example.com", attributes: { a: 1 } }] });
  await r("deleteContact", "DELETE", "/v1/contacts/n%40example.com");
  await r("getGraph", "GET", "/v1/graph");
  await r("rankBranches", "POST", "/v1/graph/branches", { brief: "Annonce", useAi: false });
  await r("getWritingContext", "GET", "/v1/writing-context");
  const d = await r("createDraft", "POST", "/v1/newsletters/drafts", { brief: "Annonce" });
  const g = await r("listGroups", "GET", `/v1/newsletters/${d.id}/groups`);
  for (const id of g.missing)
    await r("writeVersion", "PUT", `/v1/newsletters/${d.id}/versions/${id}`, { subject: "S", blocks: [{ type: "paragraph", text: "x" }] });
  await r("listNewsletters", "GET", "/v1/newsletters");
  await r("getNewsletter", "GET", `/v1/newsletters/${d.id}`);
  await r("listCategories", "GET", "/v1/categories");
  await r("setNewsletterCategory", "PUT", `/v1/newsletters/${d.id}/category`, { categoryId: null });
  await r("listVersions", "GET", `/v1/newsletters/${d.id}/versions`);
  await r("validateVersion", "POST", `/v1/newsletters/${d.id}/versions/${g.missing[0]}/validate`, {});
  await r("getBranches", "GET", `/v1/newsletters/${d.id}/branches`);
  const plan = await r("getSendPlan", "GET", `/v1/newsletters/${d.id}/send-plan`);
  await r("sendTest", "POST", `/v1/newsletters/${d.id}/test`, { cohortId: g.missing[0], to: "moi@example.com" });
  const nl2 = await r("createNewsletter", "POST", "/v1/newsletters", { name: "D", brief: "On annonce les modèles partagés et l'export." });
  await r("replyNewsletter", "POST", `/v1/newsletters/${nl2.id}/messages`, { text: "Oui, inclus dans l'offre Équipe. 30 est juste." });
  await api.call("POST", `/v1/newsletters/${nl2.id}/versions/actifs/validate`, { figures: ["30"] });
  const t = await r("createTemplate", "POST", "/v1/templates", { newsletterId: nl2.id, kind: "transactional" });
  await r("listTemplates", "GET", "/v1/templates");
  await r("getTemplate", "GET", `/v1/templates/${t.id}`);
  await r("updateTemplate", "PATCH", `/v1/templates/${t.id}`, { name: "D2" });
  await r("chooseTemplateVersion", "POST", `/v1/templates/${t.id}/choose`, { email: cs.data[0].email });
  await r("sendTemplate", "POST", `/v1/templates/${t.id}/send`, { email: cs.data[0].email }, { "idempotency-key": "k1" });
  await r("getTemplateResults", "GET", `/v1/templates/${t.id}/results`);
  await r("archiveTemplate", "DELETE", `/v1/templates/${t.id}`);
  await r("trackEvent", "POST", "/v1/events", { name: "user.signed_up", email: cs.data[0].email, properties: { plan: "free" } });
  await r("scheduleSend", "POST", `/v1/newsletters/${d.id}/schedule`, { confirm: true, expectedCount: plan.recipientCount, at: "2027-01-05T09:00" });
  await r("cancelSend", "POST", `/v1/newsletters/${d.id}/cancel`);
  await r("cancelNothing", "POST", `/v1/newsletters/${d.id}/cancel`);
  await r("launchSend", "POST", `/v1/newsletters/${d.id}/send`, { confirm: true, expectedCount: plan.recipientCount });
  await waitForRunner(d.id);
  await r("launchAgain", "POST", `/v1/newsletters/${d.id}/send`, { confirm: true, expectedCount: plan.recipientCount });
  await r("getResults", "GET", `/v1/newsletters/${d.id}/results`);
  await r("getResultsNotSent", "GET", `/v1/newsletters/${nl2.id}/results`);
  await r("createUnsubscribe", "POST", "/v1/unsubscribes", { email: "p@example.com" });
  await r("listUnsubscribes", "GET", "/v1/unsubscribes");
  const w = await r("createWebhook", "POST", "/v1/webhooks", { url: "https://hooks.example.test/x", events: ["send.finished"] });
  await r("listWebhooks", "GET", "/v1/webhooks");
  await r("testWebhook", "POST", `/v1/webhooks/${w.id}/test`);
  await webhookTick(world.services);
  await r("listDeliveries", "GET", `/v1/webhooks/${w.id}/deliveries`);
  await r("deleteWebhook", "DELETE", `/v1/webhooks/${w.id}`);
  await r("regenerateVersions", "POST", `/v1/newsletters/${nl2.id}/regenerate`, { cohortIds: ["actifs"] });
  await r("retouchVersion", "POST", `/v1/newsletters/${nl2.id}/versions/actifs/retouch`, { instruction: "Plus court" });
  const axes = (await api.ok("GET", `/v1/newsletters/${nl2.id}/branches`)).candidates.find((x: any) => !x.discarded);
  await r("chooseBranch", "PUT", `/v1/newsletters/${nl2.id}/branch`, { axes: [axes.id] });
  // Errors: a clean code and message.
  const nothing = await api.call("POST", `/v1/newsletters/${d.id}/cancel`);
  expect(nothing.json.error.code).toBe("nothingToCancel");
  const notSent = await api.call("GET", `/v1/newsletters/${nl2.id}/results`);
  expect(notSent.json.error.code).toBe("notSent");
  expect(notSent.json.error.message).not.toBe(nothing.json.error.message);
  // All operations have a schema, and all have been checked.
  for (const op of OPERATIONS) {
    expect(RESPONSES[op.id], op.id).toBeDefined();
    expect(seen.has(op.id), op.id).toBe(true);
  }
  await world.close();
}, 180_000);
