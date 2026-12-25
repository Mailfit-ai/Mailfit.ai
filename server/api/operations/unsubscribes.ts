import { inArray } from "drizzle-orm";
import { z } from "zod";
import { API_ERR } from "../../../shared/messages.js";
import { T } from "../../db/scope.js";
import { requirePermission } from "../../accounts/service.js";
import { normalizeEmail } from "../../cohorts/profiles.js";
import { unsubscribe } from "../../unsubscribe/service.js";
import { ApiError, paginate } from "../http.js";
import { NO_COST, PAGE_RETURNS, email, page } from "./common.js";
import type { Operation } from "./types.js";

// Public API operations: unsubscribes.

export const UNSUBSCRIBE_OPERATIONS: Operation[] = [
  {
    id: "listUnsubscribes",
    method: "GET",
    path: "/v1/unsubscribes",
    scope: "lecture",
    tag: "Unsubscribes",
    summary: "Unsubscribes and complaints, oldest first.",
    returns: `${PAGE_RETURNS} Each item: { email, kind, at }.`,
    cost: NO_COST,
    query: z.object(page),
    run: (ctx, i) => {
      const rows = ctx.scope
        .all(T.exclusions, inArray(T.exclusions.kind, ["unsubscribed", "complained"]))
        .map((e) => ({ email: e.value, kind: e.kind, at: e.createdAt, key: `${e.createdAt}|${e.id}` }));
      const p = paginate(rows, (r) => r.key, i.query.cursor, i.query.limit);
      return { data: p.data.map(({ key: _k, ...r }) => r), nextCursor: p.nextCursor };
    },
  },
  {
    id: "createUnsubscribe",
    method: "POST",
    path: "/v1/unsubscribes",
    scope: "ecriture",
    tag: "Unsubscribes",
    summary: "Unsubscribes an address: it receives no more newsletters or marketing emails.",
    returns: "{ email, unsubscribed: true }",
    cost: NO_COST,
    idempotency: "optional",
    body: z.object({ email: email.describe("Address to unsubscribe") }),
    run: (ctx, i) => {
      requirePermission(ctx.role, "manageExclusions");
      const e = normalizeEmail(i.body.email);
      if (!e) throw new ApiError(400, "invalidEmail", `${API_ERR.contactEmail}${String(i.body.email).slice(0, 80)}`);
      unsubscribe(ctx.scope, e, "api");
      return { email: e, unsubscribed: true };
    },
  },
];
