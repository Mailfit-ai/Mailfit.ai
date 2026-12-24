import { BILLING } from "../../shared/config.js";
import type { Services } from "../context.js";

// Goes through the product emails (server/mail/, PRODUCT_EMAILS texts in shared/messages.ts).
// Recipients: owners and admins of the organization. Stripe already sends receipts and card reminders, if it is
// configured to; these emails are our own. The send happens after the webhook response.
import { isDemoOrg } from "../demo/guard.js";

export type BillingNotice =
  | { kind: "paymentFailed"; graceUntil: string } // first failure of a payment: must be settled before graceUntil
  | { kind: "backToFree" }; // grace period over or subscription ended: back to the free plan

const BILLERS = ["owner", "admin"];

function billingRecipients(s: Pick<Services, "db">, orgId: string) {
  return s.db.$client
    .prepare(
      `SELECT u.id, u.name, u.email FROM "member" m JOIN "user" u ON u.id = m.userId
       WHERE m.organizationId = ? AND m.role IN (${BILLERS.map(() => "?").join(", ")}) ORDER BY u.email`,
    )
    .all(orgId, ...BILLERS) as { id: string; name: string; email: string }[];
}

export function billingNotice(s: Services, orgId: string, notice: BillingNotice): void {
  const mail = s.mail;
  // The demo account sends no billing email.
  if (!mail || isDemoOrg(s.db, orgId)) return;
  setImmediate(() => {
    try {
      const org = s.db.$client.prepare('SELECT name FROM "organization" WHERE id = ?').get(orgId) as { name: string } | undefined;
      if (!org) return;
      const link = mail.link(BILLING.returnPath);
      for (const u of billingRecipients(s, orgId)) {
        const lang = mail.localeFor({ userId: u.id, email: u.email });
        const vars: Record<string, string> = { org: org.name };
        if (notice.kind === "paymentFailed")
          vars.date = new Date(notice.graceUntil).toLocaleDateString(lang, { day: "numeric", month: "long", year: "numeric" });
        void mail.send(notice.kind, { to: u.email, userId: u.id, name: u.name, lang, link, vars });
      }
    } catch {
      // Database closed (server shutting down): no email.
    }
  });
}
