import { sqliteTable, text, integer, index } from "drizzle-orm/sqlite-core";

// Plan requests and Stripe subscriptions.

// Plan change requests (no payment for now).
export const planRequests = sqliteTable(
  "plan_requests",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull(),
    requestedBy: text("requested_by").notNull(),
    fromPlan: text("from_plan").notNull(),
    toPlan: text("to_plan").notNull(),
    status: text("status").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [index("plan_requests_org").on(t.orgId, t.status)],
);

// One Stripe customer and one subscription per organization. Written only by verified webhooks
// (server/billing/webhooks.ts); never by the browser return.
export const billingAccounts = sqliteTable("billing_accounts", {
  orgId: text("org_id").primaryKey(),
  customerId: text("customer_id").unique(),
  subscriptionId: text("subscription_id"),
  // Stripe status of the subscription (active, past_due, canceled...).
  status: text("status"),
  priceId: text("price_id"),
  planId: text("plan_id"),
  // Current billing period (ISO): the personalization quota follows it.
  periodStart: text("period_start"),
  periodEnd: text("period_end"),
  cancelAtPeriodEnd: integer("cancel_at_period_end").notNull().default(0),
  cancelAt: text("cancel_at"),
  // Downgrade scheduled at period end (Stripe portal).
  pendingPlanId: text("pending_plan_id"),
  pendingAt: text("pending_at"),
  // First failed payment not recovered: start of the grace period.
  pastDueSince: text("past_due_since"),
  // End of the last paid period (the free quota restarts from there within the month).
  lastPaidPeriodEnd: text("last_paid_period_end"),
  checkoutSessionId: text("checkout_session_id"),
  updatedAt: text("updated_at").notNull(),
});

export const billingEvents = sqliteTable("billing_events", {
  id: text("id").primaryKey(),
  type: text("type").notNull(),
  orgId: text("org_id"),
  created: integer("created").notNull(),
  outcome: text("outcome").notNull(),
  processedAt: text("processed_at").notNull(),
});

export const billingInvoices = sqliteTable(
  "billing_invoices",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull(),
    number: text("number"),
    status: text("status"),
    total: integer("total").notNull().default(0),
    currency: text("currency"),
    created: text("created").notNull(),
    hostedUrl: text("hosted_url"),
    pdfUrl: text("pdf_url"),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [index("billing_invoices_org").on(t.orgId, t.created)],
);
