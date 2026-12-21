import { PRODUCT } from "../../../shared/config";
import { cn } from "../lib/utils";

// Brand symbols, taken from the landing. None depends on the product name (provisional):
// the name always comes from PRODUCT.name and is written as text, never drawn.

// The symbol: an envelope with three strokes coming out (one newsletter, several versions).
// Takes the text color (currentColor); the flap is cut out in the background color.
export function BrandMark({ className, size = 26, cut = "stroke-background" }: { className?: string; size?: number; cut?: string }) {
  return (
    <svg width={size} height={(size * 24) / 30} viewBox="0 0 30 24" fill="none" aria-hidden="true" className={cn("shrink-0", className)}>
      <rect x="1" y="5" width="17" height="13" rx="3" fill="currentColor" />
      <path d="m3 7.5 6.5 4.6L16 7.5" className={cut} strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M21 7h7M21 11.5h5M21 16h7" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  );
}

// The symbol in its night tile (app icon, loading screen).
export function BrandTile({ className, size = 36 }: { className?: string; size?: number }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center justify-center bg-[image:var(--gradient-tile)] shadow-[inset_0_0_0_1px_rgb(255_255_255/0.08)]",
        className,
      )}
      style={{ width: size, height: size, borderRadius: size * 0.28 }}
      aria-hidden="true"
    >
      <svg width={size * 0.56} height={size * 0.45} viewBox="0 0 30 24" fill="none">
        <rect x="1" y="5" width="17" height="13" rx="3" fill="#fff" />
        <path d="m3 7.5 6.5 4.6L16 7.5" stroke="#0a1a4a" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M21 7h7M21 11.5h5M21 16h7" stroke="#9cc7ff" strokeWidth="2.2" strokeLinecap="round" />
      </svg>
    </span>
  );
}

// Three small offset envelopes: the newsletter that multiplies. For header badges.
export function MiniMark({ className }: { className?: string }) {
  return (
    <svg width="16" height="12" viewBox="0 0 16 12" fill="none" aria-hidden="true" className={cn("shrink-0", className)}>
      <rect x="0.6" y="3.6" width="7.2" height="5" rx="1" stroke="currentColor" strokeWidth="1.2" opacity="0.55" />
      <rect x="4.4" y="1.6" width="7.2" height="5" rx="1" stroke="currentColor" strokeWidth="1.2" opacity="0.8" />
      <rect x="8.2" y="5.4" width="7.2" height="5" rx="1" fill="currentColor" />
      <path d="m8.8 6 3 2.1 3-2.1" stroke="white" strokeOpacity="0.9" strokeWidth="1" strokeLinecap="round" />
    </svg>
  );
}

// Logo: the symbol then the name, in lower case as on the landing.
// tone="night": on a dark brand panel, whatever the theme.
export function Logo({ className, tone = "auto" }: { className?: string; tone?: "auto" | "night" }) {
  const night = tone === "night";
  return (
    <span className={cn("inline-flex items-center gap-2", night ? "text-white" : "text-foreground", className)}>
      <BrandMark cut={night ? "stroke-[#0a1a4a]" : "stroke-background"} />
      <span className="text-[19px] font-semibold leading-none tracking-[-0.04em]">{PRODUCT.name.toLowerCase()}</span>
    </span>
  );
}
