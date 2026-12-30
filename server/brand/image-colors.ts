import zlib from "node:zlib";
import { BRAND_COLOR_SIGNALS, LOGO_CONVERT } from "../../shared/config.js";
import { chromaLightness, toHex } from "./colors.js";
import { allColors, firstColor } from "./css.js";

// Colors of a logo or an icon, read on the image itself: PNG decoded here (zlib only, no dependency), SVG read as
// text (its fill and stroke colors). JPEG and GIF are kept as logos but not read (decoding them would need a library).

interface Pixels {
  width: number;
  height: number;
  // RGBA, 4 bytes per pixel.
  data: Uint8Array;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

// PNG, non interlaced, every color type, bit depth 8 (and 1, 2, 4 for palettes and grays). null otherwise.
export function decodePng(buf: Buffer): Pixels | null {
  if (buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  let pos = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let type = 0;
  let interlace = 0;
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;
  const idat: Buffer[] = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const name = buf.toString("latin1", pos + 4, pos + 8);
    const body = buf.subarray(pos + 8, pos + 8 + len);
    if (name === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      depth = body[8];
      type = body[9];
      interlace = body[12];
    } else if (name === "PLTE") palette = body;
    else if (name === "tRNS") trns = body;
    else if (name === "IDAT") idat.push(body);
    else if (name === "IEND") break;
    pos += 12 + len;
  }
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[type];
  if (!width || !height || !channels || interlace || width * height > BRAND_COLOR_SIGNALS.maxDecodedPixels) return null;
  if (depth !== 8 && !((type === 3 || type === 0) && [1, 2, 4].includes(depth))) return null;
  const bpp = Math.max(1, (channels * depth) / 8);
  const stride = Math.ceil((width * channels * depth) / 8);
  let raw: Buffer;
  try {
    raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: (stride + 1) * height });
  } catch {
    return null;
  }
  if (raw.length < (stride + 1) * height) return null;
  const out = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = new Uint8Array(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? line[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      const add = filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : filter === 4 ? paeth(a, b, c) : 0;
      line[i] = (line[i] + add) & 255;
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const sample = (k: number) => {
        if (depth === 8) return line[x * channels + k];
        const bit = x * depth;
        return (line[bit >> 3] >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
      };
      if (type === 3) {
        const idx = sample(0);
        out.set([palette?.[idx * 3] ?? 0, palette?.[idx * 3 + 1] ?? 0, palette?.[idx * 3 + 2] ?? 0, trns && idx < trns.length ? trns[idx] : 255], o);
      } else if (type === 0 || type === 4) {
        const g = depth === 8 ? sample(0) : Math.round((sample(0) * 255) / ((1 << depth) - 1));
        out.set([g, g, g, type === 4 ? sample(1) : 255], o);
      } else out.set([sample(0), sample(1), sample(2), type === 6 ? sample(3) : 255], o);
    }
    prev = line;
  }
  return { width, height, data: out };
}

const S = BRAND_COLOR_SIGNALS;

function colored(hex: string): boolean {
  const { chroma, lightness } = chromaLightness(hex);
  return chroma >= S.minChroma && lightness >= S.minLightness && lightness <= S.maxLightness;
}

// Dominant colored tones of an image: opaque pixels grouped by 5 bits per channel; grays, whites and blacks set aside.
// The share is counted on all the opaque pixels (a black word mark with an orange symbol gives the orange).
export function dominantColors(px: Pixels): { color: string; share: number }[] {
  const buckets = new Map<number, { n: number; r: number; g: number; b: number }>();
  let opaque = 0;
  for (let i = 0; i < px.data.length; i += 4) {
    if (px.data[i + 3] < 128) continue;
    opaque++;
    const [r, g, b] = [px.data[i], px.data[i + 1], px.data[i + 2]];
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    const e = buckets.get(key) ?? { n: 0, r: 0, g: 0, b: 0 };
    e.n++;
    e.r += r;
    e.g += g;
    e.b += b;
    buckets.set(key, e);
  }
  if (!opaque) return [];
  return [...buckets.entries()]
    .map(([key, e]) => ({ key, n: e.n, color: toHex(e.r / e.n, e.g / e.n, e.b / e.n) }))
    .filter((e) => colored(e.color))
    .sort((a, b) => b.n - a.n || a.key - b.key)
    .slice(0, 2)
    .map((e) => ({ color: e.color, share: e.n / opaque }))
    .filter((e) => e.share >= S.minPixelShare);
}

// A logo made for a dark background: white or very light, with transparency around (an image that fills its whole
// square carries its own background). Mean relative luminance of the opaque pixels (0 black, 1 white) high, or a
// large share of very light opaque pixels (a white word mark next to a colored symbol).
export function madeForDarkBackground(px: Pixels): boolean {
  const L = LOGO_CONVERT;
  const lin = (v: number) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  let sum = 0;
  let opaque = 0;
  let veryLight = 0;
  for (let i = 0; i < px.data.length; i += 4) {
    if (px.data[i + 3] < 128) continue;
    const y = 0.2126 * lin(px.data[i]) + 0.7152 * lin(px.data[i + 1]) + 0.0722 * lin(px.data[i + 2]);
    sum += y;
    opaque++;
    if (y >= L.veryLightLuminance) veryLight++;
  }
  const pixels = px.data.length / 4;
  if (!opaque || 1 - opaque / pixels < L.minTransparentShare) return false;
  return sum / opaque >= L.lightLuminance || veryLight / opaque >= L.veryLightShare;
}

// Colors of an SVG: fill, stroke, stop-color (attributes and styles), counted. The most used colored ones first.
export function svgColors(svg: string): { color: string; share: number }[] {
  const counts = new Map<string, number>();
  let total = 0;
  for (const m of svg.matchAll(/(?:fill|stroke|stop-color)\s*[:=]\s*["']?([^"';>]+)/gi)) {
    const c = firstColor(m[1]) || allColors(m[1])[0] || "";
    if (!c) continue;
    total++;
    if (colored(c)) counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  return [...counts.entries()]
    // Equal counts: the most vivid first (a symbol in the brand color before a dark outline).
    .sort((a, b) => b[1] - a[1] || chromaLightness(b[0]).chroma - chromaLightness(a[0]).chroma || (a[0] < b[0] ? -1 : 1))
    .slice(0, 2)
    .map(([color, n]) => ({ color, share: n / Math.max(1, total) }));
}
