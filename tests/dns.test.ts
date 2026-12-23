import { afterEach, describe, expect, it } from "vitest";
import { authFor, clearDnsCache, detect, normalizeDomain, type DnsResolver } from "../server/dns/detect.js";
import { DNS_CHECK } from "../shared/config.js";
import { PLATFORMS } from "../shared/integrations.js";
import { makeWorld, type World } from "./helpers/world.js";

// Detection of the sending software through DNS: simulated resolver, records written from what
// real domains publish (read on 21/12/2026, see JOURNAL.md). No network request.

type Zone = Record<string, { txt?: string[]; cname?: string[]; mx?: string[] }>;
const notFound = () => Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });

function resolver(zone: Zone, opts: { slow?: number; fail?: boolean } = {}) {
  const asked: string[] = [];
  const get = (kind: "txt" | "cname" | "mx") => async (name: string) => {
    asked.push(`${kind}:${name}`);
    if (opts.slow) await new Promise((r) => setTimeout(r, opts.slow));
    if (opts.fail) throw Object.assign(new Error("ETIMEOUT"), { code: "ETIMEOUT" });
    const v = zone[name]?.[kind];
    if (!v) throw notFound();
    return v;
  };
  const r: DnsResolver = { txt: get("txt"), cname: get("cname"), mx: get("mx") };
  return { r, asked };
}

afterEach(() => clearDnsCache());

const ZONES: Record<string, Zone> = {
  resend: {
    "acme.fr": { txt: ["v=spf1 include:_spf.google.com ~all"], mx: ["aspmx.l.google.com"] },
    "send.acme.fr": { txt: ["v=spf1 include:amazonses.com ~all"], mx: ["feedback-smtp.eu-west-1.amazonses.com"] },
    "resend._domainkey.acme.fr": { txt: ["p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQ"] },
    "_dmarc.acme.fr": { txt: ["v=DMARC1; p=quarantine"] },
  },
  ses: {
    "acme.fr": { txt: ["v=spf1 include:amazonses.com -all", "amazonses:Abc123"] },
    "mail.acme.fr": { mx: ["feedback-smtp.eu-west-3.amazonses.com"] },
  },
  brevo: {
    "acme.fr": { txt: ["v=spf1 include:spf.brevo.com ~all", "brevo-code:0123456789abcdef"] },
    "brevo1._domainkey.acme.fr": { cname: ["b1.acme-fr.dkim.brevo.com"] },
    "brevo2._domainkey.acme.fr": { cname: ["b2.acme-fr.dkim.brevo.com"] },
  },
  mailchimp: {
    "acme.fr": { txt: ["v=spf1 include:servers.mcsv.net ?all"] },
    "k1._domainkey.acme.fr": { cname: ["dkim.mcsv.net"] },
  },
  hubspot: {
    "acme.fr": { txt: ["v=spf1 include:1234567.spf01.hubspotemail.net ~all"] },
  },
};

