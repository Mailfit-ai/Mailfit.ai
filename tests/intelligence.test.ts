import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { makeWorld, type Client, type World } from "./helpers/world.js";
import { DemoProvider, type AiProvider, type AiRequest, type ChatRequest } from "../server/ai/provider.js";
import { aiCallsPerMonth, BRAND_PALETTES, MEMORY, planOf } from "../shared/config.js";
import realFixtures from "../server/ai/demo/fixtures.json";
import { factSources, styleProblems, validateProposal, type VersionContext } from "../server/ai/tasks.js";
import { numbersNotInSources } from "../server/render/guards.js";
import { sanitizeBrand } from "../server/brand/sanitize.js";
import { EMPTY_BRAND } from "../server/brand/defaults.js";
import { contrast, readableColors } from "../server/brand/colors.js";
import type { VersionContent } from "../shared/types.js";

// Data map, levers, account memory, design without history (CONCEPTION.md, section 4).

const fx = realFixtures as any;

const LEVER_FROM_TEXT = {
  possible: true,
  reason: "Le champ total_paid donne le montant payé.",
  lever: {
    key: "gros-payeurs",
    name: "Gros payeurs",
    description: "Remercier ceux qui ont le plus payé.",
    kind: "purchases",
    fields: ["total_paid"],
    examples: [{ name: "Plus de 500 €", groups: [[{ attr: "total_paid", op: "gt", values: ["500"] }]] }],
    confidence: "high",
    ambiguities: [],
  },
};

const SITE_BRAND = {
  brandName: "Atelier Exemple",
  tone: "Vouvoiement, phrases courtes.",
  greeting: "Bonjour {{prenom}},",
  signOff: "À bientôt,\nL'équipe Atelier Exemple",
  writingRules: "- Phrases courtes",
};

function fixtures(extra: Record<string, any> = {}) {
  return {
    "brand-profile": fx["brand-profile"],
    "data-map": fx["data-map"],
    "lever-from-text": { "*": LEVER_FROM_TEXT },
    "site-brand": { "*": SITE_BRAND },
    "write-version": fx["write-version"],
    chat: fx.chat,
    ...extra,
  };
}

// Demo provider that keeps each request, to check what we send to the AI.
class SpyProvider implements AiProvider {
  mode = "demo" as const;
  requests: AiRequest<unknown>[] = [];
  chats: ChatRequest[] = [];
  inner: DemoProvider;
  constructor(f: any) {
    this.inner = new DemoProvider(f);
  }
  generate<T>(req: AiRequest<T>) {
    this.requests.push(req as AiRequest<unknown>);
    return this.inner.generate(req);
  }
  chat(req: ChatRequest) {
    this.chats.push(req);
    return this.inner.chat(req);
  }
  count(task: string) {
    return this.requests.filter((r) => r.task === task).length;
  }
}

let world: World;
afterEach(async () => world?.close());

async function ready(spy: SpyProvider, email = "owner@societe-exemple.fr") {
  world = await makeWorld({ ai: spy });
  const c = world.client();
  await c.register(email, { name: "Société Exemple" });
  await c.ok("POST", "/api/onboarding/example");
  return c;
}

async function leverByField(c: Client, field: string) {
  const map = await c.ok("GET", "/api/data-map");
  return map.levers.find((l: any) => l.fields.some((f: any) => f.name === field));
}

