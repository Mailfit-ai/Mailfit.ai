import * as React from "react";
import { Check, ChevronRight, CircleAlert, History, KeyRound, RefreshCw, RotateCcw, Trash2, TriangleAlert, Unplug } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, Badge, Button, Card, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui";
import { useConfirm } from "./confirm";
import { api, type Connection, type SyncEntry } from "../lib/api";
import { useData, useSession } from "../lib/session";
import { cn } from "../lib/utils";
import { fmt, formatDate, num, provider, t } from "../i18n";
import type { PlatformSpec, SourceSpec } from "../../../shared/integrations";
import { CapabilitiesList, ChecksList, ConnectDialog, FactsList } from "./integration-connect";
import { ProviderMark } from "./provider-mark";

// A connected integration: its state, sync history, settings and disconnection.

const I = t.integrations;
type Spec = PlatformSpec | SourceSpec;

function HistoryList({ connectionId }: { connectionId: string }) {
  const h = useData(() => api.connectionHistory(connectionId), [connectionId]);
  if (!h.data) return null;
  if (!h.data.length) return <p className="text-xs text-muted-foreground">{I.historyEmpty}</p>;
  return (
    <ul className="grid gap-1 text-xs" data-testid="connection-history">
      {h.data.slice(0, 10).map((e: SyncEntry) => (
        <li key={e.startedAt + e.trigger} className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
          {e.ok ? <Check className="size-3.5 text-success" /> : <CircleAlert className="size-3.5 text-destructive" />}
          <span className="tabular-nums text-muted-foreground">{formatDate(e.startedAt)}</span>
          <span>{I.triggers[e.trigger] ?? e.trigger}</span>
          {e.ok ? <span className="tabular-nums">{fmt(I.historyRecords, { n: num(e.records) })}</span> : <span className="text-destructive">{e.message}</span>}
        </li>
      ))}
    </ul>
  );
}

