import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { MIGRATIONS, openDb } from "../server/db/index.js";
import { Scope } from "../server/db/scope.js";
import { freezeRecipients, runSend } from "../server/sending/engine.js";
import { ExclusionSet } from "../server/exclusions/filter.js";
import { finalizeVersion, type SendSetup } from "../server/sending/prepare.js";
import { badgeLabel, badgeMarkers } from "../server/render/badge.js";
import { EMPTY_BRAND } from "../server/brand/defaults.js";
import { OUR_UNSUBSCRIBE_TAG, UNSUBSCRIBE_LABELS } from "../shared/config.js";

// Merge of the Send, Account memory and Visual identity work streams: what depends on both sides at once.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmpDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nl-merge-"));
  dirs.push(dir);
  return path.join(dir, "app.db");
}
const tables = (db: ReturnType<typeof openDb>) =>
  new Set((db.$client.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name));
const applied = (db: ReturnType<typeof openDb>) => (db.$client.prepare("SELECT n FROM _app_migrations ORDER BY n").all() as { n: number }[]).map((r) => r.n);
// Batch migrations written at their number (5 = A, 6 = B, 7 = C, 8 = D, 9 = E): all applied, in addition to 0 to 4.
const later = () => MIGRATIONS.map((m, i) => (m && i > 4 ? i : -1)).filter((i) => i >= 0);

describe("migrations after the merge", () => {
  it("new database: send (2), free plan (3) then memory (4)", () => {
    const db = openDb(":memory:");
    expect(applied(db)).toEqual([0, 1, 2, 3, 4, ...later()]);
    const t = tables(db);
    for (const name of ["contacts", "send_events", "webhook_endpoints", "data_maps", "levers", "memory_items"]) expect(t.has(name), name).toBe(true);
  });

  it("database already at migration 3 (Send batch): the memory is added without losing anything", () => {
    const file = tmpDb();
    let db = openDb(file);
    db.$client.exec("DELETE FROM _app_migrations WHERE n = 4; DROP TABLE memory_items; DROP TABLE levers; DROP TABLE data_maps;");
    db.$client
      .prepare("INSERT INTO contacts (workspace_id, email, status, first_seen_at, status_changed_at) VALUES ('ws', 'a@example.com', 'subscribed', 'x', 'x')")
      .run();
    db.$client.close();
    db = openDb(file);
    expect(applied(db)).toEqual([0, 1, 2, 3, 4, ...later()]);
    expect(tables(db).has("memory_items")).toBe(true);
    expect(db.$client.prepare("SELECT COUNT(*) AS n FROM contacts").get()).toEqual({ n: 1 });
    db.$client.close();
  });

  it("memory tables already present (working database of its branch): migration 4 passes", () => {
    const file = tmpDb();
    let db = openDb(file);
    db.$client.exec("DELETE FROM _app_migrations WHERE n = 4");
    db.$client.close();
    db = openDb(file);
    expect(applied(db)).toEqual([0, 1, 2, 3, 4, ...later()]);
    db.$client.close();
  });
});

