import * as React from "react";
import { Mail } from "lucide-react";
import { toast } from "sonner";
import {
  Combobox,
  Alert,
  AlertDescription,
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  Input,
} from "../components/ui";
import { api, type Newsletter, type SendingSettings, type VersionItem } from "../lib/api";
import { Link, PATHS } from "../lib/router";
import { useEditionAllows } from "../lib/edition";
import { cn } from "../lib/utils";
import { badgeLabel, fmt, provider, t } from "../i18n";

// Newsletter editor: sender, reply-to address and the product mention.

const E = t.editor;

// Displayed mention: forced (free plan, link to the plans) or chosen (link to the setting).
export function BadgeNote({ locked }: { locked: boolean }) {
  const allows = useEditionAllows();
  // Local edition: always there, nothing to change or buy.
  if (!allows("removableBadge"))
    return (
      <p className="text-xs text-muted-foreground" data-testid="badge-note">
        {fmt(E.badgeNote, { label: badgeLabel() })}
      </p>
    );
  return (
    <p className="flex items-center justify-between gap-3 text-xs text-muted-foreground" data-testid="badge-note">
      <span>{fmt(locked ? E.badgeNoteFree : E.badgeNote, { label: badgeLabel() })}</span>
      <Link to={PATHS.settings(locked ? "billing" : "sending")} className="shrink-0 underline">
        {locked ? E.plans : E.badgeSetting}
      </Link>
    </p>
  );
}

export function SenderButton({ nl, onOpen }: { nl: Newsletter; onOpen: () => void }) {
  const s = nl.sender;
  const label = s.fromEmail ? (s.fromName ? `${s.fromName} <${s.fromEmail}>` : s.fromEmail) : E.senderMissing;
  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={onOpen}
      title={label}
      className={cn("min-w-0 max-w-72", !s.fromEmail && "text-destructive")}
      data-testid="open-sender"
    >
      <Mail />
      <span className="truncate">{label}</span>
    </Button>
  );
}

export function SenderDialog({
  nl,
  open,
  onOpenChange,
  onChange,
}: {
  nl: Newsletter;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onChange: () => Promise<void>;
}) {
  const [form, setForm] = React.useState(nl.sender);
  const [settings, setSettings] = React.useState<SendingSettings | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!open) return;
    setForm(nl.sender);
    setError(null);
    api.sending().then(setSettings, () => setSettings(null));
  }, [open, nl.sender]);
  const editable = nl.status === "draft";
  const platformName = settings?.platform ? provider(settings.platform.provider).name : "";
  const identities = settings?.report?.identities?.filter((i) => i.verified && i.kind === "email") ?? [];
  const sameAsFrom = settings?.platform?.delivery.replyTo === "sameAsFrom";
  const save = async (body: Parameters<typeof api.setSender>[1]) => {
    setBusy(true);
    setError(null);
    try {
      await api.setSender(nl.id, body);
      await onChange();
      onOpenChange(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {E.senderTitle}
            <Badge variant={nl.sender.custom ? "brand" : "secondary"}>{nl.sender.custom ? E.senderCustom : E.senderDefault}</Badge>
          </DialogTitle>
          <DialogDescription>{E.senderHint}</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void save({ fromName: form.fromName, fromEmail: form.fromEmail, replyTo: sameAsFrom ? "" : form.replyTo });
          }}
        >
          <Field label={E.fromName} htmlFor="nl-from-name">
            <Input id="nl-from-name" value={form.fromName} disabled={!editable} onChange={(e) => setForm({ ...form, fromName: e.target.value })} />
          </Field>
          <Field
            label={E.fromEmail}
            htmlFor="nl-from-email"
            hint={
              settings?.report && settings.report.email === form.fromEmail && settings.report.verified !== null
                ? fmt(settings.report.verified ? E.senderVerified : E.senderNotVerified, { name: platformName })
                : undefined
            }
          >
            <Combobox
              id="nl-from-email"
              type="email"
              value={form.fromEmail}
              disabled={!editable}
              onChange={(v) => setForm({ ...form, fromEmail: v })}
              options={identities.map((i) => ({ value: i.value }))}
            />
          </Field>
          {sameAsFrom ? (
            <p className="text-xs text-muted-foreground">{fmt(E.replyToSame, { name: platformName })}</p>
          ) : (
            <Field label={E.replyTo} htmlFor="nl-reply-to">
              <Input id="nl-reply-to" type="email" value={form.replyTo} disabled={!editable} onChange={(e) => setForm({ ...form, replyTo: e.target.value })} />
            </Field>
          )}
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          {editable && (
            <DialogFooter>
              {nl.sender.custom && (
                <Button type="button" variant="ghost" loading={busy} onClick={() => void save({ reset: true })}>
                  {E.senderReset}
                </Button>
              )}
              <Button type="submit" loading={busy} data-testid="save-sender">
                {t.common.save}
              </Button>
            </DialogFooter>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function VersionReplyTo({ nl, item, onChange }: { nl: Newsletter; item: VersionItem; onChange: () => Promise<void> }) {
  const [value, setValue] = React.useState(item.version?.replyTo ?? "");
  React.useEffect(() => setValue(item.version?.replyTo ?? ""), [item.version?.replyTo, item.cohort.id]);
  if (!item.version) return null;
  const editable = nl.status === "draft";
  return (
    <label className="flex items-center gap-1.5 text-muted-foreground">
      <span className="shrink-0">
        {E.versionReplyTo}
        {t.common.colon.trimEnd()}
      </span>
      <input
        type="email"
        value={value}
        disabled={!editable}
        placeholder={nl.sender.replyTo || nl.sender.fromEmail || E.versionReplyToPlaceholder}
        onChange={(e) => setValue(e.target.value)}
        onBlur={async () => {
          if (value.trim() === (item.version?.replyTo ?? "")) return;
          try {
            await api.setVersionReplyTo(nl.id, item.cohort.id, value.trim());
            toast.success(E.versionReplyToSaved);
            await onChange();
          } catch (e) {
            toast.error((e as Error).message);
          }
        }}
        className="min-w-0 flex-1 rounded-md bg-transparent px-1.5 py-0.5 outline-none hover:bg-accent focus:bg-accent"
        data-testid="version-reply-to"
      />
    </label>
  );
}
