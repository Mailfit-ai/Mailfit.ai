// Color math: contrast (WCAG) and mixing, to keep an email readable whatever the AI suggests.

function rgb(hex: string): [number, number, number] {
  let h = hex.replace("#", "");
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  const n = parseInt(h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

// Mix from a toward b (t = 0: a; t = 1: b).
export function mix(a: string, b: string, t: number): string {
  const p = rgb(a);
  const q = rgb(b);
  return `#${p.map((v, i) => Math.round(v + (q[i] - v) * t).toString(16).padStart(2, "0")).join("")}`;
}

export function isDark(hex: string): boolean {
  return luminance(hex) < 0.2;
}

// Makes a profile's colors readable: a text color that does not read on its card, or that reuses the accent
// (a frequent AI mistake), falls back to a safe value. Same for borders and the callout box.
export function readableColors<C extends { accent: string; card: string; text: string; textMuted: string; heading: string; border: string; calloutBg: string }>(c: C, fallback: C): C {
  const out = { ...c };
  const same = (x: string, y: string) => x.toLowerCase() === y.toLowerCase();
  if (same(out.text, out.accent) || contrast(out.text, out.card) < 4.5) out.text = contrast(fallback.text, out.card) >= 4.5 ? fallback.text : isDark(out.card) ? "#e5e7eb" : "#1f2937";
  if (same(out.textMuted, out.accent) || contrast(out.textMuted, out.card) < 3) out.textMuted = mix(out.text, out.card, 0.3);
  if (contrast(out.heading, out.card) < 4.5) out.heading = out.text;
  if (same(out.border, out.accent) || same(out.border, out.text)) out.border = mix(out.card, out.text, 0.12);
  if (same(out.calloutBg, out.accent)) out.calloutBg = mix(out.card, out.accent, 0.08);
  return out;
}

export function toHex(r: number, g: number, b: number): string {
  return `#${[r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("")}`;
}

// Chroma (max - min of the channels) and lightness (HSL), from 0 to 1: what tells a gray, a white or a black apart.
export function chromaLightness(hex: string): { chroma: number; lightness: number } {
  const v = rgb(hex).map((x) => x / 255);
  const max = Math.max(...v);
  const min = Math.min(...v);
  return { chroma: max - min, lightness: (max + min) / 2 };
}

// CIE Lab (D65), to measure how close two colors look.
function lab(hex: string): [number, number, number] {
  const [r, g, b] = rgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const x = f((r * 0.4124 + g * 0.3576 + b * 0.1805) / 0.95047);
  const y = f(r * 0.2126 + g * 0.7152 + b * 0.0722);
  const z = f((r * 0.0193 + g * 0.1192 + b * 0.9505) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

export function colorDistance(a: string, b: string): number {
  const p = lab(a);
  const q = lab(b);
  return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
}

// Accent of a palette: the brand color moved just enough (toward black, else toward white) to be readable with white
// button text AND on the card (links). The smallest move wins, so the hue stays: an orange stays orange, never brown.
export function fitAccent(brand: string, card: string, min: number, step: number): string {
  const ok = (c: string) => contrast("#ffffff", c) >= min && contrast(c, card) >= min;
  if (ok(brand)) return brand;
  for (let t = step; t <= 1; t += step) {
    for (const toward of ["#000000", "#ffffff"]) {
      const c = mix(brand, toward, t);
      if (ok(c)) return c;
    }
  }
  return mix(brand, "#000000", 0.5);
}
