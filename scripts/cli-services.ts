import path from "node:path";
import { PATHS } from "../shared/config.js";
import { loadEnv, readRuntime } from "../server/env.js";
import { openDb } from "../server/db/index.js";
import { createAuth, migrateAuth } from "../server/auth/auth.js";
import { JournalMailer } from "../server/mail/mailer.js";
import { ProductMail } from "../server/mail/product.js";
import { localStorage as mediaStorage } from "../server/media/storage.js";
import { DemoBuildProvider } from "../server/demo/ai.js";
import { refusingFetch } from "../server/demo/guard.js";
import type { Services } from "../server/context.js";

// Services for the operations commands (npm run workspace:reset, npm run demo:client): the same database, the same
// master key and the same image storage as the server (DB_FILE, MEDIA_DIR, MASTER_KEY), with no network, no real
// AI and no email (local log only).
export async function cliServices(): Promise<Services> {
  const env = loadEnv();
  const runtime = readRuntime();
  const db = openDb(process.env.DB_FILE || PATHS.dbFile);
  const mail = new ProductMail(db, new JournalMailer(db), runtime.publicUrl, runtime.landingUrl);
  const authOptions = {
    sqlite: db.$client,
    secret: env.authSecret,
    baseURL: runtime.publicUrl,
    trustedOrigins: runtime.allowedOrigins,
    secureCookies: runtime.https,
    rateLimit: false,
    emails: mail.authEmails(),
  };
  await migrateAuth(authOptions);
  return {
    db,
    auth: createAuth(authOptions),
    masterKey: env.masterKey,
    ai: new DemoBuildProvider(),
    runtime,
    mail,
    media: mediaStorage(process.env.MEDIA_DIR || path.join(PATHS.dataDir, "media")),
    deps: { fetch: refusingFetch, now: () => new Date(), checkLinks: false, sleep: async () => {} },
  };
}

// Value of an option ("--workspace ws_x"); null if missing.
export function arg(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 ? (process.argv[i + 1] ?? "") : null;
}
