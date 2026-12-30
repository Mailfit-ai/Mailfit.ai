import { BRAND_COLOR_SIGNALS, type BrandColorSource } from "../../shared/config.js";
import { chromaLightness, colorDistance } from "./colors.js";
import type { ColorSignal } from "./css.js";

// The brand color, read from signals and ranked by weight (BRAND_COLOR_SIGNALS). No AI, no randomness: the same
// signals always give the same candidates, in the same order.

export interface ColorCandidate {
  value: string;
  score: number;
  // Where the color was seen, the strongest first.
  sources: BrandColorSource[];
}

const S = BRAND_COLOR_SIGNALS;
const IGNORED_COLORS = new Set<string>(S.ignoredColors);

function usable(s: ColorSignal): boolean {
  const { chroma, lightness } = chromaLightness(s.color);
  if (chroma < S.minChroma || lightness < S.minLightness || lightness > S.maxLightness) return false;
  // A state color of a framework is not a brand, unless the logo or the icon carries it.
  return !IGNORED_COLORS.has(s.color) || s.kind === "logo" || s.kind === "icon";
}

export function rankBrandColors(signals: ColorSignal[]): ColorCandidate[] {
  const kept = signals.filter(usable);
  // Raw weight per exact color: the strongest colors found the groups, then the closest shades join them.
  const raw = new Map<string, number>();
  for (const s of kept) raw.set(s.color, (raw.get(s.color) ?? 0) + S.weights[s.kind] * s.factor);
  const order = [...raw.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([c]) => c);
  const groups: { value: string; members: Set<string> }[] = [];
  for (const c of order) {
    const g = groups.find((x) => colorDistance(x.value, c) < S.sameColorDistance);
    if (g) g.members.add(c);
    else groups.push({ value: c, members: new Set([c]) });
  }
  const ranked = groups.map((g) => {
    const byKind = new Map<BrandColorSource, { n: number; factor: number }>();
    for (const s of kept) {
      if (!g.members.has(s.color)) continue;
      const e = byKind.get(s.kind) ?? { n: 0, factor: 0 };
      e.n++;
      e.factor = Math.max(e.factor, s.factor);
      byKind.set(s.kind, e);
    }
    const parts = [...byKind.entries()].map(([kind, e]) => ({ kind, score: S.weights[kind] * e.factor * Math.min(S.repeatCap, 1 + S.repeatBonus * (e.n - 1)) }));
    parts.sort((a, b) => b.score - a.score || (a.kind < b.kind ? -1 : 1));
    return { value: g.value, score: Math.round(parts.reduce((t, p) => t + p.score, 0) * 100) / 100, sources: parts.map((p) => p.kind) };
  });
  ranked.sort((a, b) => b.score - a.score || (a.value < b.value ? -1 : 1));
  // A color seen only "often" fills the list, never stands before a real signal.
  const strong = ranked.filter((r) => r.sources.some((k) => k !== "frequent"));
  const weak = ranked.filter((r) => r.sources.every((k) => k === "frequent"));
  return [...strong, ...weak].slice(0, S.maxCandidates);
}
