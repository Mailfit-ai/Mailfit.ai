import type { FastifyInstance } from "fastify";
import { BILLING, WEBHOOKS } from "../../shared/config.js";
import type { Services } from "../context.js";
import { editionAllows } from "../env.js";
import type { Route } from "../http/route.js";
import * as billing from "./service.js";
import { receiveBillingWebhook } from "./webhooks.js";

// Routes of the plan and of Stripe billing, and the Stripe webhook. None in the local edition. Registered by server/app.ts.

export function registerBillingRoutes(app: FastifyInstance, s: Services, route: Route) {
  // Local edition: no billing route at all.
  if (editionAllows("billing")) {
    route("get", "/api/billing", (ctx) => billing.overview({ ...ctx, billing: ctx.demo ? null : (s.billing ?? null) }));
    route("post", "/api/billing/checkout", (ctx, req) =>
      billing.choosePlan({ ...ctx, billing: ctx.demo ? null : (s.billing ?? null) }, String(req.body?.planId ?? "")),
    );
    route("post", "/api/billing/portal", (ctx, req) =>
      billing.openPortal({ ...ctx, billing: ctx.demo ? null : (s.billing ?? null) }, String(req.body?.kind ?? "manage")),
    );
    // Stripe webhook: raw body (the signature is computed on the received bytes), no session.
    app.register(async (pub) => {
      pub.removeAllContentTypeParsers();
      pub.addContentTypeParser("*", { parseAs: "string", bodyLimit: WEBHOOKS.maxBodyBytes }, (_req, body, done) => done(null, body));
      pub.post(BILLING.webhookPath, async (req: any, reply) => {
        const sig = req.headers["stripe-signature"];
        const r = await receiveBillingWebhook(s, typeof req.body === "string" ? req.body : "", Array.isArray(sig) ? sig[0] : sig);
        if (r.status >= 400) req.log.warn({ outcome: r.outcome }, "webhook Stripe refusé");
        return reply.status(r.status).send({ ok: r.status === 200 });
      });
    });
  }
}
