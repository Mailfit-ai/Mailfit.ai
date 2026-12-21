import type { FastifyReply, FastifyRequest } from "fastify";
import { LIMITS } from "../../shared/config.js";
import type { Ctx } from "../context.js";

// The `route` helper (server/http/context.ts, createRoute) given to every domain's routes: the handler receives the verified context of
// the request (session, organization, workspace), never a workspace id from the browser.

export type Req = { params: any; body: any; query: any; headers: FastifyRequest["headers"] };

export type RouteMethod = "get" | "post" | "put" | "patch" | "delete";

// ai: the route calls the AI (rate limited per user). bodyLimit: import routes.
interface RouteOptions {
  ai?: boolean;
  bodyLimit?: number;
}

export type Route = (method: RouteMethod, url: string, fn: (ctx: Ctx, req: Req, reply: FastifyReply) => unknown, o?: RouteOptions) => unknown;

// Options of the import routes (CSV files, connection tests with a file): a higher body limit.
export const importLimit = { bodyLimit: LIMITS.importBodyBytes };
