import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { openDb, type Db } from "../../server/db/index.js";
import { createAuth, migrateAuth } from "../../server/auth/auth.js";
import { readRuntime, type Runtime } from "../../server/env.js";
import { buildApp } from "../../server/app.js";
import { DemoProvider, type AiProvider } from "../../server/ai/provider.js";
import { generateMasterKey } from "../../server/security/crypto.js";
import type { ConnectorDeps } from "../../server/connectors/types.js";
import type { Services } from "../../server/context.js";
import { PRODUCT } from "../../shared/config.js";
import { JournalMailer, journal, type Mailer } from "../../server/mail/mailer.js";
import { ProductMail } from "../../server/mail/product.js";
import { loadShowcase } from "../../server/demo/showcase.js";
import { clearFeatureCache, type FlagEvaluator } from "../../server/accounts/features.js";

// A full in-memory server (throwaway SQLite database, Better Auth, routes) driven by app.inject:
// the tests go through the real HTTP path, cookies and origin check included.

export interface World {
  app: FastifyInstance;
  db: Db;
  services: Services;
  resetLinks: { email: string; url: string }[];
  // Product emails written to the log (the most recent first).
  emails(to?: string): ReturnType<typeof journal>;
  // ip: address of the simulated connection (127.0.0.1 by default).
  client(ip?: string): Client;
  close(): Promise<void>;
}

const notFound = async (): Promise<string[]> => {
  throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
};
export const OFFLINE_DNS = { txt: notFound, cname: notFound, mx: notFound };

// Default local settings (no environment variable read).
export const TEST_RUNTIME: Runtime = readRuntime({});
export const webOrigin = () => TEST_RUNTIME.publicUrl;
export const TEST_AUTH_SECRET = "secret-de-test-assez-long-pour-better-auth-0123456789";

export async function makeWorld(
  opts: {
    ai?: AiProvider;
    deps?: Partial<ConnectorDeps>;
    rateLimit?: boolean;
    runtime?: Partial<Runtime>;
    db?: Db;
    mailer?: Mailer;
    flags?: FlagEvaluator;
    interfaceDir?: string;
  } = {},
): Promise<World> {
  // db: database taken over from a previous world (change of email driver on the same accounts).
  const db = opts.db ?? openDb(":memory:");
  const resetLinks: { email: string; url: string }[] = [];
  const runtime: Runtime = { ...TEST_RUNTIME, ...opts.runtime };
  // Product emails: always the log in tests (nothing goes out).
  // mailer: another driver (OffMailer for MAIL_DRIVER=off).
  const mail = new ProductMail(db, opts.mailer ?? new JournalMailer(db), runtime.publicUrl, runtime.landingUrl);
  const authOptions = {
    sqlite: db.$client,
    secret: TEST_AUTH_SECRET,
    baseURL: runtime.publicUrl,
    trustedOrigins: runtime.allowedOrigins,
    secureCookies: runtime.https,
    rateLimit: opts.rateLimit ?? false,
    onResetLink: (email: string, url: string) => resetLinks.push({ email, url }),
    emails: mail.authEmails(),
    verifyEmail: mail.enabled,
  };
  await migrateAuth(authOptions);
  await loadShowcase();
  const auth = createAuth(authOptions);
  const outboxDir = fs.mkdtempSync(path.join(os.tmpdir(), `${PRODUCT.slug}-outbox-`));
  const services: Services = {
    db,
    auth,
    masterKey: generateMasterKey(),
    ai: opts.ai ?? new DemoProvider(),
    runtime,
    mail,
    // No test depends on the network: offline DNS ("does not exist"), links not checked.
    // Rate-limit waits and retry waits are instant in the tests.
    deps: { fetch: globalThis.fetch, now: () => new Date(), outboxDir, dns: OFFLINE_DNS, checkLinks: false, sleep: async () => {}, ...opts.deps },
    // Reserved features: simulated flag evaluation (never PostHog in tests).
    flags: opts.flags ?? (async () => false),
  };
  clearFeatureCache();
  const app = buildApp(services, { interfaceDir: opts.interfaceDir });
  await app.ready();
  return {
    app,
    db,
    services,
    resetLinks,
    emails: (to?: string) => journal(db, 500).filter((m) => !to || m.toEmail === to.toLowerCase()),
    client: (ip?: string) => new Client(app, ip, runtime.publicUrl, db),
    async close() {
      await app.close();
      db.$client.close();
      fs.rmSync(outboxDir, { recursive: true, force: true });
    },
  };
}

export class Client {
  cookies = new Map<string, string>();
  constructor(
    private app: FastifyInstance,
    private ip?: string,
    private origin = webOrigin(),
    private db?: Db,
  ) {}

  get cookieHeader() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  async call(method: string, url: string, body?: unknown, extra: Record<string, string> = {}) {
    const res = await this.app.inject({
      method: method as any,
      url,
      ...(this.ip ? { remoteAddress: this.ip } : {}),
      headers: {
        origin: this.origin,
        // The tests are written in French: a French browser (another language is given in extra).
        "accept-language": "fr-FR",
        ...(this.cookies.size ? { cookie: this.cookieHeader } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...extra,
      },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });
    const set = res.headers["set-cookie"];
    for (const line of Array.isArray(set) ? set : set ? [set] : []) {
      const [pair] = line.split(";");
      const i = pair.indexOf("=");
      const name = pair.slice(0, i);
      const value = pair.slice(i + 1);
      if (/max-age=0/i.test(line) || value === "") this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    let json: any = null;
    try {
      json = res.body ? JSON.parse(res.body) : null;
    } catch {
      json = res.body;
    }
    return { status: res.statusCode, json, headers: res.headers };
  }

  get = (url: string) => this.call("GET", url);
  post = (url: string, body: unknown = {}) => this.call("POST", url, body);
  patch = (url: string, body: unknown = {}) => this.call("PATCH", url, body);
  put = (url: string, body: unknown = {}) => this.call("PUT", url, body);
  del = (url: string) => this.call("DELETE", url);

  async ok(method: string, url: string, body?: unknown) {
    const r = await this.call(method, url, body);
    if (r.status >= 400) throw new Error(`${method} ${url} : ${r.status} ${JSON.stringify(r.json)}`);
    return r.json;
  }

  // Sign-up then click on the verification link received (email log): the session opens.
  async signUp(email: string, name = email.split("@")[0], password = "mot-de-passe-solide") {
    const res = await this.ok("POST", "/api/auth/sign-up/email", { email, password, name });
    await this.verifyEmail(email);
    return res;
  }

  // Last link received by this address in the product email log (kind: type of email).
  lastLink(email: string, kind = "verifyEmail"): string | null {
    if (!this.db) return null;
    const m = journal(this.db, 500).find((r) => r.toEmail === email.toLowerCase() && r.kind === kind);
    const href = m?.html.match(/href="([^"]+)"/)?.[1]?.replace(/&amp;/g, "&");
    return href ? new URL(href).pathname + new URL(href).search : null;
  }

  async verifyEmail(email: string) {
    const link = this.lastLink(email);
    if (!link) throw new Error(`Aucun lien de vérification pour ${email}`);
    return this.get(link);
  }

  async signIn(email: string, password = "mot-de-passe-solide") {
    return this.call("POST", "/api/auth/sign-in/email", { email, password });
  }

  // Full sign-up: account then organization (company or agency).
  async register(email: string, org: { name: string; type?: "company" | "agency"; firstWorkspaceName?: string }) {
    await this.signUp(email);
    await this.ok("POST", "/api/account/organization", { type: "company", ...org });
    return this.ok("GET", "/api/account");
  }
}
