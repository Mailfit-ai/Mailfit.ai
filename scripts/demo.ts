import fs from "node:fs";
import path from "node:path";
import { DEMO, PATHS } from "../shared/config.js";
import { loadEnv, readRuntime } from "../server/env.js";
import { openDb } from "../server/db/index.js";
import { createAuth, migrateAuth } from "../server/auth/auth.js";
import { JournalMailer } from "../server/mail/mailer.js";
import { ProductMail } from "../server/mail/product.js";
import { localStorage as mediaStorage } from "../server/media/storage.js";
import { DemoBuildProvider } from "../server/demo/ai.js";
import { refusingFetch } from "../server/demo/guard.js";
import { DEMO_LANGS, seedDemo } from "../server/demo/seed.js";

// Creates the demo account (Atelier Nordaline) in the local database.
//   npm run demo            creates the demo if it does not exist (otherwise touches nothing)
//   npm run demo -- --reset deletes the existing demo and recreates it, dated today
//   npm run demo -- --lang fr-FR  language of the workspace, the newsletters and the interface (default fr-FR; only
//                                  French is written for now, en-US is refused with a message)
// No network call: simulated integrations, recorded AI, emails in the local log, simulated Stripe.
// The credentials are written to .demo-credentials (ignored by git).

const reset = process.argv.includes("--reset");
const langAt = process.argv.indexOf("--lang");
const lang = langAt >= 0 ? (process.argv[langAt + 1] ?? "") : DEMO_LANGS[0];
if (!(DEMO_LANGS as readonly string[]).includes(lang)) {
  console.error(`Langue de démonstration non écrite : « ${lang} ». Langues écrites : ${DEMO_LANGS.join(", ")}.`);
  process.exit(1);
}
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
const auth = createAuth(authOptions);
// DEMO_CREDENTIALS: other location for the file (QA on a throwaway database).
const file = path.resolve(process.env.DEMO_CREDENTIALS || DEMO.credentialsFile);
const started = Date.now();
const result = await seedDemo(
  {
    db,
    auth,
    masterKey: env.masterKey,
    ai: new DemoBuildProvider(),
    runtime,
    mail,
    media: mediaStorage(process.env.MEDIA_DIR || path.join(PATHS.dataDir, "media")),
    deps: { fetch: refusingFetch, now: () => new Date(), checkLinks: false, sleep: async () => {} },
  },
  { reset, lang, log: (l) => console.log(`  ${l}`) },
);
if (result.created && result.credentials) {
  fs.writeFileSync(
    file,
    `# Compte de démonstration ${DEMO.companyName} (npm run demo). Ne pas committer.\nDEMO_EMAIL=${result.credentials.email}\nDEMO_PASSWORD=${result.credentials.password}\nDEMO_URL=${runtime.publicUrl}\n`,
    { mode: 0o600 },
  );
  console.log(
    `Démonstration créée en ${Math.round((Date.now() - started) / 1000)} s : ${result.stats.contacts} contacts, ${result.stats.newsletters} newsletters, ${result.stats.sends} envois simulés.`,
  );
} else {
  console.log(`La démonstration existe déjà (rien n'a changé). Pour la recréer : npm run demo -- --reset`);
}
console.log(
  fs.existsSync(file)
    ? `Identifiants : ${file}\n${fs
        .readFileSync(file, "utf8")
        .split("\n")
        .filter((l) => l.startsWith("DEMO_"))
        .join("\n")}`
    : `Identifiants introuvables (${file}) : relancez avec --reset.`,
);
db.$client.close();
