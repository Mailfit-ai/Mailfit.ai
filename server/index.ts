import { INTERFACE_FILES, PORTS, PRODUCT } from "../shared/config.js";
import { currentEdition, editionAllows, readStripeEnv } from "./env.js";
import { openServices } from "./services.js";
import { buildApp } from "./app.js";
import { pauseInterruptedSends, startScheduler } from "./sending/service.js";
// Automatic sync of integrations.
import { startConnectionSync } from "./connections/sync.js";
// Snapshots of the contacts graph (on each sync, and every week).
import { startGraphScheduler } from "./graph/service.js";

const services = await openServices({
});
const { db, runtime, ai, mail, enrich } = services;

pauseInterruptedSends(db);

// Self edition on a server: the same process serves the built interface (dist/), next to /api, /v1 and /mcp.
const interfaceDir = runtime.production && editionAllows("servesInterface") ? INTERFACE_FILES.distDir : undefined;
const app = buildApp({ ...services, billing }, { logger: true, interfaceDir });
// Scheduled sends: started at the set time.
startScheduler(services);
// Integrations checked regularly (revoked key seen without waiting for the client).
startConnectionSync(services);
// Contacts graph.
startGraphScheduler(services);
if (ai.mode === "none") console.warn("AI: none set up yet. Choose one in Settings > AI and enrichment, or set AI_MODE (docs/ai-providers.md).");
// Listens on 127.0.0.1 by default (HOST: 0.0.0.0 in a container, behind its proxy).
// API_PORT: second local instance (QA, screenshots) next to the development servers.
const apiPort = Number(process.env.API_PORT) || PORTS.api;
await app.listen({ host: runtime.host, port: apiPort });
console.log(`${PRODUCT.name}: listening on http://${runtime.host}:${apiPort} (edition: ${currentEdition()}, AI: ${ai.mode}, emails: ${mail.driver})`);

const stop = async () => {
  await app.close();
  db.$client.close();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
