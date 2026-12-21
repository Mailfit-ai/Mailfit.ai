import { describe, expect, it } from "vitest";
import { openDb } from "../server/db/index.js";
import { Scope } from "../server/db/scope.js";
import { freezeRecipients, loadExclusions, progressOf, runSend } from "../server/sending/engine.js";
import { ExclusionSet } from "../server/exclusions/filter.js";
import { ConnectorError, type DirectOps, type OutgoingEmail } from "../server/connectors/types.js";

function setup(n = 10) {
  const db = openDb(":memory:");
  const ws = "ws_test";
  const scope = new Scope(db, ws);
  const now = new Date().toISOString();
  db.$client
    .prepare(
      "INSERT INTO newsletters (id, workspace_id, name, brief, cohorts, questions, status, created_at, updated_at) VALUES ('nl1', ?, 'n', '{}', '[]', '[]', 'sending', ?, ?)",
    )
    .run(ws, now, now);
  const recipients = Array.from({ length: n }, (_, i) => ({ email: `p${i}@example.com`, cohortId: "c", versionId: "v1" }));
  return { db, ws, scope, recipients };
}

function fakeSender(opts: { failFor?: Set<string>; transientOnce?: Set<string> } = {}) {
  const calls: OutgoingEmail[] = [];
  const seenTransient = new Set<string>();
  const sender: DirectOps = {
    idempotent: true,
    ratePerSecond: async () => 1000,
    async send(_c: unknown, msg: OutgoingEmail) {
      if (opts.transientOnce?.has(msg.to) && !seenTransient.has(msg.to)) {
        seenTransient.add(msg.to);
        throw new ConnectorError("429", true);
      }
      if (opts.failFor?.has(msg.to)) throw new ConnectorError("refusé", false);
      calls.push(msg);
      return { messageId: `m-${calls.length}` };
    },
  };
  return { sender, calls };
}

const versions = new Map([["v1", { subject: "Objet", html: "<p>x</p>", text: "x" }]]);
const noSleep = async () => {};

function base(scope: Scope, sender: DirectOps) {
  return {
    scope,
    direct: sender,
    newsletterId: "nl1",
    sender,
    config: {},
    deps: { fetch, now: () => new Date() },
    from: "a@b.co",
    versionsById: versions,
    sleep: noSleep,
  };
}

describe("send", () => {
  it("freezes the recipients only once, without duplicates", () => {
    const { db, ws, scope, recipients } = setup(5);
    const dup = [...recipients, { ...recipients[0], email: "P0@EXAMPLE.COM" }];
    const res = freezeRecipients(scope, "nl1", dup, new ExclusionSet([]), new Set());
    expect(res.pending).toBe(5);
    expect(() => freezeRecipients(scope, "nl1", recipients, new ExclusionSet([]), new Set())).toThrow(/déjà été lancée/);
    expect(() =>
      db.$client
        .prepare(
          "INSERT INTO sends (workspace_id, newsletter_id, email, cohort_id, version_id, status, updated_at) VALUES (?, 'nl1', 'p1@example.com', 'c', 'v1', 'pending', 'x')",
        )
        .run(ws),
    ).toThrow(/UNIQUE/);
  });

  it("one recipient per email, once each", async () => {
    const { db, scope, recipients } = setup(10);
    freezeRecipients(scope, "nl1", recipients, new ExclusionSet([]), new Set());
    const { sender, calls } = fakeSender();
    const p = await runSend(base(scope, sender));
    expect(p.sent).toBe(10);
    expect(calls).toHaveLength(10);
    expect(new Set(calls.map((c) => c.to)).size).toBe(10);
    expect(calls.every((c) => typeof c.to === "string" && !c.to.includes(","))).toBe(true);
    const status = db.$client.prepare("SELECT status FROM newsletters WHERE id = 'nl1'").get() as { status: string };
    expect(status.status).toBe("done");
    // Rerunning sends nothing.
    db.$client.prepare("UPDATE newsletters SET status = 'sending'").run();
    await runSend(base(scope, sender));
    expect(calls).toHaveLength(10);
  });

  it('resume after a hard stop: only the "pending" ones, never the row in progress', async () => {
    const { scope, recipients } = setup(10);
    freezeRecipients(scope, "nl1", recipients, new ExclusionSet([]), new Set());
    const { sender, calls } = fakeSender();
    await expect(runSend({ ...base(scope, sender), crashAfter: 4 })).rejects.toThrow(/arrêt simulé/);
    expect(calls).toHaveLength(4);
    expect(progressOf(scope, "nl1")).toMatchObject({ sent: 4, sending: 1, pending: 5 });
    const p = await runSend(base(scope, sender));
    expect(p).toMatchObject({ sent: 9, uncertain: 1, pending: 0 });
    expect(calls).toHaveLength(9);
    expect(new Set(calls.map((c) => c.to)).size).toBe(9);
  });

  it("exclusions and suppression list applied at launch and during the send", async () => {
    const { db, ws, scope, recipients } = setup(6);
    db.$client.prepare("INSERT INTO exclusions (id, workspace_id, kind, value, created_at) VALUES ('e1', ?, 'email', 'p0@example.com', 'x')").run(ws);
    const res = freezeRecipients(scope, "nl1", recipients, loadExclusions(scope), new Set(["p1@example.com"]));
    expect(res).toEqual({ pending: 4, skipped: 2 });
    // Unsubscribe that arrived after the launch.
    db.$client.prepare("INSERT INTO exclusions (id, workspace_id, kind, value, created_at) VALUES ('e2', ?, 'unsubscribed', 'p2@example.com', 'x')").run(ws);
    const { sender, calls } = fakeSender();
    const p = await runSend(base(scope, sender));
    expect(calls.map((c) => c.to).sort()).toEqual(["p3@example.com", "p4@example.com", "p5@example.com"]);
    expect(p).toMatchObject({ sent: 3, skipped: 3 });
  });

  it("transient error: retry; permanent error: failure without a loop", async () => {
    const { scope, recipients } = setup(3);
    freezeRecipients(scope, "nl1", recipients, new ExclusionSet([]), new Set());
    const { sender, calls } = fakeSender({ transientOnce: new Set(["p0@example.com"]), failFor: new Set(["p1@example.com"]) });
    const p = await runSend(base(scope, sender));
    expect(p).toMatchObject({ sent: 2, failed: 1 });
    expect(calls.filter((c) => c.to === "p0@example.com")).toHaveLength(1);
  });

  it("a pause stops the send between two batches", async () => {
    const { db, scope, recipients } = setup(3);
    freezeRecipients(scope, "nl1", recipients, new ExclusionSet([]), new Set());
    db.$client.prepare("UPDATE newsletters SET status = 'paused'").run();
    const { sender, calls } = fakeSender();
    await runSend(base(scope, sender));
    expect(calls).toHaveLength(0);
  });
});
