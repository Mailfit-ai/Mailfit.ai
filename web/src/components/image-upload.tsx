import * as React from "react";
import { ImagePlus, Sparkles, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, Button, Field, Input } from "./ui";
import { api, type MediaItem } from "../lib/api";
import { ImagePrepError, prepareImage, type PreparedImage } from "../lib/images";
import { useSession } from "../lib/session";
import { fmt, t } from "../i18n";
import { CHECKS, IMAGES, isApiMode } from "../../../shared/config";

const M = t.images;

// Image upload (brand logo or newsletter image). Resized and compressed in
// the browser, type checked by the server, alt text required (suggested by the AI when the mode
// allows it, always editable).
export function ImageUpload({
  usage,
  newsletterId,
  cohortId,
  onUploaded,
  disabled,
}: {
  usage: "logo" | "newsletter";
  newsletterId?: string;
  cohortId?: string;
  onUploaded: (m: MediaItem) => void;
  disabled?: boolean;
}) {
  const { meta } = useSession();
  const aiReads = isApiMode(meta?.aiMode);
  const input = React.useRef<HTMLInputElement>(null);
  const [prepared, setPrepared] = React.useState<(PreparedImage & { preview: string }) | null>(null);
  const [alt, setAlt] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  return (
    <div className="grid gap-3" data-testid={`image-upload-${usage}`}>
      <input
        ref={input}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        className="sr-only"
        tabIndex={-1}
        aria-label={usage === "logo" ? M.chooseLogo : M.choose}
        onChange={async (e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (!f) return;
          setError("");
          try {
            const p = await prepareImage(f, usage);
            setPrepared({ ...p, preview: URL.createObjectURL(f) });
            setAlt("");
          } catch (err) {
            setError(err instanceof ImagePrepError ? M.errors[err.code] : (err as Error).message);
          }
        }}
      />
      {!prepared && (
        <Button type="button" variant="outline" size="sm" className="w-fit" disabled={disabled} onClick={() => input.current?.click()}>
          <ImagePlus />
          {usage === "logo" ? M.chooseLogo : M.choose}
        </Button>
      )}
      {prepared && (
        <div className="grid gap-3 rounded-lg border p-3">
          <div className="flex items-center gap-3">
            <img
              src={prepared.preview}
              alt=""
              className="max-h-16 max-w-32 rounded border bg-[repeating-conic-gradient(var(--color-muted)_0_25%,transparent_0_50%)] bg-[length:12px_12px] object-contain"
            />
            <span className="text-xs tabular-nums text-muted-foreground">
              {fmt(M.size, { w: prepared.width, h: prepared.height, kb: Math.ceil(prepared.bytes / 1024) })}
            </span>
          </div>
          <Field label={M.alt} htmlFor={`alt-${usage}`} hint={aiReads ? M.altAiEmpty : undefined}>
            <Input id={`alt-${usage}`} value={alt} maxLength={IMAGES.altMaxChars} placeholder={M.altPlaceholder} onChange={(e) => setAlt(e.target.value)} />
          </Field>
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              loading={busy}
              disabled={!alt.trim() && !aiReads}
              data-testid="image-upload-submit"
              onClick={async () => {
                setBusy(true);
                setError("");
                try {
                  const m = await api.uploadMedia({ data: prepared.data, alt: alt.trim() || undefined, usage, newsletterId, cohortId });
                  if (m.altSource === "ai") toast.success(`${M.alt}${t.common.colon}${m.alt}`, { icon: <Sparkles className="size-4" /> });
                  URL.revokeObjectURL(prepared.preview);
                  setPrepared(null);
                  onUploaded(m);
                } catch (err) {
                  setError((err as Error).message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              {M.upload}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setPrepared(null)}>
              {t.common.cancel}
            </Button>
          </div>
        </div>
      )}
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

// Alt text of an already uploaded image: always editable.
export function AltEditor({ media, onSaved }: { media: MediaItem; onSaved: (m: MediaItem) => void }) {
  const [alt, setAlt] = React.useState(media.alt);
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => setAlt(media.alt), [media.id, media.alt]);
  return (
    <Field label={M.alt} htmlFor={`alt-${media.id}`} hint={media.altSource === "ai" ? M.altAi : undefined}>
      <div className="flex gap-2">
        <Input id={`alt-${media.id}`} value={alt} maxLength={IMAGES.altMaxChars} onChange={(e) => setAlt(e.target.value)} />
        <Button
          type="button"
          size="sm"
          variant="outline"
          loading={busy}
          disabled={!alt.trim() || alt === media.alt}
          onClick={async () => {
            setBusy(true);
            try {
              onSaved(await api.updateMedia(media.id, { alt }));
              toast.success(M.saved);
            } catch (e) {
              toast.error((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          {M.saveAlt}
        </Button>
      </div>
    </Field>
  );
}

// Weight of an email: images downloaded by the mail client, and HTML (Gmail clips beyond the limit).
export function EmailWeightNotice({ htmlBytes, imageBytes }: { htmlBytes: number; imageBytes: number }) {
  const notes: string[] = [];
  if (imageBytes > IMAGES.emailImagesWarnBytes)
    notes.push(fmt(M.weight.images, { kb: Math.ceil(imageBytes / 1024), max: Math.round(IMAGES.emailImagesWarnBytes / 1024) }));
  if (htmlBytes > CHECKS.gmailWarnBytes) notes.push(fmt(M.weight.clip, { kb: Math.ceil(htmlBytes / 1000), max: Math.round(CHECKS.gmailClipBytes / 1000) }));
  if (!notes.length) return null;
  return (
    <Alert variant="warning" data-testid="email-weight">
      <TriangleAlert />
      <AlertDescription className="grid gap-1">
        {notes.map((n) => (
          <span key={n}>{n}</span>
        ))}
      </AlertDescription>
    </Alert>
  );
}
