import http from "node:http";
import https from "node:https";
import { BRAND_COLOR_SIGNALS, IMAGES, LOGO_READ, SITE_READ } from "../../shared/config.js";
import { SITE_READ_TEXT } from "../../shared/messages.js";
import { BlockedHostError, assertPublicHost, safeLookup } from "../security/hosts.js";
import { sniffImage, type ImageInfo } from "../media/sniff.js";
import { htmlToText } from "./extract.js";
import { isDark } from "./colors.js";
import { cssSignals, parseColorToken } from "./css.js";
import { rankBrandColors, type ColorCandidate } from "./color-candidates.js";
import { decodePng, dominantColors, madeForDarkBackground, svgColors } from "./image-colors.js";
import { absoluteUrl, attr, decodeEntities, logoSources, manifestIcons, type LogoKind } from "./logo.js";
import { icoToPng, isIco, prepareSvg, svgToPng } from "./svg-logo.js";

// Reads the home page of the client's website, to suggest a brand when no past newsletter is available.
// Protections, for the page and every file read with it: http(s) only (HTTPS for the files), no internal address
// (checked before AND on each connection, redirects included), bounded timeout, size and number of files, content
// type checked, no cookies, no script executed.

// Languages: the reason is read in the request language when the error occurs (SITE_READ_TEXT).
class SiteReadError extends Error {}

interface FetchedFile {
  url: string;
  body: Buffer;
  contentType: string;
}

type FileKind = keyof typeof SITE_READ.contentTypes | "page";

interface FetchOptions {
  maxBytes: number;
  accept: string;
  // Files other than the page: HTTPS only (except an explicitly allowed development host), content type checked,
  // and a file larger than maxBytes is refused, never cut (a cut image or stylesheet would be read wrong).
  kind: FileKind;
}

function getOnce(url: URL, allow: string[], o: FetchOptions): Promise<{ status: number; location?: string; body: Buffer; contentType: string }> {
  const lib = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.get(
      url,
      {
        lookup: safeLookup(allow) as any,
        headers: { "user-agent": SITE_READ.userAgent, accept: o.accept, "accept-language": "fr,en;q=0.8" },
        timeout: SITE_READ.timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const contentType = String(res.headers["content-type"] ?? "").toLowerCase();
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          return resolve({ status, location: String(res.headers.location), body: Buffer.alloc(0), contentType });
        }
        const refuse = o.kind !== "page";
        if (refuse && Number(res.headers["content-length"] ?? 0) > o.maxBytes) {
          res.destroy();
          return reject(new SiteReadError(SITE_READ_TEXT.tooLarge));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > o.maxBytes) {
            res.destroy();
            // The page: keep the beginning and cut. Any other file: refused.
            if (refuse) return reject(new SiteReadError(SITE_READ_TEXT.tooLarge));
            chunks.push(c.subarray(0, Math.max(0, c.length - (size - o.maxBytes))));
            return resolve({ status, body: Buffer.concat(chunks), contentType });
          }
          chunks.push(c);
        });
        res.on("end", () => resolve({ status, body: Buffer.concat(chunks), contentType }));
        res.on("error", reject);
      },
    );
    // Overall timeout, on top of the socket idle timeout.
    const timer = setTimeout(() => req.destroy(new SiteReadError(SITE_READ_TEXT.timeout)), SITE_READ.timeoutMs);
    req.on("timeout", () => req.destroy(new SiteReadError(SITE_READ_TEXT.timeout)));
    req.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    req.on("close", () => clearTimeout(timer));
  });
}

