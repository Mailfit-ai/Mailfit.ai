import { describe, expect, it } from "vitest";
import { hasUnsubscribeLink, renderEmailHtml, renderEmailText, stripForbiddenChars, findForbiddenChars } from "../server/render/email.js";
import { EMPTY_BRAND } from "../server/brand/defaults.js";
import { extractHtmlFacts } from "../server/brand/extract.js";
import { examplePastCampaigns } from "../server/data/example.js";

const brand = { ...EMPTY_BRAND, unsubscribeUrl: "https://example.com/desinscription", footerText: "Tu reçois ce mail." };
const content = {
  subject: "Objet",
  preheader: "Pré",
  blocks: [
    { type: "paragraph" as const, text: "Le **plan** : [ici](https://e.io) <script>", title: "", url: "", items: [] },
    { type: "list" as const, text: "", title: "", url: "", items: ["- Un", "Deux"] },
    { type: "button" as const, text: "Go", title: "", url: "javascript:alert(1)", items: [] },
  ],
};

describe("email rendering", () => {
  it("escapes HTML, neutralizes dangerous links, adds the unsubscribe link", () => {
    const html = renderEmailHtml(content, brand);
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("javascript:");
    expect(html).toContain(">Un</td>");
    expect(hasUnsubscribeLink(html, brand.unsubscribeUrl)).toBe(true);
    expect(hasUnsubscribeLink(renderEmailHtml(content, { ...brand, unsubscribeUrl: "" }), "")).toBe(false);
    expect(renderEmailText(content, brand)).toContain("Se désinscrire : https://example.com/desinscription");
  });

  it("list: a bullet drawn by the template, never the dash written before the item", () => {
    const list = { ...content, blocks: [{ type: "list" as const, text: "", title: "", url: "", items: ["- Un", "Deux", "• Trois", "* Quatre"] }] };
    const html = renderEmailHtml(list, brand);
    const body = html.slice(html.indexOf("<body"));
    for (const word of ["Un", "Deux", "Trois", "Quatre"]) expect(body).toContain(`>${word}</td>`);
    expect(body).not.toMatch(/>\s*-\s*(Un|Deux|Trois|Quatre)/);
    expect(body).not.toMatch(/[•*]\s*(Trois|Quatre)/);
    expect((body.match(/&#8226;/g) ?? []).length).toBe(4);
    // Text version: a single dash per line.
    expect(renderEmailText(list, brand)).toContain("- Un\n- Deux\n- Trois\n- Quatre");
  });

  it("signature and footer on several lines: line breaks rendered", () => {
    const html = renderEmailHtml(content, { ...brand, signOff: "À bientôt,\nAlice\r\nÉquipe Exemple", footerText: "Exemple SAS\n1 rue de l'Exemple" });
    expect(html).toContain("À bientôt,<br>Alice<br>Équipe Exemple");
    expect(html).toContain("Exemple SAS<br>1 rue de l'Exemple");
    expect(renderEmailText(content, { ...brand, signOff: "À bientôt,\nAlice" })).toContain("À bientôt,\nAlice");
  });

  it("finds and removes long dashes", () => {
    const bad = { ...content, subject: "Noël \u2014 offre" };
    expect(findForbiddenChars(bad)).toHaveLength(1);
    expect(stripForbiddenChars(bad).subject).toBe("Noël, offre");
  });

  it("reads the template of a past campaign: colors, unsubscribe link", () => {
    const facts = extractHtmlFacts(examplePastCampaigns()[0].html);
    expect(facts.unsubscribeUrl).toBe("https://example.com/desinscription");
    expect(facts.unsubscribeLabel).toBe("Se désinscrire");
    expect(facts.buttonColor).toBe("#0f766e");
    expect(facts.backgroundColor).toBe("#f3f6f6");
    expect(facts.cardColor).toBe("#ffffff");
    // "background-color" variant on the button cell.
    expect(extractHtmlFacts('<table><tr><td style="background-color:#E8604C"><a href="#">Go</a></td></tr></table>').buttonColor).toBe("#e8604c");
  });
});

import { extractNumbers, numbersNotInSources, stripGreeting } from "../server/render/guards.js";

describe("check of figures and of the opening line", () => {
  it("finds a figure missing from the brief", () => {
    expect(extractNumbers("2 227,50 € et 25 % puis 4,5 mois, 1 336,50 €")).toEqual(["2227.5", "25", "4.5", "1336.5"]);
    const v = {
      subject: "-25 %",
      preheader: "",
      blocks: [{ type: "paragraph" as const, text: "Économie de 242,50 € ([lien](https://e.io/2026))", title: "", url: "", items: [] }],
    };
    expect(numbersNotInSources(v, ["-25 % sur l'annuel, 727,50 € au lieu de 970 €"])).toEqual(["242.5"]);
  });
  it("removes the opening line written by the AI", () => {
    const v = { subject: "", preheader: "", blocks: [{ type: "paragraph" as const, text: "Hey 👋 Et si...", title: "", url: "", items: [] }] };
    expect(stripGreeting(v, { ...EMPTY_BRAND, greeting: "Hey 👋" }).blocks[0].text).toBe("Et si...");
  });
});
