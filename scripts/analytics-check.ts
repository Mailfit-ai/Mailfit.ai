// Proof that PostHog receives data, from a development machine: a throwaway demo account (in-memory
// database, demo AI, example data) goes through a short journey, and each PostHog product receives
// something. Everything is tagged environment = "local-test"; no real data, no network call outside PostHog.
//
//   POSTHOG_KEY=phc_... npx tsx scripts/analytics-check.ts
import { Client as McpClient, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { DemoProvider } from "../server/ai/provider.js";
import { captureError, captureRaw, forwardLogLine, startAnalytics, stopAnalytics, analyticsFailures } from "../server/analytics/index.js";
import { readAnalytics } from "../server/env.js";
import { API } from "../shared/config.js";
import { makeWorld } from "../tests/helpers/world.js";
import { fixtures } from "../tests/helpers/fixtures.js";
import { apiClient, injectFetch } from "../tests/helpers/api.js";

const ENVIRONMENT = "local-test";

async function main() {
  const conf = readAnalytics({ POSTHOG_KEY: process.env.POSTHOG_KEY, POSTHOG_HOST: process.env.POSTHOG_HOST, POSTHOG_ENVIRONMENT: ENVIRONMENT }, false);
  if (!conf) throw new Error("POSTHOG_KEY (phc_...) attendue dans l'environnement.");
  const world = await makeWorld({ ai: new DemoProvider(fixtures()) });
  if (!startAnalytics({ ...conf, db: world.db, flushAt: 1 })) throw new Error("PostHog n'a pas démarré.");
  const sent: string[] = [];
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "");
  const email = `demo-${stamp}@example.com`;

  // People, groups, product events, AI (versions written by the demo AI).
  const c = world.client();
  await c.register(email, { name: "Démo local-test" });
  await c.ok("POST", "/api/onboarding/example");
  await c.ok("POST", "/api/brand/proposal/accept");
  const nl = await c.ok("POST", "/api/newsletters", { name: "Essai local-test" });
  await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "On annonce les modèles partagés et l'export." });
  await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Oui, inclus dans l'offre Équipe." });
  sent.push(
    "$identify, $groupidentify, user_signed_up, terms_accepted, email_verified, organization_created, workspace_created, example_data_chosen, sync_completed, newsletter_created, brief_validated, groups_proposed, chat_message_sent, versions_generated, $ai_generation",
  );

  // Public API and MCP.
  const created = await c.ok("POST", "/api/api-keys", { name: "local-test", scopes: ["lecture"] });
  await apiClient(world, created.key).ok("GET", "/v1/me");
  const mcp = new McpClient({ name: "analytics-check", version: "1.0.0" }, { versionNegotiation: { mode: "legacy" } });
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL(`${world.services.runtime.publicUrl}${API.mcpPath}`), {
      fetch: injectFetch(world),
      requestInit: { headers: { authorization: `Bearer ${created.key}` } },
    }),
  );
  await mcp.listTools();
  await mcp.callTool({ name: "mailfit_count_contacts", arguments: {} });
  await mcp.close();
  sent.push("api_key_created, api_called, $mcp_initialize, $mcp_tools_list, $mcp_tool_call");

  // Error tracking and logs.
  const acc = await c.ok("GET", "/api/account");
  captureError(
    new Error(`Erreur d'essai ${ENVIRONMENT} (scripts/analytics-check.ts)`),
    { ref: `check-${stamp}` },
    { userId: acc.user.id, orgId: acc.organization.id, workspaceId: acc.workspace.id },
  );
  forwardLogLine(JSON.stringify({ level: 30, time: Date.now(), msg: `journal d'essai ${ENVIRONMENT}`, reqId: `check-${stamp}` }));
  forwardLogLine(JSON.stringify({ level: 50, time: Date.now(), msg: `erreur d'essai ${ENVIRONMENT}`, reqId: `check-${stamp}` }));
  captureRaw("analytics_check", acc.user.id, { check: stamp }, { organization: acc.organization.id, workspace: acc.workspace.id });
  sent.push("$exception, 2 lignes de journal (info, error), analytics_check");

  await new Promise((r) => setTimeout(r, 500));
  await stopAnalytics();
  await world.close();
  console.log(`Envoyé à ${conf.host} (environment = ${ENVIRONMENT}, personne ${email}, check ${stamp}) :`);
  for (const s of sent) console.log(`- ${s}`);
  console.log(`Échecs d'envoi : ${analyticsFailures()}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
