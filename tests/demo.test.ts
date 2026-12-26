import fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DEMO, HOLDOUT } from "../shared/config.js";
import { makeWorld, type World } from "./helpers/world.js";
import { DemoBuildProvider } from "../server/demo/ai.js";
import { findDemoOrg, seedDemo, type SeedResult } from "../server/demo/seed.js";
import { DEMO_NETWORK_REFUSED, isDemoOrg } from "../server/demo/guard.js";
import { resendSimulator, stripeSimulator, SIMULATOR_REFUSED } from "../server/demo/simulators.js";
import { DEMO_ONLY_SIMULATED, getPlatform, getSource } from "../server/connectors/registry.js";
import { systemContext } from "../server/accounts/service.js";
import { sendTest } from "../server/sending/service.js";
import { holdoutReport } from "../server/holdout/results.js";
import { createConnection } from "../server/connections/service.js";
import { ensureGraph } from "../server/graph/service.js";
import { DEMO_NEWSLETTERS } from "../server/demo/content.js";
import { keyContext } from "../server/api/keys.js";
import { insightsState } from "../server/graph/ai.js";
import { axesView } from "../server/versions/choice.js";
import { axisSummaryOf } from "../server/graph/branches.js";
import { statsOverview } from "../server/stats/service.js";

// The demo account is built through the services, only once (idempotent),
// and can never send a real email or call an outside service.

const CONTACTS = 600;
let w: World;
let first: SeedResult;
const fetchCalls: string[] = [];

beforeAll(async () => {
  // Every network call during the build and the tests is recorded (and refused).
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    fetchCalls.push(String(url));
    throw new Error("réseau interdit dans ce test");
  });
  w = await makeWorld({ ai: new DemoBuildProvider() });
  first = await seedDemo(w.services, { contacts: CONTACTS });
}, 180_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await w?.close();
});

const ctxOf = () => systemContext(w.services, first.workspaceId, "system")!;

