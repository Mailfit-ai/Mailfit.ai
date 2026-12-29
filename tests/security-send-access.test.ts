import { afterEach, describe, expect, it } from "vitest";
import { DemoProvider } from "../server/ai/provider.js";
import { encryptJson } from "../server/security/crypto.js";
import { setSesClientFactory } from "../server/connectors/platforms/ses.js";
import { growthAllowance, runDueSchedules, waitForRunner } from "../server/sending/service.js";
import { invalidateAudience } from "../server/audience/service.js";
import { EXAMPLE } from "../shared/config.js";
import { ERR } from "../shared/messages.js";
import { makeWorld, type Client, type World } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";

// Access and send security: the scheduled send path. Each test asserts the safe behavior.

let world: World;
afterEach(async () => world?.close());

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function resendFetch(g: ReturnType<typeof gate>) {
  const sent: any[] = [];
  const fn = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    // Rereading the unsubscribes at the provider (just before the send): slow when the gate is armed.
    if (url.pathname === "/contacts") await g.wait();
    if (url.host !== "api.resend.com") return json({}, 404);
    if (url.pathname === "/domains") return json({ data: [{ name: EXAMPLE.domain, status: "verified" }] });
    if (url.pathname === "/contacts") return json({ data: [], has_more: false });
    if (url.pathname === "/emails" && init.method === "POST") {
      sent.push(JSON.parse(String(init.body)));
      return json({ id: `re_${sent.length}` });
    }
    return json({}, 404);
  }) as typeof fetch;
  return { fn, sent };
}

// Gate on a provider call (network checks before the send): simulates a slow check.
function gate() {
  let open!: () => void;
  let opened = new Promise<void>((r) => (open = r));
  let armed = false;
  return {
    async wait() {
      if (armed) await opened;
    },
    arm() {
      armed = true;
      opened = new Promise<void>((r) => (open = r));
    },
    // The calls already waiting keep waiting; the next ones go through.
    disarm() {
      armed = false;
    },
    release() {
      armed = false;
      open();
    },
  };
}

// Simulated SES: account in production, verified domain; reading the suppression list (done at the start of the
// launch, just before freezing the recipients) goes through the gate.
function sesFake(g: ReturnType<typeof gate>) {
  const sent: any[] = [];
  setSesClientFactory(() => ({
    async send(cmd: any) {
      const n = cmd.constructor.name;
      if (n === "GetAccountCommand")
        return { ProductionAccessEnabled: true, SendingEnabled: true, SendQuota: { Max24HourSend: 100000, SentLast24Hours: 0, MaxSendRate: 1000 } };
      if (n === "ListEmailIdentitiesCommand")
        return { EmailIdentities: [{ IdentityName: EXAMPLE.domain, IdentityType: "DOMAIN", VerificationStatus: "SUCCESS" }] };
      if (n === "ListSuppressedDestinationsCommand") {
        await g.wait();
        return { SuppressedDestinationSummaries: [] };
      }
      if (n === "SendEmailCommand") {
        sent.push(cmd.input);
        return { MessageId: `ses-${sent.length}` };
      }
      return {};
    },
  }));
  return sent;
}

async function setup(now: () => Date, g: ReturnType<typeof gate>, provider: "resend" | "ses" = "resend") {
  const { fn, sent } = resendFetch(g);
  world = await makeWorld({ ai: new DemoProvider(fixtures()), deps: { fetch: fn, now } });
  const c = world.client();
  await c.register("owner@example.com", { name: "Exemple SAS" });
  await c.ok("POST", "/api/onboarding/example");
  await c.ok("POST", "/api/brand/proposal/accept");
  const acc = await c.ok("GET", "/api/account");
  world.db.$client
    .prepare("UPDATE connections SET provider = ?, config_enc = ? WHERE workspace_id = ? AND kind = 'platform'")
    .run(
      provider,
      encryptJson(
        provider === "ses"
          ? { accessKeyId: "AK", secretAccessKey: "SK", region: "eu-west-3", maxPerSecond: "1000" }
          : { apiKey: "re_test", maxPerSecond: "1000" },
        world.services.masterKey,
      ),
      acc.workspace.id,
    );
  const source = (await c.ok("GET", "/api/connections?kind=source"))[0];
  await c.ok("PUT", "/api/subscribers/rule", { connectionId: source.id });
  return { c, sent };
}

async function newsletter(c: Client, name = "Décembre") {
  const nl = await c.ok("POST", "/api/newsletters", { name });
  await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "On annonce les modèles partagés et l'export." });
  await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Oui, inclus dans l'offre Équipe. 30 est juste." });
  await c.ok("POST", `/api/newsletters/${nl.id}/versions/actifs/figures`, { figures: ["30"] });
  return nl.id as string;
}

