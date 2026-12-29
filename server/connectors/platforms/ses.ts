import {
  SESv2Client,
  SendEmailCommand,
  GetAccountCommand,
  ListSuppressedDestinationsCommand,
  ListContactListsCommand,
  ListContactsCommand,
  ListEmailIdentitiesCommand,
  GetConfigurationSetEventDestinationsCommand,
  GetEmailIdentityCommand,
} from "@aws-sdk/client-sesv2";
import { PROVIDERS, SEND } from "../../../shared/config.js";
import { CONNECTOR_TEXT } from "../../../shared/messages.js";
import { normalizeEmail } from "../../cohorts/profiles.js";
import {
  ConnectorError,
  type Config,
  type ErrorKind,
  type ErrorReason,
  type OutgoingEmail,
  type PlatformConnector,
  type SenderIdentity,
  type Suppression,
  type TestCheck,
} from "../types.js";

// Amazon SES, API v2 (docs.aws.amazon.com, read on 21/12/2026), with the client's keys.
// - Test and account: GetAccount (SendQuota.Max24HourSend, SentLast24Hours, MaxSendRate, SendingEnabled,
//   ProductionAccessEnabled). In the sandbox: verified recipients only, 200 per 24 h: refused at launch.
// - Audience: only if the client keeps their contacts in an SES contact list
//   (ListContactLists, ListContacts; UnsubscribeAll = unsubscribed).
// - Senders: ListEmailIdentities (addresses and domains, VerificationStatus).
// - Direct send: SendEmail, one recipient per email, a single attempt (maxAttempts 1 on the client,
//   explicit timeout): SES has no idempotency key, a retry after a timeout
//   could double the email. List-Unsubscribe and List-Unsubscribe-Post headers to our page; with a
//   contact list, ListManagementOptions as well (SES then removes the list's unsubscribed contacts itself
//   and replaces these headers with its own, page "Using subscription management").
// - Statistics: through notifications (configuration set to Amazon SNS), received by our webhook.
// - Connection test: GetAccount (required), then each useful permission checked separately
//   (ListEmailIdentities, GetConfigurationSetEventDestinations, ListSuppressedDestinations): a missing permission
//   is named, without failing the connection. EnforcementStatus (HEALTHY, PROBATION, SHUTDOWN) is read.
// - Local edition without a public address (docs read on 23/12/2026):
//   - subscription management (sending-email-subscription-management.html, sending-email-list-management.html):
//     with ListManagementOptions, SES puts the List-Unsubscribe and List-Unsubscribe-Post headers, replaces
//     {{amazonSESUnsubscribeUrl}} (two occurrences at most) and hosts the page; it no longer sends to an unsubscribed
//     contact (a bounce event instead). One contact list per account; one recipient per email; Easy DKIM only.
//     Unsubscribed people are read back with ListContacts (UnsubscribeAll, TopicPreferences).
//   - account suppression list (sending-email-suppression-list.html): hard bounces and complaints, for the reasons
//     set in SuppressionAttributes (GetAccount); read back with ListSuppressedDestinations and StartDate. Gmail
//     does not pass complaints to SES.
//   - inline images (attachments.html, API_Attachment.html): Attachments of the Simple content, ContentDisposition
//     INLINE and ContentId, referenced as cid: in the HTML; 40 MB per message.

// Events the configuration set must publish: bounces and complaints (essential), opens and
// clicks (statistics), unsubscribes.
const REQUIRED_EVENTS = ["BOUNCE", "COMPLAINT"];
const TRACKING_EVENTS = ["OPEN", "CLICK"];

export interface SesLike {
  send(command: any): Promise<any>;
}

let factory: (config: Config) => SesLike = (config) =>
  new SESv2Client({
    region: config.region,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
    // A single level of retries: the engine's one.
    maxAttempts: 1,
    requestHandler: { requestTimeout: SEND.requestTimeoutMs, connectionTimeout: SEND.requestTimeoutMs } as any,
  });

// For tests: replace the AWS client with a mock.
export function setSesClientFactory(f: (config: Config) => SesLike) {
  factory = f;
  listNames.clear();
}

// Contact list of the account (one per account), kept once found: never read again for each email.
const listNames = new Map<string, string>();