describe("building the demo", () => {
  it("creates the demo organization, its contacts, its history and its team", () => {
    expect(first.created).toBe(true);
    expect(first.credentials?.email).toBe(`${DEMO.team.owner.local}@${DEMO.domain}`);
    expect(first.credentials?.password.length).toBe(DEMO.passwordChars);
    expect(isDemoOrg(w.db, first.orgId)).toBe(true);
    expect(first.stats.contacts).toBeGreaterThan(CONTACTS * 0.8);
    const q = (sql: string, ...args: unknown[]) => w.db.$client.prepare(sql).all(...args) as Record<string, unknown>[];
    const statuses = q("SELECT status, COUNT(*) AS n FROM newsletters WHERE workspace_id = ? GROUP BY status", first.workspaceId);
    expect(Object.fromEntries(statuses.map((r) => [r.status, r.n]))).toEqual({ done: 9, scheduled: 1, draft: 1 });
    // Three months of history, dates relative to today.
    const sent = q("SELECT MIN(sent_at) AS a, MAX(sent_at) AS b FROM newsletters WHERE workspace_id = ? AND status = 'done'", first.workspaceId)[0];
    expect(Date.now() - Date.parse(String(sent.a))).toBeGreaterThan(80 * 86_400_000);
    expect(Date.now() - Date.parse(String(sent.b))).toBeLessThan(15 * 86_400_000);
    // Weekly graph snapshots, findings, unsubscribes and bounces, an invoice refused then paid.
    expect((q("SELECT COUNT(*) AS n FROM graph_runs WHERE workspace_id = ?", first.workspaceId)[0].n as number) >= 2).toBe(true);
    expect(q("SELECT status FROM graph_insights WHERE workspace_id = ?", first.workspaceId)[0].status).toBe("ok");
    // The findings match the graph the person will see when opening Contacts (not "le graphe a changé", the graph changed).
    const { g } = ensureGraph(ctxOf());
    expect(insightsState(ctxOf(), g?.signature ?? null).status).toBe("ok");
    // Moves of the week between the last two snapshots: the graph scene draws them.
    const runs = q("SELECT movements FROM graph_runs WHERE workspace_id = ? ORDER BY at DESC LIMIT 2", first.workspaceId);
    const moves = JSON.parse(String(runs[0].movements)) as { axis: string; from: string; to: string; count: number; text: string }[];
    expect(moves.length).toBeGreaterThan(3);
    expect(moves.some((m) => m.from === "En essai" && /Actif|Client actif/.test(m.to))).toBe(true);
    expect(moves.every((m) => m.count > 0 && m.count < CONTACTS)).toBe(true);
    // Every written group of a sent newsletter received emails (a rule that no longer finds its field
    // would empty the group silently).
    const byCohort = new Set(
      q(
        "SELECT DISTINCT n.name || '/' || s.cohort_id AS k FROM sends s JOIN newsletters n ON n.id = s.newsletter_id WHERE s.workspace_id = ?",
        first.workspaceId,
      ).map((r) => String(r.k)),
    );
    for (const nl of DEMO_NEWSLETTERS.filter((n) => n.status === "sent"))
      for (const c of nl.cohorts) if (nl.versions[c.id]) expect(byCohort.has(`${nl.name}/${c.id}`), `${nl.name}/${c.id}`).toBe(true);
    // Demo language: the workspace and the owner's interface in French.
    expect(q("SELECT language FROM workspaces WHERE id = ?", first.workspaceId)[0].language).toBe("fr-FR");
    expect(q('SELECT p.locale FROM user_prefs p JOIN "user" u ON u.id = p.user_id WHERE u.email = ?', first.credentials!.email)[0].locale).toBe("fr-FR");
    expect(q("SELECT COUNT(*) AS n FROM contacts WHERE workspace_id = ? AND status = 'unsubscribed'", first.workspaceId)[0].n).toBeGreaterThan(0);
    const invoices = q("SELECT status FROM billing_invoices WHERE org_id = ?", first.orgId).map((r) => r.status);
    expect(invoices).toContain("open");
    expect(q("SELECT status, plan_id AS plan, past_due_since AS pd FROM billing_accounts WHERE org_id = ?", first.orgId)[0]).toEqual({
      status: "active",
      plan: "v100",
      pd: null,
    });
    // Team: owner, admin, member, one pending invitation; two workspaces (agency).
    expect(q('SELECT COUNT(*) AS n FROM "member" WHERE organizationId = ?', first.orgId)[0].n).toBe(3);
    expect(q("SELECT COUNT(*) AS n FROM \"invitation\" WHERE organizationId = ? AND status = 'pending'", first.orgId)[0].n).toBe(1);
    expect(q("SELECT COUNT(*) AS n FROM workspaces WHERE org_id = ?", first.orgId)[0].n).toBe(2);
    // Contacts on reserved domains only.
    const domains = q("SELECT DISTINCT substr(email, instr(email, '@') + 1) AS d FROM contacts WHERE workspace_id = ?", first.workspaceId).map((r) =>
      String(r.d),
    );
    expect(domains.every((d) => d === "example.com" || d.endsWith(".example.org"))).toBe(true);
  });

  it("the versions do better than the single version", () => {
    const ctx = ctxOf();
    const ids = w.db.$client.prepare("SELECT id FROM newsletters WHERE workspace_id = ? AND status = 'done'").all(first.workspaceId) as { id: string }[];
    let p = { n: 0, c: 0 };
    let h = { n: 0, c: 0 };
    for (const { id } of ids) {
      for (const v of holdoutReport(ctx, id)?.perVersion ?? []) {
        if (v.cohortId === HOLDOUT.cohortId) h = { n: h.n + v.n, c: h.c + v.conversions };
        else p = { n: p.n + v.n, c: p.c + v.conversions };
      }
    }
    expect(h.n).toBeGreaterThan(0);
    expect(p.c / p.n).toBeGreaterThan(h.c / h.n);
  });

  it("each newsletter keeps its axis: the banner, the statistics and the graph show the same branch", () => {
    const ctx = ctxOf();
    const { g } = ensureGraph(ctx);
    const rows = w.db.$client.prepare("SELECT id, name, status FROM newsletters WHERE workspace_id = ?").all(first.workspaceId) as {
      id: string;
      name: string;
      status: string;
    }[];
    expect(rows).toHaveLength(DEMO_NEWSLETTERS.length);
    const overview = statsOverview(ctx);
    for (const nl of DEMO_NEWSLETTERS) {
      const row = rows.find((r) => r.name === nl.name)!;
      const view = axesView(ctx, row.id);
      const written = nl.cohorts.filter((c) => !c.isFallback);
      // A single version: no axis. Otherwise the saved axis, chosen "by the AI", known to the graph.
      if (!written.length) {
        expect(nl.axis, nl.name).toBeNull();
        expect(view.chosen, nl.name).toBeNull();
        continue;
      }
      expect(view.chosen?.ids, nl.name).toEqual(nl.axis!.ids);
      expect(view.chosen?.by).toBe("ai");
      for (const id of nl.axis!.ids)
        expect(
          view.candidates.some((c) => c.id === id),
          `${nl.name} : ${id}`,
        ).toBe(true);
      // The written groups read the fields of this axis, and of it alone.
      const fields = new Set(nl.axis!.ids.flatMap((id) => axisSummaryOf(g!, id)!.fields));
      for (const c of written) for (const p of c.rule.groups.flat()) expect(fields.has(p.attr), `${nl.name} / ${c.id} : ${p.attr}`).toBe(true);
      // Statistics: the branch carries the axis name, like the banner.
      const item = overview.items.find((i) => i.id === row.id);
      if (nl.status === "sent") expect(item?.names, nl.name).toEqual(nl.axis!.ids.map((id) => axisSummaryOf(g!, id)!.name));
    }
  });

  it("shows the API without sending anything: read key, template and its simulated sends, webhook and its simulated deliveries", () => {
    const q = (sql: string, ...args: unknown[]) => w.db.$client.prepare(sql).all(...args) as Record<string, unknown>[];
    const keys = q("SELECT * FROM api_keys WHERE workspace_id = ?", first.workspaceId);
    expect(keys.length).toBe(1);
    expect(JSON.parse(String(keys[0].scopes))).toEqual(["lecture"]);
    // A demo key gets the safeguard (simulators, network cut off).
    const kctx = keyContext(w.services, { ...(keys[0] as any), orgId: keys[0].org_id, createdBy: keys[0].created_by, workspaceId: keys[0].workspace_id });
    expect(kctx?.demo).toBe(true);
    const sends = q(
      "SELECT status, provider_message_id AS m FROM api_model_sends s JOIN api_models m ON m.id = s.model_id WHERE m.workspace_id = ?",
      first.workspaceId,
    );
    expect(sends.length).toBeGreaterThan(10);
    expect(sends.every((r) => r.status === "sent" && String(r.m).startsWith("demo-"))).toBe(true);
    const dl = q("SELECT status, attempts FROM api_deliveries WHERE workspace_id = ?", first.workspaceId);
    expect(dl.length).toBeGreaterThan(0);
    expect(dl.every((r) => r.status === "delivered")).toBe(true);
    // Example workflow: draft around the template, simulated once, never turned on, no journey.
    const wfs = q("SELECT status, revision, tested_revision AS tested FROM workflows WHERE workspace_id = ?", first.workspaceId);
    expect(wfs).toEqual([{ status: "draft", revision: 1, tested: 1 }]);
    expect(q("SELECT id FROM workflow_runs WHERE workspace_id = ?", first.workspaceId)).toEqual([]);
  });

  it("refuses a language whose texts are not written", async () => {
    await expect(seedDemo(w.services, { contacts: CONTACTS, reset: true, lang: "en-US" })).rejects.toThrow(/en-US/);
    expect(findDemoOrg(w.services)?.orgId).toBe(first.orgId);
  });

  it("is idempotent: a second command changes nothing, --reset recreates", async () => {
    const count = () =>
      w.db.$client.prepare('SELECT (SELECT COUNT(*) FROM newsletters) AS n, (SELECT COUNT(*) FROM sends) AS s, (SELECT COUNT(*) FROM "user") AS u').get();
    const before = count();
    const again = await seedDemo(w.services, { contacts: CONTACTS });
    expect(again.created).toBe(false);
    expect(again.orgId).toBe(first.orgId);
    expect(again.credentials).toBeNull();
    expect(count()).toEqual(before);
    const reset = await seedDemo(w.services, { contacts: CONTACTS, reset: true });
    expect(reset.created).toBe(true);
    expect(reset.orgId).not.toBe(first.orgId);
    expect(findDemoOrg(w.services)?.orgId).toBe(reset.orgId);
    expect(w.db.$client.prepare('SELECT COUNT(*) AS n FROM "organization" WHERE id = ?').get(first.orgId)).toEqual({ n: 0 });
    // Same demo (the random draws of the sends can vary by a few people).
    const after = count() as { n: number; s: number; u: number };
    const b = before as { n: number; s: number; u: number };
    expect({ n: after.n, u: after.u }).toEqual({ n: b.n, u: b.u });
    expect(Math.abs(after.s - b.s) / b.s).toBeLessThan(0.05);
    first = reset;
  }, 180_000);
});

