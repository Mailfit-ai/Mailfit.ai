import * as React from "react";
import { Check, Globe, LayoutTemplate, SlidersHorizontal, Sparkles, Wand2, X } from "lucide-react";
import { toast } from "sonner";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ErrorState,
  Field,
  Input,
  PageHeader,
  Skeleton,
  Switch,
  Textarea,
} from "../components/ui";
import { EmailPreview } from "../components/preview";
// Logo upload.
import { ImageUpload } from "../components/image-upload";
import { api, type SiteChoice, type SiteChoices } from "../lib/api";
import { useData, useSession } from "../lib/session";
import { t } from "../i18n";
import { BRAND_PREVIEW_DELAY_MS } from "../../../shared/config";
import type { BrandProfile } from "../../../shared/types";
import { BrandColors } from "./brand-colors";
import { LogoThumb, SiteChoicesPanel, SiteDialog } from "./brand-site";

const B = t.brand;
const S = t.brandStart;
const PARTS = ["colors", "identity", "writing", "footer"];
type TextKey = "brandName" | "logoUrl" | "fontFamily" | "tone" | "greeting" | "signOff" | "writingRules" | "unsubscribeUrl" | "unsubscribeLabel" | "footerText";

const SECTIONS: { title: string; keys: TextKey[]; long?: TextKey[] }[] = [
  { title: B.identity, keys: ["brandName", "logoUrl", "fontFamily"] },
  { title: B.writing, keys: ["tone", "greeting", "signOff", "writingRules"], long: ["tone", "signOff", "writingRules"] },
  { title: B.footer, keys: ["unsubscribeUrl", "unsubscribeLabel", "footerText"], long: ["footerText"] },
];

