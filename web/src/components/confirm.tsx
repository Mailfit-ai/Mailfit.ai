import * as React from "react";
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Field, Input, PasswordInput } from "./ui";
import { t } from "../i18n";

// Confirmation of an action that cannot be undone (deletion, removal, cancellation): a product dialog,
// never window.confirm. `requireText`: the name to type to confirm; `password`: password requested.
// `ask` returns the input (or "" when no input is requested) if the person confirms, null otherwise.

export interface ConfirmOptions {
  title: string;
  description?: React.ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  destructive?: boolean;
  requireText?: string;
  inputLabel?: string;
  password?: boolean;
  // Action run on click: the dialog stays open (button pending) and shows the error if there is one.
  action?: (value: string) => Promise<unknown>;
}

export function useConfirm() {
  const [opts, setOpts] = React.useState<ConfirmOptions | null>(null);
  const [value, setValue] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const resolver = React.useRef<((v: string | null) => void) | null>(null);

  const ask = React.useCallback((o: ConfirmOptions) => {
    setOpts(o);
    setValue("");
    setError(null);
    return new Promise<string | null>((resolve) => {
      resolver.current = resolve;
    });
  }, []);

  const close = (result: string | null) => {
    resolver.current?.(result);
    resolver.current = null;
    setOpts(null);
    setBusy(false);
  };

  const ready = !opts?.requireText || value.trim() === opts.requireText;
  const needsInput = !!opts?.requireText || !!opts?.password;

  const element = (
    <Dialog open={!!opts} onOpenChange={(o) => !o && !busy && close(null)}>
      <DialogContent role="alertdialog" data-testid="confirm-dialog">
        {opts && (
          <form
            className="grid gap-4"
            onSubmit={async (e) => {
              e.preventDefault();
              if (!ready || (opts.password && !value)) return;
              if (!opts.action) return close(value);
              setBusy(true);
              setError(null);
              try {
                await opts.action(value);
                close(value);
              } catch (err) {
                setError((err as Error).message);
                setBusy(false);
              }
            }}
          >
            <DialogHeader>
              <DialogTitle>{opts.title}</DialogTitle>
              {opts.description && <DialogDescription>{opts.description}</DialogDescription>}
            </DialogHeader>
            {needsInput && (
              <Field label={opts.inputLabel ?? ""} htmlFor="confirm-input" error={error ?? undefined}>
                {opts.password ? (
                  <PasswordInput id="confirm-input" autoComplete="current-password" value={value} onChange={(e) => setValue(e.target.value)} autoFocus />
                ) : (
                  <Input
                    id="confirm-input"
                    autoComplete="off"
                    placeholder={opts.requireText}
                    value={value}
                    onChange={(e) => setValue(e.target.value)}
                    autoFocus
                  />
                )}
              </Field>
            )}
            {error && !needsInput && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => close(null)} disabled={busy}>
                {opts.cancelLabel ?? t.common.cancel}
              </Button>
              <Button
                type="submit"
                variant={opts.destructive ? "destructive" : "default"}
                loading={busy}
                disabled={!ready || (opts.password && !value)}
                autoFocus={!needsInput}
                data-testid="confirm-ok"
              >
                {opts.confirmLabel}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
  return { ask, element };
}
