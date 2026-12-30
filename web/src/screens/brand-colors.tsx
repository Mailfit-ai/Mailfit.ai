import * as React from "react";
import { Check, ChevronRight } from "lucide-react";
import { Badge, Button, Field, Input, Skeleton } from "../components/ui";
import { api, type BrandPalette, type ColorCandidate } from "../lib/api";
import { cn } from "../lib/utils";
import { t } from "../i18n";
import { BRAND_PREVIEW_DELAY_MS } from "../../../shared/config";
import type { BrandProfile } from "../../../shared/types";

// Brand colors on the screen: one brand color, a gallery of ready-made palettes computed from it (server), and
// the nine colors of the email in a folded "fine-tune" section. Used by the brand form and by the site proposal.

const B = t.brand;
const S = t.brandStart;
type Colors = BrandProfile["colors"];

const HEX6 = /^#[0-9a-f]{6}$/i;

// "#abc", "abc", "#AABBCC" -> "#aabbcc"; "" if it is not a color.
function normalizeHex(v: string): string {
  const h = v.trim().replace(/^#/, "").toLowerCase();
  if (/^[0-9a-f]{3}$/.test(h)) return `#${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}`;
  return /^[0-9a-f]{6}$/.test(h) ? `#${h}` : "";
}

// Hexadecimal color field with its swatch, in the style of the other fields. The value only changes once it is
// a valid color; what is being typed stays in the field.
function ColorField({
  id,
  label,
  value,
  onChange,
  disabled,
  compact,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (hex: string) => void;
  disabled?: boolean;
  compact?: boolean;
}) {
  // What is being typed (null when the field is not being edited).
  const [draft, setDraft] = React.useState<string | null>(null);
  const shown = normalizeHex(draft ?? "") || value;
  return (
    <Field label={label} htmlFor={id}>
      <div className="relative">
        <span
          className="pointer-events-none absolute top-1/2 left-2.5 size-5 -translate-y-1/2 rounded border shadow-xs"
          style={{ background: shown }}
          aria-hidden
        />
        <Input
          id={id}
          disabled={disabled}
          spellCheck={false}
          maxLength={7}
          className={cn("pl-10 font-mono uppercase", compact && "h-8 text-xs")}
          value={draft ?? value}
          onFocus={() => setDraft(value)}
          onChange={(e) => {
            setDraft(e.target.value);
            const hex = normalizeHex(e.target.value);
            if (hex && hex.length === 7 && e.target.value.replace("#", "").length === 6) onChange(hex);
          }}
          onBlur={() => {
            const hex = normalizeHex(draft ?? "");
            if (hex) onChange(hex);
            setDraft(null);
          }}
        />
      </div>
    </Field>
  );
}

// Colors read on the site, with where they come from; the chosen one is marked.
function ColorCandidates({
  candidates,
  value,
  onPick,
  disabled,
}: {
  candidates: ColorCandidate[];
  value: string;
  onPick: (hex: string) => void;
  disabled?: boolean;
}) {
  if (!candidates.length) return null;
  return (
    <div className="grid gap-2">
      <span className="text-xs font-medium text-muted-foreground">{B.siteColors}</span>
      <div className="flex flex-wrap gap-2" data-testid="color-candidates">
        {candidates.map((c) => {
          const active = c.value.toLowerCase() === value.toLowerCase();
          return (
            <button
              key={c.value}
              type="button"
              disabled={disabled}
              aria-pressed={active}
              onClick={() => onPick(c.value)}
              className={cn(
                "flex items-center gap-2 rounded-lg border bg-card px-2.5 py-2 text-left text-xs transition-colors hover:bg-accent disabled:opacity-60",
                active && "border-primary ring-1 ring-primary",
              )}
            >
              <span className="flex size-6 shrink-0 items-center justify-center rounded-md border" style={{ background: c.value }}>
                {active && <Check className="size-3.5 text-white mix-blend-difference" />}
              </span>
              <span className="grid gap-1">
                <span className="font-mono uppercase">{c.value}</span>
                <span className="flex flex-wrap gap-1">
                  {c.sources.map((s) => (
                    <Badge key={s} variant="secondary" className="px-1.5 py-0 text-[10px] font-normal">
                      {B.sources[s] ?? s}
                    </Badge>
                  ))}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

// Palettes for a brand color, recomputed by the server a moment after the color changes.
function usePalettes(brandColor: string, source: "profile" | "proposal"): BrandPalette[] | null {
  const [palettes, setPalettes] = React.useState<BrandPalette[] | null>(null);
  React.useEffect(() => {
    if (!HEX6.test(brandColor)) return;
    let live = true;
    const id = setTimeout(() => {
      api.brandPalettes(brandColor, source).then(
        (p) => live && setPalettes(p),
        () => {},
      );
    }, BRAND_PREVIEW_DELAY_MS);
    return () => {
      live = false;
      clearTimeout(id);
    };
  }, [brandColor, source]);
  return palettes;
}

const sameColors = (a: Colors, b: Colors) => (Object.keys(a) as (keyof Colors)[]).every((k) => a[k].toLowerCase() === String(b[k] ?? "").toLowerCase());

// The palette whose nine colors are exactly these ones, if any.
function matchingPalette(palettes: BrandPalette[] | null, colors: Colors): string {
  return palettes?.find((p) => sameColors(p.colors, colors))?.id ?? "";
}

// Email shown small: the top of the email, scaled down, never interactive.
function MiniPreview({ html, title }: { html: string; title: string }) {
  return (
    <div className="relative h-[150px] w-full overflow-hidden rounded-md border bg-paper">
      <iframe
        title={title}
        sandbox=""
        srcDoc={html}
        tabIndex={-1}
        className="pointer-events-none absolute top-0 left-0 h-[600px] w-[600px] origin-top-left scale-[0.25] border-0"
      />
    </div>
  );
}

function PaletteGallery({
  palettes,
  selected,
  onPick,
  disabled,
}: {
  palettes: BrandPalette[] | null;
  selected: string;
  onPick: (p: BrandPalette) => void;
  disabled?: boolean;
}) {
  return (
    <div className="grid gap-2">
      <span className="text-sm font-medium">{B.palette}</span>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3" data-testid="palettes">
        {!palettes && [0, 1, 2, 3, 4, 5].map((i) => <Skeleton key={i} className="h-[196px]" />)}
        {palettes?.map((p) => {
          const active = p.id === selected;
          const name = S.styles[p.id]?.name ?? p.id;
          return (
            <button
              key={p.id}
              type="button"
              disabled={disabled}
              aria-pressed={active}
              data-testid={`palette-${p.id}`}
              onClick={() => onPick(p)}
              className={cn(
                "grid gap-2 rounded-lg border bg-card p-2 text-left transition-colors hover:border-primary/60 disabled:opacity-60",
                active && "border-primary ring-1 ring-primary",
              )}
            >
              <MiniPreview html={p.preview} title={name} />
              <span className="flex items-center gap-1.5 px-0.5">
                <span className="size-3 rounded-full border" style={{ background: p.colors.accent }} />
                <span className="size-3 rounded-full border" style={{ background: p.colors.background }} />
                <span className="text-sm font-medium">{name}</span>
                {active && <Check className="ml-auto size-4 text-primary" />}
              </span>
              <span className="px-0.5 text-xs text-muted-foreground">{S.styles[p.id]?.hint}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

// The nine colors of the email, folded: for whoever wants to set everything.
function AdvancedColors({ colors, onChange, disabled }: { colors: Colors; onChange: (c: Colors) => void; disabled?: boolean }) {
  const [open, setOpen] = React.useState(false);
  return (
    <div className="grid gap-3 border-t pt-3">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="w-fit px-1.5"
        aria-expanded={open}
        data-testid="advanced-colors"
        onClick={() => setOpen(!open)}
      >
        <ChevronRight className={cn("transition-transform", open && "rotate-90")} />
        {B.advanced}
      </Button>
      {open && (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
          {(Object.keys(colors) as (keyof Colors)[]).map((k) => (
            <ColorField
              key={k}
              id={`color-${k}`}
              compact
              label={B.colorNames[k] ?? k}
              value={colors[k]}
              disabled={disabled}
              onChange={(hex) => onChange({ ...colors, [k]: hex })}
            />
          ))}
        </div>
      )}
    </div>
  );
}

// Brand color + palette + fine-tune, on any profile (the brand form or the proposal of a site reading).
// Choosing a palette sets the nine colors (and the font of a palette that has one); changing the brand color
// recomputes the chosen palette.
export function BrandColors({
  colors,
  fontFamily,
  initialColor,
  initialPalette = "",
  candidates = [],
  source,
  onChange,
  disabled,
  advanced = true,
}: {
  colors: Colors;
  fontFamily: string;
  initialColor: string;
  initialPalette?: string;
  candidates?: ColorCandidate[];
  source: "profile" | "proposal";
  onChange: (patch: { colors: Colors; fontFamily: string }, choice: { brandColor: string; palette: string }) => void;
  disabled?: boolean;
  advanced?: boolean;
}) {
  const [brandColor, setBrandColor] = React.useState(initialColor);
  const palettes = usePalettes(brandColor, source);
  const [palette, setPalette] = React.useState(initialPalette);
  const current = matchingPalette(palettes, colors);
  // A palette chosen (or the saved colors being those of a palette), then the color changed: the palette follows
  // the new color.
  const previous = React.useRef<BrandPalette[] | null>(null);
  React.useEffect(() => {
    const target = palette || matchingPalette(previous.current, colors);
    previous.current = palettes;
    const p = palettes?.find((x) => x.id === target);
    if (p && !sameColors(p.colors, colors)) onChange({ colors: p.colors, fontFamily: p.fontFamily || fontFamily }, { brandColor, palette: target });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [palettes]);
  return (
    <div className="grid gap-4" data-testid={`brand-colors-${source}`}>
      <ColorCandidates candidates={candidates} value={brandColor} onPick={setBrandColor} disabled={disabled} />
      <div className="max-w-56">
        <ColorField id={`brand-color-${source}`} label={B.brandColor} value={brandColor} onChange={setBrandColor} disabled={disabled} />
      </div>
      <PaletteGallery
        palettes={palettes}
        selected={current || ""}
        disabled={disabled}
        onPick={(p) => {
          setPalette(p.id);
          onChange({ colors: p.colors, fontFamily: p.fontFamily || fontFamily }, { brandColor, palette: p.id });
        }}
      />
      {advanced && (
        <AdvancedColors
          colors={colors}
          disabled={disabled}
          onChange={(c) => {
            setPalette("");
            onChange({ colors: c, fontFamily }, { brandColor, palette: "" });
          }}
        />
      )}
    </div>
  );
}
