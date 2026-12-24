import type { FastifyInstance, FastifyRequest } from "fastify";
import { STAFF } from "../../shared/config.js";
import { ERR } from "../../shared/messages.js";
import * as accounts from "../accounts/service.js";
import type { Services } from "../context.js";
import { editionAllows } from "../env.js";
import { headersOf } from "../http/headers.js";
import type { Route } from "../http/route.js";
import * as interest from "./service.js";
import * as staff from "./staff.js";

// Routes of the requests for upcoming integrations ("Me prévenir", notify me). Registered by server/app.ts.

export function registerInterestRoutes(route: Route) {
  // Upcoming integrations: "Me prévenir" ("Notify me") (one request per user and provider, can be cancelled).
  route("get", "/api/interests", (ctx) => interest.myInterests(ctx));
  route("post", "/api/interests", (ctx, req) => interest.addInterest(ctx, req.body ?? {}));
  route("delete", "/api/interests/:provider", (ctx, req) => interest.removeInterest(ctx, req.params.provider));
}

// Product team screen. Outside ADMIN_EMAILS (and without a session): "not found", like a missing route.
export const staffOnlyFor = (s: Services) => async (req: FastifyRequest) => {
  const session = await accounts.readSession(s, headersOf(req));
  return !!session?.emailVerified && staff.isStaff(s.runtime, session.userEmail);
};

// The product team's screen of integration requests (JSON and CSV).
export function registerStaffRoutes(app: FastifyInstance, s: Services, staffOnly: (req: FastifyRequest) => Promise<boolean>) {
  if (editionAllows("staffBackOffice")) {
    app.get(STAFF.api, async (req, reply) => {
      if (!(await staffOnly(req))) return reply.status(404).send({ error: ERR.notFound });
      reply.header("cache-control", "no-store");
      return staff.interestBoard(s.db);
    });
    app.get(`${STAFF.api}.csv`, async (req, reply) => {
      if (!(await staffOnly(req))) return reply.status(404).send({ error: ERR.notFound });
      return reply
        .header("content-type", "text/csv; charset=utf-8")
        .header("content-disposition", `attachment; filename="${STAFF.csvName}"`)
        .header("cache-control", "no-store")
        .send(staff.interestCsv(s.db));
    });
  }
}
