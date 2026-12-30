import { BRAND_COLOR_SIGNALS } from "../../shared/config.js";
import { toHex } from "./colors.js";
import type { BrandColorSource } from "../../shared/config.js";

// Colors written in CSS (hex, rgb, hsl, oklch, variables) and the brand signals found in a stylesheet: variables
// named like a brand color, button backgrounds, link colors. No CSS engine: rules are read as text, deterministically.

export interface ColorSignal {
  color: string;
  kind: BrandColorSource;
  // Multiplies the weight of the kind (a variable named --link counts less than --primary).
  factor: number;
}

const HEX = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

function channel(v: string, max = 255): number {
  const s = v.trim();
  return s.endsWith("%") ? (parseFloat(s) / 100) * max : parseFloat(s);
}

function alphaOk(a: string | undefined): boolean {
  if (a === undefined || a.trim() === "") return true;
  return channel(a, 1) >= 0.5;
}

function hslToHex(h: number, s: number, l: number): string {
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return toHex(f(0) * 255, f(8) * 255, f(4) * 255);
}

function oklchToHex(L: number, C: number, H: number): string {
  const a = C * Math.cos((H * Math.PI) / 180);
  const b = C * Math.sin((H * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const lin = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
  const [r, g, bl] = lin.map((c) => {
    const v = Math.max(0, Math.min(1, c));
    return (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055) * 255;
  });
  return toHex(r, g, bl);
}

// One color token: hex, rgb(), hsl(), oklch(). Bare forms (variables of themes): "r, g, b" or "r g b" (0-255) and
// "h s% l%". A transparent color (alpha below 0.5) is not a color here.
export function parseColorToken(raw: string, bare = false): string {
  const v = raw.trim().toLowerCase();
  if (HEX.test(v)) {
    let h = v.slice(1);
    if (h.length === 3 || h.length === 4) h = h.split("").map((c) => c + c).join("");
    if (h.length === 8 && parseInt(h.slice(6), 16) / 255 < 0.5) return "";
    return `#${h.slice(0, 6)}`;
  }
  const fn = v.match(/^(rgba?|hsla?|oklch)\(\s*([^)]*)\)$/);
  if (fn) {
    const [body, alpha] = fn[2].split("/");
    const parts = body.split(/[\s,]+/).filter(Boolean);
    const a = alpha ?? (parts.length === 4 ? parts[3] : undefined);
    if (parts.length < 3 || !alphaOk(a)) return "";
    if (fn[1].startsWith("rgb")) return toHex(channel(parts[0]), channel(parts[1]), channel(parts[2]));
    if (fn[1].startsWith("hsl")) return hslToHex(parseFloat(parts[0]), channel(parts[1], 1), channel(parts[2], 1));
    const L = parts[0].endsWith("%") ? parseFloat(parts[0]) / 100 : parseFloat(parts[0]);
    return oklchToHex(L, parseFloat(parts[1]), parseFloat(parts[2]) || 0);
  }
  if (bare) {
    const rgbBare = v.match(/^(\d{1,3})\s*,?\s+(\d{1,3})\s*,?\s+(\d{1,3})$/) ?? v.match(/^(\d{1,3}),(\d{1,3}),(\d{1,3})$/);
    if (rgbBare) return toHex(Number(rgbBare[1]), Number(rgbBare[2]), Number(rgbBare[3]));
    const hslBare = v.match(/^(-?[\d.]+)(deg)?\s+([\d.]+)%\s+([\d.]+)%$/);
    if (hslBare) return hslToHex(parseFloat(hslBare[1]), parseFloat(hslBare[3]) / 100, parseFloat(hslBare[4]) / 100);
  }
  return "";
}

const TOKEN = /#[0-9a-f]{3,8}\b|(?:rgba?|hsla?|oklch)\([^)]*\)/gi;

// Replaces var(--x, fallback) by the value of the variable (a few levels deep).
function resolveVars(value: string, vars: Map<string, string>, depth = 0): string {
  if (depth > 4 || !value.includes("var(")) return value;
  const out = value.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*(?:\([^()]*\)[^()]*)*))?\)/g, (_, name: string, fallback?: string) => vars.get(name) ?? fallback ?? "");
  return resolveVars(out, vars, depth + 1);
}

