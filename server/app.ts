import Fastify, { type FastifyInstance } from "fastify";
import { ANALYTICS, LIMITS } from "../shared/config.js";
import { redactUrl } from "../shared/analytics.js";
import type { Services } from "./context.js";
// Audience analytics (PostHog): request context, product events, errors, logs.
import { analyticsEnabled, logStream } from "./analytics/index.js";
import { registerAnalytics } from "./analytics/http.js";
// What every request goes through, Better Auth, the request context, routes without a session.
import { registerHttpHooks } from "./http/hooks.js";
import { registerAuthRoutes } from "./auth/routes.js";
import { createRoute } from "./http/context.js";
import { registerPublicRoutes } from "./http/public-routes.js";
// One routes file per domain (server/<domain>/routes.ts).
import { registerAccountRoutes } from "./accounts/routes.js";
import { registerShowcaseRoutes } from "./demo/routes.js";
import { registerConnectionRoutes } from "./connections/routes.js";
import { registerInterestRoutes, registerStaffRoutes, staffOnlyFor } from "./interest/routes.js";
import { registerMediaRoutes } from "./media/routes.js";
import { registerNewsletterRoutes } from "./newsletters/routes.js";
import { registerExampleDataRoutes } from "./data/routes.js";
import { registerAudienceRoutes } from "./audience/routes.js";
import { registerBrandRoutes } from "./brand/routes.js";
import { registerCategoryRoutes } from "./categories/routes.js";
import { registerSendingPublicRoutes, registerSendingRoutes } from "./sending/routes.js";
import { registerStatsRoutes } from "./stats/routes.js";
import { registerExclusionRoutes } from "./exclusions/routes.js";
import { registerSubscriberRoutes } from "./subscribers/routes.js";
import { registerIntelligenceRoutes } from "./intelligence/routes.js";
import { registerVersionRoutes } from "./versions/routes.js";
import { registerBillingRoutes } from "./billing/routes.js";
import { registerInstanceRoutes } from "./instance/routes.js";
import { registerEnrichRoutes } from "./enrich/routes.js";
import { registerGraphRoutes } from "./graph/routes.js";
import { registerAutomationPublicRoutes, registerAutomationRoutes } from "./automation/routes.js";
// API and MCP: public API /v1, MCP server /mcp, API keys.
import { createApiRuntime, registerApi, registerApiKeyRoutes } from "./api/plugin.js";
import { registerMcp } from "./mcp/server.js";
import { serveInterface } from "./http/interface.js";

// The application: hooks, then the routes of each domain, in a fixed order (the route list and the isolation test
// read it). Each domain registers its own routes with the `route` helper (verified context, server/http/context.ts).

// interfaceDir: the built interface to serve as well (self edition on a server, server/http/interface.ts).
export function buildApp(s: Services, opts: { logger?: boolean; interfaceDir?: string } = {}): FastifyInstance {
  const app = Fastify({
    // With PostHog: standard output (journald) stays the same, a masked copy goes to PostHog Logs.
    logger: opts.logger
      ? {
          level: "info",
          redact: ["req.headers.authorization", "req.headers.cookie", "req.body"],
          // Addresses that carry a token or a secret in their path (unsubscribe page, workflow incoming address):
          // the path is masked before it is written.
          serializers: {
            req: (req: { method: string; url: string; ip?: string }) => ({
              method: req.method,
              url: redactUrl(req.url, ANALYTICS.readerPaths),
              remoteAddress: req.ip,
            }),
          },
          ...(analyticsEnabled() ? { stream: logStream() } : {}),
        }
      : false,
    // Low limit by default; the import routes raise it one by one.
    bodyLimit: LIMITS.bodyBytes,
    // Client IP address: the one of the connection, except behind a declared proxy (TRUST_PROXY).
    trustProxy: s.runtime.trustProxy === false ? false : s.runtime.trustProxy,
  });
  // Audience analytics: before any other hook (the request and its tasks inherit its context).
  registerAnalytics(app, s);
  // List of registered routes (the isolation test tries them all, one by one).
  const routeList: { method: string; url: string }[] = [];
  app.addHook("onRoute", (r) => {
    for (const m of [r.method].flat()) if (m !== "HEAD") routeList.push({ method: String(m), url: r.url });
  });
  app.decorate("routeList", routeList);
  // False with MAIL_DRIVER=off (no product email): the interface reads it in /api/meta.
  const productEmail = s.mail?.enabled !== false;

  registerHttpHooks(app, s, opts);
  registerAuthRoutes(app, s, productEmail);
  const route = createRoute(app, s);
  registerPublicRoutes(app, s, productEmail);
  // Account and organization, team and clients, preferences, plan, export, newsletter list, email log.
  registerAccountRoutes(app, s, route);
  registerShowcaseRoutes(app, s);
  registerConnectionRoutes(route);
  registerInterestRoutes(route);
  registerMediaRoutes(route);
  registerNewsletterRoutes(route);
  registerExampleDataRoutes(route);
  registerAudienceRoutes(route);
  registerBrandRoutes(route);
  registerCategoryRoutes(route);
  registerSendingRoutes(route);
  // Hosted unsubscribe and provider notifications (no session, raw body).
  registerSendingPublicRoutes(app, s);
  registerStatsRoutes(route);
  registerExclusionRoutes(route);
  registerSubscriberRoutes(route);
  registerIntelligenceRoutes(route);
  // Versions per axis, single version, per-person send time, journey of each email.
  registerVersionRoutes(route);
  registerBillingRoutes(app, s, route);
  // Integration requests: the product team's screen. Outside ADMIN_EMAILS (and without a session): "not found".
  const staffOnly = staffOnlyFor(s);
  registerStaffRoutes(app, s, staffOnly);
  // Local edition: AI provider, public address, enrichment key.
  registerInstanceRoutes(route, s);
  registerEnrichRoutes(app, s, route, staffOnly);
  registerGraphRoutes(route);
  // API keys, then the API and MCP.
  registerApiKeyRoutes(route);
  // Workflows and transactional emails ("automation" feature, server/automation).
  registerAutomationRoutes(route);
  // Incoming addresses of workflows (no session: the secret in the address, optional signature).
  registerAutomationPublicRoutes(app, s);
  const apiRuntime = createApiRuntime(s);
  registerApi(app, s, apiRuntime);
  registerMcp(app, s, apiRuntime);
  if (opts.interfaceDir) {
    if (serveInterface(app, opts.interfaceDir, s.runtime.https)) console.log(`Interface: served from ${opts.interfaceDir}/`);
    else console.warn(`Interface: ${opts.interfaceDir}/index.html not found, run \`npm run build\` first (the API answers, the pages do not).`);
  }

  return app;
}