describe("data map", () => {
  it("read once per source fingerprint, without sending any address, sizes counted by the code", async () => {
    const spy = new SpyProvider(fixtures());
    const c = await ready(spy);
    expect((await c.ok("GET", "/api/data-map")).status).toBe("none");
    const map = await c.ok("POST", "/api/data-map/refresh");
    expect(map.status).toBe("ok");
    expect(map.levers.length).toBeGreaterThan(3);
    const sent = spy.requests.find((r) => r.task === "data-map")!.user;
    expect(sent).not.toMatch(/@/);
    // The sizes come from the code: the sum of the "language" groups equals the number of reachable contacts.
    const lang = map.levers.find((l: any) => l.kind === "language");
    expect(lang.groups.reduce((n: number, g: any) => n + g.count, 0)).toBe(map.levers.find((l: any) => l.kind === "language").covered);
    await c.ok("POST", "/api/data-map/refresh");
    expect(spy.count("data-map")).toBe(1);
    await c.ok("POST", "/api/data-map/refresh", { force: true });
    expect(spy.count("data-map")).toBe(2);
  });

  it("the client's corrections survive a new reading", async () => {
    const spy = new SpyProvider(fixtures());
    const c = await ready(spy);
    await c.ok("POST", "/api/data-map/refresh");
    const plan = await leverByField(c, "plan");
    await c.ok("PATCH", `/api/levers/${plan.id}`, { name: "Formule", enabled: false });
    await c.ok("POST", `/api/levers/${plan.id}/ambiguities/${plan.ambiguities[0].id}`, { answer: "Équipe est la plus chère" });
    await c.ok("POST", "/api/data-map/refresh", { force: true });
    const after = await leverByField(c, "plan");
    expect(after).toMatchObject({ name: "Formule", enabled: false, edited: true });
    expect(after.ambiguities[0].answer).toBe("Équipe est la plus chère");
  });

  it("lever added as free text: rule by the AI, headcount by the code; impossible if there is no field", async () => {
    const spy = new SpyProvider(fixtures());
    const c = await ready(spy);
    const l = await c.ok("POST", "/api/levers", { text: "les clients qui ont payé plus de 500 €" });
    expect(l).toMatchObject({ origin: "client", name: "Gros payeurs" });
    expect(l.groups[0].count).toBeGreaterThan(0);
    await c.ok("DELETE", `/api/levers/${l.id}`);
    world.services.ai = new DemoProvider(
      fixtures({ "lever-from-text": { "*": { possible: false, reason: "Vos données ne contiennent pas les achats.", lever: null } } }),
    );
    const r = await c.post("/api/levers", { text: "ceux qui ont acheté en promotion" });
    expect(r.status).toBe(422);
    expect(r.json.code).toBe("leverImpossible");
  });

  it("a turned-off lever is never proposed by the assistant", async () => {
    const spy = new SpyProvider(fixtures());
    const c = await ready(spy);
    await c.ok("POST", "/api/data-map/refresh");
    const plan = await leverByField(c, "plan");
    await c.ok("PATCH", `/api/levers/${plan.id}`, { enabled: false });
    const nl = await c.ok("POST", "/api/newsletters", { name: "Décembre" });
    const msgs = await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Annonce des nouveautés de décembre." });
    const card = msgs.at(-1).actions.find((a: any) => a.tool === "propose_cohorts");
    expect(card.ok).toBe(false);
    expect(card.error).toMatch(/plan/);
    expect(spy.chats[0].system).toMatch(/champsInterdits/);
  });

  it("monthly cap on AI calls applied to the data reading", async () => {
    const spy = new SpyProvider(fixtures());
    const c = await ready(spy);
    const acc = await c.ok("GET", "/api/account");
    const limit = aiCallsPerMonth(planOf("v10"));
    const ins = world.db.$client.prepare("INSERT INTO ai_usage (org_id, month, workspace_id, task, created_at) VALUES (?, ?, ?, 'chat', ?)");
    const now = new Date().toISOString();
    world.db.$client.transaction(() => {
      for (let i = 0; i < limit; i++) ins.run(acc.organization.id, now.slice(0, 7), acc.workspace.id, now);
    })();
    const map = await c.post("/api/data-map/refresh");
    expect(map.json.status === "error" || map.status === 429).toBe(true);
    expect(spy.count("data-map")).toBe(0);
  });
});