describe("no real send possible", () => {
  it("no network call during the build or during the sends", () => {
    expect(fetchCalls).toEqual([]);
  });

  it("the context of a demo organization cuts the network and forces the simulators", async () => {
    const ctx = ctxOf();
    expect(ctx.demo).toBe(true);
    await expect(ctx.deps.fetch("https://api.resend.com/emails")).rejects.toThrow(DEMO_NETWORK_REFUSED);
    expect(getPlatform("resend", ctx)).toBe(resendSimulator);
    expect(getSource("stripe", ctx)).toBe(stripeSimulator);
    // A tool without a simulator does not connect, even with a real key.
    expect(() => getPlatform("brevo", ctx)).toThrow(DEMO_ONLY_SIMULATED);
    expect(() => getPlatform("ses", ctx)).toThrow(DEMO_ONLY_SIMULATED);
    await expect(createConnection(ctx, { provider: "hubspot_crm", config: { token: "pat-na1-0000" } })).rejects.toThrow();
    // Outside the demo: the real connectors, never the simulators.
    expect(getPlatform("resend")).not.toBe(resendSimulator);
  });

  it("the demo account AI replays the recorded answers, never the configured AI (point 10 b)", async () => {
    // Same rule whatever real provider is configured (Anthropic API or OpenRouter).
    for (const mode of ["anthropic", "openrouter"] as const) {
      const real: string[] = [];
      const spy = { mode, generate: async () => (real.push("generate"), {}) as never, chat: async () => (real.push("chat"), { reply: "", actions: [] }) };
      const saved = w.services.ai;
      (w.services as any).ai = spy;
      try {
        const ctx = ctxOf();
        expect(ctx.ai.mode).toBe("demo");
        // A recorded answer is used; a request without an answer fails with a clear message, without a real call.
        await expect(ctx.ai.generate({ task: "graph-traits", system: "", user: "", schema: undefined as never })).resolves.toBeTruthy();
        const err: any = await ctx.ai
          .generate({ task: "retouch", system: "", user: "", schema: undefined as never, demoKey: "aucune-reponse" })
          .catch((e: any) => e);
        expect(err.code).toBe("demoNoAnswer");
        expect(err.message).toMatch(/démonstration/);
        expect(real).toEqual([]);
      } finally {
        (w.services as any).ai = saved;
      }
    }
  });

  it("a test email goes to the simulator, not to the provider", async () => {
    const ctx = ctxOf();
    const nl = w.db.$client.prepare("SELECT id FROM newsletters WHERE workspace_id = ? AND status = 'draft'").get(first.workspaceId) as { id: string };
    const res = await sendTest(ctx, nl.id, "avec-planning", "quelqu-un@gmail.com");
    expect(res.messageId).toMatch(/^demo-/);
    expect(fetchCalls).toEqual([]);
    expect(fs.readdirSync(w.services.deps.outboxDir!)).toEqual([]);
  });

  it("the simulators refuse to serve outside a demo organization", async () => {
    const deps = { fetch: globalThis.fetch, now: () => new Date() };
    await expect(
      resendSimulator.direct!.send({}, { to: "a@example.com", from: "b@example.com", subject: "s", html: "h", text: "t", idempotencyKey: "k" }, deps),
    ).rejects.toThrow(SIMULATOR_REFUSED);
    await expect(stripeSimulator.pull({}, deps)).rejects.toThrow(SIMULATOR_REFUSED);
  });

  it("no invitation or alert goes out from the demo", async () => {
    const emails = w.emails().filter((m) => m.kind !== "verifyEmail");
    expect(emails.filter((m) => m.kind === "invitation")).toEqual([]);
    expect(emails.filter((m) => m.kind.startsWith("send"))).toEqual([]);
    expect(emails.filter((m) => m.kind === "paymentFailed")).toEqual([]);
  });
});
