import * as React from "react";
import { Check, Plug } from "lucide-react";
import { toast } from "sonner";
import { Badge, Button } from "./ui";
import { api, type Connection, type Interest } from "../lib/api";
import { useData, useSession } from "../lib/session";
import { provider, t } from "../i18n";
import { displayOrder, isConnectable, type PlatformSpec, type SourceSpec } from "../../../shared/integrations";
import { INTEGRATIONS, STAFF } from "../../../shared/config";
import { InterestDialog, OtherDialog } from "./integration-interest";
import { ProviderMark } from "./provider-mark";
import { useEditionAllows } from "../lib/edition";
const I = t.integrations;

type Spec = PlatformSpec | SourceSpec;

// Load handling: while an integration is waiting for its turn or syncing, the list is polled.
export function useSyncPolling(list: Connection[] | null, reload: () => unknown) {
  const busy = !!list?.some((c) => c.syncState);
  React.useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => void reload(), INTEGRATIONS.pollWhileSyncingMs);
    return () => clearInterval(timer);
  }, [busy, reload]);
}

// Grid of the integrations of one type, taken from the registry: available ones first, then those in beta (clickable
// to ask to be notified). No counter.
export function IntegrationGrid({
  specs,
  connected,
  onPick,
  disabled,
}: {
  specs: Spec[];
  connected: Connection[];
  onPick: (s: Spec) => void;
  disabled?: (s: Spec) => boolean;
}) {
  const interests = useData(() => api.interests());
  const { account } = useSession();
  const allows = useEditionAllows();
  const betaOpen = !!account?.betaOpen;
  const [asked, setAsked] = React.useState<Spec | null>(null);
  const [mine, setMine] = React.useState<Interest[] | null>(null);
  const [other, setOther] = React.useState(false);
  const list = mine ?? interests.data ?? [];
  const otherAsked = list.find((i) => i.provider === STAFF.otherProvider);
  const shown = specs.filter((s) => !s.example);
  const ordered = displayOrder(shown, { betaOpen });
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {ordered.map((s) => {
          const soon = !isConnectable(s, { betaOpen });
          const isOn = connected.some((c) => c.provider === s.id && c.status !== "disconnected");
          const notified = soon && list.some((i) => i.provider === s.id);
          const off = !soon && (disabled?.(s) ?? false);
          return (
            <button
              key={s.id}
              type="button"
              disabled={off && !isOn}
              onClick={() => (soon ? setAsked(s) : onPick(s))}
              data-testid={`integration-${s.id}`}
              className="flex items-start gap-3 rounded-xl border bg-card p-4 text-left transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
            >
              <ProviderMark id={s.id} />
              <span className="grid min-w-0 flex-1 gap-1">
                <span className="flex flex-wrap items-center gap-2 font-medium">
                  {provider(s.id).name}
                  {isOn && (
                    <Badge variant="success">
                      <Check />
                      {t.onboarding.connected}
                    </Badge>
                  )}
                  {soon && (notified ? <Badge variant="brand">{I.notifiedBadge}</Badge> : <Badge variant="secondary">{I.soonBadge}</Badge>)}
                </span>
                <span className="text-xs text-muted-foreground">{provider(s.id).tagline}</span>
              </span>
            </button>
          );
        })}
        {/* A request for a missing tool is read by the team of the hosted service only. */}
        {allows("staffBackOffice") && (
          <button
            type="button"
            onClick={() => setOther(true)}
            data-testid="integration-other"
            className="flex items-start gap-3 rounded-xl border border-dashed bg-card/50 p-4 text-left transition-colors hover:bg-accent"
          >
            <ProviderMark id={STAFF.otherProvider} />
            <span className="grid min-w-0 flex-1 gap-1">
              <span className="flex flex-wrap items-center gap-2 font-medium">
                {I.interest.otherCard}
                {otherAsked && <Badge variant="brand">{I.notifiedBadge}</Badge>}
              </span>
              <span className="truncate text-xs text-muted-foreground">{otherAsked?.note ?? I.interest.otherTagline}</span>
            </span>
          </button>
        )}
      </div>
      <OtherDialog open={other} interest={otherAsked} onOpenChange={setOther} onChange={setMine} />
      <InterestDialog
        spec={asked}
        interest={asked ? list.find((i) => i.provider === asked.id) : undefined}
        onOpenChange={(o) => !o && setAsked(null)}
        onChange={setMine}
      />
    </>
  );
}

// ---------- A connected integration ----------

export function ExampleButton({ onDone, className }: { onDone: () => void; className?: string }) {
  const [busy, setBusy] = React.useState(false);
  const { refresh } = useSession();
  return (
    <Button
      variant="outline"
      className={className}
      loading={busy}
      data-testid="try-example"
      onClick={async () => {
        setBusy(true);
        try {
          const r = await api.loadExample();
          if (r.brandError) toast.warning(r.brandError);
          // The account now says "example data": labels of their fields.
          await refresh().catch(() => null);
          onDone();
        } catch (e) {
          toast.error((e as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      {!busy && <Plug />}
      {busy ? t.onboarding.loadingExample : t.onboarding.tryExample}
    </Button>
  );
}