async function fetchFile(raw: string, allow: string[], o: FetchOptions): Promise<FetchedFile> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SiteReadError(SITE_READ_TEXT.invalidUrl);
  }
  for (let hop = 0; hop <= SITE_READ.maxRedirects; hop++) {
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new SiteReadError(SITE_READ_TEXT.protocol);
    if (o.kind !== "page" && url.protocol !== "https:" && !allow.includes(url.hostname)) throw new SiteReadError(SITE_READ_TEXT.protocol);
    if (url.username || url.password) throw new SiteReadError(SITE_READ_TEXT.refused);
    try {
      await assertPublicHost(url.hostname, allow);
      const res = await getOnce(url, allow, o);
      if (res.location) {
        url = new URL(res.location, url);
        continue;
      }
      if (res.status < 200 || res.status >= 300) throw new SiteReadError(SITE_READ_TEXT.http.replace("{status}", String(res.status)));
      if (o.kind !== "page" && !SITE_READ.contentTypes[o.kind].some((t) => res.contentType.startsWith(t))) throw new SiteReadError(SITE_READ_TEXT.wrongType);
      return { url: url.toString(), body: res.body, contentType: res.contentType };
    } catch (e) {
      if (e instanceof BlockedHostError || (e as Error).name === "BlockedHostError") throw new SiteReadError(SITE_READ_TEXT.internal);
      if (e instanceof SiteReadError) throw e;
      throw new SiteReadError(SITE_READ_TEXT.connection.replace("{code}", (e as NodeJS.ErrnoException).code ?? "?"));
    }
  }
  throw new SiteReadError(SITE_READ_TEXT.redirects);
}

// Budget of one reading: number of files and duration, shared by every download after the page.
class Budget {
  private files = 0;
  private readonly end = Date.now() + SITE_READ.totalMs;
  take(): boolean {
    if (this.files >= SITE_READ.maxFiles || Date.now() > this.end) return false;
    this.files++;
    return true;
  }
}

// A few files at a time, in order; a file that fails is skipped.
async function inBatches<T, R>(items: T[], run: (item: T) => Promise<R | null>): Promise<(R | null)[]> {
  const out: (R | null)[] = [];
  for (let i = 0; i < items.length; i += SITE_READ.parallel) out.push(...(await Promise.all(items.slice(i, i + SITE_READ.parallel).map((x) => run(x).catch(() => null)))));
  return out;
}

// ---------- Extraction ----------

interface LogoFile {
  kind: LogoKind;
  url: string;
  data: Buffer;
  mime: ImageInfo["mime"];
  width: number;
  height: number;
  // Made for a dark background (white or very light): shown on a dark tile, preselected only on a dark palette.
  light: boolean;
}

export interface SiteFacts {
  url: string;
  title: string;
  description: string;
  siteName: string;
  // Brand color candidates, the most likely first (empty: a black and white site).
  colors: ColorCandidate[];
  // The page has a dark background (a dark palette suits it).
  darkPage: boolean;
  // Logos ready to be copied into the images (PNG, JPEG or GIF checked on their bytes; an SVG or an .ico turned
  // into a PNG), the most likely first, without duplicates.
  logos: LogoFile[];
  fontFamily: string;
  text: string;
}

function metaContent(html: string, key: string): string {
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const t = m[0];
    if ([attr(t, "name"), attr(t, "property")].some((v) => v.toLowerCase() === key)) return attr(t, "content");
  }
  return "";
}

