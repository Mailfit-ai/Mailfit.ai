import path from "node:path";
import { PATHS } from "../shared/config.js";
import { editionAllows, loadEnv, readRuntime, type Runtime } from "./env.js";
import { SettingsAiProvider } from "./ai/settings.js";
import { openDb, type Db } from "./db/index.js";
import { resolveProvider } from "./ai/provider.js";
import { createAuth, migrateAuth } from "./auth/auth.js";
// Images stored on disk in development (MEDIA_DIR for a throwaway database).
import { localStorage as mediaStorage } from "./media/storage.js";
import { createMailer, journalFileFor } from "./mail/mailer.js";
import { ProductMail } from "./mail/product.js";
// Enrichment of contacts by their company (background jobs, one at a time).
import { createEnrichRuntime, readEnrichEnv } from "./enrich/service.js";
import type { Services } from "./context.js";
import { loadShowcase } from "./demo/showcase.js";

// The services of a process on the database: the server (server/index.ts) and the showcase builder
// open them the same way, from the same environment.
// DB_FILE and OUTBOX_DIR: used by the end-to-end journey to work on a throwaway database.
export async function openServices(opts: { onDb?: (db: Db, runtime: Runtime) => void; migrate?: boolean } = {}): Promise<Services & { mail: ProductMail }> {
  const env = loadEnv();
  const runtime = readRuntime();
  await loadShowcase();
  const dbFile = process.env.DB_FILE || PATHS.dbFile;
  const db = openDb(dbFile);
  opts.onDb?.(db, runtime);
  // Product emails: Resend or SES, or without an email service the journal (links in this terminal and in
  // data/product-emails.log, next to the database).
  const mail = new ProductMail(db, createMailer(runtime.mail, db, { file: journalFileFor(dbFile), log: console.log }), runtime.publicUrl, runtime.landingUrl);
  const authOptions = {
    sqlite: db.$client,
    secret: env.authSecret,
    baseURL: runtime.publicUrl,
    trustedOrigins: runtime.allowedOrigins,
    secureCookies: runtime.https,
    rateLimit: runtime.authRateLimit,
    emails: mail.authEmails(),
    verifyEmail: mail.enabled,
  };
  if (opts.migrate !== false) await migrateAuth(authOptions);
  const auth = createAuth(authOptions);
  // In production (hosted edition): an Anthropic or OpenRouter key is required, never `claude -p` nor the recorded answers.
  // Self edition on a server: any AI, or none yet (said on screen).
  const envAi = resolveProvider({ ...env, production: runtime.production, anyAi: editionAllows("anyAiInProduction"), record: process.env.AI_RECORD === "1" });
  // Local edition: the provider chosen in Settings > AI wins over the environment's (server/ai/settings.ts).
  const ai = editionAllows("userAiSettings") ? new SettingsAiProvider(db, env.masterKey, envAi) : envAi;
  const enrich = createEnrichRuntime(readEnrichEnv(), { production: runtime.production, fetch: globalThis.fetch });
  return {
    enrich,
    db,
    auth,
    masterKey: env.masterKey,
    ai,
    runtime,
    media: mediaStorage(process.env.MEDIA_DIR || path.join(PATHS.dataDir, "media")),
    mail,
    deps: {
      fetch: globalThis.fetch,
      now: () => new Date(),
      outboxDir: process.env.OUTBOX_DIR || PATHS.outboxDir,
      allowPrivateHosts: runtime.allowPrivateHosts,
    },
  };
}