describe("sending software detection", () => {
  for (const provider of Object.keys(ZONES)) {
    it(`${provider}: recognized first, with a readable proof`, async () => {
      const d = await detect("acme.fr", resolver(ZONES[provider]).r);
      expect(d!.candidates[0].provider).toBe(provider);
      expect(d!.candidates[0].proofs.length).toBeGreaterThan(0);
      expect(d!.candidates[0].proofs[0]).toMatchObject({ host: expect.stringContaining("acme.fr"), value: expect.any(String) });
    });
  }

  it('Resend is never taken for SES (the "resend" selector decides)', async () => {
    const d = await detect("acme.fr", resolver(ZONES.resend).r);
    expect(d!.candidates.map((c) => c.provider)).toEqual(["resend"]);
    expect(d!.candidates[0].confidence).toBe("high");
    // Without the selector, SES signs alone do not point to Resend.
    clearDnsCache();
    const { ["resend._domainkey.acme.fr"]: _drop, ...noKey } = ZONES.resend;
    const d2 = await detect("acme.fr", resolver(noKey).r);
    expect(d2!.candidates.map((c) => c.provider)).toEqual(["ses"]);
  });

  it("several sending tools: all at the top, by order of confidence", async () => {
    const zone: Zone = { ...ZONES.brevo, "resend._domainkey.acme.fr": { txt: ["p=MIGf"] }, "send.acme.fr": ZONES.resend["send.acme.fr"] };
    const d = await detect("acme.fr", resolver(zone).r);
    expect(
      d!.candidates
        .slice(0, 2)
        .map((c) => c.provider)
        .sort(),
    ).toEqual(["brevo", "resend"]);
    expect(
      d!.candidates.every((c, i, a) => i === 0 || ["high", "medium", "low"].indexOf(c.confidence) >= ["high", "medium", "low"].indexOf(a[i - 1].confidence)),
    ).toBe(true);
  });

  it("weak signal: low confidence (worded as a guess)", async () => {
    const d = await detect("acme.fr", resolver({ "acme.fr": { txt: ["v=spf1 include:amazonses.com ~all"] } }).r);
    expect(d!.candidates[0]).toMatchObject({ provider: "ses", confidence: "low" });
  });

  it("domain that answers everything (wildcard) or revoked key: no DKIM selector counts", async () => {
    const wildcard: DnsResolver = {
      txt: async (n) => (n.includes("._domainkey.") ? ["v=DKIM1; p=MIGfMA0GCSq"] : Promise.reject(notFound())),
      cname: async () => Promise.reject(notFound()),
      mx: async () => Promise.reject(notFound()),
    };
    expect((await detect("joker.example", wildcard))!.candidates).toEqual([]);
    const revoked = await detect("revoque.example", resolver({ "resend._domainkey.revoque.example": { txt: ["v=DKIM1; p="] } }).r);
    expect(revoked!.candidates).toEqual([]);
  });

  it("nothing found: empty list, without an error", async () => {
    const d = await detect("acme.fr", resolver({}).r);
    expect(d).toMatchObject({ candidates: [], partial: false, consumer: false });
  });

  it("consumer mailbox: no DNS request", async () => {
    const { r, asked } = resolver({});
    const d = await detect("lea@gmail.com", r);
    expect(d).toMatchObject({ domain: "gmail.com", consumer: true, candidates: [] });
    expect(asked).toEqual([]);
  });

  it("slow DNS: answer within the total timeout, marked incomplete, never cached", async () => {
    const t = Date.now();
    const d = await detect("acme.fr", resolver(ZONES.brevo, { slow: DNS_CHECK.totalMs + 500 }).r);
    expect(Date.now() - t).toBeLessThan(DNS_CHECK.totalMs + 400);
    expect(d!.partial).toBe(true);
    const again = resolver(ZONES.brevo);
    await detect("acme.fr", again.r);
    expect(again.asked.length).toBeGreaterThan(0);
  });

  it("bounded number of requests, cache per domain", async () => {
    const first = resolver(ZONES.ses);
    await detect("acme.fr", first.r);
    expect(first.asked.length).toBeLessThanOrEqual(DNS_CHECK.maxQueries);
    const second = resolver(ZONES.ses);
    await detect("ACME.fr", second.r);
    expect(second.asked).toEqual([]);
  });

  it("input cleaned; an invalid input queries nothing", () => {
    expect(normalizeDomain("https://www.Acme.fr/contact")).toBe("acme.fr");
    expect(normalizeDomain("lea@acme.fr")).toBe("acme.fr");
    expect(normalizeDomain("127.0.0.1")).toBeNull();
    expect(normalizeDomain("pas un domaine")).toBeNull();
  });

  it("every signature is declared in the integration catalog", () => {
    for (const p of Object.keys(ZONES)) expect(PLATFORMS.find((x) => x.id === p)?.dns, p).toBeTruthy();
  });

  it("SPF, DKIM, DMARC verdict reused for the pre-send check", async () => {
    const d = await detect("acme.fr", resolver(ZONES.resend).r);
    // Root SPF at Google, sending through send.acme.fr: the subdomain's SPF counts.
    expect(authFor(d!, "resend")).toMatchObject({ spf: "ok", dkim: "ok", dmarc: "ok", dmarcPolicy: "quarantine" });
    expect(authFor(d!, "brevo")).toMatchObject({ spf: "otherProvider", dkim: "missing" });
  });
});

describe("detection at sign-up (route)", () => {
  let world: World;
  afterEach(async () => world?.close());

  it("domain of the account address by default, another domain on request, rate limited", async () => {
    world = await makeWorld({ deps: { dns: resolver(ZONES.brevo).r } });
    const c = world.client();
    await c.register("lea@acme.fr", { name: "Acme" });
    const d = await c.ok("GET", "/api/sending/detect");
    expect(d).toMatchObject({ domain: "acme.fr", consumer: false });
    expect(d.candidates[0].provider).toBe("brevo");
    const other = await c.ok("GET", "/api/sending/detect?domain=autre.example");
    expect(other).toMatchObject({ domain: "autre.example", candidates: [] });
    let last = 200;
    for (let i = 0; i < DNS_CHECK.ratePerMinute + 1; i++) last = (await c.get("/api/sending/detect?domain=x.example")).status;
    expect(last).toBe(429);
  });
});
