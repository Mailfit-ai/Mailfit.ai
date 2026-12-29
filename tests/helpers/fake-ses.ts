import crypto from "node:crypto";

// A fake Amazon SES (API v2), written from the documentation read on 23/12/2026, for the commands Mailfit uses
// without a public address. Nothing leaves the test.
// - docs.aws.amazon.com/ses/latest/dg/sending-email-subscription-management.html: with ListManagementOptions, SES
//   sets List-Unsubscribe and List-Unsubscribe-Post (overriding the sender's), replaces the first two
//   {{amazonSESUnsubscribeUrl}} placeholders, hosts the page; only for one recipient and Easy DKIM.
// - sending-email-list-management.html: one contact list per account; sending to an address not in the list adds
//   it; SES does not deliver to an unsubscribed contact (a bounce event).
// - sending-email-suppression-list.html: SES accepts but does not deliver to a suppressed address whose reason is
//   in the account's suppressed reasons; ListSuppressedDestinations filters by StartDate.
// - attachments.html: Simple content with Attachments (INLINE, ContentId); 40 MB per message.

const TAG = "{{amazonSESUnsubscribeUrl}}";
const MAX_MESSAGE = 40 * 1024 * 1024;

type Contact = { EmailAddress: string; UnsubscribeAll: boolean; TopicPreferences: { TopicName: string; SubscriptionStatus: string }[] };

export interface Delivered {
  to: string;
  from: string;
  subject: string;
  html: string;
  text: string;
  headers: Record<string, string>;
  attachments: { ContentId?: string; ContentDisposition?: string; FileName: string; ContentType?: string; bytes: number }[];
  listManaged: boolean;
}

const err = (name: string, status: number) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });

export class FakeSes {
  contactList: { name: string; contacts: Map<string, Contact> } | null = { name: "abonnes", contacts: new Map() };
  suppressedReasons = ["BOUNCE", "COMPLAINT"];
  suppressed: { EmailAddress: string; Reason: "BOUNCE" | "COMPLAINT"; LastUpdateTime: Date }[] = [];
  // Easy DKIM (AWS_SES), BYODKIM (EXTERNAL) or not verified (null).
  dkim: Record<string, "AWS_SES" | "EXTERNAL" | null> = { "example.com": "AWS_SES" };
  delivered: Delivered[] = [];
  // Accepted by SES but not delivered (unsubscribed contact, suppressed address): what SES documents.
  notDelivered: { to: string; why: "unsubscribed" | "suppressed" }[] = [];
  calls: string[] = [];
  pageSize = 2;
  private tokens = new Map<string, string>();

  client() {
    return { send: (cmd: any) => this.handle(cmd) };
  }

  // A reader clicks the link SES put in the email (the page hosted by AWS).
  clickUnsubscribe(url: string) {
    const email = this.tokens.get(new URL(url).pathname.split("/").pop() ?? "");
    if (!email || !this.contactList) throw new Error("unknown link");
    this.contactList.contacts.get(email)!.UnsubscribeAll = true;
  }

  bounce(email: string, reason: "BOUNCE" | "COMPLAINT", at = new Date()) {
    this.suppressed.push({ EmailAddress: email, Reason: reason, LastUpdateTime: at });
  }

