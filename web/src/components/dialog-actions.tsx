import { Button, DialogFooter } from "./ui";
import { t } from "../i18n";

// Cancel and Save at the bottom of a dialog. With a form, Save submits it (onSave absent); without, Save calls onSave.

export function FormDialogFooter({ onCancel, busy, disabled }: { onCancel: () => void; busy: boolean; disabled?: boolean }) {
  return (
    <DialogFooter>
      <Button type="button" variant="outline" onClick={onCancel}>
        {t.common.cancel}
      </Button>
      <Button type="submit" loading={busy} disabled={disabled}>
        {t.common.save}
      </Button>
    </DialogFooter>
  );
}

export function SaveDialogFooter({ onCancel, onSave, busy, disabled }: { onCancel: () => void; onSave: () => void; busy: boolean; disabled?: boolean }) {
  return (
    <DialogFooter>
      <Button variant="outline" onClick={onCancel}>
        {t.common.cancel}
      </Button>
      <Button loading={busy} disabled={disabled} onClick={onSave}>
        {t.common.save}
      </Button>
    </DialogFooter>
  );
}
