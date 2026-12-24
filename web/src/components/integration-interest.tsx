import * as React from "react";
import { BellRing } from "lucide-react";
import { toast } from "sonner";
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Field, Input, Select } from "./ui";
import { api, type Interest } from "../lib/api";
import { useSession } from "../lib/session";
import { fmt, provider, t } from "../i18n";
import { INTEREST, STAFF } from "../../../shared/config";
import type { PlatformSpec, SourceSpec } from "../../../shared/integrations";
import { ProviderMark } from "./provider-mark";

// Upcoming integrations: "Me prévenir" (notify me) and the request for a tool that is not listed.

const I = t.integrations;
type Spec = PlatformSpec | SourceSpec;

export function InterestDialog({
  spec,
  interest,
  onOpenChange,
  onChange,
}: {
  spec: Spec | null;
  interest: Interest | undefined;
  onOpenChange: (o: boolean) => void;
  onChange: (list: Interest[]) => void;
}) {
  const { account } = useSession();
  const [volume, setVolume] = React.useState("none");
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => setVolume(interest?.volume ?? "none"), [spec?.id, interest?.volume]);
  if (!spec) return null;
  const name = provider(spec.id).name;
  const V = I.interest;
  const act = async (fn: () => Promise<Interest[]>) => {
    setBusy(true);
    try {
      onChange(await fn());
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={!!spec} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md" data-testid="interest-dialog">
        <DialogHeader>
          <div className="flex items-center gap-3">
            <ProviderMark id={spec.id} />
            <div className="grid gap-1">
              <DialogTitle>{fmt(V.title, { name })}</DialogTitle>
              <DialogDescription>{interest ? fmt(V.doneText, { email: account?.user?.email ?? "", name }) : fmt(V.text, { name })}</DialogDescription>
            </div>
          </div>
        </DialogHeader>
        {!interest && (
          <Field label={V.volume} htmlFor="interest-volume">
            <Select
              id="interest-volume"
              value={volume}
              onValueChange={setVolume}
              options={[{ value: "none", label: V.volumeNone }, ...INTEREST.volumes.map((v) => ({ value: v, label: V.volumes[v] }))]}
            />
          </Field>
        )}
        <DialogFooter>
          {interest ? (
            <>
              <Button variant="ghost" loading={busy} onClick={() => act(() => api.removeInterest(spec.id))} data-testid="interest-cancel">
                {V.cancel}
              </Button>
              <Button onClick={() => onOpenChange(false)}>{V.close}</Button>
            </>
          ) : (
            <Button
              loading={busy}
              onClick={() => act(() => api.addInterest({ provider: spec.id, volume: volume === "none" ? undefined : volume }))}
              data-testid="interest-notify"
            >
              {!busy && <BellRing />}
              {V.notify}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// "Mon outil n'y est pas" (my tool is not listed). One free-form request per person (the name can be corrected).
export function OtherDialog({
  open,
  interest,
  onOpenChange,
  onChange,
}: {
  open: boolean;
  interest: Interest | undefined;
  onOpenChange: (o: boolean) => void;
  onChange: (list: Interest[]) => void;
}) {
  const [note, setNote] = React.useState("");
  const [volume, setVolume] = React.useState("none");
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => {
    if (!open) return;
    setNote(interest?.note ?? "");
    setVolume(interest?.volume ?? "none");
  }, [open, interest?.note, interest?.volume]);
  const V = I.interest;
  const clean = note.trim();
  const save = async () => {
    setBusy(true);
    try {
      onChange(await api.addInterest({ provider: STAFF.otherProvider, note: clean, volume: volume === "none" ? undefined : volume }));
      toast.success(fmt(V.otherDone, { note: clean }));
      onOpenChange(false);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md" data-testid="other-dialog">
        <DialogHeader>
          <DialogTitle>{V.otherTitle}</DialogTitle>
          <DialogDescription>{V.otherText}</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (clean.length >= STAFF.otherMinChars) void save();
          }}
        >
          <Field label={V.otherLabel} htmlFor="other-tool">
            <Input
              id="other-tool"
              value={note}
              maxLength={STAFF.otherMaxChars}
              placeholder={V.otherPlaceholder}
              onChange={(e) => setNote(e.target.value)}
              autoFocus
              data-testid="other-tool"
            />
          </Field>
          <Field label={V.volume} htmlFor="other-volume">
            <Select
              id="other-volume"
              value={volume}
              onValueChange={setVolume}
              options={[{ value: "none", label: V.volumeNone }, ...INTEREST.volumes.map((v) => ({ value: v, label: V.volumes[v] }))]}
            />
          </Field>
          <DialogFooter>
            {interest && (
              <Button
                type="button"
                variant="ghost"
                loading={busy}
                onClick={() => void api.removeInterest(STAFF.otherProvider).then((l) => (onChange(l), onOpenChange(false)))}
                data-testid="other-cancel"
              >
                {V.cancel}
              </Button>
            )}
            <Button type="submit" loading={busy} disabled={clean.length < STAFF.otherMinChars} data-testid="other-send">
              {interest ? V.otherUpdate : V.otherSend}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
