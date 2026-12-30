import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { eq } from "drizzle-orm";
import { LOCALES, SHOWCASE, type ShowcaseLang } from "../../shared/config.js";
import type { PlatformConnector, SourceConnector } from "../connectors/types.js";
import type { Services } from "../context.js";
import { schema, type Db } from "../db/index.js";
import { setShowcaseOn, showcaseOn } from "../env.js";

// The showcase: demo organizations shared by everyone, one per language of its labels, built by the server,
// read-only. A session that opens it is listed in showcase_sessions: resolveContext then gives that session the
// workspace of the showcase in the person's interface language, without making the person a member of it. Leaving =
// deleting the row; the person is back in their own organization, untouched. The showcase is a demo organization
// (demo_orgs, with a data set): simulated connectors, no network call, no email, no billing.

// What a showcase shows and how it is built.
export interface ShowcaseContent {
  // Name shown on the banner.
  label: string;
  // Its data set in demo_orgs, per language.
  datasets: Readonly<Record<ShowcaseLang, string>>;
  // Account it is built on behalf of (no password, never signed in): nobody's.
  builderEmail: string;
  // Simulated connectors, by integration identifier.
  platforms: Readonly<Record<string, PlatformConnector>>;
  sources: Readonly<Record<string, SourceConnector>>;
  // Recorded AI answers: the reading of its readers, and the zones adapted to one of them (null: not a showcase).
  traits(lang: ShowcaseLang): unknown;
  insights(user: string, lang: ShowcaseLang): unknown;
  adapt(dataset: string | null | undefined, zones: { id: string; text: string }[], values: Record<string, string>): { id: string; text: string }[] | null;
  // Builds what is missing or outdated in a process of its own (null: nothing to do).
  startBuilder(s: Pick<Services, "db">): Promise<ChildProcess | null>;
}

let content: ShowcaseContent | null = null;

export const showcaseContent = () => content;

// No content: the showcase is off, whatever the setting says.
export function setShowcaseContent(c: ShowcaseContent | null) {
  content = c;
  if (!c) setShowcaseOn(false);
}

// The hosted edition plugs its showcase in here, as a hosted.ts file next to this one; without it, there is none.
export async function loadShowcase() {
  const self = fileURLToPath(import.meta.url);
  const file = path.join(path.dirname(self), `hosted${path.extname(self)}`);
  const found = fs.existsSync(file) ? ((await import(pathToFileURL(file).href)) as { showcase: ShowcaseContent }) : null;
  setShowcaseContent(found?.showcase ?? null);
}

export interface ShowcaseRef {
  orgId: string;
  workspaceId: string;
  contentHash: string | null;
}

// Language of a showcase data set; null for any other data set (the demo account, a demo client).
export function showcaseLangOf(dataset: string | null | undefined): ShowcaseLang | null {
  if (!content || !dataset) return null;
  const { datasets } = content;
  return SHOWCASE.langs.find((l) => datasets[l] === dataset) ?? null;
}

// French interface: the French showcase; any other language: the English one.
export function showcaseLangForLocale(locale: string | null | undefined): ShowcaseLang {
  return (locale ?? LOCALES.default).toLowerCase().startsWith("fr") ? "fr" : "en";
}

// The showcase served: finished (its content hash is written last), the newest if a rebuild just completed. Found
// whether the demo is on or off (the build relies on it to keep what is served): the routes and sessionShowcase check.
export function findShowcase(db: Db, lang: ShowcaseLang): ShowcaseRef | null {
  if (!content) return null;
  const row = db.$client
    .prepare(
      `SELECT d.org_id AS orgId, w.id AS workspaceId, d.content_hash AS contentHash FROM demo_orgs d
       JOIN "organization" o ON o.id = d.org_id JOIN workspaces w ON w.org_id = d.org_id
       WHERE d.dataset = ? AND d.content_hash IS NOT NULL ORDER BY d.created_at DESC, d.rowid DESC LIMIT 1`,
    )
    .get(content.datasets[lang]) as ShowcaseRef | undefined;
  return row ?? null;
}

// Any demo organization with a data set, whether the demo is on or off: the guards (webhook calls, features) keep
// recognizing it.
export function isShowcaseOrg(db: Db, orgId: string): boolean {
  const row = db.$client.prepare("SELECT dataset FROM demo_orgs WHERE org_id = ?").get(orgId) as { dataset: string | null } | undefined;
  return !!row?.dataset;
}

// The showcase opened by this session, if any (and if it is built), in the language of the person's interface. Demo
// off (MAILFIT_DEMO): none, the session is back in its own organization (its showcase_sessions row is kept, unused).
export function sessionShowcase(db: Db, sessionId: string, userId: string): ShowcaseRef | null {
  if (!showcaseOn()) return null;
  const on = db.$client.prepare("SELECT 1 FROM showcase_sessions WHERE session_id = ?").get(sessionId);
  if (!on) return null;
  const locale = db.select().from(schema.userPrefs).where(eq(schema.userPrefs.userId, userId)).get()?.locale;
  return findShowcase(db, showcaseLangForLocale(locale));
}

export function enterShowcase(db: Db, sessionId: string, now: Date) {
  db.$client
    .prepare("INSERT INTO showcase_sessions (session_id, created_at) VALUES (?, ?) ON CONFLICT(session_id) DO NOTHING")
    .run(sessionId, now.toISOString());
}

export function leaveShowcase(db: Db, sessionId: string) {
  db.$client.prepare("DELETE FROM showcase_sessions WHERE session_id = ?").run(sessionId);
}