// A database that really stayed at level 4 goes up to 5, 6, 7, 8, 9 without losing
// anything; each migration not applied is applied by its number, even when written after larger ones.
describe("migrations 5 to 9 on an old database", () => {
  function levelFour(file: string) {
    const raw = new Database(file);
    raw.exec("CREATE TABLE _app_migrations (n INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
    for (let i = 0; i <= 4; i++) {
      raw.exec(MIGRATIONS[i]);
      raw.prepare("INSERT INTO _app_migrations (n, applied_at) VALUES (?, ?)").run(i, "2026-12-01T00:00:00.000Z");
    }
    raw
      .prepare("INSERT INTO contacts (workspace_id, email, status, first_seen_at, status_changed_at) VALUES ('ws', 'a@example.com', 'subscribed', 'x', 'x')")
      .run();
    raw.close();
  }

  it("database at level 4: 5 (A), 6 (B), 7 (C), 8 (D), 9 (E) apply in order, the data stays", () => {
    const file = tmpDb();
    levelFour(file);
    const db = openDb(file);
    expect(applied(db)).toEqual([0, 1, 2, 3, 4, ...later()]);
    // Versions (5), integrations (6), accounts (7), graph (8), subscriptions (9), API and MCP (10), demo (11),
    // workspace language (12), landing screen (13), unsubscribe categories (14), terms (15), product mention (16), send safety (17),
    // demo clients (18), enrichment (19), personalization (25), workflow incoming addresses (26), shared showcase (27),
    // feedback indexes and showcase build lock (28), event display names (29), field display names (30).
    expect(later()).toEqual([5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30]);
    const t = tables(db);
    for (const name of [
      "newsletter_options",
      "media",
      "newsletter_images",
      "user_prefs",
      "product_mail_log",
      "plan_requests",
      "graph_traits",
      "graph_runs",
      "billing_accounts",
      "billing_invoices",
    ])
      expect(t.has(name), name).toBe(true);
    expect(db.$client.prepare("SELECT COUNT(*) AS n FROM contacts").get()).toEqual({ n: 1 });
    db.$client.close();
    // Replayed: nothing is applied again.
    const again = openDb(file);
    expect(applied(again)).toEqual([0, 1, 2, 3, 4, ...later()]);
    again.$client.close();
  });

  it("a number left empty then written later applies on a database already past it (like 8 after 9)", () => {
    const file = tmpDb();
    const raw = new Database(file);
    raw.exec("CREATE TABLE _app_migrations (n INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
    MIGRATIONS.forEach((sql, i) => {
      if (i === 8) return;
      raw.exec(sql);
      raw.prepare("INSERT INTO _app_migrations (n, applied_at) VALUES (?, ?)").run(i, "2026-12-01T00:00:00.000Z");
    });
    raw.close();
    const db = openDb(file);
    expect(applied(db)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30]);
    expect(tables(db).has("graph_traits")).toBe(true);
    db.$client.close();
  });
});

describe("language of each version in what goes out", () => {
  const setup = (free: boolean): SendSetup =>
    ({
      direct: true,
      delivery: null,
      free,
      badge: free,
      landingUrl: "https://landing.example",
      fields: new Map(),
      brand: { ...EMPTY_BRAND, brandName: "Exemple", unsubscribeUrl: OUR_UNSUBSCRIBE_TAG, greeting: "Bonjour,", signOff: "L'équipe" },
    }) as unknown as SendSetup;
  const content = { subject: "S", preheader: "P", blocks: [{ type: "paragraph" as const, text: "Hello", title: "", url: "", items: [] }] };

  it("an English version: unsubscribe label and free mention in English, no French wording", () => {
    const fin = finalizeVersion(setup(true), content, "en");
    expect(fin.html).toContain(UNSUBSCRIBE_LABELS.en);
    expect(fin.html).not.toContain(UNSUBSCRIBE_LABELS.fr);
    expect(fin.html).toContain(badgeLabel("en"));
    expect(fin.html).not.toContain("Bonjour,");
    for (const m of badgeMarkers("en", "https://landing.example")) expect(fin.html).toContain(m);
    const fr = finalizeVersion(setup(true), content, "fr");
    expect(fr.html).toContain(UNSUBSCRIBE_LABELS.fr);
    expect(fr.html).toContain(badgeLabel("fr"));
  });

  it("engine: unsubscribe page and mention check in the language of each version", async () => {
    const db = openDb(":memory:");
    const scope = new Scope(db, "ws");
    const now = new Date().toISOString();
    db.$client
      .prepare(
        "INSERT INTO newsletters (id, workspace_id, name, brief, cohorts, questions, status, created_at, updated_at) VALUES ('nl', 'ws', 'n', '{}', '[]', '[]', 'sending', ?, ?)",
      )
      .run(now, now);
    freezeRecipients(
      scope,
      "nl",
      [
        { email: "fr@example.com", cohortId: "c1", versionId: "vfr" },
        { email: "en@example.com", cohortId: "c2", versionId: "ven" },
      ],
      new ExclusionSet([]),
      new Set(),
    );
    const html = (label: string) => `<p>x <a href="${OUR_UNSUBSCRIBE_TAG}">d</a> ${label}</p>`;
    const versionsById = new Map([
      ["vfr", { subject: "S", html: html("FR"), text: "x", lang: "fr", mustContain: ["FR"] }],
      ["ven", { subject: "S", html: html("EN"), text: "x", lang: "en", mustContain: ["EN"] }],
    ]);
    const sent: { to: string; html: string }[] = [];
    await runSend({
      scope,
      newsletterId: "nl",
      direct: {
        idempotent: true,
        ratePerSecond: async () => 1000,
        send: async (_c: unknown, m: { to: string; html: string }) => (sent.push({ to: m.to, html: m.html }), { messageId: m.to }),
      },
      config: {},
      deps: { fetch, now: () => new Date() },
      from: "a@b.co",
      versionsById,
      sleep: async () => {},
      unsubscribeUrl: (email: string, lang?: string) => `https://app.example/api/u/${email.length}?l=${lang}`,
    } as any);
    expect(sent.map((s) => s.to).sort()).toEqual(["en@example.com", "fr@example.com"]);
    expect(sent.find((s) => s.to === "en@example.com")!.html).toContain("?l=en");
    expect(sent.find((s) => s.to === "fr@example.com")!.html).toContain("?l=fr");
  });
});
