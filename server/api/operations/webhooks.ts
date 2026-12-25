import { z } from "zod";
import { API } from "../../../shared/config.js";
import { requirePermission } from "../../accounts/service.js";
import { createWebhook, deleteWebhook, listWebhooks, testWebhook, webhookDeliveries } from "../webhooks.js";
import { NO_COST, id } from "./common.js";
import type { Operation } from "./types.js";

// Public API operations: outgoing webhooks.

export const WEBHOOK_OPERATIONS: Operation[] = [
  {
    id: "listWebhooks",
    method: "GET",
    path: "/v1/webhooks",
    scope: "lecture",
    tag: "Webhooks",
    summary: "Webhooks of the workspace (without their secret).",
    returns: "{ data: [{ id, url, events, createdAt, active }] }",
    cost: NO_COST,
    run: (ctx) => ({ data: listWebhooks(ctx), nextCursor: null }),
  },
  {
    id: "createWebhook",
    method: "POST",
    path: "/v1/webhooks",
    scope: "ecriture",
    tag: "Webhooks",
    summary: "Creates a webhook (https, public host).",
    description: `Events: ${API.webhooks.events.join(", ")}. ${API.webhooks.testEvent} is sent only by testWebhook and cannot be subscribed to. Each delivery is a signed POST (${API.webhooks.signatureHeader}: t=…,v1=… , HMAC-SHA256 of "timestamp.body"). The signing secret is shown only in this response.`,
    returns: "{ id, url, events, createdAt, active, secret }",
    cost: NO_COST,
    idempotency: "optional",
    status: 201,
    body: z.object({
      url: z.string().min(8).max(API.webhooks.urlChars).describe("https address on a public host"),
      events: z.array(z.enum(API.webhooks.events)).min(1).describe("Events to receive"),
    }),
    run: (ctx, i) => createWebhook(ctx, i.body),
  },
  {
    id: "deleteWebhook",
    method: "DELETE",
    path: "/v1/webhooks/:id",
    scope: "ecriture",
    tag: "Webhooks",
    summary: "Deletes a webhook and its delivery log.",
    returns: "{ deleted: true, id }",
    cost: NO_COST,
    params: z.object({ id: id.describe("Webhook id") }),
    run: (ctx, i) => deleteWebhook(ctx, i.params.id),
  },
  {
    id: "listDeliveries",
    method: "GET",
    path: "/v1/webhooks/:id/deliveries",
    scope: "lecture",
    tag: "Webhooks",
    summary: "Delivery log of a webhook: status, attempts, last response.",
    returns: "{ data: [{ id, eventId, type, status, attempts, lastStatus, lastError, nextAt, createdAt, deliveredAt }] }",
    cost: NO_COST,
    params: z.object({ id: id.describe("Webhook id") }),
    run: (ctx, i) => ({ data: webhookDeliveries(ctx, i.params.id), nextCursor: null }),
  },
  {
    id: "testWebhook",
    method: "POST",
    path: "/v1/webhooks/:id/test",
    scope: "ecriture",
    tag: "Webhooks",
    summary: `Sends a signed ${API.webhooks.testEvent} event right away.`,
    returns: "{ delivered, status } (the receiver's HTTP status).",
    cost: NO_COST,
    params: z.object({ id: id.describe("Webhook id") }),
    run: (ctx, i) => {
      requirePermission(ctx.role, "manageIntegrations");
      return testWebhook(ctx, i.params.id);
    },
  },
];
