import * as React from "react";
import { Check } from "lucide-react";
import { toast } from "sonner";
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Field, Input } from "../components/ui";
import { ImageUpload } from "../components/image-upload";
import { api, type SiteChoice, type SiteChoices } from "../lib/api";
import { cn } from "../lib/utils";
import { t } from "../i18n";
import type { BrandProfile } from "../../../shared/types";
import { BrandColors } from "./brand-colors";

// Reading the client's site: the address to read, then what was found (brand colors, logos, palette), each
// correctable in one click before the proposal is applied.

const B = t.brand;
const S = t.brandStart;

// A logo, or the brand name in text when there is none or it does not load: never a broken image. A logo made for
// a dark background (dark) is shown on a dark tile.
export function LogoThumb({ url, name, dark, className }: { url: string; name: string; dark?: boolean; className?: string }) {
  const [broken, setBroken] = React.useState("");
  const image = !!url && broken !== url;
  return (
    <span
      className={cn(
        "flex h-12 min-w-24 items-center justify-center rounded-md border px-3",
        image ? (dark ? "border-night-line bg-night" : "bg-paper") : "bg-card",
        className,
      )}
      data-dark={image && dark ? "" : undefined}
    >
      {image ? (
        <img src={url} alt={name} className="max-h-9 max-w-36 object-contain" onError={() => setBroken(url)} />
      ) : (
        <span className="truncate text-sm font-semibold text-foreground">{name}</span>
      )}
    </span>
  );
}

function LogoPicker({
  logos,
  value,
  name,
  onPick,
  disabled,
}: {
  logos: SiteChoices["logos"];
  value: string;
  name: string;
  onPick: (logo: { url: string; width?: number; height?: number; alt?: string }) => void;
  disabled?: boolean;
}) {
  const [uploaded, setUploaded] = React.useState<{ url: string; width: number; height: number; alt: string; kind: string }[]>([]);
  const items = [...logos, ...uploaded, { url: "", width: 0, height: 0, kind: "" }];
  return (
    <div className="grid gap-2">
      <span className="text-sm font-medium">{B.logo}</span>
      <div className="flex flex-wrap gap-2" data-testid="logo-choices">
        {items.map((l) => {
          const active = l.url === value;
          return (
            <button
              key={l.url || "none"}
              type="button"
              disabled={disabled}
              aria-pressed={active}
              onClick={() => onPick(l)}
              className={cn(
                "grid gap-1 rounded-lg border bg-card p-2 text-left transition-colors hover:border-primary/60",
                active && "border-primary ring-1 ring-primary",
              )}
            >
              <LogoThumb url={l.url} name={name} dark={"light" in l && !!l.light} />
              <span className="flex items-center gap-1 text-xs text-muted-foreground">
                {active && <Check className="size-3.5 text-primary" />}
                {l.url ? (B.logoKinds[l.kind] ?? "") : B.noLogo}
                {"light" in l && l.light ? <span data-testid="logo-for-dark">{B.logoForDark}</span> : null}
              </span>
            </button>
          );
        })}
      </div>
      <ImageUpload
        usage="logo"
        disabled={disabled}
        onUploaded={(m) => {
          const logo = { url: m.url, width: m.width, height: m.height, alt: m.alt, kind: "upload" };
          setUploaded((u) => [...u, logo]);
          onPick(logo);
        }}
      />
    </div>
  );
}

// What the site reading found, on top of the proposal: the chosen color, palette and logo change the proposal's
// preview at once (onProfile) and are sent with "Apply" (onChoice).
export function SiteChoicesPanel({
  site,
  profile,
  onProfile,
  onChoice,
  disabled,
}: {
  site: SiteChoices;
  profile: BrandProfile;
  onProfile: (p: BrandProfile) => void;
  onChoice: (c: SiteChoice) => void;
  disabled?: boolean;
}) {
  const [choice, setChoice] = React.useState<SiteChoice>({ brandColor: site.brandColor, palette: site.palette, logoUrl: profile.logoUrl });
  const update = (patch: Partial<BrandProfile>, c: Partial<SiteChoice>) => {
    const next = { ...choice, ...c };
    setChoice(next);
    onChoice(next);
    onProfile({ ...profile, ...patch });
  };
  return (
    <div className="grid gap-5 rounded-lg border p-4" data-testid="site-choices">
      <BrandColors
        source="proposal"
        colors={profile.colors}
        fontFamily={profile.fontFamily}
        initialColor={site.brandColor}
        initialPalette={site.palette}
        candidates={site.colors}
        advanced={false}
        disabled={disabled}
        onChange={(patch, c) => update(patch, c)}
      />
      <LogoPicker
        logos={site.logos}
        value={choice.logoUrl ?? ""}
        name={profile.brandName}
        disabled={disabled}
        onPick={(l) =>
          update(
            { logoUrl: l.url, logoWidth: l.width || undefined, logoHeight: l.height || undefined, logoAlt: l.url ? l.alt || profile.brandName : undefined },
            { logoUrl: l.url },
          )
        }
      />
    </div>
  );
}

export function SiteDialog({ open, onOpenChange, onDone }: { open: boolean; onOpenChange: (o: boolean) => void; onDone: () => void }) {
  const [url, setUrl] = React.useState("");
  const [consumer, setConsumer] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => {
    if (!open) return;
    api.siteSuggestion().then(
      (s) => {
        setUrl((u) => u || s.url);
        setConsumer(s.consumer);
      },
      () => {},
    );
  }, [open]);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{S.siteTitle}</DialogTitle>
          <DialogDescription>{S.siteHint}</DialogDescription>
        </DialogHeader>
        <Field label={S.siteUrl} htmlFor="site-url" hint={consumer && !url ? S.siteConsumer : undefined}>
          <Input id="site-url" placeholder="https://" value={url} onChange={(e) => setUrl(e.target.value)} />
        </Field>
        <DialogFooter>
          <Button
            disabled={!url.trim()}
            loading={busy}
            data-testid="site-read"
            onClick={async () => {
              setBusy(true);
              try {
                await api.brandFromSite(url);
                onOpenChange(false);
                onDone();
              } catch (e) {
                toast.error((e as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            {S.siteRead}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
