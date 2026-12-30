import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import zlib from "node:zlib";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { makeWorld, type World } from "./helpers/world.js";
import { DemoProvider } from "../server/ai/provider.js";
import { readSite } from "../server/brand/site.js";
import { cssSignals, parseColorToken } from "../server/brand/css.js";
import { decodePng, dominantColors, madeForDarkBackground, svgColors } from "../server/brand/image-colors.js";
import { imageAddress, unwrapOptimizer } from "../server/brand/logo.js";
import { icoToPng, prepareSvg, svgToPng } from "../server/brand/svg-logo.js";
import { sniffImage } from "../server/media/sniff.js";
import { paletteColors } from "../server/brand/styles.js";
import { colorDistance, contrast } from "../server/brand/colors.js";
import { BRAND_PALETTE_DEFAULTS, BRAND_PALETTES, IMAGES, LOGO_CONVERT, SITE_READ } from "../shared/config.js";

// Reading a brand on a site: invented pages served on 127.0.0.1 (explicitly allowed, as in development), one per
// case met on real sites. Nothing leaves the machine.

// ---------- Invented images ----------

function chunk(name: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(name, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body));
  return Buffer.concat([len, body, crc]);
}

// RGBA PNG (color type 6, filter "up" on odd rows to exercise the filters), painted by a function.
function png(width: number, height: number, paint: (x: number, y: number) => [number, number, number, number]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const rows: Buffer[] = [];
  let prev = Buffer.alloc(width * 4);
  for (let y = 0; y < height; y++) {
    const line = Buffer.alloc(width * 4);
    for (let x = 0; x < width; x++) line.set(paint(x, y), x * 4);
    const up = y % 2 === 1;
    const out = up ? Buffer.from(line.map((v, i) => (v - prev[i]) & 255)) : line;
    rows.push(Buffer.from([up ? 2 : 0]), out);
    prev = line;
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// A word mark in dark gray with a colored symbol on the left (the usual shape of a logo), transparent around.
const logoPng = (rgb: [number, number, number]) =>
  png(120, 40, (x, y) => (x < 30 && y > 5 && y < 35 ? [...rgb, 255] : x > 40 && y > 12 && y < 28 ? [40, 40, 40, 255] : [255, 255, 255, 0]));
const ORANGE_LOGO = logoPng([232, 93, 4]);
const TEAL_ICON = png(180, 180, () => [13, 148, 136, 255]);

// ---------- Invented site ----------

type Page = { status?: number; type: string; body: string | Buffer; location?: string };
let pages: Record<string, Page> = {};
let server: http.Server;
let origin = "";
let hits: string[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    hits.push(req.url ?? "");
    const p = pages[req.url ?? ""];
    if (!p) return res.writeHead(404, { "content-type": "text/plain" }).end("not found");
    res.writeHead(p.status ?? 200, { "content-type": p.type, ...(p.location ? { location: p.location } : {}) }).end(p.body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

let world: World | undefined;
afterEach(async () => {
  pages = {};
  hits = [];
  await world?.close();
  world = undefined;
});

const ALLOW = ["127.0.0.1"];
const html = (head: string, body: string) => ({
  type: "text/html; charset=utf-8",
  body: `<!doctype html><html><head><title>Maison Exemple</title>${head}</head><body>${body}<p>Des objets faits main.</p></body></html>`,
});
const css = (body: string) => ({ type: "text/css", body });
const image = (body: Buffer, type = "image/png") => ({ type, body });
const read = () => readSite(`${origin}/`, ALLOW);

describe("brand color: read from signals, never guessed", () => {
  it("a CSS variable named like a brand color wins over colors that are only frequent", async () => {
    pages = {
      "/": html(`<link rel="stylesheet" href="/app.css">`, "<h1>Accueil</h1>"),
      "/app.css": css(`:root{--color-primary:#7c3aed;--primary-foreground:#ffffff;--color-error:#e11d48}
        .card{color:#0ea5e9}.a{color:#0ea5e9}.b{border-color:#0ea5e9}.c{background:#0ea5e9}`),
    };
    const f = await read();
    expect(f.colors[0]).toMatchObject({ value: "#7c3aed" });
    expect(f.colors[0].sources[0]).toBe("cssVariable");
    // The state color, declared under a state name, is not a candidate.
    expect(f.colors.map((c) => c.value)).not.toContain("#e11d48");
  });

  it("button backgrounds and link colors, in the stylesheet and inline; grays, blacks and whites set aside", async () => {
    pages = {
      "/": html(`<link rel="stylesheet" href="/site.css">`, `<a class="btn" style="background-color:#d9480f;color:#fff">Commander</a>`),
      "/site.css": css(
        `body{color:#222;background:#fff} .btn-primary,.button{background:linear-gradient(#d9480f,#e8590c)} a{color:#d9480f} .btn-dark{background:#111111}`,
      ),
    };
    const f = await read();
    expect(f.colors[0].value).toBe("#d9480f");
    expect(f.colors[0].sources).toEqual(expect.arrayContaining(["button", "link"]));
    expect(f.colors.some((c) => ["#111111", "#222222", "#ffffff"].includes(c.value))).toBe(false);
  });

  it("a site in black and white: no candidate, the sober ink is proposed", async () => {
    pages = { "/": html(`<style>body{color:#111;background:#fafafa}.btn{background:#000}</style>`, "<h1>Noir et blanc</h1>") };
    const f = await read();
    expect(f.colors).toEqual([]);
    world = await makeWorld({ ai: new DemoProvider(), deps: { allowPrivateHosts: ALLOW } });
    const c = world.client();
    await c.register("alice@maison-exemple.fr", { name: "Maison" });
    const r = await c.ok("POST", "/api/brand/site", { url: `${origin}/` });
    expect(r.site.brandColor).toBe(BRAND_PALETTE_DEFAULTS.ink);
  });

  it("stable: ten readings of the same site give one single result", async () => {
    pages = {
      "/": html(
        `<meta name="theme-color" content="#0d9488"><link rel="stylesheet" href="/a.css"><link rel="apple-touch-icon" href="/icon.png">`,
        `<header><a href="/"><img class="site-logo" src="/logo.png" alt="Maison Exemple"></a></header>`,
      ),
      "/a.css": css(`:root{--brand:#e85d04}.btn{background:#e85d04}a{color:#0d9488}.x{color:#6d28d9}.y{color:#be123c}`),
      "/logo.png": image(ORANGE_LOGO),
      "/icon.png": image(TEAL_ICON),
    };
    const results = new Set<string>();
    for (let i = 0; i < 10; i++) {
      const f = await read();
      results.add(JSON.stringify({ colors: f.colors, logos: f.logos.map((l) => [l.kind, l.url, l.width]) }));
    }
    expect(results.size).toBe(1);
    const f = await read();
    // The logo, the variable and the buttons agree: orange first, with its sources.
    expect(colorDistance(f.colors[0].value, "#e85d04")).toBeLessThan(5);
    expect(f.colors[0].sources).toEqual(expect.arrayContaining(["logo", "cssVariable", "button"]));
  });
});

describe("logo: found, checked, copied, never a broken image", () => {
  it("relative address of the header logo, resolved and copied into the images; its colors counted", async () => {
    pages = {
      "/": html(
        "",
        `<header><a href="/" class="navbar-brand"><img src="assets/logo.png" alt="Maison Exemple"></a></header><section><img src="/logos/client.png" alt="Client"></section>`,
      ),
      "/assets/logo.png": image(ORANGE_LOGO),
      "/logos/client.png": image(TEAL_ICON),
    };
    const f = await read();
    expect(f.logos[0]).toMatchObject({ kind: "header", url: `${origin}/assets/logo.png`, width: 120, height: 40, mime: "image/png" });
    // A customer's logo is never taken for the brand's.
    expect(f.logos.some((l) => l.url.includes("/logos/"))).toBe(false);
    expect(f.colors[0].sources).toContain("logo");
    world = await makeWorld({ ai: new DemoProvider(), deps: { allowPrivateHosts: ALLOW } });
    const c = world.client();
    await c.register("alice@maison-exemple.fr", { name: "Maison" });
    const r = await c.ok("POST", "/api/brand/site", { url: `${origin}/` });
    const logo = r.proposal.profile.logoUrl as string;
    expect(logo.startsWith(`${world.services.runtime.publicUrl}${IMAGES.path}/`)).toBe(true);
    expect(logo).not.toContain(origin);
    expect(r.proposal.profile).toMatchObject({ logoWidth: 120, logoHeight: 40 });
    // Read again: the same image, not a copy.
    const again = await c.ok("POST", "/api/brand/site", { url: `${origin}/` });
    expect(again.proposal.profile.logoUrl).toBe(logo);
    expect((await c.ok("GET", "/api/media?usage=logo")).length).toBe(1);
    // The copy is served by the product.
    const id = logo.split(`${IMAGES.path}/`)[1];
    const served = await world.app.inject({ method: "GET", url: `${IMAGES.path}/${id}` });
    expect(served.statusCode).toBe(200);
    expect(served.headers["content-type"]).toBe("image/png");
  });

  it("lazy loading: the real address is in a data- attribute, the src is a placeholder", async () => {
    pages = {
      "/": html(
        "",
        `<header><img class="logo lazyload" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-src="/media/brand-logo.png" alt="Maison Exemple"></header>`,
      ),
      "/media/brand-logo.png": image(ORANGE_LOGO),
    };
    const f = await read();
    expect(f.logos[0]?.url).toBe(`${origin}/media/brand-logo.png`);
  });

  it("image optimizer: the original image is read, entities decoded", async () => {
    pages = {
      "/": html(
        "",
        `<header><a href="/"><img alt="Maison Exemple logo" srcset="/_next/image?url=%2Fstatic%2Flogo.png&amp;w=256&amp;q=75 1x, /_next/image?url=%2Fstatic%2Flogo.png&amp;w=640&amp;q=75 2x" src="/_next/image?url=%2Fstatic%2Flogo.png&amp;w=640&amp;q=75"></a></header>`,
      ),
      "/static/logo.png": image(ORANGE_LOGO),
    };
    const f = await read();
    expect(f.logos[0]?.url).toBe(`${origin}/static/logo.png`);
    expect(unwrapOptimizer("https://site.example/cdn-cgi/image/width=200,format=auto/img/logo.png")).toBe("https://site.example/img/logo.png");
    expect(imageAddress(`<img srcset="/a.png 200w, /b.png 400w, /c.png 800w" src="/a.png">`, "https://site.example/")).toBe("https://site.example/b.png");
  });

  it("inline SVG logo: its colors count, and it is drawn into a PNG (mail clients do not show SVG)", async () => {
    pages = {
      "/": html(
        "",
        `<div class="navbar"><a href="/" aria-label="Accueil"><svg viewBox="0 0 10 10"><path fill="#1d4ed8" d="M0 0h5v5z"/><path fill="#1d4ed8" d="M5 5h5v5z"/><path fill="#333" d="M0 5h5v5z"/></svg></a></div><nav><a href="/a">A</a></nav>`,
      ),
    };
    const f = await read();
    expect(f.colors[0]).toMatchObject({ value: "#1d4ed8" });
    expect(f.colors[0].sources).toContain("logo");
    expect(f.logos[0]).toMatchObject({ kind: "inlineSvg", mime: "image/png", light: false });
    expect(f.logos[0].height).toBeLessThanOrEqual(LOGO_CONVERT.maxHeight);
  });

  it("only an icon: the high-resolution icon becomes the logo candidate", async () => {
    pages = {
      "/": html(`<link rel="apple-touch-icon" sizes="180x180" href="/apple.png"><link rel="icon" href="/favicon.ico">`, "<h1>Bienvenue</h1>"),
      "/apple.png": image(TEAL_ICON),
    };
    const f = await read();
    expect(f.logos[0]).toMatchObject({ kind: "icon", width: 180 });
    expect(f.colors[0]).toMatchObject({ value: "#0d9488" });
    expect(f.colors[0].sources).toContain("icon");
  });

  it("an image too large is refused (never cut), an SVG file is read for its colors only", async () => {
    const huge = Buffer.concat([ORANGE_LOGO, Buffer.alloc(SITE_READ.imageMaxBytes)]);
    pages = {
      "/": html(`<link rel="apple-touch-icon" href="/icon.svg">`, `<header><a href="/"><img class="logo" src="/big.png"></a></header>`),
      "/big.png": image(huge),
      "/icon.svg": image(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><rect fill="#16a34a"/></svg>`), "image/svg+xml"),
    };
    const f = await read();
    expect(f.logos).toEqual([]);
  });
});

// An .ico holding the given PNG images, one entry each (width 0 in the entry means 256).
function ico(images: Buffer[]): Buffer {
  const head = Buffer.alloc(6);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(images.length, 4);
  let offset = 6 + 16 * images.length;
  const entries = images.map((img) => {
    const e = Buffer.alloc(16);
    e[0] = img.readUInt32BE(16) % 256;
    e[1] = img.readUInt32BE(20) % 256;
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(img.length, 8);
    e.writeUInt32LE(offset, 12);
    offset += img.length;
    return e;
  });
  return Buffer.concat([head, ...entries, ...images]);
}

const sizeOf = (b: Buffer) => sniffImage(b)!;
const svg = (body: string) => ({ type: "image/svg+xml", body });
// A colored symbol and a dark word mark, in vector.
const SVG_LOGO = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40"><rect x="0" y="5" width="30" height="30" fill="#e85d04"/><rect x="40" y="12" width="70" height="16" fill="#282828"/></svg>`;
const WHITE_LOGO = `<svg viewBox="0 0 120 40"><rect x="0" y="5" width="30" height="30" fill="#ffffff"/><rect x="40" y="12" width="70" height="16" fill="#f8f8f8"/></svg>`;

describe("logo in SVG or ICO: turned into a PNG, safely", () => {
  it("SVG file at the top of the page: drawn into a bounded PNG, copied and preselected, the same image when read again", async () => {
    pages = {
      "/": html("", `<header><a href="/"><img class="logo" src="/brand/logo.svg" alt="Maison Exemple"></a></header>`),
      "/brand/logo.svg": svg(SVG_LOGO),
    };
    const f = await read();
    expect(f.logos[0]).toMatchObject({ kind: "header", url: `${origin}/brand/logo.svg`, mime: "image/png", light: false });
    expect(f.logos[0].width).toBeLessThanOrEqual(LOGO_CONVERT.maxWidth);
    expect(f.logos[0].height).toBeLessThanOrEqual(LOGO_CONVERT.maxHeight);
    // Transparent around the drawing, the colors of the drawing kept.
    const px = decodePng(f.logos[0].data)!;
    expect(px.data[3]).toBe(0);
    expect(dominantColors(px)[0].color).toBe("#e85d04");
    expect(f.colors[0].sources).toContain("logo");
    world = await makeWorld({ ai: new DemoProvider(), deps: { allowPrivateHosts: ALLOW } });
    const c = world.client();
    await c.register("alice@maison-exemple.fr", { name: "Maison" });
    const r = await c.ok("POST", "/api/brand/site", { url: `${origin}/` });
    const logo = r.proposal.profile.logoUrl as string;
    expect(logo.startsWith(`${world.services.runtime.publicUrl}${IMAGES.path}/`)).toBe(true);
    expect(r.proposal.profile).toMatchObject({ logoWidth: f.logos[0].width, logoHeight: f.logos[0].height });
    const again = await c.ok("POST", "/api/brand/site", { url: `${origin}/` });
    expect(again.proposal.profile.logoUrl).toBe(logo);
    expect((await c.ok("GET", "/api/media?usage=logo")).length).toBe(1);
  });

  it("inline SVG of the header pointing to a symbol of the page (<use href>): drawn with it; a missing symbol sets it aside", async () => {
    pages = {
      "/": html(
        "",
        `<svg style="display:none"><symbol id="mark" viewBox="0 0 10 10"><path fill="#7c3aed" d="M0 0h10v10z"/></symbol></svg><header><a href="/" class="brand"><svg viewBox="0 0 10 10" width="40" height="40"><use href="#mark"/></svg></a></header>`,
      ),
    };
    const f = await read();
    expect(f.logos[0]).toMatchObject({ kind: "inlineSvg", mime: "image/png" });
    expect(dominantColors(decodePng(f.logos[0].data)!)[0].color).toBe("#7c3aed");
    expect(await svgToPng(prepareSvg(`<svg viewBox="0 0 10 10"><use href="#missing"/></svg>`, { page: "<p></p>" }))).toBeNull();
  });

  it("white logo: offered on a dark tile, never preselected on a light palette; preselected on a dark site", async () => {
    pages = { "/": html("", `<header><a href="/" class="logo">${WHITE_LOGO}</a></header>`) };
    const f = await read();
    expect(f.logos[0]).toMatchObject({ kind: "inlineSvg", light: true });
    // A white word mark next to a colored symbol is made for a dark background too; a white square icon is not (it
    // carries its own background); a dark logo is not.
    const wordMark = png(120, 40, (x, y) =>
      x < 30 && y > 5 && y < 35 ? [49, 107, 255, 255] : x > 40 && y > 12 && y < 28 ? [255, 255, 255, 255] : [0, 0, 0, 0],
    );
    expect(madeForDarkBackground(decodePng(wordMark)!)).toBe(true);
    expect(madeForDarkBackground(decodePng(png(64, 64, () => [255, 255, 255, 255]))!)).toBe(false);
    expect(madeForDarkBackground(decodePng(ORANGE_LOGO)!)).toBe(false);
    world = await makeWorld({ ai: new DemoProvider(), deps: { allowPrivateHosts: ALLOW } });
    const c = world.client();
    await c.register("alice@maison-exemple.fr", { name: "Maison" });
    const light = await c.ok("POST", "/api/brand/site", { url: `${origin}/` });
    expect(light.site.palette).toBe(BRAND_PALETTE_DEFAULTS.light);
    expect(light.site.logos[0]).toMatchObject({ kind: "inlineSvg", light: true });
    expect(light.proposal.profile.logoUrl).toBe("");
    pages = { "/": html(`<style>body{background:#0b1120;color:#f9fafb}</style>`, `<header><a href="/" class="logo">${WHITE_LOGO}</a></header>`) };
    const dark = await c.ok("POST", "/api/brand/site", { url: `${origin}/` });
    expect(dark.site.palette).toBe(BRAND_PALETTE_DEFAULTS.dark);
    expect(dark.proposal.profile.logoUrl).toBe(dark.site.logos[0].url);
  });

  it("SVG with external resources: no request leaves, a file of the server is never drawn, scripts removed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "logo-"));
    const local = path.join(dir, "secret.png");
    fs.writeFileSync(local, TEAL_ICON);
    const hostile = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/1999/xlink" viewBox="0 0 100 100" onload="fetch('${origin}/track/onload')">
      <style>@import url(${origin}/track/style.css); .a{fill:url(${origin}/track/paint.svg#p)} @font-face{font-family:f;src:url(${origin}/track/font.woff)}</style>
      <script>fetch("${origin}/track/script")</script>
      <image href="${origin}/track/image.png" width="100" height="100"/>
      <image x:href="${origin}/track/xlink.png" width="100" height="100"/>
      <image href="${local}" width="100" height="100"/>
      <image href="file://${local}" width="100" height="100"/>
      <use href="${origin}/track/use.svg#a"/>
      <feImage href="${origin}/track/filter.png"/>
      <rect class="a" x="10" y="10" width="80" height="80" fill="#0d9488" style="stroke:url('${origin}/track/stroke.svg')"/>
    </svg>`;
    pages = {
      "/": html("", `<header><a href="/"><img class="logo" src="/hostile.svg"></a></header>`),
      "/hostile.svg": svg(hostile),
    };
    const f = await read();
    expect(f.logos[0]).toMatchObject({ kind: "header", mime: "image/png" });
    expect(hits.filter((h) => h.startsWith("/track"))).toEqual([]);
    const clean = prepareSvg(hostile)!;
    for (const gone of ["/track/", local, "<script", "onload", "@import"]) expect(clean).not.toContain(gone);
    // The danger is real: drawn without cleaning, the file of the server would appear in the logo.
    const onlyLocal = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><image href="${local}" width="100" height="100"/></svg>`;
    expect(await svgToPng(onlyLocal)).not.toBeNull();
    expect(await svgToPng(prepareSvg(onlyLocal))).toBeNull();
    // An external image still asked for by the drawing: refused.
    expect(
      await svgToPng(
        `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/><image href="https://elsewhere.example/a.png" width="10" height="10"/></svg>`,
      ),
    ).toBeNull();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("giant dimensions: the PNG stays in its box, whatever the declared size", async () => {
    const t = Date.now();
    const big = await svgToPng(
      prepareSvg(`<svg width="100000" height="100000" viewBox="0 0 100000 100000"><rect width="100000" height="50000" fill="#e85d04"/></svg>`),
    );
    const thin = await svgToPng(prepareSvg(`<svg width="1" height="100000"><rect width="1" height="100000" fill="#e85d04"/></svg>`));
    const huge = await svgToPng(prepareSvg(`<svg width="99999999" height="99999999"><rect width="99999999" height="99999999" fill="#e85d04"/></svg>`));
    for (const p of [big, thin, huge]) {
      expect(sizeOf(p!).width).toBeLessThanOrEqual(LOGO_CONVERT.maxWidth);
      expect(sizeOf(p!).height).toBeLessThanOrEqual(LOGO_CONVERT.maxHeight);
      expect(p!.length).toBeLessThanOrEqual(LOGO_CONVERT.maxOutputBytes);
    }
    expect(Date.now() - t).toBeLessThan(3 * LOGO_CONVERT.timeoutMs);
    // Too large to read: refused without being drawn.
    expect(prepareSvg(`<svg>${" ".repeat(LOGO_CONVERT.maxInputBytes)}</svg>`)).toBeNull();
  });

  it("entity bomb and DOCTYPE with declarations: refused before drawing; the reading goes on", async () => {
    const bomb = `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;"><!ENTITY c "&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;"><!ENTITY d "&c;&c;&c;&c;&c;&c;&c;&c;&c;&c;">]><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><desc>&d;</desc><rect width="10" height="10" fill="#e85d04"/></svg>`;
    expect(prepareSvg(bomb)).toBeNull();
    expect(prepareSvg(`<!DOCTYPE svg [<!ATTLIST svg x CDATA "1">]><svg/>`)).toBeNull();
    // A plain DOCTYPE (exported by drawing tools) is only removed.
    expect(prepareSvg(`<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">${SVG_LOGO}`)).not.toContain(
      "DOCTYPE",
    );
    pages = {
      "/": html(`<link rel="apple-touch-icon" href="/apple.png">`, `<header><a href="/"><img class="logo" src="/bomb.svg"></a></header>`),
      "/bomb.svg": svg(bomb),
      "/apple.png": image(TEAL_ICON),
    };
    const f = await read();
    expect(f.logos.map((l) => l.kind)).toEqual(["icon"]);
  });

  it("invalid SVG, empty SVG, a drawing too long: set aside, the reading goes on", async () => {
    expect(await svgToPng(prepareSvg(`<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"></svg`))).toBeNull();
    expect(await svgToPng(prepareSvg(`<svg viewBox="0 0 10 10"></svg>`))).toBeNull();
    expect(await svgToPng(prepareSvg(`<svg viewBox="0 0 100 20"><text>Maison</text></svg>`))).toBeNull();
    expect(await svgToPng(prepareSvg(SVG_LOGO), { timeoutMs: 1 })).toBeNull();
    pages = {
      "/": html(`<link rel="apple-touch-icon" href="/apple.png">`, `<header><a href="/"><img class="logo" src="/broken.svg"></a></header>`),
      "/broken.svg": svg(`<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10" fill="#e85d04"></svg>`),
      "/apple.png": image(TEAL_ICON),
    };
    const f = await read();
    expect(f.logos.map((l) => l.kind)).toEqual(["icon"]);
  });

  it("ICO: kept only with a PNG of at least 64 px inside", async () => {
    const small = png(32, 32, () => [13, 148, 136, 255]);
    const large = png(256, 256, () => [13, 148, 136, 255]);
    expect(icoToPng(ico([small]))).toBeNull();
    expect(icoToPng(Buffer.from("not an icon"))).toBeNull();
    expect(sizeOf(icoToPng(ico([small, large]))!).width).toBe(256);
    pages = { "/": html(`<link rel="icon" href="/favicon.ico">`, "<h1>Bienvenue</h1>"), "/favicon.ico": image(ico([small]), "image/x-icon") };
    expect((await read()).logos).toEqual([]);
    // Without an icon declared, /favicon.ico is tried.
    pages = { "/": html("", "<h1>Bienvenue</h1>"), "/favicon.ico": image(ico([small, large]), "image/vnd.microsoft.icon") };
    const f = await read();
    expect(f.logos[0]).toMatchObject({ kind: "icon", width: 256, mime: "image/png" });
  });
});

describe("protections of every file read with the page", () => {
  it("a stylesheet redirected to a private address is not read; the page still is", async () => {
    pages = {
      "/": html(`<link rel="stylesheet" href="/redirect.css"><meta name="theme-color" content="#0d9488">`, "<h1>Accueil</h1>"),
      "/redirect.css": { status: 302, type: "text/plain", body: "", location: "http://169.254.169.254/latest/meta-data/" },
    };
    const f = await read();
    expect(f.colors[0].value).toBe("#0d9488");
  });

  it("the page redirected to a private address: refused", async () => {
    pages = { "/": { status: 301, type: "text/plain", body: "", location: "http://10.0.0.1/" } };
    await expect(read()).rejects.toThrow();
  });

  it("a stylesheet with another content type is not read; plain HTTP on a host that is not allowed is refused", async () => {
    pages = {
      "/": html(
        `<link rel="stylesheet" href="/fake.css"><link rel="stylesheet" href="${origin.replace("127.0.0.1", "localhost")}/other.css">`,
        "<h1>Accueil</h1>",
      ),
      "/fake.css": { type: "text/html", body: ":root{--brand:#7c3aed}" },
      "/other.css": css(":root{--brand:#7c3aed}"),
    };
    const f = await read();
    expect(f.colors).toEqual([]);
    expect(hits).not.toContain("/other.css");
  });

  it("the number of files read is bounded", async () => {
    const links = Array.from({ length: 20 }, (_, i) => `<link rel="stylesheet" href="/s${i}.css">`).join("");
    pages = { "/": html(links, "<h1>Accueil</h1>") };
    for (let i = 0; i < 20; i++) pages[`/s${i}.css`] = css(`.x${i}{color:#7c3aed}`);
    await read();
    expect(hits.filter((h) => h.endsWith(".css")).length).toBe(SITE_READ.maxStylesheets);
    expect(hits.length).toBeLessThanOrEqual(1 + SITE_READ.maxFiles);
  });
});

describe("palettes: one color, readable everywhere", () => {
  const brands = ["#f46b10", "#ffe01b", "#00264c", "#146ef5", "#0b996e", "#9fdff9", "#d100d1", "#111827"];

  it("every palette, whatever the brand color: buttons readable with white text, links readable on the card, texts readable", () => {
    for (const b of brands)
      for (const p of BRAND_PALETTES) {
        const c = paletteColors(p.id, b)!;
        expect(contrast("#ffffff", c.accent), `${p.id} ${b}`).toBeGreaterThanOrEqual(BRAND_PALETTE_DEFAULTS.accentContrast);
        expect(contrast(c.accent, c.card), `${p.id} ${b}`).toBeGreaterThanOrEqual(BRAND_PALETTE_DEFAULTS.accentContrast);
        expect(contrast(c.text, c.card), `${p.id} ${b}`).toBeGreaterThanOrEqual(4.5);
      }
  });

  it("an orange stays orange (never brown): the accent moves as little as needed", () => {
    const accent = paletteColors("clair", "#f46b10")!.accent;
    expect(colorDistance(accent, "#f46b10")).toBeLessThan(8);
    expect(colorDistance(accent, "#9f470c")).toBeGreaterThan(20);
  });

  it("the choice made on the screen is applied with the proposal; a logo that is not proposed is refused", async () => {
    pages = {
      "/": html(`<link rel="stylesheet" href="/a.css">`, `<header><a href="/"><img class="logo" src="/logo.png"></a></header>`),
      "/a.css": css(":root{--primary:#e85d04}.btn{background:#1d4ed8}"),
      "/logo.png": image(ORANGE_LOGO),
    };
    world = await makeWorld({ ai: new DemoProvider(), deps: { allowPrivateHosts: ALLOW } });
    const c = world.client();
    await c.register("alice@maison-exemple.fr", { name: "Maison" });
    const r = await c.ok("POST", "/api/brand/site", { url: `${origin}/` });
    expect(r.site.colors.length).toBeGreaterThanOrEqual(2);
    expect(r.site.palette).toBe(BRAND_PALETTE_DEFAULTS.light);
    expect((await c.post("/api/brand/proposal/accept", { choice: { logoUrl: "https://elsewhere.example/logo.png" } })).status).toBe(400);
    const second = r.site.colors[1].value;
    const after = await c.ok("POST", "/api/brand/proposal/accept", { choice: { brandColor: second, palette: "sombre", logoUrl: "" } });
    expect(after.profile.colors).toEqual(paletteColors("sombre", second));
    expect(after.profile.logoUrl).toBe("");
    // A saved brand keeps its colors: the gallery only computes, it never changes the brand.
    const saved = (await c.ok("GET", "/api/brand")).profile;
    await c.ok("GET", "/api/brand/styles?accent=%23123456");
    expect((await c.ok("GET", "/api/brand")).profile).toEqual(saved);
  });
});

describe("reading colors without a CSS engine or an image library", () => {
  it("color syntaxes: hex, rgb, hsl, oklch, theme variables without function", () => {
    expect(parseColorToken("#F60")).toBe("#ff6600");
    expect(parseColorToken("rgb(20 110 245 / 90%)")).toBe("#146ef5");
    expect(parseColorToken("rgba(20,110,245,0.2)")).toBe("");
    expect(parseColorToken("hsl(24, 91%, 51%)")).toBe(parseColorToken("hsl(24deg 91% 51%)"));
    expect(colorDistance(parseColorToken("oklch(0.627 0.258 29.23)"), "#ff0000")).toBeLessThan(3);
    expect(parseColorToken("18, 52, 86", true)).toBe("#123456");
    expect(parseColorToken("221 83% 53%", true)).toBe(parseColorToken("hsl(221 83% 53%)"));
    const { signals } = cssSignals([":root{--base:#0b996e;--brand-color:var(--base)}"]);
    expect(signals.find((s) => s.kind === "cssVariable")?.color).toBe("#0b996e");
  });

  it("PNG decoded (filters, transparency): the dominant colored tone, grays aside; SVG fills counted", () => {
    const px = decodePng(ORANGE_LOGO)!;
    expect(px).toMatchObject({ width: 120, height: 40 });
    expect(dominantColors(px)[0].color).toBe("#e85d04");
    expect(decodePng(Buffer.from("not a png"))).toBeNull();
    expect(svgColors(`<svg><path fill="#20354c"/><path fill="#f46b10"/><path fill="#f4b454"/></svg>`)[0].color).toBe("#f46b10");
  });
});
