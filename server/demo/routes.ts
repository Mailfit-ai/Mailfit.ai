import type { FastifyInstance } from "fastify";
import { ERR } from "../../shared/messages.js";
import { readSession } from "../accounts/service.js";
import { getPrefs, setLocale } from "../accounts/account.js";
import { type Services, UserError } from "../context.js";
import { showcaseOn } from "../env.js";
import { headersOf } from "../http/headers.js";
import { enterShowcase, findShowcase, leaveShowcase, showcaseLangForLocale } from "./showcase.js";

// Opening and leaving the shared showcase: any signed-in account, nothing to connect. Only this session changes. The
// interface language sent with the click is remembered first (as the interface does on its first screen): the
// showcase opened is the one of that language. Demo off (MAILFIT_DEMO): opening answers "not found", leaving still works.
export function registerShowcaseRoutes(app: FastifyInstance, s: Services) {
  app.post("/api/showcase/enter", async (req: any) => {
    const session = await readSession(s, headersOf(req));
    if (!session) throw new UserError(ERR.unauthenticated, 401, "unauthenticated");
    if (!showcaseOn()) throw new UserError(ERR.notFound, 404, "notFound");
    if (req.body?.locale) setLocale(s, session.userId, req.body.locale);
    if (!findShowcase(s.db, showcaseLangForLocale(getPrefs(s, session.userId).locale))) throw new UserError(ERR.showcaseMissing, 409, "showcaseMissing");
    enterShowcase(s.db, session.sessionId, s.deps.now());
    return { ok: true };
  });
  app.post("/api/showcase/exit", async (req) => {
    const session = await readSession(s, headersOf(req));
    if (!session) throw new UserError(ERR.unauthenticated, 401, "unauthenticated");
    leaveShowcase(s.db, session.sessionId);
    return { ok: true };
  });
}
