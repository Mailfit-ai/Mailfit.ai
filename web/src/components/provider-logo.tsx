import { FileSpreadsheet, MessageSquarePlus } from "lucide-react";
import { cn } from "../lib/utils";
import { provider } from "../i18n";
import { BrandMark } from "./logo";
import { BrandLogo, isBrandLogoId } from "./brand-logo";

// Tile of an integration: the brand's official symbol (shared library, see brand-logo.tsx), the
// in-house pictogram for CSV files, the product symbol for example data, otherwise the initial.
// `logo`: brand id when it differs from the integration's (HubSpot CRM → hubspot).
// The tile is decorative: the tool's name is always written next to it (otherwise pass `label`).
const OTHER = "other";

export function ProviderLogo({ id, logo, label, size = 20, className }: { id: string; logo?: string; label?: string; size?: number; className?: string }) {
  const brand = logo ?? id;
  const box = cn("flex size-9 shrink-0 items-center justify-center rounded-lg border bg-background", className);
  const a11y = label ? { role: "img", "aria-label": label } : { "aria-hidden": true as const };
  if (isBrandLogoId(brand))
    return (
      <span className={box} data-provider={id} {...a11y}>
        <BrandLogo id={brand} size={size} decorative />
      </span>
    );
  if (id === "csv")
    return (
      <span className={box} {...a11y}>
        <FileSpreadsheet className="size-[55%] text-success" />
      </span>
    );
  if (id === "example" || id === "example_source")
    return (
      <span className={box} {...a11y}>
        <BrandMark size={20} className="text-brand" />
      </span>
    );
  if (id === OTHER)
    return (
      <span className={cn(box, "text-muted-foreground")} {...a11y}>
        <MessageSquarePlus className="size-[50%]" />
      </span>
    );
  return (
    <span className={cn(box, "bg-muted text-sm font-semibold text-foreground")} {...a11y}>
      {provider(id).name.slice(0, 1)}
    </span>
  );
}
