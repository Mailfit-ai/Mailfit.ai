import { afterEach, describe, expect, it } from "vitest";
import { LEGAL, legalUrl } from "../shared/config.js";
import { PRODUCT_EMAILS } from "../shared/messages.js";
import { renderProductEmail } from "../server/mail/templates.js";
import { makeWorld, type World } from "./helpers/world.js";

// Legal pages: fixed URLs on the landing (in English), email footer, record of the acceptance at sign-up.

let world: World;
afterEach(async () => world?.close());

const PASSWORD = "mot-de-passe-solide";

describe("legal pages", () => {
  it("three English URLs, built from the landing", () => {
    expect(LEGAL.pages.map((p) => legalUrl("https://mailfit.ai/", p.key))).toEqual([
      "https://mailfit.ai/en-US/legal-notice",
      "https://mailfit.ai/en-US/privacy-policy",
      "https://mailfit.ai/en-US/terms",
    ]);
  });

  it("email footer: the three links, labeled in the email's language", () => {
    const r = renderProductEmail("verifyEmail", { lang: "de", name: "Ana", link: "https://x.example", landingUrl: "https://mailfit.ai" });
    for (const p of LEGAL.pages) {
      expect(r.html).toContain(`href="https://mailfit.ai/en-US${p.path}"`);
      expect(r.text).toContain(`https://mailfit.ai/en-US${p.path}`);
    }
    expect(r.html).toContain(PRODUCT_EMAILS.de!.legal.privacy);
    // Without a landing URL: no link.
    expect(renderProductEmail("verifyEmail", { lang: "fr", link: "https://x.example" }).html).not.toContain("/en-US/terms");
  });

  it("sent emails carry the links", async () => {
    world = await makeWorld();
    await world.client().call("POST", "/api/auth/sign-up/email", { email: "ana@exemple.fr", password: PASSWORD, name: "Ana" });
    const [mail] = world.emails("ana@exemple.fr");
    expect(mail.html).toContain(`/en-US/terms"`);
  });

  it("sign-up: date and version of the terms kept for a new account, only once", async () => {
    world = await makeWorld();
    const rows = () =>
      world.db.$client
        .prepare('SELECT t.version, t.accepted_at FROM terms_acceptances t JOIN "user" u ON u.id = t.user_id WHERE u.email = ?')
        .all("bo@exemple.fr") as { version: string; accepted_at: string }[];
    await world.client().call("POST", "/api/auth/sign-up/email", { email: "bo@exemple.fr", password: PASSWORD, name: "Bo" });
    expect(rows()).toHaveLength(1);
    expect(rows()[0].version).toBe(LEGAL.termsVersion);
    expect(Number.isNaN(Date.parse(rows()[0].accepted_at))).toBe(false);
    await world.client().call("POST", "/api/auth/sign-up/email", { email: "bo@exemple.fr", password: "autre-mot-de-passe", name: "Intrus" });
    expect(rows()).toHaveLength(1);
  });
});