// Classification of SES errors (exception names of the v2 API and documented messages).
function sesErrorKind(e: any): ErrorKind {
  const name = String(e?.name ?? "");
  const message = String(e?.message ?? "");
  const status = Number(e?.$metadata?.httpStatusCode ?? 0);
  if (/TimeoutError|RequestTimeout|ECONNRESET|socket hang up|NetworkingError/i.test(name + " " + message) && !status) return "timeout";
  // Daily quota: "Daily message quota exceeded" (ThrottlingException), not to be retried.
  if (/daily message quota/i.test(message)) return "account";
  if (/AccountSuspended|SendingPaused|MailFromDomainNotVerified|NotFoundException/i.test(name)) return "account";
  // Key refused or missing IAM permission: nothing will go through until the client has fixed it.
  if (sesReason(e) === "credentials" || sesReason(e) === "permissions") return "account";
  // Sandbox or sender: "Email address is not verified", "not authorized to send".
  if (name === "MessageRejected" && /not verified|not authorized|sandbox/i.test(message)) return "account";
  if (/Throttl|TooManyRequests|LimitExceeded|ServiceUnavailable|Internal/i.test(name) || status === 429 || status >= 500) return "transient";
  if (name === "MessageRejected" || name === "BadRequestException") return "recipient";
  return "definite";
}

// Readable cause: unknown key or wrong signature (credentials), IAM action refused (permissions), etc.
function sesReason(e: any): ErrorReason | undefined {
  const name = String(e?.name ?? e?.Code ?? "");
  const status = Number(e?.$metadata?.httpStatusCode ?? 0);
  if (/UnrecognizedClient|InvalidClientTokenId|SignatureDoesNotMatch|InvalidSignature|ExpiredToken|IncompleteSignature/i.test(name)) return "credentials";
  if (/AccessDenied|NotAuthorized/i.test(name) || status === 403) return "permissions";
  if (/daily message quota/i.test(String(e?.message ?? ""))) return "quota";
  if (/Throttl|TooManyRequests/i.test(name) || status === 429) return "rate";
  if (name === "NotFoundException") return "notFound";
  if (/TimeoutError|RequestTimeout/i.test(name)) return "timeout";
  if (/ENOTFOUND|ECONNREFUSED|NetworkingError/i.test(name + " " + String(e?.code ?? ""))) return "network";
  if (status >= 500 || /ServiceUnavailable|Internal/i.test(name)) return "unavailable";
  return undefined;
}

function wrap(e: any, what: string): ConnectorError {
  // The AWS error name only, never its raw message.
  const kind = sesErrorKind(e);
  const label =
    kind === "timeout"
      ? CONNECTOR_TEXT.timeout
      : /daily message quota/i.test(String(e?.message))
        ? "quota du jour atteint"
        : String(e?.name ?? "erreur").slice(0, 80);
  const status = Number(e?.$metadata?.httpStatusCode ?? 0) || undefined;
  return new ConnectorError(`SES ${what} : ${label}`, kind, undefined, String(e?.name ?? ""), status, sesReason(e));
}

// A missing IAM permission: named in the test checks, without blocking the connection.
async function optional<T>(checks: TestCheck[], action: string, run: () => Promise<T>): Promise<T | undefined> {
  try {
    return await run();
  } catch (e) {
    checks.push(
      sesReason(e) === "permissions"
        ? { id: "permissionMissing", level: "warn", vars: { permission: action } }
        : { id: "checkFailed", level: "warn", vars: { what: action } },
    );
    return undefined;
  }
}

