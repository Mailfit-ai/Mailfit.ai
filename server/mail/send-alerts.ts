import { PRODUCT_EMAIL, ROUTES } from "../../shared/config.js";
import { pauseMessage } from "../../shared/messages.js";
import type { Db } from "../db/index.js";
import type { ProductMail } from "./product.js";
import { workspaceMailRecipients } from "../accounts/service.js";

// Email alert when a send pauses, finishes or needs a check. Hooked into
// the only place that changes a newsletter's status (setNewsletterStatus, server/sending/engine.ts).
// The alert goes out on the next turn of the event loop and only if the status has not changed again in the meantime:
// "sent" immediately followed by "to check" gives only one email.
// Recipient: the person who launched, scheduled or resumed the send, if they still have access to the workspace; otherwise the
// owners and administrators of the organization (workspaceMailRecipients). Never a former member.

const mailers = new WeakMap<Db, ProductMail>();

import { isDemoWorkspace } from "../demo/guard.js";

export function registerSendAlerts(db: Db, mail: ProductMail) {
  mailers.set(db, mail);
}

const KIND = { paused: "sendPaused", done: "sendDone", attention: "sendAttention" } as const;

export function newsletterStatusChanged(db: Db, workspaceId: string, newsletterId: string, status: string, pauseReason?: string | null) {
  const mail = mailers.get(db);
  if (!mail || !(PRODUCT_EMAIL.alertStatuses as readonly string[]).includes(status)) return;
  const reasonCode = String(pauseReason ?? "").split("|")[0];
  if (status === "paused" && (PRODUCT_EMAIL.alertSkipPauseReasons as readonly string[]).includes(reasonCode)) return;
  // The demo account sends no alert.
  // Demo client workspace of a real organization: no alert either.
  if (isDemoWorkspace(db, workspaceId)) return;
  setImmediate(() => {
    try {
      const nl = db.$client
        .prepare(
          "SELECT n.name, n.status, n.pause_reason AS reason, COALESCE(n.launched_by, n.created_by) AS author, w.name AS workspace FROM newsletters n JOIN workspaces w ON w.id = n.workspace_id WHERE n.id = ? AND n.workspace_id = ?",
        )
        .get(newsletterId, workspaceId) as { name: string; status: string; reason: string | null; author: string | null; workspace: string } | undefined;
      if (!nl || nl.status !== status) return;
      const users = workspaceMailRecipients({ db }, workspaceId, nl.author);
      if (!users.length) return;
      const counts = db.$client
        .prepare(
          "SELECT COUNT(*) AS total, SUM(CASE WHEN status IN ('sent', 'delegated') THEN 1 ELSE 0 END) AS sent FROM sends WHERE workspace_id = ? AND newsletter_id = ?",
        )
        .get(workspaceId, newsletterId) as { total: number; sent: number | null };
      const kind = KIND[status as keyof typeof KIND];
      const link = mail.link(status === "done" ? `${ROUTES.app}/statistiques/${newsletterId}` : `${ROUTES.app}/newsletters/${newsletterId}`);
      for (const user of users) {
        void mail.send(kind, {
          to: user.email,
          userId: user.id,
          name: user.name,
          link,
          vars: { newsletter: nl.name, workspace: nl.workspace, sent: counts.sent ?? 0, total: counts.total, reason: pauseMessage(nl.reason) ?? "" },
        });
      }
    } catch {
      // Database closed (server shutting down): no alert.
    }
  });
}
