import * as React from "react";
import { ImageIcon, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Field, Select } from "./ui";
import { AltEditor, EmailWeightNotice, ImageUpload } from "./image-upload";
import { useConfirm } from "./confirm";
import { api, type MediaItem, type Newsletter, type PlacedImage, type VersionItem } from "../lib/api";
import { useData } from "../lib/session";
import { fmt, plural, t } from "../i18n";
import { NEWSLETTER_IMAGES } from "../../../shared/config";

const M = t.images;
const V = t.images.inVersion;
const ALL = "all";

// Images placed in all versions or in a single one, at a
// position in the text. The AI's text never contains an image: they are added at render time.
export function VersionImagesButton({
  nl,
  current,
  versions,
  onChange,
}: {
  nl: Newsletter;
  current: VersionItem;
  versions: VersionItem[];
  onChange: () => Promise<void>;
}) {
  const [open, setOpen] = React.useState(false);
  const placed = useData(() => api.newsletterImages(nl.id), [nl.id]);
  const here = (placed.data ?? []).filter((p) => !p.cohortId || p.cohortId === current.cohort.id);
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)} data-testid="version-images">
        <ImageIcon />
        {here.length ? plural(here.length, V.count) : V.button}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{V.title}</DialogTitle>
            <DialogDescription>{current.cohort.name}</DialogDescription>
          </DialogHeader>
          <VersionImages
            nl={nl}
            current={current}
            versions={versions}
            placed={placed.data ?? []}
            onChange={async () => {
              await placed.reload();
              await onChange();
            }}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}

function VersionImages({
  nl,
  current,
  versions,
  placed,
  onChange,
}: {
  nl: Newsletter;
  current: VersionItem;
  versions: VersionItem[];
  placed: PlacedImage[];
  onChange: () => Promise<void>;
}) {
  const editable = nl.status === "draft";
  const confirm = useConfirm();
  const [scope, setScope] = React.useState<string>(current.cohort.id);
  const [position, setPosition] = React.useState<string>(NEWSLETTER_IMAGES.defaultPosition);
  const media = useData(() => api.media({ usage: "newsletter", newsletterId: nl.id }), [nl.id]);
  const here = placed.filter((p) => !p.cohortId || p.cohortId === current.cohort.id);
  const names = new Map(versions.map((v) => [v.cohort.id, v.cohort.name]));
  const scopeOptions = [
    { value: current.cohort.id, label: M.scopeVersion },
    { value: ALL, label: M.scopeShared },
  ];
  const positionOptions = NEWSLETTER_IMAGES.positions.map((p) => ({ value: p, label: V.positions[p] }));
  const run = async (fn: () => Promise<unknown>, done: string) => {
    try {
      await fn();
      await onChange();
      toast.success(done);
    } catch (e) {
      toast.error((e as Error).message);
    }
  };
  const mediaOf = (id: string): MediaItem | undefined => media.data?.find((m) => m.id === id);
  const imageBytes = here.reduce((a, p) => a + p.bytes, 0);
  const htmlBytes = new Blob([current.version?.html ?? ""]).size;
  return (
    <div className="grid gap-4">
      {confirm.element}
      <EmailWeightNotice htmlBytes={htmlBytes} imageBytes={imageBytes} />
      {here.length === 0 && <p className="text-sm text-muted-foreground">{V.none}</p>}
      {here.map((p) => {
        const m = mediaOf(p.mediaId);
        return (
          <div key={p.id} className="grid gap-3 rounded-lg border p-3" data-testid="placed-image">
            <div className="flex items-start gap-3">
              <img src={p.image.src} alt="" className="max-h-20 w-28 shrink-0 rounded border object-cover" />
              <div className="grid min-w-0 flex-1 gap-1 text-sm">
                <span className="truncate font-medium">{p.image.alt}</span>
                <span className="text-xs text-muted-foreground">
                  {p.cohortId ? fmt(V.onlyIn, { name: names.get(p.cohortId) ?? p.cohortId }) : M.scopeShared}
                  {" · "}
                  {fmt(M.size, { w: p.image.width, h: p.image.height, kb: Math.ceil(p.bytes / 1024) })}
                </span>
              </div>
              {editable && (
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={M.remove}
                  title={M.remove}
                  onClick={() =>
                    void confirm
                      .ask({
                        title: V.removeTitle,
                        description: p.image.alt,
                        confirmLabel: M.remove,
                        destructive: true,
                        action: () => api.removeNewsletterImage(nl.id, p.id),
                      })
                      .then(async (ok) => {
                        if (ok === null) return;
                        await onChange();
                        toast.success(V.removed);
                      })
                  }
                >
                  <Trash2 />
                </Button>
              )}
            </div>
            {editable && (
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label={V.where} htmlFor={`pos-${p.id}`}>
                  <Select
                    id={`pos-${p.id}`}
                    value={p.position}
                    onValueChange={(v) => void run(() => api.updateNewsletterImage(nl.id, p.id, { position: v }), t.common.saved)}
                    options={positionOptions}
                  />
                </Field>
                <Field label={V.scope} htmlFor={`scope-${p.id}`}>
                  <Select
                    id={`scope-${p.id}`}
                    value={p.cohortId ?? ALL}
                    onValueChange={(v) => void run(() => api.updateNewsletterImage(nl.id, p.id, { cohortId: v === ALL ? null : v }), t.common.saved)}
                    options={
                      p.cohortId && p.cohortId !== current.cohort.id
                        ? [{ value: p.cohortId, label: names.get(p.cohortId) ?? p.cohortId }, ...scopeOptions]
                        : scopeOptions
                    }
                  />
                </Field>
              </div>
            )}
            {editable && m && <AltEditor media={m} onSaved={() => void onChange()} />}
          </div>
        );
      })}
      {editable ? (
        <div className="grid gap-3 rounded-lg border border-dashed p-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={V.where} htmlFor="new-image-position">
              <Select id="new-image-position" value={position} onValueChange={setPosition} options={positionOptions} />
            </Field>
            <Field label={V.scope} htmlFor="new-image-scope">
              <Select id="new-image-scope" value={scope} onValueChange={setScope} options={scopeOptions} />
            </Field>
          </div>
          <ImageUpload
            usage="newsletter"
            newsletterId={nl.id}
            cohortId={scope === ALL ? undefined : scope}
            onUploaded={(m) =>
              void run(async () => {
                await media.reload();
                await api.addNewsletterImage(nl.id, { mediaId: m.id, cohortId: scope === ALL ? null : scope, position });
              }, V.added)
            }
          />
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">{V.locked}</p>
      )}
    </div>
  );
}