function DisconnectDialog({
  connection,
  open,
  onOpenChange,
  onDone,
}: {
  connection: Connection;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onDone: () => void;
}) {
  const policy = useData(() => api.connectionPolicy());
  const [busy, setBusy] = React.useState(false);
  const name = provider(connection.provider).name;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md" data-testid="disconnect-dialog">
        <DialogHeader>
          <DialogTitle>{fmt(I.disconnectTitle, { name })}</DialogTitle>
          {connection.kind === "platform" && <DialogDescription>{I.scheduledPaused}</DialogDescription>}
        </DialogHeader>
        {policy.data && (
          <div className="grid gap-4 text-sm sm:grid-cols-2">
            <div className="grid content-start gap-1.5">
              <p className="text-xs font-medium text-muted-foreground">{I.erasedTitle}</p>
              {policy.data.erased.map((k) => (
                <p key={k} className="flex items-start gap-2">
                  <Trash2 className="mt-0.5 size-3.5 shrink-0 text-destructive" />
                  {I.policy[k] ?? k}
                </p>
              ))}
            </div>
            <div className="grid content-start gap-1.5">
              <p className="text-xs font-medium text-muted-foreground">{I.keptTitle}</p>
              {policy.data.kept.map((k) => (
                <p key={k} className="flex items-start gap-2">
                  <Check className="mt-0.5 size-3.5 shrink-0 text-success" />
                  {I.policy[k] ?? k}
                </p>
              ))}
            </div>
          </div>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t.common.cancel}
          </Button>
          <Button
            variant="destructive"
            loading={busy}
            data-testid="disconnect-confirm"
            onClick={async () => {
              setBusy(true);
              try {
                await api.disconnectConnection(connection.id);
                onOpenChange(false);
                onDone();
              } catch (e) {
                toast.error((e as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            {I.disconnect}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// Status, what was found and checked, history; sync, replace the key, disconnect,
// reconnect, forget.
export function ConnectionCard({
  connection,
  onChange,
  enriched,
  canManage,
}: {
  connection: Connection;
  onChange: () => void;
  enriched?: number;
  canManage: boolean;
}) {
  const { meta } = useSession();
  const [busy, setBusy] = React.useState<"sync" | "forget" | null>(null);
  const [dialog, setDialog] = React.useState<null | "replace" | "reconnect" | "disconnect">(null);
  const [showHistory, setShowHistory] = React.useState(false);
  const confirm = useConfirm();
  const spec = (meta?.platforms.find((x) => x.id === connection.provider) ?? meta?.sources.find((x) => x.id === connection.provider)) as Spec | undefined;
  const platformSpec = connection.kind === "platform" ? (spec as PlatformSpec | undefined) : undefined;
  const off = connection.status === "disconnected";
  const statusVariant = connection.status === "ok" ? "success" : connection.status === "error" ? "destructive" : "secondary";
  const p = provider(connection.provider);
  const hasSecret = !!spec?.fields.some((f) => f.type === "secret" || f.type === "file");
  const sub = off
    ? connection.disconnectedAt && fmt(I.disconnectedOn, { date: formatDate(connection.disconnectedAt) })
    : connection.status === "error" && connection.errorSince
      ? fmt(I.errorSince, { date: formatDate(connection.errorSince) })
      : connection.lastSyncAt
        ? fmt(I.lastSync, { date: formatDate(connection.lastSyncAt) })
        : I.neverSynced;
  return (
    <Card className={cn("grid gap-4 p-5", off && "bg-muted/40")} data-testid={`connection-${connection.provider}`}>
      {confirm.element}
      <div className="flex flex-wrap items-start gap-3">
        <ProviderMark id={connection.provider} />
        <div className="grid min-w-0 flex-1 gap-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{connection.label}</span>
            <Badge variant={statusVariant} data-testid="connection-status">
              {I.status[connection.status]}
            </Badge>
            {spec?.example && <Badge variant="brand">{I.exampleBadge}</Badge>}
            {connection.syncState && (
              <Badge variant="secondary" data-testid="connection-sync-state">
                {I.syncState[connection.syncState]}
              </Badge>
            )}
          </div>
          <span className="text-xs text-muted-foreground">
            {sub}
            {!off && enriched !== undefined && ` · ${fmt(I.enriched, { n: num(enriched), total: num(connection.recordCount) })}`}
          </span>
          {connection.status === "error" && connection.lastSuccessAt && (
            <span className="text-xs text-muted-foreground">{fmt(I.lastSuccess, { date: formatDate(connection.lastSuccessAt) })}</span>
          )}
        </div>
        {canManage && (
          <div className="flex flex-wrap gap-1">
            {off ? (
              <>
                <Button size="sm" onClick={() => setDialog("reconnect")} data-testid="connection-reconnect">
                  <RotateCcw />
                  {I.reconnect}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  loading={busy === "forget"}
                  data-testid="connection-forget"
                  onClick={async () => {
                    const ok = await confirm.ask({
                      title: fmt(I.forgetConfirm, { name: p.name }),
                      confirmLabel: I.forget,
                      destructive: true,
                      action: () => api.deleteConnection(connection.id),
                    });
                    if (ok !== null) onChange();
                  }}
                >
                  {busy !== "forget" && <Trash2 />}
                  {I.forget}
                </Button>
              </>
            ) : (
              <>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={I.sync}
                  title={I.sync}
                  loading={busy === "sync"}
                  onClick={async () => {
                    setBusy("sync");
                    try {
                      const c = await api.syncConnection(connection.id);
                      if (c.status === "error" && c.lastError) toast.error(c.lastError);
                      else toast.success(fmt(I.synced, { name: c.label, n: c.recordCount }));
                      onChange();
                    } catch (e) {
                      toast.error((e as Error).message);
                    } finally {
                      setBusy(null);
                    }
                  }}
                >
                  {busy !== "sync" && <RefreshCw />}
                </Button>
                {hasSecret && !spec?.example && (
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={I.replaceKey}
                    title={I.replaceKey}
                    onClick={() => setDialog("replace")}
                    data-testid="connection-replace"
                  >
                    <KeyRound />
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={I.disconnect}
                  title={I.disconnect}
                  onClick={() => setDialog("disconnect")}
                  data-testid="connection-disconnect"
                >
                  <Unplug />
                </Button>
              </>
            )}
          </div>
        )}
      </div>
      {connection.lastError && !off && (
        <Alert variant="destructive">
          <CircleAlert />
          <AlertDescription>{connection.lastError}</AlertDescription>
        </Alert>
      )}
      {connection.truncated && !off && (
        <Alert variant="warning">
          <TriangleAlert />
          <AlertDescription>{I.truncated}</AlertDescription>
        </Alert>
      )}
      {!off && <FactsList facts={connection.summary} />}
      {!off && <ChecksList checks={connection.summary.checks} />}
      {platformSpec && !off && (
        <div className="border-t pt-4">
          <p className="pb-2 text-xs font-medium text-muted-foreground">{I.capabilities.title}</p>
          <CapabilitiesList spec={platformSpec} />
        </div>
      )}
      {!spec?.example && (
        <div className="border-t pt-3">
          <button
            type="button"
            className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
            onClick={() => setShowHistory((v) => !v)}
            data-testid="connection-history-toggle"
          >
            <History className="size-3.5" />
            {I.history}
            <ChevronRight className={cn("size-3.5 transition-transform", showHistory && "rotate-90")} />
          </button>
          {showHistory && (
            <div className="pt-2">
              <HistoryList connectionId={connection.id} />
            </div>
          )}
        </div>
      )}
      {spec && (dialog === "replace" || dialog === "reconnect") && (
        <ConnectDialog spec={spec} open onOpenChange={(o) => !o && setDialog(null)} onConnected={() => onChange()} mode={{ kind: dialog, connection }} />
      )}
      <DisconnectDialog connection={connection} open={dialog === "disconnect"} onOpenChange={(o) => !o && setDialog(null)} onDone={onChange} />
    </Card>
  );
}
