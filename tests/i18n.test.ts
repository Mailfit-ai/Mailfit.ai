import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_LOCALE, negotiateLocale, resolveLocale, LANGUAGES, type Language } from "../shared/locales.js";
import * as MESSAGES from "../shared/messages.js";
import { EXAMPLE_ATTRIBUTE_LABELS } from "../shared/attributes.js";
import { OPERATIONS } from "../server/api/operations.js";
import { openApiDocument } from "../server/api/openapi.js";
import { ERR, PRODUCT_EMAILS, RULE_TEXT, UNSUB_PAGES } from "../shared/messages.js";
import { FEATURES, PRODUCT_BADGE } from "../shared/config.js";
import { renderProductEmail } from "../server/mail/templates.js";
import { badgeHtml, badgeLabel } from "../server/render/badge.js";
import { currentLocale, withLocale, SERVER_DICTIONARIES } from "../server/i18n.js";
import { withOutputLanguage } from "../server/ai/budget.js";
import { demoAnswer } from "../server/ai/demo/index.js";
import { DemoProvider, type AiRequest, type ChatRequest } from "../server/ai/provider.js";
import { ruleText } from "../server/cohorts/engine.js";
import { pageLanguage } from "../server/unsubscribe/service.js";
import { cohortLanguage } from "../server/ai/tasks.js";
import { Scope } from "../server/db/scope.js";
import { fr } from "../web/src/i18n/fr.js";
import { en } from "../web/src/i18n/en.js";
import { es } from "../web/src/i18n/es.js";
import { de } from "../web/src/i18n/de.js";
import { it as itDict } from "../web/src/i18n/it.js";
import { pt } from "../web/src/i18n/pt.js";
import { makeWorld, type World } from "./helpers/world.js";

let world: World | null = null;
afterEach(async () => {
  await world?.close();
  world = null;
});

const keys = (v: unknown, p = ""): string[] =>
  v && typeof v === "object" && !Array.isArray(v) ? Object.entries(v).flatMap(([k, x]) => keys(x, p ? `${p}.${k}` : k)) : [p];

describe("language choice and fallback", () => {
  it("a tag gives its variant, otherwise the main one of its language, otherwise nothing", () => {
    expect(resolveLocale("fr")).toBe("fr-FR");
    expect(resolveLocale("FR_fr")).toBe("fr-FR");
    expect(resolveLocale("pt-PT")).toBe("pt-BR");
    expect(resolveLocale("de-CH")).toBe("de-DE");
    expect(resolveLocale("nl")).toBeNull();
    expect(negotiateLocale("nl-NL,de;q=0.8,en;q=0.5")).toBe("de-DE");
    expect(negotiateLocale(["ja", "it-CH"])).toBe("it-IT");
    expect(negotiateLocale("ja")).toBeNull();
    expect(DEFAULT_LOCALE).toBe("en-US");
  });

  it("the API answers in the interface language (header), otherwise the browser's, otherwise in English", async () => {
    world = await makeWorld();
    const c = world.client();
    const as = async (headers: Record<string, string>) => (await c.call("GET", "/api/newsletters", undefined, headers)).json.error;
    expect(await as({ "x-mailfit-locale": "de-DE" })).toBe(SERVER_DICTIONARIES.de!.tables.ERR.unauthenticated);
    expect(await as({ "accept-language": "es-ES,es;q=0.9" })).toBe(SERVER_DICTIONARIES.es!.tables.ERR.unauthenticated);
    expect(await as({ "accept-language": "pt" })).toBe(SERVER_DICTIONARIES.pt!.tables.ERR.unauthenticated);
    expect(await as({ "accept-language": "ja" })).toBe(SERVER_DICTIONARIES.en!.tables.ERR.unauthenticated);
    expect(await as({ "accept-language": "fr-FR" })).toBe("Connectez-vous pour continuer.");
  });

  it("outside a request: the language set by withLocale, the same table for every call", () => {
    expect(withLocale("it-IT", () => ERR.notFound)).toBe(SERVER_DICTIONARIES.it!.tables.ERR.notFound);
    expect(withLocale("it-IT", () => currentLocale())).toBe("it-IT");
    expect(withLocale("de", () => ruleText({ rule: { groups: [[{ attr: "country", op: "eq", values: ["DE"] }]] }, isFallback: false }))).toContain("„DE“");
    expect(withLocale("en", () => ruleText({ rule: { groups: [] }, isFallback: true }))).toBe(SERVER_DICTIONARIES.en!.tables.RULE_TEXT.fallback);
    expect(RULE_TEXT.fallbackName).toBe("Tous les autres");
  });

  it("the preference saved at sign-up follows the interface that signs up; ?lang= accepts fr as fr-FR", async () => {
    world = await makeWorld();
    const a = world.client();
    await a.call(
      "POST",
      "/api/auth/sign-up/email",
      { email: "de@beispiel.de", password: "mot-de-passe-solide", name: "Dora" },
      { "x-mailfit-locale": "de-DE" },
    );
    expect(world.emails("de@beispiel.de")[0].subject).toBe(PRODUCT_EMAILS.de!.emails.verifyEmail.subject);
    await a.verifyEmail("de@beispiel.de");
    expect(await a.ok("GET", "/api/account/prefs")).toEqual({ locale: "de-DE", saved: true });
    const b = world.client();
    await b.call("POST", "/api/auth/sign-up/email", { email: "pt@exemplo.com.br", password: "mot-de-passe-solide", name: "Paula", lang: "pt" });
    await b.verifyEmail("pt@exemplo.com.br");
    expect((await b.ok("GET", "/api/account/prefs")).locale).toBe("pt-BR");
  });
});