describe("account memory", () => {
  it("the assistant proposes, the client validates in one click; nothing is kept without them", async () => {
    const f = fixtures();
    f.chat = {
      turn1: {
        reply: "Je propose de le retenir.",
        actions: [{ tool: "propose_memory", input: { items: [{ kind: "fact", text: "L'offre Équipe inclut les modèles partagés." }] } }],
      },
    };
    const spy = new SpyProvider(f);
    const c = await ready(spy);
    const nl = await c.ok("POST", "/api/newsletters", { name: "Décembre" });
    const msgs = await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Les modèles partagés sont inclus dans l'offre Équipe, toujours." });
    expect(msgs.at(-1).actions[0]).toMatchObject({ tool: "propose_memory", ok: true });
    const proposals = await c.ok("GET", `/api/newsletters/${nl.id}/memory-proposals`);
    expect(proposals).toHaveLength(1);
    expect((await c.ok("GET", "/api/memory")).active).toHaveLength(0);
    const kept = await c.ok("POST", `/api/memory/${proposals[0].id}/validate`, {});
    expect(kept).toMatchObject({ status: "active", newsletterName: "Décembre" });
    expect(kept.validatedByName).toBeTruthy();
    // The validated memory goes into the context of the next turn, with its date.
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Et ensuite ?" }).catch(() => null);
    expect(spy.chats.at(-1)!.system).toContain("modèles partagés");
  });

  it("standing instruction passed to the writing; no personal data kept; workspaces kept apart", async () => {
    const spy = new SpyProvider(fixtures());
    const c = await ready(spy);
    await c.ok("POST", "/api/memory", { kind: "rule", text: "Ne jamais parler du prix aux comptes Équipe." });
    expect((await c.post("/api/memory", { kind: "fact", text: "Écrire à alice@exemple.fr" })).status).toBe(400);
    const other = world.client();
    await other.register("autre@societe-deux.fr", { name: "Société Deux" });
    expect((await other.ok("GET", "/api/memory")).active).toHaveLength(0);
    const nl = await c.ok("POST", "/api/newsletters", { name: "Décembre" });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Annonce des nouveautés de décembre." });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, {
      text: "Les deux nouveautés sont dans toutes les offres. On ne dit rien de plus aux anciens abonnés.",
    });
    const writes = spy.requests.filter((r) => r.task === "write-version");
    expect(writes.length).toBeGreaterThan(0);
    expect(writes[0].user).toContain("Ne jamais parler du prix");
    // The user's messages are also passed on (sources of facts).
    expect(writes[0].user).toContain("toutes les offres");
    expect(spy.chats[0].system).toContain("Ne jamais parler du prix");
  });

  it("bounded context whatever the memory size", async () => {
    const spy = new SpyProvider(fixtures());
    const c = await ready(spy);
    for (let i = 0; i < 60; i++)
      await c.ok("POST", "/api/memory", {
        kind: "fact",
        text: `Fait numéro ${i} sur le produit, assez long pour peser dans le contexte envoyé à l'assistant à chaque tour.`,
      });
    const nl = await c.ok("POST", "/api/newsletters", { name: "Décembre" });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Annonce." });
    const block = spy.chats[0].system.split("Mémoire du compte (JSON, validée par le client) :\n")[1].split("\n\nÉtat actuel")[0];
    expect(block.length).toBeLessThanOrEqual(MEMORY.context.maxChars);
  });

  it("an undone turn does not come back in the history sent to the AI (No. 14)", async () => {
    const f = fixtures();
    f.chat = {
      turn1: {
        reply: "Brief noté.",
        actions: [{ tool: "set_brief", input: { text: "Annonce des nouveautés.", mainLink: "https://example.com", languages: ["fr"] } }],
      },
      turn2: {
        reply: "Retouché.",
        actions: [{ tool: "set_brief", input: { text: "Annonce des nouveautés, en rouge.", mainLink: "https://example.com", languages: ["fr"] } }],
      },
      turn3: { reply: "Bien.", actions: [] },
    };
    const spy = new SpyProvider(f);
    const c = await ready(spy);
    const nl = await c.ok("POST", `/api/newsletters`, { name: "Décembre" });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Annonce des nouveautés." });
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Mets tout en rouge." });
    await c.ok("POST", `/api/newsletters/${nl.id}/undo`);
    await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text: "Continue." });
    const history = spy.chats
      .at(-1)!
      .messages.map((m) => m.text)
      .join("\n");
    expect(history).not.toContain("rouge");
    expect(history).toContain("Annonce des nouveautés.");
  });
});

