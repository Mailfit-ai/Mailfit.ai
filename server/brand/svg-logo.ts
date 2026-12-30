import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { LOGO_CONVERT } from "../../shared/config.js";
import { sniffImage } from "../media/sniff.js";
import { attr } from "./logo.js";

// A logo found only in SVG (a file, or the markup of the header) or in .ico, turned into a PNG that email clients
// show. The SVG comes from a third party and is treated as hostile:
// - cleaned as text first: no DOCTYPE with declarations, no entity (refused), no script, no foreignObject, no text
//   (no font is loaded, it would be drawn wrong), every address that is not a fragment of the document itself or an
//   inline PNG or JPEG removed (images, uses, styles, stylesheets imported), bounded size;
// - drawn by resvg in a separate process, without system fonts, killed after LOGO_CONVERT.timeoutMs, refused if it
//   still asks for an external image; the size of the PNG is computed before drawing and bounded.

const C = LOGO_CONVERT;
const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";

// Elements of the page that a <use href="#id"> of the logo may point to (a sprite of symbols elsewhere in the page).
const REFERABLE = /^(symbol|g|path|svg|defs|linearGradient|radialGradient|clipPath|mask|pattern|circle|rect|polygon|ellipse|line|polyline)$/i;

// The element of the page with this id, whole (its opening tag to its matching closing tag), or "".
function elementById(html: string, id: string): string {
  if (!/^[A-Za-z][\w.:-]*$/.test(id)) return "";
  const m = new RegExp(`<([A-Za-z][\\w:-]*)\\b[^>]*\\sid\\s*=\\s*["']${id.replace(/[.:]/g, "\\$&")}["'][^>]*>`).exec(html);
  if (!m || !REFERABLE.test(m[1])) return "";
  if (m[0].endsWith("/>")) return m[0];
  const name = m[1];
  const tags = new RegExp(`<(/?)${name}\\b[^>]*?(/?)>`, "gi");
  tags.lastIndex = m.index + m[0].length;
  let depth = 1;
  for (let t = tags.exec(html); t; t = tags.exec(html)) {
    if (t[1]) depth--;
    else if (!t[2]) depth++;
    if (depth === 0) return html.slice(m.index, t.index + t[0].length);
  }
  return "";
}

const hrefAttr = /\s([\w.-]+:)?href\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi;
const fragmentOrInlineImage = (v: string) => /^#/.test(v) || /^data:image\/(png|jpe?g);base64,[A-Za-z0-9+/=\s]*$/i.test(v);

// Adds to the logo the elements of the page its <use> point to, when they are not in it (up to three levels).
function withReferences(svg: string, page: string): string {
  let out = svg;
  for (let level = 0; level < 3; level++) {
    const ids = new Set<string>();
    for (const m of out.matchAll(/<use\b[^>]*>/gi)) {
      const href = attr(m[0], "href") || attr(m[0], "xlink:href");
      if (href.startsWith("#") && !new RegExp(`\\sid\\s*=\\s*["']${href.slice(1).replace(/[.:]/g, "\\$&")}["']`).test(out)) ids.add(href.slice(1));
    }
    const found = [...ids].map((id) => elementById(page, id)).filter(Boolean);
    if (!found.length) break;
    // A symbol or a group of the page goes into <defs>, right after the opening tag of the logo.
    const open = out.indexOf(">", out.search(/<svg\b/i)) + 1;
    out = `${out.slice(0, open)}<defs>${found.join("")}</defs>${out.slice(open)}`;
    if (out.length > C.maxInputBytes) return out;
  }
  return out;
}

// A color written as a utility class of the logo itself (fill-[#333], text-[#0d9488]), never one for dark mode or
// a state (dark:, hover:...).
function classColor(cls: string, prefix: "fill" | "text"): string {
  for (const c of cls.split(/\s+/)) {
    const m = c.match(new RegExp(`^${prefix}-\\[(#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?)\\]$`));
    if (m) return m[1];
  }
  return "";
}