describe("scheduled send: races between the timer and the user", () => {
  const sendsOf = (id: string) => (world.db.$client.prepare("SELECT COUNT(*) AS n FROM sends WHERE newsletter_id = ?").get(id) as { n: number }).n;

  it("a scheduled send the server has taken over can no longer be cancelled (clear refusal), goes out only once and stays counted in the quota", async () => {
    let now = new Date("2026-12-21T10:00:00Z");
    const g = gate();
    const { c, sent } = await setup(() => now, g);
    const id = await newsletter(c);
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect(pf.problems).toEqual([]);
    await c.ok("POST", `/api/newsletters/${id}/schedule`, { confirm: true, expectedCount: pf.recipientCount, at: "2026-12-22T09:00" });
    now = new Date("2026-12-22T08:00:30Z");
    // The time comes: the timer takes over, then runs its checks (slow: DNS, links, provider account).
    g.arm();
    const tick = runDueSchedules(world.services);
    await new Promise((r) => setTimeout(r, 20));
    expect((await c.ok("GET", `/api/newsletters/${id}`)).status).toBe("launching");
    // Meanwhile, the user wants to cancel: clear refusal, nothing is returned, the interface does not say "brouillon" (draft).
    const cancel = await c.del(`/api/newsletters/${id}/schedule`);
    expect(cancel.status).toBe(409);
    expect(cancel.json.code).toBe("launchInProgress");
    expect(cancel.json.error).toBe(ERR.launchInProgress);
    expect((await c.ok("GET", `/api/newsletters/${id}`)).status).toBe("launching");
    g.release();
    await tick;
    await waitForRunner(id);
    // Result: a single send, to the confirmed list, and the quota counts it.
    expect(sent.length).toBe(pf.recipientCount);
    expect(new Set(sent.map((m) => String(m.to))).size).toBe(sent.length);
    expect((await c.ok("GET", `/api/newsletters/${id}`)).status).toBe("done");
    expect((await c.ok("GET", "/api/account")).quota.used).toBe(pf.quota.consume);
  });

  it("paused while the server prepares the scheduled send, nothing goes out; the reconfirmed resume goes out once", async () => {
    let now = new Date("2026-12-21T10:00:00Z");
    const g = gate();
    const { c, sent } = await setup(() => now, g);
    const id = await newsletter(c);
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    await c.ok("POST", `/api/newsletters/${id}/schedule`, { confirm: true, expectedCount: pf.recipientCount, at: "2026-12-22T09:00" });
    now = new Date("2026-12-22T08:00:30Z");
    g.arm();
    const tick = runDueSchedules(world.services);
    await new Promise((r) => setTimeout(r, 20));
    await c.ok("POST", `/api/newsletters/${id}/pause`);
    g.release();
    await tick;
    await waitForRunner(id);
    expect(sent.length).toBe(0);
    expect(sendsOf(id)).toBe(0);
    const paused = await c.ok("GET", `/api/newsletters/${id}`);
    expect(paused.status).toBe("paused");
    expect(paused.pauseReason).toBe("manual");
    expect((await c.ok("GET", "/api/account")).quota.used).toBe(pf.quota.consume);
    // Resuming a send that never went out: the number of recipients is required, then the send goes out only once.
    const blind = await c.post(`/api/newsletters/${id}/resume`, {});
    expect(blind.status).toBe(409);
    expect(blind.json.code).toBe("confirmCount");
    await c.ok("POST", `/api/newsletters/${id}/resume`, { expectedCount: pf.recipientCount });
    await waitForRunner(id);
    expect(sent.length).toBe(pf.recipientCount);
    expect((await c.ok("GET", `/api/newsletters/${id}`)).status).toBe("done");
    expect((await c.ok("GET", "/api/account")).quota.used).toBe(pf.quota.consume);
  });

  it("two timer passes on the same scheduled send: only one takes it, the send goes out once and keeps its tracking; it does not restart", async () => {
    let now = new Date("2026-12-21T10:00:00Z");
    const g = gate();
    const sent = sesFake(g);
    const { c } = await setup(() => now, g, "ses");
    const id = await newsletter(c);
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    await c.ok("POST", `/api/newsletters/${id}/schedule`, { confirm: true, expectedCount: pf.recipientCount, at: "2026-12-22T09:00" });
    now = new Date("2026-12-22T08:00:30Z");
    // One timer pass takes longer than SEND.schedulerPollMs (30 s): a second pass starts during the
    // first one (slow: rereading the suppression list at the provider).
    g.arm();
    const slow = runDueSchedules(world.services);
    await new Promise((r) => setTimeout(r, 20));
    g.disarm();
    await runDueSchedules(world.services);
    // The second pass took nothing: the newsletter is already in its first pass.
    expect(sent.length).toBe(0);
    expect((await c.ok("GET", `/api/newsletters/${id}`)).status).toBe("launching");
    g.release();
    await slow;
    await waitForRunner(id);
    expect((await c.ok("GET", `/api/newsletters/${id}`)).status).toBe("done");
    const firstWave = sent.length;
    expect(firstWave).toBe(pf.recipientCount);
    // The tracking stays, so does the quota; the newsletter never went back to being a draft.
    expect(sendsOf(id)).toBeGreaterThanOrEqual(firstWave);
    expect((await c.ok("GET", "/api/account")).quota.used).toBe(pf.quota.consume);
    // A rerun is refused: nobody receives the newsletter a second time.
    const again = await c.post(`/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    expect(again.status).toBe(409);
    await waitForRunner(id);
    expect(sent.length).toBe(firstWave);
    const dup = new Map<string, number>();
    for (const m of sent) dup.set(String(m.Destination.ToAddresses[0]), (dup.get(String(m.Destination.ToAddresses[0])) ?? 0) + 1);
    expect([...dup.values()].every((n) => n === 1)).toBe(true);
  });
});

describe("scheduled send: permissions checked again at the set time", () => {
  it("the send scheduled by a member removed from the organization does not go out (pause with the reason); an allowed member resumes it", async () => {
    let now = new Date("2026-12-21T10:00:00Z");
    const g = gate();
    const { c: owner, sent } = await setup(() => now, g);
    const inv = await owner.ok("POST", "/api/team/invitations", { email: "stagiaire@example.com", role: "member" });
    const m = world.client();
    await m.signUp("stagiaire@example.com");
    await m.ok("POST", `/api/invitations/${inv.id}/accept`);
    const id = await newsletter(m, "Programmée par le stagiaire");
    const pf = await m.ok("GET", `/api/newsletters/${id}/preflight`);
    await m.ok("POST", `/api/newsletters/${id}/schedule`, { confirm: true, expectedCount: pf.recipientCount, at: "2026-12-22T09:00" });
    // The intern leaves the company: they are removed from the organization.
    const team = await owner.ok("GET", "/api/team");
    await owner.ok("DELETE", `/api/team/members/${team.members.find((x: any) => x.email === "stagiaire@example.com").id}`);
    expect((await m.call("GET", `/api/newsletters/${id}`)).status).toBeGreaterThanOrEqual(400);
    now = new Date("2026-12-22T08:00:30Z");
    await runDueSchedules(world.services);
    await waitForRunner(id);
    expect(sent.length).toBe(0);
    const nl = await owner.ok("GET", `/api/newsletters/${id}`);
    expect(nl.status).toBe("paused");
    expect(nl.pauseReason).toBe("author");
    expect(nl.pauseMessage).toContain("n'a plus accès");
    // Point 6: the owner reviews, confirms the number of recipients and resumes: the send goes out, once.
    const pf2 = await owner.ok("GET", `/api/newsletters/${id}/preflight`);
    await owner.ok("POST", `/api/newsletters/${id}/resume`, { expectedCount: pf2.recipientCount });
    await waitForRunner(id);
    expect(sent.length).toBe(pf2.recipientCount);
    expect((await owner.ok("GET", `/api/newsletters/${id}`)).status).toBe("done");
  });
});

describe("scheduled send: confirmed number of recipients", () => {
  it("the list grew above the threshold since the confirmation: pause with the number, nothing goes out; resume with the new number", async () => {
    let now = new Date("2026-12-21T10:00:00Z");
    const g = gate();
    const { c, sent } = await setup(() => now, g);
    const id = await newsletter(c);
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    await c.ok("POST", `/api/newsletters/${id}/schedule`, { confirm: true, expectedCount: pf.recipientCount, at: "2026-12-22T09:00" });
    // Between scheduling and the set time, the source gets many more contacts (same profiles).
    const acc = await c.ok("GET", "/api/account");
    const source = (await c.ok("GET", "/api/connections?kind=source"))[0];
    const copy = world.db.$client.prepare(
      "INSERT INTO source_records (workspace_id, connection_id, email, attrs) SELECT workspace_id, connection_id, 'plus-' || ROWID || '@example.com', attrs FROM source_records WHERE connection_id = ?",
    );
    copy.run(source.id);
    invalidateAudience(acc.workspace.id);
    now = new Date("2026-12-22T08:00:30Z");
    await runDueSchedules(world.services);
    await waitForRunner(id);
    expect(sent.length).toBe(0);
    const nl = await c.ok("GET", `/api/newsletters/${id}`);
    expect(nl.status).toBe("paused");
    const grew = Number(String(nl.pauseReason).split("|")[1]);
    expect(String(nl.pauseReason).startsWith("listGrew|")).toBe(true);
    expect(grew).toBeGreaterThan(growthAllowance(pf.recipientCount));
    expect(nl.pauseMessage).toContain(`${grew} contacts`);
    // Resume: the old number is refused, the new one (reread) is accepted; the send goes out once, to the reread list.
    expect((await c.post(`/api/newsletters/${id}/resume`, { expectedCount: pf.recipientCount })).json.code).toBe("countChanged");
    expect((await c.ok("GET", `/api/newsletters/${id}`)).status).toBe("paused");
    const pf2 = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    expect(pf2.recipientCount).toBe(pf.recipientCount + grew);
    await c.ok("POST", `/api/newsletters/${id}/resume`, { expectedCount: pf2.recipientCount });
    await waitForRunner(id);
    expect(sent.length).toBe(pf2.recipientCount);
    expect((await c.ok("GET", `/api/newsletters/${id}`)).status).toBe("done");
  });

  it("a list that shrank, or grew below the threshold, does not block the scheduled send", async () => {
    let now = new Date("2026-12-21T10:00:00Z");
    const g = gate();
    const { c, sent } = await setup(() => now, g);
    const id = await newsletter(c);
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    await c.ok("POST", `/api/newsletters/${id}/schedule`, { confirm: true, expectedCount: pf.recipientCount, at: "2026-12-22T09:00" });
    // A few people leave the source in the meantime: fewer recipients.
    const acc = await c.ok("GET", "/api/account");
    const source = (await c.ok("GET", "/api/connections?kind=source"))[0];
    world.db.$client
      .prepare("DELETE FROM source_records WHERE connection_id = ? AND ROWID IN (SELECT ROWID FROM source_records WHERE connection_id = ? LIMIT 20)")
      .run(source.id, source.id);
    invalidateAudience(acc.workspace.id);
    now = new Date("2026-12-22T08:00:30Z");
    await runDueSchedules(world.services);
    await waitForRunner(id);
    const nl = await c.ok("GET", `/api/newsletters/${id}`);
    expect(nl.status, nl.pauseReason).toBe("done");
    expect(sent.length).toBeLessThan(pf.recipientCount);
    expect(sent.length).toBeGreaterThan(0);
  });
});

describe("direct send: provider outage during the send", () => {
  it('a 500 error from Amazon SES (without an idempotency key) after the send is never resent: the row is "uncertain"', async () => {
    const g = gate();
    const sent: any[] = [];
    let failed = false;
    setSesClientFactory(() => ({
      async send(cmd: any) {
        const n = cmd.constructor.name;
        if (n === "GetAccountCommand")
          return { ProductionAccessEnabled: true, SendingEnabled: true, SendQuota: { Max24HourSend: 100000, SentLast24Hours: 0, MaxSendRate: 1000 } };
        if (n === "ListEmailIdentitiesCommand")
          return { EmailIdentities: [{ IdentityName: EXAMPLE.domain, IdentityType: "DOMAIN", VerificationStatus: "SUCCESS" }] };
        if (n === "ListSuppressedDestinationsCommand") return { SuppressedDestinationSummaries: [] };
        if (n === "SendEmailCommand") {
          sent.push(cmd.input);
          // The first email goes out at SES, then SES answers 500 (InternalFailure): unknown outcome.
          if (!failed) {
            failed = true;
            throw Object.assign(new Error("internal"), { name: "InternalFailure", $metadata: { httpStatusCode: 500 } });
          }
          return { MessageId: `ses-${sent.length}` };
        }
        return {};
      },
    }));
    const { c } = await setup(() => new Date("2026-12-21T10:00:00Z"), g, "ses");
    const id = await newsletter(c);
    const pf = await c.ok("GET", `/api/newsletters/${id}/preflight`);
    await c.ok("POST", `/api/newsletters/${id}/send`, { confirm: true, expectedCount: pf.recipientCount });
    await waitForRunner(id);
    const per = new Map<string, number>();
    for (const m of sent) per.set(String(m.Destination.ToAddresses[0]), (per.get(String(m.Destination.ToAddresses[0])) ?? 0) + 1);
    expect([...per.values()].every((n) => n === 1)).toBe(true);
    expect(sent.length).toBe(pf.recipientCount);
    const nl = await c.ok("GET", `/api/newsletters/${id}`);
    expect(nl.status).toBe("attention");
    expect(nl.progress.uncertain).toBe(1);
  });
});