// What the connection test checks at SES, in the order the client must set it up.
async function sesChecks(config: Config): Promise<{ account: string; checks: TestCheck[]; verified: number }> {
  const client = factory(config);
  const checks: TestCheck[] = [];
  const a = await client.send(new GetAccountCommand({}));
  const sandbox = a?.ProductionAccessEnabled === false;
  if (a?.SendingEnabled === false || a?.EnforcementStatus === "SHUTDOWN") checks.push({ id: "sesSendingPaused", level: "error" });
  else if (a?.EnforcementStatus === "PROBATION") checks.push({ id: "sesProbation", level: "warn" });
  checks.push(sandbox ? { id: "sesSandbox", level: "warn" } : { id: "sesProduction", level: "ok" });
  const max = Number(a?.SendQuota?.Max24HourSend);
  if (Number.isFinite(max)) {
    checks.push({
      id: max < 0 ? "sesQuotaUnlimited" : "sesQuota",
      level: "ok",
      vars: { max: Math.max(0, max), sent: Number(a?.SendQuota?.SentLast24Hours ?? 0), rate: Number(a?.SendQuota?.MaxSendRate ?? 0) },
    });
  }

  let verified = 0;
  const identities = await optional(checks, "ses:ListEmailIdentities", () =>
    client.send(new ListEmailIdentitiesCommand({ PageSize: PROVIDERS.ses.identitiesPage })),
  );
  if (identities) {
    const list = (identities.EmailIdentities ?? []) as any[];
    verified = list.filter((i) => i.VerificationStatus === "SUCCESS" && i.SendingEnabled !== false).length;
    const domains = list.filter((i) => i.IdentityType !== "EMAIL_ADDRESS" && i.VerificationStatus === "SUCCESS").map((i) => String(i.IdentityName));
    checks.push(
      verified ? { id: "sesIdentities", level: "ok", vars: { n: verified, domains: domains.slice(0, 3).join(", ") } } : { id: "sesNoIdentity", level: "error" },
    );
  }

  if (!config.configurationSet) {
    checks.push({ id: "sesNoConfigurationSet", level: "warn" });
  } else {
    let dest: any;
    try {
      dest = await client.send(new GetConfigurationSetEventDestinationsCommand({ ConfigurationSetName: config.configurationSet }));
    } catch (e) {
      const reason = sesReason(e);
      checks.push(
        reason === "notFound"
          ? { id: "sesConfigurationSetNotFound", level: "error", vars: { name: config.configurationSet } }
          : reason === "permissions"
            ? { id: "permissionMissing", level: "warn", vars: { permission: "ses:GetConfigurationSetEventDestinations" } }
            : { id: "checkFailed", level: "warn", vars: { what: "ses:GetConfigurationSetEventDestinations" } },
      );
    }
    if (dest) {
      const sns = ((dest.EventDestinations ?? []) as any[]).filter((d) => d.Enabled !== false && d.SnsDestination?.TopicArn);
      const events = new Set(sns.flatMap((d) => (d.MatchingEventTypes ?? []) as string[]));
      const missing = REQUIRED_EVENTS.filter((ev) => !events.has(ev));
      if (!sns.length) checks.push({ id: "sesNoSnsDestination", level: "warn", vars: { name: config.configurationSet } });
      else if (missing.length) checks.push({ id: "sesEventsMissing", level: "warn", vars: { events: missing.join(", ") } });
      else checks.push({ id: "sesNotifications", level: "ok", vars: { name: config.configurationSet } });
      if (sns.length && TRACKING_EVENTS.some((ev) => !events.has(ev))) checks.push({ id: "trackingOff", level: "warn" });
    }
  }
  await optional(checks, "ses:ListSuppressedDestinations", () => client.send(new ListSuppressedDestinationsCommand({ PageSize: 1 })));
  return { account: sandbox ? "Bac à sable SES" : "Production", checks, verified };
}

async function contactListName(config: Config): Promise<string | null> {
  if (config.contactListName) return config.contactListName;
  const res = await factory(config).send(new ListContactListsCommand({ PageSize: 1 }));
  return res?.ContactLists?.[0]?.ContactListName ?? null;
}

const accountKey = (config: Config) => `${config.region}:${config.accessKeyId}`;

async function knownListName(config: Config): Promise<string | null> {
  const key = accountKey(config);
  const kept = listNames.get(key);
  if (kept) return kept;
  const name = await contactListName(config);
  if (name) listNames.set(key, name);
  return name;
}

// Unsubscribed from the list: UnsubscribeAll, or an explicit OPT_OUT on any topic (Mailfit sends without a topic,
// so a reader who opted out of one is treated as unsubscribed: more people excluded, never fewer).
function unsubscribedContact(c: any): boolean {
  if (c?.UnsubscribeAll) return true;
  return ((c?.TopicPreferences ?? []) as any[]).some((p) => p?.SubscriptionStatus === "OPT_OUT");
}

// What subscription management and polling need, checked before a send without a public address.
async function sesLocalReadiness(config: Config, fromEmail: string): Promise<TestCheck[]> {
  const client = factory(config);
  const checks: TestCheck[] = [];
  const read = async <T>(what: string, run: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await run();
    } catch (e) {
      if (sesReason(e) === "notFound") return undefined;
      checks.push({ id: "localProviderUnreadable", level: "error", vars: { what } });
      return undefined;
    }
  };
  const list = await read("ses:ListContactLists", () => contactListName(config));
  if (list) checks.push({ id: "localSesContactList", level: "ok", vars: { name: list } });
  else if (!checks.length) checks.push({ id: "localSesContactList", level: "error" });
  const account = await read("ses:GetAccount", () => client.send(new GetAccountCommand({})));
  if (account) {
    const reasons = new Set((account?.SuppressionAttributes?.SuppressedReasons ?? []) as string[]);
    checks.push({ id: "localSesSuppression", level: reasons.has("BOUNCE") && reasons.has("COMPLAINT") ? "ok" : "error" });
  }
  // Easy DKIM of the sender's domain (or of the address when only the address is verified).
  const address = fromEmail.trim().toLowerCase();
  const domain = address.split("@")[1] ?? "";
  let identity: any;
  for (const name of [domain, address].filter(Boolean)) {
    identity = await read("ses:GetEmailIdentity", () => client.send(new GetEmailIdentityCommand({ EmailIdentity: name })));
    if (identity) break;
  }
  if (identity || !checks.some((c) => c.id === "localProviderUnreadable" && c.vars?.what === "ses:GetEmailIdentity")) {
    const dkim = identity?.DkimAttributes;
    const easy = String(dkim?.SigningAttributesOrigin ?? "").startsWith("AWS_SES") && dkim?.Status === "SUCCESS" && dkim?.SigningEnabled !== false;
    checks.push({ id: "localSesEasyDkim", level: easy ? "ok" : "error", vars: { domain: domain || address } });
  }
  return checks;
}

