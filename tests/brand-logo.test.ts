import fs from "node:fs";
import path from "node:path";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BRAND_LOGOS, type BrandLogoId } from "../web/src/logos/index.js";
import { BrandLogo, isBrandLogoId, logoBox } from "../web/src/components/brand-logo.js";
import { ProviderLogo } from "../web/src/components/provider-logo.js";
import { PLATFORMS, SOURCES } from "../shared/integrations.js";

// The real logos in the application (shared library brand/logos, `npm run logos:sync`).

const ROOT = path.join(import.meta.dirname, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "brand/logos/manifest.json"), "utf8")) as {
  brands: { id: string; name: string; files: { light: string; dark: string | null } }[];
};
const ids = Object.keys(BRAND_LOGOS) as BrandLogoId[];
const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

// The drawing of an SVG without its identifiers or its root: what must never change (paths, colors).
const drawing = (svg: string) =>
  svg
    .replace(/^<svg\b[^>]*>/, "")
    .replace(/<\/svg>$/, "")
    .replace(/(["'#(])([a-z]+-[\w-]*)/g, "$1ID");

describe("BrandLogo", () => {
  it("the site copy is the library one (logos:sync up to date)", () => {
    expect(ids.sort()).toEqual(manifest.brands.map((b) => b.id).sort());
    for (const b of manifest.brands) {
      expect(BRAND_LOGOS[b.id as BrandLogoId].light).toBe(fs.readFileSync(path.join(ROOT, "brand/logos", b.files.light), "utf8").trim());
      const dark = b.files.dark ? fs.readFileSync(path.join(ROOT, "brand/logos", b.files.dark), "utf8").trim() : null;
      expect(BRAND_LOGOS[b.id as BrandLogoId].dark).toBe(dark);
    }
  });

  it("fixed size, accessible name, drawing neither recolored nor distorted", () => {
    for (const id of ids) {
      const out = html(createElement(BrandLogo, { id, size: 24 }));
      const box = logoBox(id, 24);
      expect(out).toContain(`role="img"`);
      expect(out).toContain(`aria-label="${BRAND_LOGOS[id].name}"`);
      expect(out).toContain(`width:${box.width}px;height:${box.height}px`);
      expect(out).toContain(`<svg width="${box.width}" height="${box.height}"`);
      // Width / height ratio of the symbol kept (up to rounding).
      expect(Math.abs(box.width / box.height - BRAND_LOGOS[id].ratio) / BRAND_LOGOS[id].ratio).toBeLessThan(0.02);
      // The drawing shown is exactly the one of the official file.
      const svgs = out.match(/<svg\b[\s\S]*?<\/svg>/g) ?? [];
      expect(drawing(svgs[0] ?? "")).toBe(drawing(BRAND_LOGOS[id].light));
      expect(out).not.toMatch(/style="[^"]*(fill|color):/);
    }
  });

  it("official dark variant when the theme is dark, and only if the brand publishes one", () => {
    for (const id of ids) {
      const out = html(createElement(BrandLogo, { id }));
      const svgs = out.match(/<svg\b[\s\S]*?<\/svg>/g) ?? [];
      if (BRAND_LOGOS[id].dark) {
        expect(svgs).toHaveLength(2);
        expect(out).toContain("dark:hidden");
        expect(out).toContain("hidden dark:contents");
        expect(drawing(svgs[1])).toBe(drawing(BRAND_LOGOS[id].dark!));
      } else {
        expect(svgs).toHaveLength(1);
        expect(out).not.toContain("dark:");
      }
    }
  });

  it("two logos in the same page share no identifier", () => {
    const withIds = ids.filter((id) => /\sid="/.test(BRAND_LOGOS[id].light));
    expect(withIds.length).toBeGreaterThan(0);
    for (const id of withIds) {
      const out = html(createElement(Fragment, null, createElement(BrandLogo, { id }), createElement(BrandLogo, { id })));
      const all = [...out.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
      expect(new Set(all).size).toBe(all.length);
      // Every reference points to an identifier in the page.
      for (const m of out.matchAll(/url\(#([^)]+)\)|href="#([^"]+)"/g)) expect(all).toContain(m[1] ?? m[2]);
    }
  });

  it("decorative when the name is written next to it", () => {
    const out = html(createElement(BrandLogo, { id: "stripe", decorative: true }));
    expect(out).toContain('aria-hidden="true"');
    expect(out).not.toContain("role=");
  });

  it("every sending tool and every source has its official logo; the CSV keeps its in-house icon", () => {
    // A brand whose publisher forbids use of its logo is listed in manifest.missing, with the reason: it
    // is shown as a tile with its initial.
    const missing = new Set(((manifest as any).missing ?? []).map((m: { id: string }) => m.id));
    for (const spec of [...PLATFORMS, ...SOURCES]) {
      if (spec.example || spec.id === "csv") continue;
      if (missing.has(spec.id)) {
        expect(isBrandLogoId(spec.logo ?? spec.id), spec.id).toBe(false);
        continue;
      }
      expect(isBrandLogoId(spec.logo ?? spec.id), spec.id).toBe(true);
      expect(html(createElement(ProviderLogo, { id: spec.id, logo: spec.logo }))).toContain(`data-logo="${spec.logo ?? spec.id}"`);
    }
    const csv = html(createElement(ProviderLogo, { id: "csv" }));
    expect(csv).toContain("lucide-file-spreadsheet");
    expect(csv).not.toContain("data-logo");
  });

  it("no simple-icons icon left", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
    expect(pkg.dependencies?.["simple-icons"] ?? pkg.devDependencies?.["simple-icons"]).toBeUndefined();
  });
});