describe("dictionaries", () => {
  it("the interface: same keys as French in all six languages", () => {
    const ref = keys(fr).sort();
    for (const d of [en, es, de, itDict, pt]) expect(keys(d).sort()).toEqual(ref);
  });

  it("plurals go through Intl.PluralRules (one/other form of each language)", async () => {
    const { plural, setLocale, t, num } = await import("../web/src/i18n/index.js");
    await setLocale("fr-FR");
    expect(plural(0, { one: t.common.person, other: t.common.people })).toBe("0 personne");
    expect(plural(1, { one: t.common.person, other: t.common.people })).toBe("1 personne");
    expect(plural(2, { one: t.common.person, other: t.common.people })).toBe("2 personnes");
    await setLocale("en-US");
    expect(plural(0, { one: t.common.person, other: t.common.people })).toBe(`0 ${en.common.people.replace("{n} ", "")}`);
    expect(plural(1, { one: t.common.person, other: t.common.people })).toBe(en.common.person.replace("{n}", "1"));
    expect(num(12345)).toBe("12,345");
    await setLocale("de-DE");
    expect(num(12345)).toBe("12.345");
    expect(t.common.save).toBe(de.common.save);
  });
});

describe("product emails, unsubscribe, free plan mention", () => {
  it("each product email exists in each language, without long dashes, with the document language", () => {
    for (const lang of Object.keys(LANGUAGES) as Language[]) {
      const r = renderProductEmail("invitation", { lang, name: "Ana", vars: { org: "Acme", role: "admin", inviter: "Bob" }, link: "https://x.example/i" });
      expect(r.subject).toBe(
        PRODUCT_EMAILS[lang]!.emails.invitation.subject.replace(
          /\{(\w+)\}/g,
          (_, k) => ({ org: "Acme", role: "admin", inviter: "Bob", product: "Mailfit" })[k as "org"] ?? `{${k}}`,
        ),
      );
      expect(r.html).toContain(`lang="${resolveLocale(lang)}"`);
      expect(r.html + r.text).not.toMatch(/[\u2014\u2013]/);
    }
  });

  it("the free plan mention is in the email's language and leads to the site in that language", () => {
    for (const lang of Object.keys(LANGUAGES) as Language[]) expect(PRODUCT_BADGE.labels[lang]).toBeTruthy();
    expect(badgeLabel("de")).toBe(SERVER_DICTIONARIES.de!.productBadge.replace("{product}", "Mailfit"));
    expect(badgeLabel("fr")).toBe("Personnalisé avec Mailfit");
    expect(badgeLabel("nl")).toBe(badgeLabel("en"));
    const html = badgeHtml("pt", "#ffffff", "https://mailfit.ai");
    expect(html).toContain("https://mailfit.ai/pt-BR?");
    expect(html).toContain(badgeLabel("pt"));
  });

  it("the unsubscribe page speaks the recipient's language, otherwise the link's, otherwise the workspace's", () => {
    const fake = (attrs: Record<string, string> | null, wsLanguage: string | null) =>
      ({
        $client: {
          prepare: (sql: string) => ({
            all: () => (attrs && sql.includes("source_records") ? [{ attrs: JSON.stringify(attrs) }] : []),
            get: () => ({ language: wsLanguage }),
          }),
        },
      }) as never;
    const found = { scope: { workspaceId: "ws" } as Scope, email: "a@b.c" };
    expect(pageLanguage(fake({ langue: "de" }, "fr-FR"), found, "fr")).toBe("de");
    expect(pageLanguage(fake({ plan: "Pro" }, "fr-FR"), found, "it")).toBe("it");
    expect(pageLanguage(fake(null, "es-ES"), found, "")).toBe("es");
    expect(pageLanguage(fake(null, null), null, "")).toBe("en");
    expect(UNSUB_PAGES.de?.confirmButton).toBe(SERVER_DICTIONARIES.de!.unsub.confirmButton);
  });
});

