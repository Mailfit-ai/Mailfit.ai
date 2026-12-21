import type { FastifyInstance, FastifyReply } from "fastify";
import { DNS_CHECK, SECURITY, TIME, UNSUBSCRIBE, WEBHOOKS } from "../../shared/config.js";
import { ERR } from "../../shared/messages.js";
import { type Services, UserError } from "../context.js";
import type { Route } from "../http/route.js";
import * as newsletters from "../newsletters/service.js";
import { RateWindow } from "../security/rate.js";
import * as unsubscribePages from "../unsubscribe/service.js";
import * as webhooks from "./provider-webhooks.js";
import * as send from "./service.js";
import * as sending from "./settings.js";

// Routes of sending: pre-send checks, test, launch, pause, schedule, sender settings, detection of the sending software. Registered by server/app.ts.

export function registerSendingRoutes(route: Route) {
  // Detection of the sending software through DNS (onboarding): rate limited per user.
  const detectRate = new RateWindow(TIME.minuteMs, DNS_CHECK.ratePerMinute);
  // Send
  route("get", "/api/newsletters/:id/preflight", (ctx, req) => send.preflight(ctx, req.params.id));
  route("post", "/api/newsletters/:id/test", (ctx, req) => send.sendTest(ctx, req.params.id, String(req.body?.cohortId ?? ""), String(req.body?.to ?? "")));
  route("post", "/api/newsletters/:id/send", (ctx, req) => send.launchSend(ctx, req.params.id, req.body ?? {}));
  route("post", "/api/newsletters/:id/pause", (ctx, req) => {
    send.pauseSend(ctx, req.params.id);
    return { ok: true };
  });
  route("post", "/api/newsletters/:id/resume", async (ctx, req) => {
    await send.resumeSend(ctx, req.params.id, req.body ?? {});
    return { ok: true };
  });
  route("post", "/api/newsletters/:id/provider-sent", (ctx, req) => {
    send.confirmProviderSent(ctx, req.params.id);
    return { ok: true };
  });
  route("get", "/api/sending/detect", async (ctx, req) => {
    if (!detectRate.take(ctx.userId)) throw new UserError(ERR.aiTooFast, 429);
    return sending.detectForAccount(ctx, req.query?.domain ? String(req.query.domain) : null);
  });
  route("get", "/api/sending", (ctx) => sending.sendingSettings(ctx));
  route("patch", "/api/sending", (ctx, req) => sending.updateSendingSettings(ctx, req.body ?? {}));
  route("put", "/api/sending/webhook", (ctx, req) => webhooks.updateWebhook(ctx, req.body ?? {}));
  route("post", "/api/newsletters/:id/schedule", (ctx, req) => send.scheduleSend(ctx, req.params.id, req.body ?? {}));
  route("delete", "/api/newsletters/:id/schedule", (ctx, req) => {
    send.unscheduleSend(ctx, req.params.id);
    return { ok: true };
  });
  route("post", "/api/newsletters/:id/retry-failed", (ctx, req) => send.retryFailed(ctx, req.params.id));
  route("post", "/api/newsletters/:id/uncertain", (ctx, req) => send.resolveUncertain(ctx, req.params.id, String(req.body?.decision ?? "")));
  route("put", "/api/newsletters/:id/versions/:cohortId/reply-to", (ctx, req) => {
    newsletters.setVersionReplyTo(ctx, req.params.id, req.params.cohortId, String(req.body?.replyTo ?? ""));
    return { ok: true };
  });
}

// Hosted unsubscribe page and notifications of the sending tools: no session, body read as is.
export function registerSendingPublicRoutes(app: FastifyInstance, s: Services) {
  // Public routes: body read as is (signatures computed on the received bytes).
  app.register(async (pub) => {
    pub.removeAllContentTypeParsers();
    pub.addContentTypeParser("*", { parseAs: "string", bodyLimit: WEBHOOKS.maxBodyBytes }, (_req, body, done) => done(null, body));
    // Images of the page: https (brand logos) and the application's address (images hosted by us,
    // over http in development).
    const appOrigin = (() => {
      try {
        return new URL(s.runtime.publicUrl).origin;
      } catch {
        return "";
      }
    })();
    const unsubCsp = appOrigin ? SECURITY.unsubscribeCsp.replace("img-src ", `img-src ${appOrigin} `) : SECURITY.unsubscribeCsp;
    const sendPage = (reply: FastifyReply, r: { status: number; html: string }) =>
      reply.status(r.status).header("Content-Security-Policy", unsubCsp).header("Cache-Control", "no-store").type("text/html; charset=utf-8").send(r.html);
    // Rate per IP address (read and POST): no burst attempts on the tokens.
    const unsubRate = new RateWindow(TIME.minuteMs, UNSUBSCRIBE.ratePerMinute);
    const pageOptions = (req: any) => ({
      lang: String(req.query?.l ?? ""),
      category: String(req.query?.[UNSUBSCRIBE.categoryParam] ?? ""),
      landingUrl: s.runtime.landingUrl,
    });
    const limited = (req: any, reply: FastifyReply) => {
      if (unsubRate.take(String(req.ip ?? ""))) return false;
      sendPage(reply, { status: 429, html: unsubscribePages.tooFastPage(String(req.query?.l ?? ""), s.runtime.landingUrl) });
      return true;
    };
    pub.get(`${UNSUBSCRIBE.path}/:token`, async (req: any, reply) => {
      if (limited(req, reply)) return reply;
      return sendPage(reply, unsubscribePages.unsubscribePage(s.db, req.params.token, pageOptions(req)));
    });
    pub.post(`${UNSUBSCRIBE.path}/:token`, async (req: any, reply) => {
      if (limited(req, reply)) return reply;
      return sendPage(reply, unsubscribePages.unsubscribePost(s.db, req.params.token, typeof req.body === "string" ? req.body : "", pageOptions(req)));
    });
    pub.post(`${WEBHOOKS.path}/:provider/:id`, async (req: any, reply) => {
      const h = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v[0] : (v as string | undefined)]));
      const r = await webhooks.receiveWebhook(s, String(req.params.provider), String(req.params.id), typeof req.body === "string" ? req.body : "", h);
      return reply.status(r.status).send({ ok: r.status === 200 });
    });
  });
}