function sesAttachments(msg: OutgoingEmail) {
  if (!msg.attachments?.length) return undefined;
  return msg.attachments.map((a) => ({
    FileName: a.filename,
    ContentType: a.contentType,
    ContentDisposition: "INLINE" as const,
    ContentId: a.contentId,
    ContentTransferEncoding: "BASE64" as const,
    RawContent: new Uint8Array(a.data),
  }));
}

export const sesPlatform: PlatformConnector = {
  kind: "platform",
  id: "ses",
  async test(config) {
    try {
      const { account, checks } = await sesChecks(config);
      const list = await contactListName(config).catch(() => null);
      return { account, lists: list ? 1 : 0, checks };
    } catch (e) {
      throw wrap(e, "compte");
    }
  },
  async readAudience(config) {
    try {
      const list = await contactListName(config);
      if (!list) return { records: [], unsubscribed: [] };
      const records = [];
      const unsubscribed: string[] = [];
      let token: string | undefined;
      let truncated = false;
      do {
        const res = await factory(config).send(new ListContactsCommand({ ContactListName: list, PageSize: PROVIDERS.ses.contactsPage, NextToken: token }));
        for (const c of res?.Contacts ?? []) {
          const email = normalizeEmail(c.EmailAddress);
          if (!email) continue;
          if (c.UnsubscribeAll) unsubscribed.push(email);
          records.push({ email, attrs: {} });
        }
        token = res?.NextToken;
        // Cap per source: the read stops, the client is warned (the unsubscribed contacts read are still respected).
        if (token && records.length >= PROVIDERS.ses.maxContacts) {
          truncated = true;
          break;
        }
      } while (token);
      return { records: records.slice(0, PROVIDERS.ses.maxContacts), unsubscribed, truncated };
    } catch (e) {
      throw e instanceof ConnectorError ? e : wrap(e, "contacts");
    }
  },
  async senders(config) {
    const out: SenderIdentity[] = [];
    let token: string | undefined;
    try {
      do {
        const res = await factory(config).send(new ListEmailIdentitiesCommand({ PageSize: PROVIDERS.ses.identitiesPage, NextToken: token }));
        for (const i of res?.EmailIdentities ?? []) {
          const value = String(i.IdentityName ?? "").toLowerCase();
          if (!value) continue;
          // VerificationStatus: SUCCESS when the identity is verified (DKIM succeeded for a domain).
          const verified = i.VerificationStatus === "SUCCESS" && i.SendingEnabled !== false;
          out.push({
            kind: i.IdentityType === "DOMAIN" ? "domain" : "email",
            value,
            verified,
            ...(i.IdentityType === "DOMAIN"
              ? { dkim: i.VerificationStatus === "SUCCESS" ? "ok" : i.VerificationStatus === "FAILED" ? "failed" : "pending" }
              : {}),
          });
        }
        token = res?.NextToken;
      } while (token);
    } catch (e) {
      throw wrap(e, "identités");
    }
    return out;
  },
  direct: {
    idempotent: false,
    async ratePerSecond(config) {
      const manual = Number(config.maxPerSecond);
      if (manual > 0) return manual;
      try {
        const account = await factory(config).send(new GetAccountCommand({}));
        const rate = Number(account?.SendQuota?.MaxSendRate);
        return rate > 0 ? rate : SEND.defaultRatePerSecond.ses;
      } catch {
        return SEND.defaultRatePerSecond.ses;
      }
    },
    async account(config) {
      try {
        const a = await factory(config).send(new GetAccountCommand({}));
        return {
          sandbox: a?.ProductionAccessEnabled === false,
          // EnforcementStatus SHUTDOWN: AWS has cut off sending for the account.
          sendingEnabled: a?.SendingEnabled !== false && a?.EnforcementStatus !== "SHUTDOWN",
          max24h: typeof a?.SendQuota?.Max24HourSend === "number" ? a.SendQuota.Max24HourSend : undefined,
          sent24h: typeof a?.SendQuota?.SentLast24Hours === "number" ? a.SendQuota.SentLast24Hours : undefined,
        };
      } catch (e) {
        throw wrap(e, "compte");
      }
    },
    async send(config, msg) {
      // Subscription management of SES: its contact list, its headers (it replaces ours) and its link.
      let listName = msg.contactListName;
      if (msg.hostedUnsubscribe && !listName) {
        listName = (await knownListName(config).catch((e) => Promise.reject(wrap(e, "liste de contacts")))) ?? undefined;
        if (!listName) throw new ConnectorError("SES liste de contacts : absente", "account", undefined, "NoContactList", undefined, "notFound");
      }
      const headers =
        msg.listUnsubscribe && !msg.hostedUnsubscribe
          ? [
              { Name: "List-Unsubscribe", Value: `<${msg.listUnsubscribe}>` },
              { Name: "List-Unsubscribe-Post", Value: "List-Unsubscribe=One-Click" },
            ]
          : undefined;
      try {
        const res = await factory(config).send(
          new SendEmailCommand({
            FromEmailAddress: msg.from,
            Destination: { ToAddresses: [msg.to] },
            ReplyToAddresses: msg.replyTo ? [msg.replyTo] : undefined,
            ...(listName ? { ListManagementOptions: { ContactListName: listName } } : {}),
            ...(config.configurationSet ? { ConfigurationSetName: config.configurationSet } : {}),
            Content: {
              Simple: {
                Subject: { Data: msg.subject, Charset: "UTF-8" },
                Body: { Html: { Data: msg.html, Charset: "UTF-8" }, Text: { Data: msg.text, Charset: "UTF-8" } },
                Headers: headers,
                Attachments: sesAttachments(msg),
              },
            },
          }),
        );
        return { messageId: String(res?.MessageId ?? "") };
      } catch (e: any) {
        throw wrap(e, "envoi");
      }
    },
    // Suppression list of the SES account, removed from the recipients upstream.
    async suppressedEmails(config) {
      const out: string[] = [];
      let token: string | undefined;
      try {
        do {
          const res = await factory(config).send(new ListSuppressedDestinationsCommand({ NextToken: token, PageSize: PROVIDERS.ses.suppressionPage }));
          for (const s of res?.SuppressedDestinationSummaries ?? []) if (s.EmailAddress) out.push(String(s.EmailAddress).toLowerCase());
          token = res?.NextToken;
        } while (token);
      } catch (e) {
        throw wrap(e, "liste de suppression");
      }
      return out;
    },
    // Unsubscribed on the page hosted by SES: the whole contact list read (addresses only), never capped.
    async hostedUnsubscribes(config) {
      const out: string[] = [];
      try {
        const list = await knownListName(config);
        if (!list) return out;
        let token: string | undefined;
        do {
          const res = await factory(config).send(new ListContactsCommand({ ContactListName: list, PageSize: PROVIDERS.ses.contactsPage, NextToken: token }));
          for (const c of res?.Contacts ?? []) {
            const email = normalizeEmail(c.EmailAddress);
            if (email && unsubscribedContact(c)) out.push(email);
          }
          token = res?.NextToken;
        } while (token);
      } catch (e) {
        throw e instanceof ConnectorError ? e : wrap(e, "contacts");
      }
      return out;
    },
    // Hard bounces and complaints added to the account suppression list since `since` (all of them without it).
    async suppressions(config, _deps, since) {
      const out: Suppression[] = [];
      let token: string | undefined;
      try {
        do {
          const res = await factory(config).send(
            new ListSuppressedDestinationsCommand({ NextToken: token, PageSize: PROVIDERS.ses.suppressionPage, ...(since ? { StartDate: since } : {}) }),
          );
          for (const s of res?.SuppressedDestinationSummaries ?? []) {
            const email = normalizeEmail(s.EmailAddress);
            if (email) out.push({ email, reason: s.Reason === "COMPLAINT" ? "complained" : "bounced" });
          }
          token = res?.NextToken;
        } while (token);
      } catch (e) {
        throw wrap(e, "liste de suppression");
      }
      return out;
    },
    async localReadiness(config, _deps, input) {
      return sesLocalReadiness(config, input.fromEmail);
    },
  },
};