describe("the AI: output language", () => {
  it("a clear output language instruction: the interface for the conversation, the chosen language for the newsletter", () => {
    const chat = withLocale("de-DE", () => withOutputLanguage<{ system: string; language?: string; content?: boolean }>({ system: "Consignes." }));
    expect(chat.system).toMatch(/LANGUE DE SORTIE : .*Deutsch \(de-DE\)/);
    expect(chat.language).toBe("de-DE");
    const version = withLocale("de-DE", () => withOutputLanguage({ system: "Consignes.", language: "it", content: true }));
    expect(version.system).toMatch(/texte de la newsletter .*Italiano \(it-IT\)/);
    // No duplicate instruction.
    expect(withOutputLanguage(chat).system).toBe(chat.system);
  });

  it("a version's language follows the group's country or language if the newsletter allows it, otherwise its main language", () => {
    const brief = { languages: ["fr", "de"] };
    expect(cohortLanguage({ rule: { groups: [[{ attr: "country", op: "eq", values: ["AT"] }]] } }, brief)).toBe("de");
    expect(cohortLanguage({ rule: { groups: [[{ attr: "langue", op: "eq", values: ["de-DE"] }]] } }, brief)).toBe("de");
    expect(cohortLanguage({ rule: { groups: [[{ attr: "country", op: "eq", values: ["IT"] }]] } }, brief)).toBe("fr");
    expect(cohortLanguage({ rule: { groups: [[{ attr: "country", op: "eq", values: ["CH"] }]] } }, brief)).toBe("fr");
  });

  it("demo answers: French and English; the other languages fall back to English", () => {
    const enChat = demoAnswer("chat", "turn1", undefined, "en") as { reply: string };
    const frChat = demoAnswer("chat", "turn1", undefined, "fr") as { reply: string };
    expect(enChat.reply).not.toBe(frChat.reply);
    expect(demoAnswer("chat", "turn1", undefined, "de")).toEqual(enChat);
    expect(demoAnswer("chat", "turn1", undefined, "pt-BR")).toEqual(enChat);
  });

  it("the assistant thread and the version writing get their language instruction", async () => {
    const seen: { task: string; system: string; language?: string }[] = [];
    class Spy extends DemoProvider {
      generate<T>(req: AiRequest<T>) {
        seen.push({ task: req.task, system: req.system, language: req.language });
        return super.generate(req);
      }
      chat(req: ChatRequest) {
        seen.push({ task: "chat", system: req.system, language: req.language });
        return super.chat(req);
      }
    }
    world = await makeWorld({ ai: new Spy() });
    const c = world.client();
    await c.register("es@ejemplo.es", { name: "Ejemplo" });
    await c.ok("POST", "/api/onboarding/example");
    const es = { "x-mailfit-locale": "es-ES" };
    const nl = (await c.call("POST", "/api/newsletters", { name: "Diciembre" }, es)).json;
    await c.ok("PATCH", `/api/newsletters/${nl.id}`, { language: "de" });
    await c.call("POST", `/api/newsletters/${nl.id}/messages`, { text: "Anunciar las novedades del mes https://ejemplo.es" }, es);
    expect(seen.length).toBeGreaterThan(0);
    for (const r of seen) expect(r.system, r.task).toContain("LANGUE DE SORTIE :");
    const ui = seen.filter((r) => !/write-version|retouch/.test(r.task));
    expect(ui.some((r) => /Español \(es-ES\)/.test(r.system))).toBe(true);
    const writes = seen.filter((r) => r.task === "write-version");
    for (const w of writes) expect(w.system).toMatch(/Deutsch \(de-DE\)/);
  });
});

describe("reading the brand's site", () => {
  it("the reason for an unreadable site follows the request language, never French by default", async () => {
    const { readSite } = await import("../server/brand/site.js");
    const de = await withLocale("de-DE", () => readSite("ftp://beispiel.de", []).catch((e: Error) => e.message));
    expect(de).toBe(SERVER_DICTIONARIES.de!.tables.SITE_READ_TEXT.protocol);
    const en = await withLocale("en-US", () => readSite("https://user:pw@example.com", []).catch((e: Error) => e.message));
    expect(en).toBe(SERVER_DICTIONARIES.en!.tables.SITE_READ_TEXT.refused);
  });
});

