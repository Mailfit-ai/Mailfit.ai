import { PLANS, ROUTES, STAFF, TIME } from "../../shared/config.js";
import { INTEREST_TEXT } from "../../shared/messages.js";
import type { Db } from "../db/index.js";
import type { Runtime } from "../env.js";
import type { ProductMail } from "../mail/product.js";
import { integrationName } from "./service.js";
import { isoDate } from "../lib/time.js";

// Screen reserved for the product team. Access comes from a single source, ADMIN_EMAILS
// (comma-separated addresses); when empty, the screen is closed to everyone. A client sees neither the
// link nor the data: the API answers "not found", as for a route that does not exist.

export function isStaff(runtime: Pick<Runtime, "adminEmails">, email: string | null | undefined): boolean {
  if (!email || !runtime.adminEmails.length) return false;
  return runtime.adminEmails.includes(email.trim().toLowerCase());
}

export interface InterestRow {
  provider: string;
  name: string;
  note: string | null;
  volume: string | null;
  createdAt: string;
  email: string | null;
  workspace: string | null;
  org: string | null;
  plan: string;
}

// Requests per tool, sorted by count (then by the most recent), with date, workspace, organization, plan.
export function interestBoard(db: Db) {
  const rows = db.$client
    .prepare(
      `SELECT i.provider, i.note, i.volume, i.created_at AS createdAt, u.email, w.name AS workspace, o.name AS org,
              b.plan_id AS planId, b.status AS billingStatus
       FROM integration_interest i
       LEFT JOIN "user" u ON u.id = i.user_id
       LEFT JOIN workspaces w ON w.id = i.workspace_id
       LEFT JOIN "organization" o ON o.id = w.org_id
       LEFT JOIN billing_accounts b ON b.org_id = w.org_id
       ORDER BY i.created_at DESC
       LIMIT ?`,
    )
    .all(STAFF.maxRows) as (Omit<InterestRow, "name" | "plan"> & { planId: string | null; billingStatus: string | null })[];
  const free = PLANS.find((p) => p.free)?.id ?? "free";
  const list: InterestRow[] = rows.map(({ planId, billingStatus, ...r }) => ({
    ...r,
    name: integrationName(r.provider),
    plan: planId && billingStatus && billingStatus !== "canceled" ? planId : free,
  }));
  const groups = new Map<string, { provider: string; name: string; count: number; last: string; rows: InterestRow[] }>();
  for (const r of list) {
    const g = groups.get(r.provider) ?? { provider: r.provider, name: r.name, count: 0, last: r.createdAt, rows: [] };
    g.count += 1;
    if (r.createdAt > g.last) g.last = r.createdAt;
    g.rows.push(r);
    groups.set(r.provider, g);
  }
  const providers = [...groups.values()].sort((a, b) => b.count - a.count || b.last.localeCompare(a.last));
  return { total: list.length, providers };
}

// A safe CSV cell: a value that starts with = + - @ (or a tab, a carriage return) is prefixed with an
// apostrophe so that a spreadsheet never runs it as a formula; quotes doubled.
export function csvCell(v: unknown): string {
  let s = v == null ? "" : String(v);
  if (STAFF.csvFormulaPrefixes.some((p) => s.startsWith(p))) s = `'${s}`;
  return /[",\n\r;]/.test(s) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s;
}

export function interestCsv(db: Db): string {
  const { providers } = interestBoard(db);
  const head = INTEREST_TEXT.csvHeader;
  const lines = [head.map(csvCell).join(",")];
  for (const g of providers)
    for (const r of g.rows)
      lines.push(
        [r.name, r.note, r.createdAt, r.workspace, r.org, r.plan, r.volume ? (INTEREST_TEXT.volumes[r.volume] ?? r.volume) : "", r.email]
          .map(csvCell)
          .join(","),
      );
  // BOM: accents read correctly by spreadsheets.
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

// ---------- Daily digest (optional) ----------
// Inactive without INTEREST_DIGEST_TO. Once a day (UTC) after STAFF.digestHourUtc: the previous day's requests,
// through the product's email. Nothing is sent on a day without requests; each day is handled only once.

export async function sendInterestDigest(
  s: { db: Db; runtime: Runtime; mail?: ProductMail },
  now = new Date(),
): Promise<{ day: string; requests: number; sent: boolean } | null> {
  if (!s.runtime.interestDigestTo.length || !s.mail) return null;
  if (now.getUTCHours() < STAFF.digestHourUtc) return null;
  const day = isoDate(new Date(now.getTime() - TIME.dayMs));
  if (s.db.$client.prepare("SELECT 1 FROM interest_digests WHERE day = ?").get(day)) return null;
  const rows = s.db.$client
    .prepare("SELECT provider, note FROM integration_interest WHERE created_at >= ? AND created_at < ?")
    .all(`${day}T00:00:00.000Z`, `${isoDate(now)}T00:00:00.000Z`) as { provider: string; note: string | null }[];
  // The day is recorded before sending: never two digests for the same day, even after a restart.
  s.db.$client.prepare("INSERT OR IGNORE INTO interest_digests (day, requests, sent_at) VALUES (?, ?, ?)").run(day, rows.length, now.toISOString());
  if (!rows.length) return { day, requests: 0, sent: false };
  const counts = new Map<string, number>();
  for (const r of rows) {
    const label = r.note ? `${integrationName(r.provider)} (${r.note})` : integrationName(r.provider);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const summary = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${k} : ${n}`)
    .join(", ");
  const total = (s.db.$client.prepare("SELECT COUNT(*) AS n FROM integration_interest").get() as { n: number }).n;
  for (const to of s.runtime.interestDigestTo) {
    await s.mail.send("interestDigest", { to, lang: null, link: s.mail.link(STAFF.screenPath(ROUTES.app)), vars: { count: rows.length, day, summary, total } });
  }
  return { day, requests: rows.length, sent: true };
}

export function startInterestDigest(s: { db: Db; runtime: Runtime; mail?: ProductMail }) {
  if (!s.runtime.interestDigestTo.length) return null;
  const tick = () => void sendInterestDigest(s).catch((e) => console.error("Résumé des demandes :", (e as Error).message));
  tick();
  const timer = setInterval(tick, STAFF.digestPollMs);
  timer.unref();
  return timer;
}
