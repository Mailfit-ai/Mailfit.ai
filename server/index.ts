import { INTERFACE_FILES, PORTS, PRODUCT } from "../shared/config.js";
import { currentEdition, editionAllows, readStripeEnv } from "./env.js";
import { openServices } from "./services.js";
import { buildApp } from "./app.js";
import { pauseInterruptedSends, startScheduler } from "./sending/service.js";
// Automatic sync of integrations.
import { startConnectionSync } from "./connections/sync.js";
// Stripe subscriptions.
import { createBillingRuntime } from "./billing/service.js";
// Snapshots of the contacts graph (on each sync, and every week).
import { startGraphScheduler } from "./graph/service.js";
// API and MCP: outgoing webhooks.
import { startApiWebhooks } from "./api/webhooks.js";
// Daily summary of integration requests (inactive without INTEREST_DIGEST_TO).
import { startInterestDigest } from "./interest/staff.js";
// Audience analytics (PostHog): nothing without POSTHOG_KEY.
import { startAnalytics, stopAnalytics } from "./analytics/index.js";
import { startEnrichRunner } from "./enrich/runner.js";
import { startAutomation } from "./automation/engine.js";
import { startLocalFeedback } from "./sending/local-feedback.js";
import { showcaseContent } from "./demo/showcase.js";

const services = await openServices({
  // Before everything else: Fastify's log and the first errors benefit from it.
  onDb: (db, { analytics }) => {
    if (analytics) {
      const on = startAnalytics({ ...analytics, db });
      console.log(on ? `Analytics: PostHog (${analytics.host}, ${analytics.environment})` : "Analytics: off (key refused)");
    } else console.log("Analytics: off (no POSTHOG_KEY)");
  },
});
const { db, runtime, ai, mail, enrich } = services;

pauseInterruptedSends(db);

// Never the key: only whether the real service is plugged in.
console.log(`Enrichment: ${enrich?.lookup?.kind === "http" ? "service connected" : enrich?.lookup ? "simulated (no key)" : "closed (no key)"}`);
// Payment open only with a readable Stripe secret key (never shown). Local edition: never read.
const stripeEnv = editionAllows("billing") ? readStripeEnv() : null;
if (stripeEnv?.refused) console.warn(`Payment closed: ${stripeEnv.refused}.`);
const billing = stripeEnv ? createBillingRuntime(stripeEnv, globalThis.fetch) : null;
console.log(
  billing
    ? `Payment: Stripe in ${billing.mode} mode${billing.webhookSecret ? "" : " (STRIPE_WEBHOOK_SECRET empty: webhooks refused)"}`
    : editionAllows("billing")
      ? "Payment: closed (no Stripe key)"
      : "Payment: none (self edition)",
);
// Self edition on a server: the same process serves the built interface (dist/), next to /api, /v1 and /mcp.
const interfaceDir = runtime.production && editionAllows("servesInterface") ? INTERFACE_FILES.distDir : undefined;
const app = buildApp({ ...services, billing }, { logger: true, interfaceDir });
// Scheduled sends: started at the set time.
startScheduler(services);
// Integrations checked regularly (revoked key seen without waiting for the client).
startConnectionSync(services);
// Contacts graph.
startGraphScheduler(services);
// API and MCP: events collected and delivered to the clients' webhooks.
startApiWebhooks(services);
if (editionAllows("staffBackOffice")) startInterestDigest(services);
startEnrichRunner(services);
// Workflows and transactional emails: a single timer (source collection, events, journeys).
startAutomation(services);
// Local edition without a public address: unsubscribes and bounces read back at the sending tool.
if (editionAllows("localAddressGuard")) startLocalFeedback(services);
if (ai.mode === "none") console.warn("AI: none set up yet. Choose one in Settings > AI and enrichment, or set AI_MODE (docs/ai-providers.md).");
// Listens on 127.0.0.1 by default (HOST: 0.0.0.0 in a container, behind its proxy).
// API_PORT: second local instance (QA, screenshots) next to the development servers.
const apiPort = Number(process.env.API_PORT) || PORTS.api;
await app.listen({ host: runtime.host, port: apiPort });
console.log(`${PRODUCT.name}: listening on http://${runtime.host}:${apiPort} (edition: ${currentEdition()}, AI: ${ai.mode}, emails: ${mail.driver})`);
// The showcase shared by every account: built (or rebuilt when its content changed) in its own process, once the
// server listens. The one already built stays served until the new one is complete. Demo off (MAILFIT_DEMO), or no
// showcase: nothing.
const builder = await showcaseContent()?.startBuilder(services);

const stop = async () => {
  builder?.kill();
  await app.close();
  // PostHog queue flushed (at most ANALYTICS.shutdownMs) before closing the database.
  await stopAnalytics();
  db.$client.close();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