export function BrandScreen() {
  const { account } = useSession();
  const data = useData(() => api.brand());
  const [profile, setProfile] = React.useState<BrandProfile | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [learning, setLearning] = React.useState(false);
  const [pasteOpen, setPasteOpen] = React.useState(false);
  const [siteOpen, setSiteOpen] = React.useState(false);
  const form = React.useRef<HTMLDivElement>(null);
  const colorsCard = React.useRef<HTMLDivElement>(null);
  const toPalettes = () => colorsCard.current?.scrollIntoView({ behavior: "smooth" });
  React.useEffect(() => {
    if (data.data) setProfile(data.data.profile);
  }, [data.data]);
  // Live preview of the manual settings, without saving anything.
  const preview = useLivePreview(profile, data.data?.profile ?? null);
  const canEdit = !!account?.permissions?.editBrand;
  if (data.error)
    return (
      <div className="p-8">
        <ErrorState message={data.error} onRetry={() => void data.reload()} retryLabel={t.common.retry} />
      </div>
    );
  if (!data.data || !profile)
    return (
      <div className="p-8">
        <Skeleton className="h-96" />
      </div>
    );
  const set = (patch: Partial<BrandProfile>) => setProfile({ ...profile, ...patch });
  const dirty = JSON.stringify(profile) !== JSON.stringify(data.data.profile);
  return (
    <div className="mx-auto max-w-6xl px-8 py-8">
      <PageHeader
        title={B.title}
        description={B.learnedFrom[data.data.learnedFrom] ?? B.learnedFrom[""]}
        actions={
          canEdit && (
            <>
              <Button
                variant="outline"
                loading={learning}
                onClick={async () => {
                  setLearning(true);
                  try {
                    await api.learnBrand();
                    await data.reload();
                  } catch (e) {
                    toast.error((e as Error).message);
                  } finally {
                    setLearning(false);
                  }
                }}
              >
                {!learning && <Sparkles />}
                {B.learn}
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline">
                    <Wand2 />
                    {S.proposeMenu}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={() => setPasteOpen(true)}>{B.paste}</DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => setSiteOpen(true)}>{S.readSite}</DropdownMenuItem>
                  <DropdownMenuItem onSelect={toPalettes}>{S.readyStyles}</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <Button
                disabled={!dirty}
                loading={saving}
                onClick={async () => {
                  setSaving(true);
                  try {
                    await api.saveBrand(profile);
                    await data.reload();
                    toast.success(t.common.saved);
                  } catch (e) {
                    toast.error((e as Error).message);
                  } finally {
                    setSaving(false);
                  }
                }}
              >
                {t.common.save}
              </Button>
            </>
          )
        }
      />
      {!data.data.analyzed && !data.data.proposal && canEdit && (
        <StartCard onSite={() => setSiteOpen(true)} onStyles={toPalettes} onManual={() => form.current?.scrollIntoView({ behavior: "smooth" })} />
      )}
      {data.data.proposal && data.data.proposalPreview && (
        <ProposalCard
          key={JSON.stringify(data.data.proposal.profile)}
          partial={data.data.analyzed}
          learnedFrom={data.data.proposal.learnedFrom}
          profile={data.data.proposal.profile}
          site={data.data.proposal.site}
          preview={data.data.proposalPreview}
          canEdit={canEdit}
          onDone={async () => {
            await data.reload();
          }}
        />
      )}
      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,520px)]">
        <div className="grid content-start gap-4" ref={form}>
          {SECTIONS.map((s) => (
            <Card key={s.title}>
              <CardHeader className="pb-3">
                <CardTitle className="text-base">{s.title}</CardTitle>
              </CardHeader>
              <CardContent className="grid gap-4">
                {s.keys.map((k) => (
                  <Field key={k} label={B.fields[k]} htmlFor={`b-${k}`} hint={k === "unsubscribeUrl" ? B.unsubscribeTagHint : undefined}>
                    {s.long?.includes(k) ? (
                      <Textarea id={`b-${k}`} rows={3} disabled={!canEdit} value={profile[k]} onChange={(e) => set({ [k]: e.target.value })} />
                    ) : k === "logoUrl" ? (
                      // Uploaded logo (dimensions and alt text kept in the brand) or https address.
                      <div className="grid gap-2">
                        {profile.logoUrl && <LogoThumb url={profile.logoUrl} name={profile.brandName} className="w-fit" />}
                        <Input
                          id={`b-${k}`}
                          disabled={!canEdit}
                          value={profile.logoUrl}
                          onChange={(e) => set({ logoUrl: e.target.value, logoWidth: undefined, logoHeight: undefined })}
                        />
                        {profile.logoAlt && profile.logoWidth ? (
                          <span className="text-xs text-muted-foreground">
                            {t.images.alt}
                            {t.common.colon}
                            {profile.logoAlt}
                          </span>
                        ) : null}
                        <ImageUpload
                          usage="logo"
                          disabled={!canEdit}
                          onUploaded={(m) => set({ logoUrl: m.url, logoWidth: m.width, logoHeight: m.height, logoAlt: m.alt })}
                        />
                      </div>
                    ) : (
                      <Input id={`b-${k}`} disabled={!canEdit} value={profile[k]} onChange={(e) => set({ [k]: e.target.value })} />
                    )}
                  </Field>
                ))}
              </CardContent>
            </Card>
          ))}
          <div ref={colorsCard} className="scroll-mt-8">
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-base">{B.colors}</CardTitle>
              </CardHeader>
              <CardContent>
                <BrandColors
                  key={data.data.profile.colors.accent}
                  source="profile"
                  colors={profile.colors}
                  fontFamily={profile.fontFamily}
                  initialColor={data.data.profile.colors.accent}
                  disabled={!canEdit}
                  onChange={(patch) => setProfile((p) => (p ? { ...p, ...patch } : p))}
                />
              </CardContent>
            </Card>
          </div>
        </div>
        <div className="grid content-start gap-2 xl:sticky xl:top-8">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium">{B.preview}</span>
            {dirty && <Badge variant="warning">{S.livePreview}</Badge>}
          </div>
          <EmailPreview html={(dirty && preview) || data.data.preview} device="desktop" title={B.preview} className="h-[640px]" />
        </div>
      </div>
      <PasteDialog open={pasteOpen} onOpenChange={setPasteOpen} onDone={() => void data.reload()} />
      <SiteDialog open={siteOpen} onOpenChange={setSiteOpen} onDone={() => void data.reload()} />
    </div>
  );
}

