import type { FastifyInstance } from "fastify";
import { ANALYTICS, AUTH, DEPLOY, EDITION_CAPABILITIES, EXAMPLE, type EditionCapability, IMAGES, PERMISSIONS, PLANS, PRODUCT } from "../../shared/config.js";
import { PLATFORMS, SOURCES } from "../../shared/integrations.js";
import { IMAGE_ERRORS } from "../../shared/messages.js";
import { signupOpen } from "../accounts/first-account.js";
import * as accounts from "../accounts/service.js";
import type { Services } from "../context.js";
import { showcaseContent } from "../demo/showcase.js";
import { currentEdition, editionAllows, showcaseOn } from "../env.js";
import * as media from "../media/service.js";

// Routes without a session: health check, product metadata read by the interface, public information of an
// invitation, images served to mail clients. Registered by server/app.ts.

export function registerPublicRoutes(app: FastifyInstance, s: Services, productEmail: boolean) {
  // Health check (deployment): the process answers and the database is readable. Nothing else comes out of it.
  app.get(DEPLOY.healthPath, async (_req, reply) => {
    try {
      s.db.$client.prepare("SELECT 1").get();
      return { ok: true };
    } catch {
      return reply.status(503).send({ ok: false });
    }
  });
  app.get("/api/meta", async () => ({
    product: PRODUCT.name,
    // Edition and what it allows (shared/config/editions.ts, EDITION_CAPABILITIES): the interface reads nothing else.
    edition: currentEdition(),
    capabilities: Object.fromEntries((Object.keys(EDITION_CAPABILITIES) as EditionCapability[]).map((c) => [c, editionAllows(c)])),
    signupOpen: signupOpen(s),
    // Shared demo on (server/demo/showcase.ts): its button is shown, its banner names it.
    showcase: showcaseOn(),
    showcaseLabel: showcaseOn() ? (showcaseContent()?.label ?? null) : null,
    landingUrl: s.runtime.landingUrl,
    // Announced addresses of the API and the MCP server (Settings > API and MCP).
    apiUrl: s.runtime.apiUrl,
    mcpUrl: s.runtime.mcpUrl,
    aiMode: s.ai.mode,
    // unverified (never tried on a real account): internal, reserved for PostHog events.
    platforms: PLATFORMS.map(({ unverified: _u, ...p }) => p),
    sources: SOURCES.map(({ unverified: _u, ...p }) => p),
    permissions: PERMISSIONS,
    plans: editionAllows("billing") ? PLANS : [],
    passwordMinLength: AUTH.passwordMinLength,
    productEmail,
    // No email service: links are written to the server's terminal and to the journal file (server/mail/mailer.ts).
    mailJournal: s.mail?.driver === "journal",
    example: { companyName: EXAMPLE.companyName },
    // Audience analytics: project key (public) and relay on our domain. null without POSTHOG_KEY.
    analytics: s.runtime.analytics
      ? { key: s.runtime.analytics.key, apiHost: ANALYTICS.relayPath, uiHost: ANALYTICS.uiHost, environment: s.runtime.analytics.environment }
      : null,
  }));
  app.get("/api/invitations/:id", async (req: any) => accounts.invitationPublicInfo(s, req.params.id));
  // Images served to mail clients. Address impossible to guess, type checked at import, never interpreted.
  app.get(`${IMAGES.path}/:id`, async (req: any, reply) => {
    const img = await media.readPublicImage(s, String(req.params.id));
    if (!img) return reply.code(404).send({ error: IMAGE_ERRORS.notFound });
    return reply
      .header("content-type", img.mime)
      .header("x-content-type-options", "nosniff")
      .header("content-security-policy", "default-src 'none'; sandbox")
      .header("cache-control", `public, max-age=${IMAGES.cacheSeconds}, immutable`)
      .header("cross-origin-resource-policy", "cross-origin")
      .send(img.data);
  });
}
