import type { FastifyRequest } from "fastify";
import { fromNodeHeaders } from "better-auth/node";

// Headers of a Fastify request in the form Better Auth reads (session cookie).
export const headersOf = (req: { headers: FastifyRequest["headers"] }) => fromNodeHeaders(req.headers);