describe("writing: facts, language, tone (No. 13, No. 15, No. 16)", () => {
  const ctx = (over: Partial<VersionContext> = {}): VersionContext => ({
    brief: { text: "Nouveau pot de miel.", mainLink: "https://example.com/miel", languages: ["fr"] },
    brand: { ...EMPTY_BRAND, greeting: "Bonjour {{prenom}}," },
    cohort: { id: "tous-les-autres", name: "Tous les autres", angle: "", rule: { groups: [] }, isFallback: true, skip: false },
    ruleText: "",
    answers: [],
    ...over,
  });
  const content = (text: string): VersionContent =>
    ({ subject: "Miel", preheader: "", blocks: [{ type: "paragraph", text, items: [], url: "", title: "" }] }) as any;

  it("a figure given by the user in the thread is a source of facts", () => {
    const v = content("Le pot fait désormais 800 g.");
    expect(numbersNotInSources(v, factSources(ctx()))).toContain("800");
    expect(numbersNotInSources(v, factSources(ctx({ userMessages: ["Précise que le pot fait 800 g"] })))).toHaveLength(0);
  });

  it("mixed informal and formal address, repeated link, French punctuation in English: asked again", () => {
    expect(styleProblems(content("Vous allez aimer. Tu verras, c'est bon."), ctx()).join()).toMatch(/Tutoiement/);
    const link = "https://example.com/miel";
    expect(styleProblems(content(`Voir ${link}, ${link} et ${link}.`), ctx()).join()).toMatch(/plus de deux fois/);
    const en = ctx({ brief: { text: "Honey.", mainLink: link, languages: ["en"] } });
    expect(styleProblems({ ...content("Here it is : enjoy !"), greeting: "Hello {{prenom}}," } as any, en).join()).toMatch(/Ponctuation/);
    expect(styleProblems(content("Here it is: enjoy!"), en).join()).toMatch(/greeting/);
    const copied = ctx({ brand: { ...EMPTY_BRAND, formulas: ["Il ne prend que deux minutes à parcourir."] } });
    expect(styleProblems(content("Voici le miel. Il ne prend que deux minutes à parcourir."), copied).join()).toMatch(/recopiée/);
  });

  it("a single version for everyone is a valid proposal", () => {
    expect(validateProposal({ cohorts: [], fallbackAngle: "Tout le monde.", questions: [] } as any, { entries: [] } as any)).toEqual([]);
  });
});

