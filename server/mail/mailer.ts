import fs from "node:fs";
import path from "node:path";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { desc, lt } from "drizzle-orm";
import { PRODUCT, PRODUCT_EMAIL } from "../../shared/config.js";
import type { ProductEmailKind } from "../../shared/messages.js";
import { schema, type Db } from "../db/index.js";
import type { MailRuntime } from "../env.js";

// The SINGLE sending interface for the product's emails (never the clients' emails, which go out through their own account).
// - "journal" (no email service): nothing is sent. The email is kept in the database; its kind, recipient and links are
//   written to the server's terminal and to a file next to the database (data/product-emails.log). Over HTTP, only
//   the signed-in account reads the emails addressed to it (/api/dev/emails): never a reset link of someone else.
// - "off": nothing is sent or kept (production without an email provider).
// - "resend" and "ses" (production): the product's own sending account, configured by the MAIL_* variables.
//   Written from the documentation of both providers, never tried for real (PLUS-TARD.md).

export interface OutgoingMail {
  kind: ProductEmailKind;
  to: string;
  lang: string;
  subject: string;
  html: string;
  text: string;
}

export interface Mailer {
  readonly driver: MailRuntime["driver"];
  send(mail: OutgoingMail): Promise<void>;
}

// Where the journal writes besides the database: a file (one JSON line per email) and the terminal.
export interface JournalOutputs {
  file?: string;
  log?: (line: string) => void;
}

// One line of the journal file.
export interface JournalLine {
  at: string;
  kind: string;
  to: string;
  subject: string;
  links: string[];
}

function linksOf(text: string): string[] {
  return [...new Set(text.match(/https?:\/\/[^\s<>"]+/g) ?? [])];
}

// The journal file next to a database file (data/app.sqlite -> data/product-emails.log).
export function journalFileFor(dbFile: string): string {
  return path.join(path.dirname(dbFile), PRODUCT_EMAIL.journalFile);
}

// Reads the journal file, the most recent first (scripts that wait for a confirmation link).
export function readJournalFile(file: string): JournalLine[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as JournalLine)
    .reverse();
}

export class JournalMailer implements Mailer {
  readonly driver = "journal" as const;
  constructor(
    private db: Db,
    private out: JournalOutputs = {},
  ) {}

  async send(m: OutgoingMail) {
    const line: JournalLine = { at: new Date().toISOString(), kind: m.kind, to: m.to, subject: m.subject, links: linksOf(m.text) };
    if (this.out.file) {
      fs.mkdirSync(path.dirname(this.out.file), { recursive: true });
      // Readable by the server's user only: a reset link gives access to the account.
      fs.appendFileSync(this.out.file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
    }
    this.out.log?.(`[product email, not sent] ${m.kind} to ${m.to}${line.links.length ? `: ${line.links.join(" ")}` : ""}`);
    this.db
      .insert(schema.productMailLog)
      .values({ kind: m.kind, toEmail: m.to, lang: m.lang, subject: m.subject, html: m.html, text: m.text, createdAt: new Date().toISOString() })
      .run();
    // The journal does not grow forever.
    const keepFrom = this.db
      .select({ id: schema.productMailLog.id })
      .from(schema.productMailLog)
      .orderBy(desc(schema.productMailLog.id))
      .limit(1)
      .offset(PRODUCT_EMAIL.journalKeep - 1)
      .get();
    if (keepFrom) this.db.delete(schema.productMailLog).where(lt(schema.productMailLog.id, keepFrom.id)).run();
  }
}

// Resend: POST /emails (resend.com/docs/api-reference/emails/send-email).
export class ResendMailer implements Mailer {
  readonly driver = "resend" as const;
  constructor(
    private conf: MailRuntime,
    private fetchFn: typeof fetch = globalThis.fetch,
  ) {}

  async send(m: OutgoingMail) {
    const res = await this.fetchFn(PRODUCT_EMAIL.resendApi, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.conf.resendApiKey}`, "Content-Type": "application/json", "User-Agent": `${PRODUCT.slug}-mail` },
      body: JSON.stringify({
        from: this.conf.from,
        to: [m.to],
        subject: m.subject,
        html: m.html,
        text: m.text,
        ...(this.conf.replyTo ? { reply_to: this.conf.replyTo } : {}),
      }),
      signal: AbortSignal.timeout(PRODUCT_EMAIL.timeoutMs),
    });
    if (!res.ok) throw new Error(`Product email refused by Resend (HTTP ${res.status})`);
  }
}

// Amazon SES v2: SendEmail, simple content (docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html).
class SesMailer implements Mailer {
  readonly driver = "ses" as const;
  private client: SESv2Client;
  constructor(private conf: MailRuntime) {
    this.client = new SESv2Client({
      region: conf.ses.region,
      credentials: { accessKeyId: conf.ses.accessKeyId, secretAccessKey: conf.ses.secretAccessKey },
      maxAttempts: 2,
    });
  }

  async send(m: OutgoingMail) {
    await this.client.send(
      new SendEmailCommand({
        FromEmailAddress: this.conf.from,
        Destination: { ToAddresses: [m.to] },
        ...(this.conf.replyTo ? { ReplyToAddresses: [this.conf.replyTo] } : {}),
        Content: {
          Simple: {
            Subject: { Data: m.subject, Charset: "UTF-8" },
            Body: { Html: { Data: m.html, Charset: "UTF-8" }, Text: { Data: m.text, Charset: "UTF-8" } },
          },
        },
      }),
      { abortSignal: AbortSignal.timeout(PRODUCT_EMAIL.timeoutMs) },
    );
  }
}

// "off": no email is sent or kept (no sign-in link in the database). One server log line per email,
// without the address.
export class OffMailer implements Mailer {
  readonly driver = PRODUCT_EMAIL.offDriver;
  constructor(private log: (line: string) => void = console.log) {}

  async send(m: OutgoingMail) {
    this.log(`[product email] ${m.kind} not sent (MAIL_DRIVER=${PRODUCT_EMAIL.offDriver})`);
  }
}

export function createMailer(conf: MailRuntime, db: Db, journalOut: JournalOutputs = {}): Mailer {
  if (conf.driver === "resend") return new ResendMailer(conf);
  if (conf.driver === "ses") return new SesMailer(conf);
  if (conf.driver === PRODUCT_EMAIL.offDriver) return new OffMailer();
  return new JournalMailer(db, journalOut);
}

// Journal: latest emails, for the /api/dev/emails page (own emails only) and the tests.
export function journal(db: Db, limit = 50) {
  return db.select().from(schema.productMailLog).orderBy(desc(schema.productMailLog.id)).limit(limit).all();
}