function PasteDialog({ open, onOpenChange, onDone }: { open: boolean; onOpenChange: (o: boolean) => void; onDone: () => void }) {
  const [html, setHtml] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{B.paste}</DialogTitle>
          <DialogDescription>{B.pasteHint}</DialogDescription>
        </DialogHeader>
        <Textarea rows={12} className="font-mono text-xs" value={html} onChange={(e) => setHtml(e.target.value)} />
        <DialogFooter>
          <Button
            disabled={!html.trim()}
            loading={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await api.analyzeBrand([html]);
                onOpenChange(false);
                setHtml("");
                onDone();
              } catch (e) {
                toast.error((e as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            {B.analyze}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// Preview of a profile being edited, recomputed a moment after each change (nothing saved). null while it equals
// the reference profile.
function useLivePreview(profile: BrandProfile | null, reference: BrandProfile | null): string | null {
  const [rendered, setRendered] = React.useState<string | null>(null);
  const changed = !!profile && !!reference && JSON.stringify(profile) !== JSON.stringify(reference);
  React.useEffect(() => {
    if (!changed || !profile) return;
    let live = true;
    const id = setTimeout(() => {
      api.brandPreview(profile).then(
        (r) => live && setRendered(r.html),
        () => {},
      );
    }, BRAND_PREVIEW_DELAY_MS);
    return () => {
      live = false;
      clearTimeout(id);
    };
  }, [profile, changed]);
  return changed ? rendered : null;
}

// Brand suggested by the AI or read on the site: nothing changes until the user applies it.
// When a brand is already in place, you choose the parts to apply: the rest (and the settings made
// by hand) does not change. After a site reading, the color, palette and logo found can be corrected first.
function ProposalCard({
  partial,
  learnedFrom,
  profile,
  site,
  preview,
  canEdit,
  onDone,
}: {
  partial: boolean;
  learnedFrom: string;
  profile: BrandProfile;
  site?: SiteChoices;
  preview: string;
  canEdit: boolean;
  onDone: () => Promise<void>;
}) {
  const [busy, setBusy] = React.useState<"accept" | "dismiss" | null>(null);
  const [parts, setParts] = React.useState<string[]>(learnedFrom === "style" ? ["colors"] : PARTS);
  const [edited, setEdited] = React.useState<BrandProfile>(profile);
  const [choice, setChoice] = React.useState<SiteChoice | undefined>(undefined);
  const live = useLivePreview(edited, profile);
  const act = async (kind: "accept" | "dismiss") => {
    setBusy(kind);
    try {
      if (kind === "accept") await (partial ? api.acceptBrandProposalParts(parts, choice) : api.acceptBrandProposal(choice));
      else await api.dismissBrandProposal();
      await onDone();
      if (kind === "accept") toast.success(B.proposal.applied);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  return (
    <Card className="mb-6 border-primary/40" data-testid="brand-proposal">
      <CardHeader className="pb-3">
        <CardTitle className="text-base">{B.proposal.title}</CardTitle>
        <CardDescription>
          {B.proposal.hint} {B.learnedFrom[learnedFrom] ?? ""}
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3">
        <div className={site && canEdit ? "grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,480px)]" : "grid"}>
          {site && canEdit && <SiteChoicesPanel site={site} profile={edited} onProfile={setEdited} onChoice={setChoice} disabled={!!busy} />}
          <EmailPreview
            html={live || preview}
            device="desktop"
            title={B.proposal.title}
            className={site && canEdit ? "h-[620px] xl:sticky xl:top-8" : "h-[360px]"}
          />
        </div>
        {canEdit && partial && (
          <div className="grid gap-2 rounded-lg border p-3" data-testid="proposal-parts">
            <p className="text-xs text-muted-foreground">{S.partsHint}</p>
            <div className="flex flex-wrap gap-x-5 gap-y-2">
              {PARTS.map((p) => (
                <label key={p} className="flex items-center gap-2 text-sm">
                  <Switch checked={parts.includes(p)} onCheckedChange={(on) => setParts(on ? [...parts, p] : parts.filter((x) => x !== p))} />
                  {S.parts[p]}
                </label>
              ))}
            </div>
            <p className="text-xs text-warning">{S.replaceWarning}</p>
          </div>
        )}
        {canEdit && (
          <div className="flex gap-2">
            <Button loading={busy === "accept"} disabled={!!busy || (partial && parts.length === 0)} onClick={() => void act("accept")}>
              {busy !== "accept" && <Check />}
              {B.proposal.apply}
            </Button>
            <Button variant="outline" loading={busy === "dismiss"} disabled={!!busy} onClick={() => void act("dismiss")}>
              {busy !== "dismiss" && <X />}
              {B.proposal.dismiss}
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ---------- Design without history ----------

function StartCard({ onSite, onStyles, onManual }: { onSite: () => void; onStyles: () => void; onManual: () => void }) {
  const items = [
    { icon: <Globe />, title: S.siteTitle, hint: S.siteHint, action: S.siteRead, onClick: onSite, testid: "start-site" },
    { icon: <LayoutTemplate />, title: S.stylesTitle, hint: S.stylesHint, action: S.stylesOpen, onClick: onStyles, testid: "start-styles" },
    { icon: <SlidersHorizontal />, title: S.manualTitle, hint: S.manualHint, action: S.manualGo, onClick: onManual, testid: "start-manual" },
  ];
  return (
    <Card className="mb-6" data-testid="brand-start">
      <CardHeader className="pb-3">
        <CardTitle className="text-base">{S.title}</CardTitle>
        <CardDescription>{S.subtitle}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3 md:grid-cols-3">
        {items.map((i) => (
          <div key={i.title} className="grid content-between gap-3 rounded-lg border p-4">
            <div className="grid gap-1.5">
              <span className="flex size-8 items-center justify-center rounded-md bg-brand-soft text-brand [&_svg]:size-4">{i.icon}</span>
              <p className="text-sm font-medium">{i.title}</p>
              <p className="text-xs text-muted-foreground">{i.hint}</p>
            </div>
            <Button variant="outline" size="sm" className="w-fit" onClick={i.onClick} data-testid={i.testid}>
              {i.action}
            </Button>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