describe("workspace and newsletter language", () => {
  it("the workspace takes its creator's language, can be changed, and gives the language of new newsletters", async () => {
    world = await makeWorld();
    const c = world.client();
    await c.register("ana@exemple.fr", { name: "Acme" });
    expect((await c.ok("GET", "/api/workspace/language")).language).toBe("fr-FR");
    expect((await c.call("PUT", "/api/workspace/language", { language: "xx" })).status).toBe(400);
    await c.ok("PUT", "/api/workspace/language", { language: "de" });
    expect((await c.ok("GET", "/api/workspace/language")).language).toBe("de-DE");
    const created = await c.ok("POST", "/api/newsletters", { name: "Dezember" });
    const nl = await c.ok("GET", `/api/newsletters/${created.id}`);
    expect(nl.brief.languages).toEqual(["de"]);
    const after = await c.ok("PATCH", `/api/newsletters/${nl.id}`, { language: "it-IT" });
    expect(after.brief.languages[0]).toBe("it");
  });
});

// In front of the user, a cohort is called a "group", in all six languages
// (the internal names do not change).
describe('vocabulary: "group", never "cohort"', () => {
  const texts = (v: unknown): string[] => (typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(texts) : []);
  const COHORT = /\b(cohorte|cohortes|cohort|cohorts|kohorte|kohorten|coorte|coortes|coorti)\b/i;
  it("interface (six languages), server messages and stored demo answers", async () => {
    const dicts = { fr, en, es, de, it: itDict, pt, ERR, RULE_TEXT, ...SERVER_DICTIONARIES } as Record<string, unknown>;
    const visible = (s: string) => s.replace(/\{\w+\}/g, "");
    for (const [name, d] of Object.entries(dicts))
      expect(
        texts(d).filter((s) => COHORT.test(visible(s))),
        name,
      ).toEqual([]);
    const fs = await import("node:fs");
    for (const f of ["server/ai/demo/fixtures.json", "server/ai/demo/fixtures.en.json"]) {
      const replies = [...fs.readFileSync(f, "utf8").matchAll(/"(?:reply|text)": "([^"]*)"/g)].map((m) => m[1]);
      expect(
        replies.filter((s) => COHORT.test(s)),
        f,
      ).toEqual([]);
    }
  });
});

// The platform is out of beta: no text a person reads says otherwise.
describe("no beta mark", () => {
  const texts = (v: unknown): string[] => (typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(texts) : []);
  it("interface and server texts in six languages, API operations (OpenAPI, MCP tools)", () => {
    const seen = {
      fr,
      en,
      es,
      de,
      it: itDict,
      pt,
      MESSAGES,
      EXAMPLE_ATTRIBUTE_LABELS,
      ...SERVER_DICTIONARIES,
      OPERATIONS,
      openapi: openApiDocument("https://example.com", Object.keys(FEATURES)),
    };
    for (const [name, d] of Object.entries(seen))
      expect(
        texts(d).filter((s) => /b[eê]ta(?!\w)/i.test(s)),
        name,
      ).toEqual([]);
  });
});

// Home grid: Amazon SES and Resend first, the tools "in beta" at the end.
describe("order of the sending tools", () => {
  it("featured, then available, then in beta", async () => {
    const { PLATFORMS, displayOrder, isConnectable } = await import("../shared/integrations.js");
    const ids = displayOrder(PLATFORMS.filter((p) => !p.example)).map((p) => p.id);
    expect(ids.slice(0, 2)).toEqual(["ses", "resend"]);
    const firstSoon = ids.findIndex((id) => !isConnectable(PLATFORMS.find((p) => p.id === id)!));
    expect(ids.slice(firstSoon).every((id) => !isConnectable(PLATFORMS.find((p) => p.id === id)!))).toBe(true);
  });
});

// The name shown in our billing screens and our payment emails comes from
// PRODUCT.name ({product}), never from a name hard-coded in a text.
describe("product name in billing", () => {
  it("no text carries the hard-coded name; payment emails get it from PRODUCT.name", async () => {
    const { PRODUCT } = await import("../shared/config.js");
    const dicts = await Promise.all(["fr", "en", "de", "es", "it", "pt"].map((l) => import(`../web/src/i18n/${l}.ts`).then((m) => m[l])));
    const name = new RegExp(`\\b${PRODUCT.name}\\b`, "i");
    const walk = (v: unknown, path: string, out: string[]) => {
      if (typeof v === "string") {
        if (name.test(v.replace(/x-[a-z]+-[a-z]+/g, ""))) out.push(path);
      } else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`, out);
    };
    const found: string[] = [];
    dicts.forEach((d, i) => walk(d, `web${i}`, found));
    walk(PRODUCT_EMAILS, "emails", found);
    walk(SERVER_DICTIONARIES, "server", found);
    expect(found).toEqual([]);
    for (const kind of ["paymentFailed", "backToFree"] as const) {
      const r = renderProductEmail(kind, { name: "Ana", link: "https://app.exemple.fr/x", vars: { org: "Atelier", date: "1 janvier" } });
      expect(r.subject + r.text).toContain(PRODUCT.name);
    }
  });
});
