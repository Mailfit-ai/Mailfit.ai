import * as React from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Badge, Button, Dialog, DialogContent, DialogHeader, DialogTitle, ErrorState, Field, Input, Skeleton, Tip } from "../components/ui";
import { useConfirm } from "../components/confirm";
import { api } from "../lib/api";
import { accountApi } from "../lib/account-api";
import { navigate, PATHS } from "../lib/router";
import { useData, useSession } from "../lib/session";
import { fmt, num, t } from "../i18n";
import { FormDialogFooter } from "../components/dialog-actions";

// Settings > Clients (agency mode): one workspace per client.

const S = t.settings;
const C = t.clientsTab;

const errorOf = (e: unknown) => (e as Error).message;

// The reason a button is disabled, as a tooltip (a disabled button gets no pointer event: the tooltip sits on a wrapper).
function OptionalTip({ content, children }: { content: string | null; children: React.ReactNode }) {
  if (!content) return children;
  return (
    <Tip content={content}>
      <span tabIndex={0} className="inline-flex rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring">
        {children}
      </span>
    </Tip>
  );
}

export function ClientsTab() {
  const { account, refresh, bump } = useSession();
  const clients = useData(() => api.clients());
  const usage = useData(() => accountApi.plan().catch(() => null));
  const confirm = useConfirm();
  const [name, setName] = React.useState("");
  const [addError, setAddError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [renaming, setRenaming] = React.useState<{ id: string; name: string } | null>(null);
  const canManage = !!account?.permissions?.manageClients;
  const usedOf = (id: string) => usage.data?.perWorkspace.find((w) => w.workspaceId === id)?.used ?? 0;
  if (clients.error) return <ErrorState message={clients.error} onRetry={() => void clients.reload()} retryLabel={t.common.retry} />;
  if (!clients.data) return <Skeleton className="h-60" />;
  const single = clients.data.length <= 1;
  return (
    <div className="grid gap-6">
      {canManage && (
        <form
          className="grid gap-1.5"
          noValidate
          onSubmit={async (e) => {
            e.preventDefault();
            if (!name.trim()) return setAddError(t.auth.fieldErrors.clientRequired);
            setBusy(true);
            try {
              await api.createClient(name.trim());
              setName("");
              await clients.reload();
              await refresh();
            } catch (err) {
              setAddError(errorOf(err));
            } finally {
              setBusy(false);
            }
          }}
        >
          <label htmlFor="client-name" className="text-sm font-medium">
            {S.clients.name}
          </label>
          <div className="flex flex-wrap gap-2">
            <Input
              id="client-name"
              value={name}
              aria-invalid={!!addError || undefined}
              aria-describedby={addError ? "client-name-error" : undefined}
              onChange={(e) => {
                setName(e.target.value);
                setAddError(null);
              }}
              className="min-w-0 flex-1 basis-56 sm:max-w-xs"
              data-testid="client-name"
            />
            <Button type="submit" loading={busy} data-testid="client-add">
              {!busy && <Plus />}
              {S.clients.add}
            </Button>
          </div>
          {addError && (
            <p id="client-name-error" role="alert" className="text-sm text-destructive">
              {addError}
            </p>
          )}
        </form>
      )}
      <ul className="divide-y rounded-xl border bg-card" data-testid="clients-list">
        {clients.data.map((c) => (
          <li key={c.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
            <div className="grid min-w-0 flex-1 basis-48 gap-0.5">
              <span className="flex min-w-0 items-center gap-2 font-medium">
                <span className="truncate">{c.name}</span>
                {c.id === account?.workspace?.id && <Badge variant="brand">{S.clients.current}</Badge>}
              </span>
              <span className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                <span>
                  {S.clients.newsletters}
                  {t.common.colon}
                  <span className="tabular-nums">{num(c.newsletters)}</span>
                </span>
                <span>
                  {S.clients.integrations}
                  {t.common.colon}
                  <span className="tabular-nums">{num(c.integrations)}</span>
                </span>
                {usage.data && (
                  <span>
                    {C.used}
                    {t.common.colon}
                    <span className="tabular-nums">{num(usedOf(c.id))}</span>
                  </span>
                )}
              </span>
            </div>
            <div className="flex items-center gap-1">
              {c.id !== account?.workspace?.id && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={async () => {
                    await api.switchWorkspace(c.id);
                    await refresh();
                    bump();
                    navigate(PATHS.app);
                  }}
                >
                  {S.clients.open}
                </Button>
              )}
              {canManage && (
                <>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`${C.rename}${t.common.colon}${c.name}`}
                    onClick={() => setRenaming({ id: c.id, name: c.name })}
                    data-testid="client-rename"
                  >
                    <Pencil />
                  </Button>
                  <OptionalTip content={single ? C.lastClient : null}>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`${C.delete}${t.common.colon}${c.name}`}
                      disabled={single}
                      data-testid="client-delete"
                      onClick={() =>
                        void confirm
                          .ask({
                            title: fmt(C.deleteTitle, { name: c.name }),
                            description: C.deleteText,
                            confirmLabel: C.delete,
                            destructive: true,
                            requireText: c.name,
                            inputLabel: S.clients.name,
                            action: (typed) => accountApi.deleteClient(c.id, typed.trim()),
                          })
                          .then(async (ok) => {
                            if (ok === null) return;
                            toast.success(C.deleted);
                            await clients.reload();
                            await refresh();
                            bump();
                          })
                      }
                    >
                      <Trash2 />
                    </Button>
                  </OptionalTip>
                </>
              )}
            </div>
          </li>
        ))}
      </ul>
      <RenameClientDialog
        client={renaming}
        onClose={() => setRenaming(null)}
        onDone={async () => {
          setRenaming(null);
          toast.success(C.renamed);
          await clients.reload();
          await refresh();
        }}
      />
      {confirm.element}
    </div>
  );
}

function RenameClientDialog({ client, onClose, onDone }: { client: { id: string; name: string } | null; onClose: () => void; onDone: () => Promise<void> }) {
  const [name, setName] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => {
    setName(client?.name ?? "");
    setError(null);
  }, [client]);
  return (
    <Dialog open={!!client} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <form
          className="grid gap-4"
          noValidate
          onSubmit={async (e) => {
            e.preventDefault();
            if (!client) return;
            if (!name.trim()) return setError(t.auth.fieldErrors.clientRequired);
            setBusy(true);
            try {
              await api.renameClient(client.id, name.trim());
              await onDone();
            } catch (err) {
              setError(errorOf(err));
            } finally {
              setBusy(false);
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>{C.renameTitle}</DialogTitle>
          </DialogHeader>
          <Field label={S.clients.name} htmlFor="rename-client" error={error ?? undefined}>
            <Input
              id="rename-client"
              autoFocus
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setError(null);
              }}
            />
          </Field>
          <FormDialogFooter onCancel={onClose} busy={busy} />
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------- Exclusions ----------