describe("brand (No. 17) and design without history", () => {
  it("short colors accepted, spaced signature, unsubscribe never duplicated, readable text", () => {
    const b = sanitizeBrand({
      ...EMPTY_BRAND,
      colors: { ...EMPTY_BRAND.colors, card: "#fff" },
      signOff: "À très vite,Alice",
      unsubscribeLabel: "Se désinscrire",
      footerText: "Atelier Exemple, Lyon. Se désinscrire",
    });
    expect(b.colors.card).toBe("#ffffff");
    expect(b.signOff).toBe("À très vite, Alice");
    expect(b.footerText).toBe("Atelier Exemple, Lyon.");
    const fixed = readableColors({ ...EMPTY_BRAND.colors, accent: "#ff5a1f", text: "#ff5a1f", border: "#ff5a1f" }, EMPTY_BRAND.colors);
    expect(fixed.text).not.toBe("#ff5a1f");
    expect(fixed.border).not.toBe("#ff5a1f");
    expect(contrast(fixed.text, fixed.card)).toBeGreaterThanOrEqual(4.5);
  });

  it("a proposal applies in parts: the settings made by hand stay", async () => {
    const spy = new SpyProvider(fixtures());
    const c = await ready(spy);
    await c.ok("POST", "/api/brand/proposal/accept");
    const brand = await c.ok("GET", "/api/brand");
    await c.ok("PUT", "/api/brand", { profile: { ...brand.profile, brandName: "Nom choisi à la main" } });
    await c.ok("POST", "/api/brand/styles/sombre");
    const after = await c.ok("POST", "/api/brand/proposal/accept", { parts: ["colors"] });
    expect(after.profile.brandName).toBe("Nom choisi à la main");
    expect(after.profile.colors.background).toBe(BRAND_PALETTES.find((s) => s.id === "sombre")!.colors.background);
  });

  it("six truly different palettes from one color, live preview without saving anything", async () => {
    const c = await ready(new SpyProvider(fixtures()));
    const styles = await c.ok("GET", "/api/brand/styles?accent=%23f46b10");
    expect(styles.length).toBe(BRAND_PALETTES.length);
    expect(new Set(styles.map((s: any) => s.colors.background)).size).toBe(styles.length);
    expect(styles[0].preview).toContain("Société Exemple");
    const before = await c.ok("GET", "/api/brand");
    const live = await c.ok("POST", "/api/brand/preview", { profile: { ...before.profile, colors: { ...before.profile.colors, accent: "#123456" } } });
    expect(live.html).toContain("#123456");
    expect((await c.ok("GET", "/api/brand")).profile).toEqual(before.profile);
  });

  it("site reading: colors and logo read by the code, domain of the address proposed, webmail providers refused, internal addresses blocked", async () => {
    const page = `<!doctype html><html><head><title>Atelier Exemple</title><meta name="theme-color" content="#0f766e"><link rel="stylesheet" href="/site.css"></head>
      <body><img class="logo" src="/missing-logo.png"><h1>Des meubles faits main</h1><p>Nous fabriquons vos meubles à Lyon.</p></body></html>`;
    const server = http.createServer((req, res) => {
      if (req.url === "/site.css")
        return res.writeHead(200, { "content-type": "text/css" }).end("body{color:#222222;font-family:'Inter',sans-serif} a{color:#0f766e}");
      res.writeHead(200, { "content-type": "text/html" }).end(page);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    try {
      const spy = new SpyProvider(fixtures());
      world = await makeWorld({ ai: spy, deps: { allowPrivateHosts: [] } });
      const c = world.client();
      await c.register("alice@atelier-exemple.fr", { name: "Atelier" });
      expect(await c.ok("GET", "/api/brand/site-suggestion")).toMatchObject({ domain: "atelier-exemple.fr", consumer: false });
      // Internal address: refused without explicit permission (development only).
      const blocked = await c.post("/api/brand/site", { url });
      expect(blocked.status).toBe(422);
      expect(spy.count("site-brand")).toBe(0);
      expect((await c.post("/api/brand/site", { url: "gmail.com" })).status).toBe(400);
      world.services.deps.allowPrivateHosts = ["127.0.0.1"];
      const r = await c.ok("POST", "/api/brand/site", { url });
      expect(r.site.colors[0]).toMatchObject({ value: "#0f766e" });
      expect(r.site.colors[0].sources).toEqual(expect.arrayContaining(["themeColor", "link"]));
      // The logo could not be read: no link to the client's site is ever kept.
      expect(r.proposal.profile).toMatchObject({ brandName: "Atelier Exemple", logoUrl: "" });
      expect(r.proposal.profile.colors.accent).toBe("#0f766e");
      expect(r.proposal.profile.fontFamily).toMatch(/Inter/);
      expect(spy.requests.find((q) => q.task === "site-brand")!.user).toContain("meubles");
      // Nothing is applied without validation.
      expect((await c.ok("GET", "/api/brand")).analyzed).toBe(false);
      const gmail = world.client();
      await gmail.register("bob@gmail.com", { name: "Bob" });
      expect(await gmail.ok("GET", "/api/brand/site-suggestion")).toMatchObject({ domain: "", consumer: true });
    } finally {
      server.close();
    }
  });
});