  private async handle(cmd: any): Promise<any> {
    const n = cmd.constructor.name as string;
    const i = cmd.input ?? {};
    this.calls.push(n);
    switch (n) {
      case "GetAccountCommand":
        return {
          ProductionAccessEnabled: true,
          SendingEnabled: true,
          EnforcementStatus: "HEALTHY",
          SendQuota: { Max24HourSend: 50_000, SentLast24Hours: 0, MaxSendRate: 1000 },
          SuppressionAttributes: { SuppressedReasons: this.suppressedReasons },
        };
      case "ListEmailIdentitiesCommand":
        return {
          EmailIdentities: Object.keys(this.dkim).map((d) => ({
            IdentityName: d,
            IdentityType: "DOMAIN",
            VerificationStatus: "SUCCESS",
            SendingEnabled: true,
          })),
        };
      case "GetEmailIdentityCommand": {
        if (!(i.EmailIdentity in this.dkim)) throw err("NotFoundException", 404);
        const origin = this.dkim[i.EmailIdentity];
        return {
          IdentityType: "DOMAIN",
          DkimAttributes: origin ? { SigningEnabled: true, Status: "SUCCESS", SigningAttributesOrigin: origin } : { Status: "NOT_STARTED" },
        };
      }
      case "ListContactListsCommand":
        return { ContactLists: this.contactList ? [{ ContactListName: this.contactList.name }] : [] };
      case "ListContactsCommand": {
        if (!this.contactList || i.ContactListName !== this.contactList.name) throw err("NotFoundException", 404);
        const all = [...this.contactList.contacts.values()];
        const start = Number(i.NextToken ?? 0);
        const size = Math.min(Number(i.PageSize ?? this.pageSize), this.pageSize);
        const page = all.slice(start, start + size);
        return { Contacts: page.map((c) => structuredClone(c)), ...(start + size < all.length ? { NextToken: String(start + size) } : {}) };
      }
      case "ListSuppressedDestinationsCommand": {
        const from = i.StartDate ? new Date(i.StartDate).getTime() : -Infinity;
        const all = this.suppressed.filter((s) => s.LastUpdateTime.getTime() >= from);
        const start = Number(i.NextToken ?? 0);
        const size = Math.min(Number(i.PageSize ?? this.pageSize), this.pageSize);
        return { SuppressedDestinationSummaries: all.slice(start, start + size), ...(start + size < all.length ? { NextToken: String(start + size) } : {}) };
      }
      case "SendEmailCommand":
        return this.sendEmail(i);
      default:
        return {};
    }
  }

  private sendEmail(i: any) {
    const to: string[] = i.Destination?.ToAddresses ?? [];
    const simple = i.Content?.Simple;
    let html: string = simple?.Body?.Html?.Data ?? "";
    let text: string = simple?.Body?.Text?.Data ?? "";
    const headers: Record<string, string> = Object.fromEntries((simple?.Headers ?? []).map((h: any) => [h.Name, h.Value]));
    const attachments = (simple?.Attachments ?? []) as any[];
    const size = Buffer.byteLength(html) + Buffer.byteLength(text) + attachments.reduce((t, a) => t + Math.ceil((a.RawContent?.length ?? 0) / 3) * 4, 0);
    if (size > MAX_MESSAGE) throw err("MessageRejected", 400);
    const lm = i.ListManagementOptions;
    const email = String(to[0] ?? "").toLowerCase();
    const domain = String(i.FromEmailAddress ?? "")
      .replace(/^.*</, "")
      .replace(/>.*$/, "")
      .split("@")[1];
    if (lm) {
      if (!this.contactList || lm.ContactListName !== this.contactList.name) throw err("NotFoundException", 404);
      const contact = this.contactList.contacts.get(email);
      if (!contact) this.contactList.contacts.set(email, { EmailAddress: email, UnsubscribeAll: false, TopicPreferences: [] });
      else if (contact.UnsubscribeAll) {
        this.notDelivered.push({ to: email, why: "unsubscribed" });
        return { MessageId: crypto.randomUUID() };
      }
      // The link and the headers: one recipient, Easy DKIM.
      if (to.length === 1 && this.dkim[domain] === "AWS_SES") {
        const token = crypto.randomBytes(9).toString("base64url");
        this.tokens.set(token, email);
        const url = `https://unsubscribe.ses-fake.example/u/${token}`;
        let left = 2;
        const fill = (s: string) => s.replace(/\{\{amazonSESUnsubscribeUrl\}\}/g, (m) => (left-- > 0 ? url : m));
        html = fill(html);
        text = fill(text);
        headers["List-Unsubscribe"] = `<${url}>`;
        headers["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click";
      }
    }
    const sup = this.suppressed.find((s) => s.EmailAddress.toLowerCase() === email && this.suppressedReasons.includes(s.Reason));
    if (sup) {
      this.notDelivered.push({ to: email, why: "suppressed" });
      return { MessageId: crypto.randomUUID() };
    }
    this.delivered.push({
      to: email,
      from: i.FromEmailAddress,
      subject: simple?.Subject?.Data ?? "",
      html,
      text,
      headers,
      attachments: attachments.map((a) => ({
        ContentId: a.ContentId,
        ContentDisposition: a.ContentDisposition,
        FileName: a.FileName,
        ContentType: a.ContentType,
        bytes: a.RawContent?.length ?? 0,
      })),
      listManaged: !!lm,
    });
    return { MessageId: crypto.randomUUID() };
  }
}

export const SES_TAG = TAG;