// The first color of a value (a gradient gives its first stop), variables resolved.
export function firstColor(value: string, vars: Map<string, string> = new Map()): string {
  const v = resolveVars(value, vars).trim();
  const whole = parseColorToken(v, true);
  if (whole) return whole;
  for (const m of v.matchAll(TOKEN)) {
    const c = parseColorToken(m[0]);
    if (c) return c;
  }
  return "";
}

export function allColors(value: string): string[] {
  return [...value.matchAll(TOKEN)].map((m) => parseColorToken(m[0])).filter(Boolean);
}

interface Rule {
  selector: string;
  decls: [string, string][];
}

// Rules of a stylesheet, as text: the innermost blocks (a rule inside @media is read with its own selector).
function cssRules(css: string): Rule[] {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: Rule[] = [];
  for (const m of clean.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
    const selector = m[1].trim();
    if (!selector || selector.startsWith("@")) continue;
    const decls: [string, string][] = [];
    for (const d of m[2].split(";")) {
      const i = d.indexOf(":");
      if (i > 0) decls.push([d.slice(0, i).trim().toLowerCase(), d.slice(i + 1).replace(/!important/i, "").trim()]);
    }
    rules.push({ selector, decls });
  }
  return rules;
}

const ROOT = /^(:root|html|body|\*|:host)(\s*,\s*(:root|html|body|\*|:host))*$/i;

// Variables: the root definition wins over the others (a dark theme or a component redefining it comes after).
function cssVariables(rules: Rule[]): Map<string, string> {
  const root = new Map<string, string>();
  const other = new Map<string, string>();
  for (const r of rules)
    for (const [k, v] of r.decls) {
      if (!k.startsWith("--")) continue;
      const into = ROOT.test(r.selector) ? root : other;
      if (!into.has(k)) into.set(k, v);
    }
  for (const [k, v] of other) if (!root.has(k)) root.set(k, v);
  return root;
}

const S = BRAND_COLOR_SIGNALS;
const IGNORED = new RegExp(S.ignoredNames, "i");
const BUTTON = new RegExp(S.buttonSelector, "i");
const LINK = new RegExp(S.linkSelector, "i");

function variableFactor(name: string): number {
  const n = name.replace(/^--/, "").toLowerCase();
  if (IGNORED.test(n)) return 0;
  return S.variableNames.find((v) => new RegExp(v.pattern, "i").test(n))?.factor ?? 0;
}

const isBackground = (k: string) => k === "background" || k === "background-color" || k === "background-image";

// Brand signals of a set of stylesheets (the page's <style> blocks and inline styles included by the caller).
export function cssSignals(sheets: string[]): { signals: ColorSignal[]; pageBackground: string } {
  const rules = sheets.flatMap(cssRules);
  const vars = cssVariables(rules);
  const signals: ColorSignal[] = [];
  for (const [name, value] of vars) {
    const factor = variableFactor(name);
    const color = factor ? firstColor(value, vars) : "";
    if (color) signals.push({ color, kind: "cssVariable", factor });
  }
  let pageBackground = "";
  for (const r of rules) {
    const parts = r.selector.split(",").map((p) => p.trim());
    const button = parts.some((p) => BUTTON.test(p) && !IGNORED.test(p));
    const link = parts.some((p) => LINK.test(p) && !IGNORED.test(p));
    for (const [k, v] of r.decls) {
      if (k.startsWith("--")) continue;
      if (button && isBackground(k)) {
        const c = firstColor(v, vars);
        if (c) signals.push({ color: c, kind: "button", factor: 1 });
      } else if (link && k === "color") {
        const c = firstColor(v, vars);
        if (c) signals.push({ color: c, kind: "link", factor: 1 });
      }
      if (!pageBackground && /^(html|body)$/i.test(r.selector) && isBackground(k)) pageBackground = firstColor(v, vars);
      for (const c of allColors(v)) signals.push({ color: c, kind: "frequent", factor: 1 });
    }
  }
  return { signals, pageBackground };
}
