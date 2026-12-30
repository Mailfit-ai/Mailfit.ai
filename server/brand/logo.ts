import { LOGO_READ } from "../../shared/config.js";

// Where the logo of a home page can be: candidates in order of confidence, as addresses to download (or an inline
// SVG, read for its colors only). Read as text: no script runs, lazy loading and image optimizers are resolved
// from the attributes.

export type LogoKind = "header" | "inlineSvg" | "icon" | "manifest" | "share";

export interface LogoSource {
  kind: LogoKind;
  // Absolute address, or a data: address of an image inlined in the page.
  url: string;
  // Inline SVG markup (kind inlineSvg).
  svg?: string;
  // Declared size of an icon (0 when unknown).
  size?: number;
  // An icon in SVG or .ico: tried after the icons in PNG (those of the manifest included).
  fallback?: boolean;
}

export function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

export const attr = (tag: string, name: string): string =>
  decodeEntities(tag.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"))?.slice(2).find((x) => x !== undefined) ?? "").trim();

export function absoluteUrl(href: string, base: string): string {
  try {
    const u = new URL(href, base);
    return u.protocol === "http:" || u.protocol === "https:" || u.protocol === "data:" ? u.toString() : "";
  } catch {
    return "";
  }
}

// The original image behind an optimizer (/_next/image?url=..., /cdn-cgi/image/<options>/<path>...).
export function unwrapOptimizer(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  for (const o of LOGO_READ.optimizerParams) {
    const inner = u.pathname.endsWith(o.path) ? u.searchParams.get(o.param) : null;
    if (inner) return absoluteUrl(inner, u.origin + "/") || url;
  }
  for (const prefix of LOGO_READ.optimizerPrefixes) {
    const i = u.pathname.indexOf(prefix);
    if (i < 0) continue;
    const rest = u.pathname.slice(i + prefix.length).split("/").slice(1).join("/");
    if (rest) return absoluteUrl(/^https?:/.test(rest) ? rest : `/${rest}`, u.origin + "/") || url;
  }
  return url;
}

// The best entry of a srcset: the smallest width at least LOGO_READ.srcsetTargetWidth, else the largest.
function pickSrcset(srcset: string): string {
  const entries = srcset
    .split(/,\s+(?=\S)/)
    .map((e) => e.trim().split(/\s+/))
    .filter((e) => e[0])
    .map(([u, d = "1x"]) => ({ u, w: d.endsWith("w") ? parseFloat(d) : d.endsWith("x") ? parseFloat(d) * 200 : 200 }));
  if (!entries.length) return "";
  const enough = entries.filter((e) => e.w >= LOGO_READ.srcsetTargetWidth).sort((a, b) => a.w - b.w);
  return (enough[0] ?? entries.sort((a, b) => b.w - a.w)[0]).u;
}

const placeholder = (u: string) => !u || /^data:(?!image\/(png|jpe?g|gif|svg\+xml))/i.test(u) || /^data:image\/svg\+xml/i.test(u) || /blank|spacer|placeholder|lazy\.|transparent\.(gif|png)/i.test(u);

// Real address of an <img>: lazy attributes first (the src is then often a placeholder), then srcset, then src.
export function imageAddress(tag: string, base: string): string {
  const options = [
    ...LOGO_READ.lazySrcset.map((a) => pickSrcset(attr(tag, a))),
    ...LOGO_READ.lazySrc.map((a) => attr(tag, a)),
    pickSrcset(attr(tag, "srcset")),
    attr(tag, "src"),
  ];
  const chosen = options.find((u) => u && !placeholder(u)) ?? "";
  if (/^data:/i.test(chosen)) return chosen;
  const abs = absoluteUrl(chosen, base);
  return abs ? unwrapOptimizer(abs) : "";
}

// The header of the page: <header>; without one, from the start of the body to the end of the first <nav> (a logo
// often sits just before it), at least the first characters of the body.
function headerRange(html: string): [number, number] {
  const lower = html.toLowerCase();
  const open = html.search(/<header\b/i);
  if (open >= 0) {
    const close = lower.indexOf("</header>", open);
    return [open, close > 0 ? close : open + LOGO_READ.headerFallbackChars];
  }
  const body = Math.max(0, html.search(/<body\b/i));
  const nav = lower.indexOf("</nav>", body);
  return [body, Math.max(nav, body + LOGO_READ.headerFallbackChars)];
}

// The opening tags just around a position (parent link, container): their classes say "logo" too.
function parentTags(html: string, pos: number): string[] {
  const before = html.slice(Math.max(0, pos - 600), pos);
  return [...before.matchAll(/<(a|div|span|figure|picture|h1|p|li)\b[^>]*>/gi)].slice(-2).map((m) => m[0]);
}

function isHome(href: string, base: string): boolean {
  if (!href) return false;
  try {
    const u = new URL(href, base);
    const b = new URL(base);
    return u.host === b.host && /^\/?([a-z]{2}(-[a-z]{2})?\/?)?$/i.test(u.pathname) && !u.search;
  } catch {
    return false;
  }
}

const KEYWORDS = new RegExp(LOGO_READ.keywords, "i");
const EXCLUDED = new RegExp(LOGO_READ.excluded, "i");

function siteWords(siteName: string, base: string): string[] {
  const host = (() => {
    try {
      return new URL(base).hostname.replace(/^www\./, "").split(".")[0];
    } catch {
      return "";
    }
  })();
  return [siteName, host]
    .map((w) => w.toLowerCase().replace(/[^a-z0-9]/g, ""))
    .filter((w) => w.length >= 3);
}

function score(html: string, pos: number, tag: string, url: string, range: [number, number], base: string, words: string[]): number {
  const P = LOGO_READ.points;
  const parents = parentTags(html, pos);
  // The element's own attributes (and its parents') say "logo"; an address saying it is a weaker sign (a list of
  // customers' logos says it too).
  const file = url.startsWith("data:") ? "" : (url.split("?")[0].split("/").pop() ?? "");
  const own = `${attr(tag, "class")} ${attr(tag, "id")} ${attr(tag, "alt")} ${attr(tag, "aria-label")} ${parents.map((p) => `${attr(p, "class")} ${attr(p, "id")} ${attr(p, "aria-label")}`).join(" ")}`;
  const signs = `${own} ${url}`;
  let s = 0;
  if (pos >= range[0] && pos <= range[1]) s += P.inHeader;
  if (KEYWORDS.test(own)) s += P.keyword;
  else if (/logo/i.test(file)) s += P.keywordInAddress;
  if (parents.some((p) => /^<a\b/i.test(p) && isHome(attr(p, "href"), base))) s += P.homeLink;
  const flat = `${own} ${file}`.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (words.some((w) => flat.includes(w))) s += P.siteName;
  if (EXCLUDED.test(signs)) s += P.excluded;
  return s;
}

function iconSize(tag: string): number {
  const sizes = attr(tag, "sizes")
    .split(/\s+/)
    .map((s) => parseInt(s, 10))
    .filter((n) => n > 0);
  return sizes.length ? Math.max(...sizes) : 0;
}

// Candidates of the page, by order of confidence. The manifest's icons are added by the caller once it is read.
export function logoSources(html: string, base: string, siteName: string): { sources: LogoSource[]; manifestUrl: string } {
  const range = headerRange(html);
  const words = siteWords(siteName, base);
  const images: { url: string; score: number; pos: number }[] = [];
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
    const pos = m.index ?? 0;
    const url = imageAddress(m[0], base);
    if (!url) continue;
    const s = score(html, pos, m[0], url, range, base, words);
    if (s >= LOGO_READ.minScore) images.push({ url, score: s, pos });
  }
  images.sort((a, b) => b.score - a.score || a.pos - b.pos);
  const svgs: LogoSource[] = [];
  const header = html.slice(range[0], range[1]);
  for (const m of header.matchAll(/<svg\b[\s\S]*?<\/svg>/gi)) {
    const pos = range[0] + (m.index ?? 0);
    if (score(html, pos, m[0].slice(0, m[0].indexOf(">") + 1), "", range, base, words) - LOGO_READ.points.inHeader >= LOGO_READ.points.homeLink) {
      svgs.push({ kind: "inlineSvg", url: "", svg: m[0].slice(0, 200_000) });
      break;
    }
  }
  const links = [...html.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0]);
  const declared = links
    .filter((t) => /(^|\s)(apple-touch-icon(-precomposed)?|icon)(\s|$)/i.test(attr(t, "rel")) && attr(t, "href"))
    .map((t) => {
      const url = absoluteUrl(attr(t, "href"), base);
      const path = url.split(/[?#]/)[0];
      return {
        apple: /apple/i.test(attr(t, "rel")),
        size: iconSize(t),
        url,
        svg: /svg/i.test(attr(t, "type")) || /\.svg$/i.test(path),
        ico: /icon$/i.test(attr(t, "type")) || /\.ico$/i.test(path),
      };
    })
    .filter((i) => i.url);
  // Images of at least LOGO_READ.iconMinSize first, then the icons in SVG (drawn at the size wanted), then the .ico
  // (kept only if they hold a large enough PNG).
  const icons = declared
    .filter((i) => !i.svg && !i.ico && (i.apple || i.size >= LOGO_READ.iconMinSize))
    .sort((a, b) => Number(b.apple) - Number(a.apple) || b.size - a.size);
  const sources: LogoSource[] = [
    ...images.map((i) => ({ kind: "header" as const, url: i.url })),
    ...svgs,
    ...icons.map((i) => ({ kind: "icon" as const, url: i.url, size: i.size })),
  ];
  if (!icons.some((i) => i.size >= LOGO_READ.iconMinSize || i.size === 0)) sources.push({ kind: "icon", url: absoluteUrl(LOGO_READ.defaultIconPath, base) });
  sources.push(...declared.filter((i) => i.svg).map((i) => ({ kind: "icon" as const, url: i.url, fallback: true })));
  const icos = declared.filter((i) => i.ico && !i.svg);
  sources.push(...(icos.length ? icos : [{ url: absoluteUrl(LOGO_READ.defaultIcoPath, base) }]).map((i) => ({ kind: "icon" as const, url: i.url, fallback: true })));
  const manifest = links.find((t) => /(^|\s)manifest(\s|$)/i.test(attr(t, "rel")));
  const og = html.match(/<meta\b[^>]*(?:property|name)\s*=\s*["']og:image["'][^>]*>/i)?.[0];
  if (og && attr(og, "content")) sources.push({ kind: "share", url: absoluteUrl(attr(og, "content"), base) });
  return { sources: sources.filter((s) => s.url || s.svg), manifestUrl: manifest ? absoluteUrl(attr(manifest, "href"), base) : "" };
}

// Icons of a web manifest (largest first, at least LOGO_READ.iconMinSize, never SVG), and its theme color.
export function manifestIcons(json: string, base: string): { icons: LogoSource[]; themeColor: string } {
  try {
    const m = JSON.parse(json) as { icons?: { src?: string; sizes?: string; type?: string }[]; theme_color?: string };
    const icons = (Array.isArray(m.icons) ? m.icons : [])
      .map((i) => ({ url: absoluteUrl(String(i.src ?? ""), base), size: Math.max(0, ...String(i.sizes ?? "").split(/\s+/).map((s) => parseInt(s, 10) || 0)), svg: /svg/i.test(String(i.type ?? "")) || /\.svg($|\?)/i.test(String(i.src ?? "")) }))
      .filter((i) => i.url && !i.svg && i.size >= LOGO_READ.iconMinSize)
      .sort((a, b) => b.size - a.size)
      .map((i) => ({ kind: "manifest" as const, url: i.url, size: i.size }));
    return { icons, themeColor: typeof m.theme_color === "string" ? m.theme_color : "" };
  } catch {
    return { icons: [], themeColor: "" };
  }
}