function fontOf(html: string, css: string): string {
  const counts = new Map<string, number>();
  for (const f of css.matchAll(/font-family\s*:\s*([^;}"]+)/gi)) {
    const v = f[1].trim().replace(/\s*!important/, "");
    if (/var\(|inherit|initial|monospace/i.test(v)) continue;
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  const googleFont = html.match(/fonts\.googleapis\.com\/css2?\?family=([^"&:]+)/i)?.[1]?.replace(/\+/g, " ") ?? "";
  return (googleFont || [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0] || "").replace(/["']/g, "").slice(0, 120);
}

function dataUriImage(url: string): Buffer | null {
  const m = url.match(/^data:image\/(png|jpe?g|gif|svg\+xml)(;base64)?,(.*)$/is);
  if (!m) return null;
  const data = m[2] ? Buffer.from(m[3], "base64") : Buffer.from(decodeURIComponent(m[3]), "utf8");
  return data.length <= SITE_READ.imageMaxBytes ? data : null;
}

const isSvg = (b: Buffer) => /^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!doctype svg[^>]*>\s*)?<svg\b/i.test(b.subarray(0, 2048).toString("utf8"));

// Reads the home page, then its stylesheets, its manifest and its logo candidates: colors ranked by signals,
// logos checked on their bytes.
export async function readSite(url: string, allow: string[] = []): Promise<SiteFacts> {
  const page = await fetchFile(url, allow, { maxBytes: SITE_READ.maxBytes, accept: "text/html,application/xhtml+xml", kind: "page" });
  const html = page.body.toString("utf8");
  if (!/html/i.test(page.contentType) && !/<html/i.test(html)) throw new SiteReadError(SITE_READ_TEXT.notHtml);
  const base = absoluteUrl(attr(html.match(/<base\b[^>]*>/i)?.[0] ?? "", "href"), page.url) || page.url;
  const budget = new Budget();
  const get = (u: string, kind: FileKind, maxBytes: number, accept: string) =>
    budget.take() ? fetchFile(u, allow, { maxBytes, accept, kind }) : Promise.reject(new SiteReadError(SITE_READ_TEXT.timeout));

  // Stylesheets: any public host (a CDN), except fonts and third-party widgets.
  const ignoredName = new RegExp(BRAND_COLOR_SIGNALS.ignoredNames, "i");
  const sheetUrls = [...html.matchAll(/<link\b[^>]*>/gi)]
    .map((m) => m[0])
    .filter((t) => /(^|\s)stylesheet(\s|$)/i.test(attr(t, "rel")) && attr(t, "href") && !/print/i.test(attr(t, "media")))
    .map((t) => absoluteUrl(attr(t, "href"), base))
    .filter((u) => u.startsWith("http") && !(SITE_READ.ignoredStylesheetHosts as readonly string[]).includes(new URL(u).hostname) && !ignoredName.test(new URL(u).pathname))
    .slice(0, SITE_READ.maxStylesheets);
  const sheets = (await inBatches(sheetUrls, (u) => get(u, "stylesheet", SITE_READ.stylesheetMaxBytes, "text/css"))).filter((f): f is FetchedFile => !!f).map((f) => f.body.toString("utf8"));
  const pageStyles = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]);
  // Inline styles of buttons and links count as button and link rules.
  const inline = [...html.matchAll(/<(a|button)\b[^>]*\sstyle\s*=\s*"([^"]*)"[^>]*>/gi)]
    .map((m) => `${m[1].toLowerCase() === "button" || /btn|button|cta/i.test(attr(m[0], "class")) ? "button" : "a"}{${decodeEntities(m[2])}}`)
    .join("\n");
  const { signals, pageBackground } = cssSignals([...pageStyles, inline, ...sheets]);

  const theme = parseColorToken(metaContent(html, "theme-color"));
  if (theme) signals.push({ color: theme, kind: "themeColor", factor: 1 });
  const siteName = (metaContent(html, "og:site_name") || metaContent(html, "application-name")).slice(0, 120);
  const found = logoSources(html, base, siteName);
  const sources = [...found.sources];
  if (found.manifestUrl.startsWith("http")) {
    const manifest = await get(found.manifestUrl, "manifest", SITE_READ.manifestMaxBytes, "application/manifest+json,application/json").catch(() => null);
    if (manifest) {
      const m = manifestIcons(manifest.body.toString("utf8"), manifest.url);
      const color = parseColorToken(m.themeColor);
      if (color) signals.push({ color, kind: "themeColor", factor: 1 });
      // Manifest icons come after the page's icons in PNG, before the icons in SVG or .ico and the share image.
      const after = sources.findIndex((s) => s.kind === "share" || s.fallback);
      sources.splice(after < 0 ? sources.length : after, 0, ...m.icons);
    }
  }

  // Logos: downloaded in order of confidence until LOGO_READ.maxKept are usable. The first logo read and the first
  // icon read give their colors. An SVG (file or markup of the header) is drawn into a PNG, an .ico gives its PNG.
  const darkPage = !!pageBackground && isDark(pageBackground);
  const logos: LogoFile[] = [];
  let logoRead = false;
  let iconRead = false;
  const addColors = (colors: { color: string; share: number }[], kind: "logo" | "icon") =>
    colors.forEach((c, i) => signals.push({ color: c.color, kind, factor: i === 0 ? 1 : 0.5 }));
  const seen = new Set<string>();
  let downloads = 0;
  for (const src of sources) {
    if (logos.length >= LOGO_READ.maxKept) break;
    const isLogo = src.kind === "header" || src.kind === "inlineSvg";
    let data: Buffer | null = null;
    let at = src.url;
    if (src.svg) data = Buffer.from(src.svg, "utf8");
    else {
      if (seen.has(src.url) || downloads >= LOGO_READ.maxDownloads) continue;
      seen.add(src.url);
      data = dataUriImage(src.url);
      if (!data && !src.url.startsWith("data:")) {
        downloads++;
        const f = await get(src.url, "image", SITE_READ.imageMaxBytes, "image/png,image/jpeg,image/gif,image/svg+xml;q=0.8,image/x-icon;q=0.5").catch(() => null);
        if (f) {
          data = f.body;
          at = f.url;
        }
      }
    }
    if (!data) continue;
    if (isSvg(data)) {
      const markup = data.toString("utf8");
      if (isLogo && !logoRead) addColors(svgColors(markup), "logo");
      if (isLogo) logoRead = true;
      // Drawn into a PNG; a drawing that fails sets the candidate aside, never the reading.
      data = await svgToPng(prepareSvg(markup, { page: src.svg ? html : undefined, darkPage })).catch(() => null);
      if (!data) continue;
    } else if (isIco(data)) {
      data = icoToPng(data);
      if (!data) continue;
    }
    const info = sniffImage(data);
    if (!info || !info.width || !info.height || info.width * info.height > IMAGES.maxPixels || data.length > IMAGES.maxBytes) continue;
    const px = info.mime === "image/png" ? decodePng(data) : null;
    // An icon in SVG or .ico, tried late, does not vote on the color: the reading gives the same color with or without it.
    const kindOfColor = isLogo ? (logoRead ? null : "logo") : iconRead || src.fallback ? null : "icon";
    if (kindOfColor) {
      if (px) addColors(dominantColors(px), kindOfColor);
      if (kindOfColor === "logo") logoRead = true;
      else iconRead = true;
    }
    const light = !!px && madeForDarkBackground(px);
    if (logos.some((l) => l.data.equals(data))) continue;
    if (src.kind !== "share" || logos.length === 0) logos.push({ kind: src.kind, url: at, data, mime: info.mime, width: info.width, height: info.height, light });
  }

  const allCss = [...pageStyles, ...sheets].join("\n");
  const body = html.replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<noscript[\s\S]*?<\/noscript>/gi, "").replace(/<svg[\s\S]*?<\/svg>/gi, "").replace(/<nav[\s\S]*?<\/nav>/gi, "");
  return {
    url: page.url,
    title: htmlToText(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "").slice(0, 200),
    description: (metaContent(html, "description") || metaContent(html, "og:description")).slice(0, 400),
    siteName,
    colors: rankBrandColors(signals),
    darkPage,
    logos,
    fontFamily: fontOf(html, allCss),
    text: htmlToText(body).slice(0, SITE_READ.textChars),
  };
}

// Domain suggested for reading the site: the one of an email address, except a consumer mail provider.
export function domainOfEmail(email: string | null | undefined): string {
  return String(email ?? "").split("@")[1]?.trim().toLowerCase() ?? "";
}

export function isConsumerDomain(domain: string): boolean {
  const d = domain.toLowerCase().replace(/^www\./, "");
  return (SITE_READ.consumerDomains as readonly string[]).some((c) => d === c || d.endsWith(`.${c}`));
}