export interface SvgContext {
  // The page the markup comes from: the symbols its <use> point to are taken from it.
  page?: string;
  // The page has a dark background: "currentColor" is then light.
  darkPage?: boolean;
}

// The SVG cleaned and ready to draw, or null when it is refused.
export function prepareSvg(markup: string, ctx: SvgContext = {}): string | null {
  let s = String(markup ?? "");
  if (!s || Buffer.byteLength(s) > C.maxInputBytes) return null;
  // Entities (a few lines can expand to gigabytes) and declarations: refused before anything reads the document.
  if (/<!ENTITY/i.test(s) || /<!DOCTYPE[^>]*\[/i.test(s)) return null;
  s = s.replace(/<!DOCTYPE[^>]*>/gi, "").replace(/<\?xml-stylesheet[^>]*\?>/gi, "");
  if (/<!DOCTYPE|<!ENTITY|<!ATTLIST|<!ELEMENT/i.test(s)) return null;
  // Text needs fonts, which are not loaded: the word would be missing from the logo.
  if (/<(text|tspan|textPath)\b/i.test(s)) return null;
  if (!/<svg\b/i.test(s)) return null;
  if (ctx.page) s = withReferences(s, ctx.page);
  if (Buffer.byteLength(s) > C.maxInputBytes) return null;
  s = s
    .replace(/<script\b[\s\S]*?(<\/script\s*>|$)/gi, "")
    .replace(/<script\b[^>]*\/>/gi, "")
    .replace(/<foreignObject\b[\s\S]*?(<\/foreignObject\s*>|$)/gi, "")
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "");
  // Styles: an escape could hide an address; @import and url() to anything but a fragment are removed.
  for (const m of s.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) if (m[1].includes("\\")) return null;
  for (const m of s.matchAll(/\sstyle\s*=\s*("[^"]*"|'[^']*')/gi)) if (m[1].includes("\\")) return null;
  s = s
    .replace(/@import\b[^;]*;?/gi, "")
    .replace(/url\(\s*(?!['"]?\s*#)[^)]*\)/gi, "none")
    .replace(hrefAttr, (whole, _ns, raw: string) => (fragmentOrInlineImage(raw.replace(/^["']|["']$/g, "").trim()) ? whole : ""));
  // The root element: namespaces (often missing from markup inside a page), and the colors that the site's
  // stylesheets would give it.
  const at = s.search(/<svg\b/i);
  const end = s.indexOf(">", at);
  if (end < 0) return null;
  let root = s.slice(at, end);
  const cls = attr(`${root}>`, "class");
  const add = (name: string, value: string) => {
    if (!new RegExp(`\\s${name.replace(":", "\\:")}\\s*=`, "i").test(root)) root += ` ${name}="${value}"`;
  };
  add("xmlns", SVG_NS);
  if (/xlink:/i.test(s)) add("xmlns:xlink", XLINK_NS);
  const fill = classColor(cls, "fill");
  if (fill) add("fill", fill);
  add("color", classColor(cls, "text") || (ctx.darkPage ? C.currentColor.darkPage : C.currentColor.lightPage));
  return s.slice(0, at) + root + s.slice(end);
}

// Drawing, in a child process: input on stdin, JSON on stdout. No environment, no access to fonts.
const DRAW = `
const o = JSON.parse(process.argv[1]);
const out = (v) => process.stdout.write(JSON.stringify(v));
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c)).on("end", () => {
  try {
    const { Resvg } = require(o.lib);
    const svg = Buffer.concat(chunks);
    const base = { font: { loadSystemFonts: false }, logLevel: "off" };
    const first = new Resvg(svg, base);
    if (first.imagesToResolve().length) return out({ error: "external" });
    const box = first.getBBox();
    if (!box || !(box.width > 0) || !(box.height > 0)) return out({ error: "empty" });
    // Cropped to what is visible, with a small margin; the zoom is computed before anything is drawn.
    const m = Math.max(box.width, box.height) * o.margin;
    const w = box.width + 2 * m;
    const h = box.height + 2 * m;
    const zoom = Math.min(o.maxWidth / w, o.maxHeight / h);
    if (!Number.isFinite(zoom) || zoom <= 0 || w * zoom < o.minSide || h * zoom < o.minSide) return out({ error: "size" });
    const r = new Resvg(svg, { ...base, fitTo: { mode: "zoom", value: zoom } });
    const crop = r.getBBox();
    if (!crop) return out({ error: "empty" });
    crop.x = box.x - m;
    crop.y = box.y - m;
    crop.width = w;
    crop.height = h;
    r.cropByBBox(crop);
    if (r.width * zoom > o.maxWidth + 1 || r.height * zoom > o.maxHeight + 1) return out({ error: "size" });
    const png = r.render().asPng();
    out({ png: png.toString("base64") });
  } catch (e) {
    out({ error: "invalid" });
  }
});
`;

// The drawing library is loaded by the child process only, from its resolved path.
const require = createRequire(import.meta.url);
let resvgPath = "";
function resvg(): string {
  if (!resvgPath) resvgPath = require.resolve("@resvg/resvg-js");
  return resvgPath;
}

export interface DrawOptions {
  // Only for tests: a shorter time limit.
  timeoutMs?: number;
}

// The PNG of a cleaned SVG (prepareSvg), or null: refused, invalid, empty, too long to draw or too large.
export function svgToPng(svg: string | null, options: DrawOptions = {}): Promise<Buffer | null> {
  if (!svg) return Promise.resolve(null);
  const opts = { lib: resvg(), maxWidth: C.maxWidth, maxHeight: C.maxHeight, minSide: C.minSide, margin: C.cropMargin };
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: Buffer | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    const child = spawn(process.execPath, ["-e", DRAW, JSON.stringify(opts)], { env: {}, stdio: ["pipe", "pipe", "ignore"] });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(null);
    }, options.timeoutMs ?? C.timeoutMs);
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on("data", (c: Buffer) => {
      size += c.length;
      // Base64 and JSON around the PNG: a third more.
      if (size > C.maxOutputBytes * 1.5) {
        child.kill("SIGKILL");
        finish(null);
      } else chunks.push(c);
    });
    child.on("error", () => finish(null));
    child.on("close", () => {
      try {
        const r = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { png?: string };
        const png = r.png ? Buffer.from(r.png, "base64") : null;
        const info = png ? sniffImage(png) : null;
        finish(png && info?.mime === "image/png" && png.length <= C.maxOutputBytes && info.width <= C.maxWidth + 1 && info.height <= C.maxHeight + 1 ? png : null);
      } catch {
        finish(null);
      }
    });
    child.stdin.on("error", () => finish(null));
    child.stdin.end(svg);
  });
}

// .ico: reserved 0, type 1, then one 16-byte entry per image (width, height, ..., size, offset).
export const isIco = (b: Buffer) => b.length >= 22 && b.readUInt16LE(0) === 0 && b.readUInt16LE(2) === 1 && b.readUInt16LE(4) > 0;

// The largest PNG image held by an .ico, if it is at least LOGO_CONVERT.icoMinSize wide; null otherwise (an ico of
// bitmaps only, or too small).
export function icoToPng(b: Buffer): Buffer | null {
  if (!isIco(b)) return null;
  const pngs: { png: Buffer; width: number }[] = [];
  const count = Math.min(b.readUInt16LE(4), C.icoMaxEntries);
  for (let i = 0; i < count; i++) {
    const e = 6 + 16 * i;
    if (e + 16 > b.length) break;
    const size = b.readUInt32LE(e + 8);
    const offset = b.readUInt32LE(e + 12);
    if (!size || offset + size > b.length) continue;
    const data = b.subarray(offset, offset + size);
    const info = sniffImage(data);
    if (info?.mime === "image/png") pngs.push({ png: Buffer.from(data), width: info.width });
  }
  const best = pngs.sort((a, z) => z.width - a.width)[0];
  return best && best.width >= C.icoMinSize ? best.png : null;
}
