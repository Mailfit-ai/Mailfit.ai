import { BRAND_PALETTE_DEFAULTS, BRAND_PALETTES, type PaletteRecipe } from "../../shared/config.js";
import type { BrandProfile } from "../../shared/types.js";
import { EMPTY_BRAND } from "./defaults.js";
import { contrast, fitAccent, mix, readableColors } from "./colors.js";

// Ready-made palettes (BRAND_PALETTES), computed from one brand color: the same mechanism for the gallery, the
// site reading and the styles. Applied on top of the current profile (name, logo, tone and formulas are kept).

export function paletteIds(): string[] {
  return BRAND_PALETTES.map((p) => p.id);
}

const HEX6 = /^#[0-9a-f]{6}$/i;

function tone(recipe: PaletteRecipe, brand: string): string {
  if (typeof recipe === "string") return recipe === "brand" ? brand : recipe;
  const [a, b, t] = recipe.mix;
  return mix(a === "brand" ? brand : a, b === "brand" ? brand : b, t);
}

// The nine colors of a palette for this brand color, readable (accent moved just enough, texts checked).
export function paletteColors(id: string, brandColor: string): BrandProfile["colors"] | null {
  const p = BRAND_PALETTES.find((x) => x.id === id);
  if (!p) return null;
  const brand = HEX6.test(brandColor) ? brandColor.toLowerCase() : BRAND_PALETTE_DEFAULTS.ink;
  const colors = Object.fromEntries(Object.entries(p.colors).map(([k, r]) => [k, tone(r, brand)])) as BrandProfile["colors"];
  const light = contrast("#ffffff", brand) < BRAND_PALETTE_DEFAULTS.accentContrast;
  const wanted = light && "accentWhenLight" in p ? tone(p.accentWhenLight, brand) : colors.accent;
  colors.accent = fitAccent(wanted, colors.card, BRAND_PALETTE_DEFAULTS.accentContrast, BRAND_PALETTE_DEFAULTS.accentStep);
  return readableColors(colors, colors);
}

export function applyPalette(base: BrandProfile, id: string, brandColor: string): BrandProfile | null {
  const colors = paletteColors(id, brandColor);
  if (!colors) return null;
  const p = BRAND_PALETTES.find((x) => x.id === id)!;
  return { ...base, colors, fontFamily: "fontFamily" in p ? p.fontFamily : base.fontFamily };
}

// The client's known brand color: the accent of their profile, if it differs from the neutral profile's.
export function knownAccent(profile: BrandProfile): string {
  return profile.colors.accent.toLowerCase() !== EMPTY_BRAND.colors.accent ? profile.colors.accent : "";
}
