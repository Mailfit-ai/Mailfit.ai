import type { Services } from "../context.js";
import { showcaseContent } from "../demo/showcase.js";
import { editionAllows } from "../env.js";
import { createOrganization, cleanName } from "./service.js";

// Local edition (EDITION_CAPABILITIES.openSignup off): the first sign-up creates the owner, the organization and
// its workspace; sign-up then closes. Deleting the account (Settings > Account) opens it again.

// The account the showcase is built on (no password, never signed in) is nobody's.
const showcaseBuilder = () => showcaseContent()?.builderEmail ?? "";

function userCount(s: Pick<Services, "db">): number {
  return (s.db.$client.prepare('SELECT COUNT(*) AS n FROM "user" WHERE lower(email) != ?').get(showcaseBuilder()) as { n: number }).n;
}

// Sign-up is open while the installation has no account.
export function signupOpen(s: Pick<Services, "db">): boolean {
  return userCount(s) === 0;
}

// Self edition, sign-up closed: a pending, unexpired invitation of the installation, for exactly this address.
export function invitationOpenFor(s: Pick<Services, "db">, invitationId: string, email: string): boolean {
  if (!editionAllows("teamInvitations")) return false;
  const inv = s.db.$client.prepare('SELECT email, status, expiresAt FROM "invitation" WHERE id = ?').get(invitationId) as
    { email: string; status: string; expiresAt: string | number } | undefined;
  if (!inv || inv.status !== "pending" || new Date(inv.expiresAt).getTime() < Date.now()) return false;
  return inv.email.trim().toLowerCase() === email.trim().toLowerCase();
}

// Called right after a successful sign-up. Two sign-ups that started at the same time both pass the first check:
// the account created last is removed. Returns false when the given account was the one removed.
export function closeSignupAfterFirst(s: Pick<Services, "db">, email: string): boolean {
  const db = s.db.$client;
  const rows = db.prepare('SELECT id, lower(email) AS email FROM "user" WHERE lower(email) != ? ORDER BY createdAt, rowid').all(showcaseBuilder()) as {
    id: string;
    email: string;
  }[];
  if (rows.length <= 1) return true;
  const keep = rows[0];
  const mine = rows.find((r) => r.email === email.trim().toLowerCase());
  db.transaction(() => {
    for (const r of rows.slice(1)) {
      db.prepare('DELETE FROM "session" WHERE userId = ?').run(r.id);
      db.prepare('DELETE FROM "account" WHERE userId = ?').run(r.id);
      db.prepare('DELETE FROM "user" WHERE id = ?').run(r.id);
    }
  })();
  return !!mine && mine.id === keep.id;
}

// The organization of the first account, opened with the session Better Auth just created. Name: the one typed at
// sign-up, else the person's name.
export async function createFirstOrganization(s: Services, setCookies: string[], name: string) {
  const cookie = setCookies.map((c) => c.split(";")[0]).join("; ");
  if (!cookie) return;
  const headers = new Headers({ cookie });
  await createOrganization(s, headers, { name: cleanName(name), type: "company" });
}
