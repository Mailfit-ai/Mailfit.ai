import * as React from "react";
import { BRAND_LOGOS, type BrandLogoId } from "../logos";
import { cn } from "../lib/utils";

// Official symbols of the integrated brands (shared brand/logos library, copied by `npm run logos:sync`).
// Brand rules (manifest.json): never recolored, distorted or cropped. Only the box changes size,
// the symbol's width / height ratio is kept. Official dark variant when the theme is dark.

// Optical weight: solid-background symbols (square, circle, stamp) look bigger than outline-only ones at
// equal area; we scale them down accordingly so all have the same presence (same values as the landing).
const LOGO_WEIGHT: Record<BrandLogoId, number> = {
  ses: 0.9,
  stripe: 0.9,
  customerio: 0.9,
  mailgun: 0.9,
  postmark: 0.92,
  mailjet: 0.96,
  pipedrive: 0.92,
  brevo: 0.92,
  mailchimp: 1,
  sendgrid: 0.92,
  resend: 1.15,
  hubspot: 1,
  loops: 0.96,
  posthog: 1,
  klaviyo: 0.82,
  activecampaign: 0.92,
  mongodb: 1,
  // E-commerce sources: Shopify bag (outline only).
  shopify: 1,
};

export function isBrandLogoId(id: string | null | undefined): id is BrandLogoId {
  return !!id && Object.prototype.hasOwnProperty.call(BRAND_LOGOS, id);
}

// Box of a symbol for a given size: constant area (a wide symbol is less tall), bounded width.
export function logoBox(id: BrandLogoId, size: number) {
  const { ratio } = BRAND_LOGOS[id];
  const k = LOGO_WEIGHT[id];
  let w = size * Math.sqrt(ratio) * k;
  let h = (size / Math.sqrt(ratio)) * k;
  const maxW = size * 1.45;
  if (w > maxW) {
    h = (h * maxW) / w;
    w = maxW;
  }
  return { width: Math.round(w * 10) / 10, height: Math.round(h * 10) / 10 };
}

// A logo's markup, fitted to the box and to one rendering: internal ids (prefixed "<id>-",
// checked by check.mjs) get a suffix unique to the rendering, so two logos on the same page never
// share a gradient (otherwise a hidden logo would break the visible one).
function logoMarkup(id: BrandLogoId, svg: string, box: { width: number; height: number }, suffix: string) {
  const unique = svg.replace(new RegExp(`(["'#(])(${id}-[\\w-]*)`, "g"), (_, lead, name) => `${lead}${name}-${suffix}`);
  return unique.replace(/^<svg\b/, `<svg width="${box.width}" height="${box.height}" focusable="false" aria-hidden="true" preserveAspectRatio="xMidYMid meet"`);
}

// Official symbol of a brand, at fixed size (no layout shift). `label`: accessible name (by
// default the brand name); `decorative` when the name is already written next to it.
export function BrandLogo({
  id,
  size = 20,
  label,
  decorative = false,
  className,
}: {
  id: BrandLogoId;
  size?: number;
  label?: string;
  decorative?: boolean;
  className?: string;
}) {
  const suffix = React.useId().replace(/[^\w-]/g, "");
  const data = BRAND_LOGOS[id];
  const box = logoBox(id, size);
  const light = React.useMemo(() => logoMarkup(id, data.light, box, `${suffix}l`), [id, data.light, box.width, box.height, suffix]);
  const dark = React.useMemo(() => (data.dark ? logoMarkup(id, data.dark, box, `${suffix}d`) : null), [id, data.dark, box.width, box.height, suffix]);
  const a11y = decorative ? { "aria-hidden": true as const } : { role: "img", "aria-label": label ?? data.name };
  return (
    <span
      className={cn("inline-flex shrink-0 items-center justify-center", className)}
      style={{ width: box.width, height: box.height }}
      data-logo={id}
      {...a11y}
    >
      <span className={cn("contents", dark && "dark:hidden")} dangerouslySetInnerHTML={{ __html: light }} />
      {dark && <span className="hidden dark:contents" dangerouslySetInnerHTML={{ __html: dark }} />}
    </span>
  );
}
