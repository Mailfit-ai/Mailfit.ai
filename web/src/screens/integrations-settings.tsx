import * as React from "react";
import { ErrorState, Skeleton } from "../components/ui";
import { IntegrationGrid, useSyncPolling } from "../components/integrations";
import { ConnectDialog } from "../components/integration-connect";
import { ConnectionCard } from "../components/connection-card";
import { api } from "../lib/api";
import { useData, useSession } from "../lib/session";
import { t } from "../i18n";
import type { PlatformSpec, SourceSpec } from "../../../shared/integrations";

// Settings > Integrations. Sending software (only one active), sources; disconnected integrations
// stay visible so they can be reconnected or forgotten. Everything shown comes from the registry.
export function IntegrationsTab() {
  const { meta, account } = useSession();
  const conns = useData(() => api.connections());
  useSyncPolling(conns.data, conns.reload);
  const knowledge = useData(() => api.knowledge(), [conns.data]);
  const [picked, setPicked] = React.useState<PlatformSpec | SourceSpec | null>(null);
  const canManage = !!account?.permissions?.manageIntegrations;
  if (conns.error) return <ErrorState message={conns.error} onRetry={() => void conns.reload()} retryLabel={t.common.retry} />;
  if (!conns.data) return <Skeleton className="h-60" />;
  const reload = () => void conns.reload();
  const platforms = conns.data.filter((c) => c.kind === "platform");
  const active = platforms.find((c) => c.status !== "disconnected");
  const sources = conns.data.filter((c) => c.kind === "source");
  return (
    <div className="grid gap-10">
      <section className="grid gap-4" data-testid="settings-platform">
        <h2 className="text-lg font-semibold">{t.integrations.platform}</h2>
        {active && <ConnectionCard connection={active} onChange={reload} canManage={canManage} />}
        {platforms
          .filter((c) => c.status === "disconnected")
          .map((c) => (
            <ConnectionCard key={c.id} connection={c} onChange={reload} canManage={canManage && !active} />
          ))}
        {!active && canManage && <IntegrationGrid specs={meta?.platforms ?? []} connected={platforms} onPick={setPicked} />}
        {active && <p className="text-xs text-muted-foreground">{t.integrations.replacePlatform}</p>}
      </section>
      <section className="grid gap-4" data-testid="settings-sources">
        <h2 className="text-lg font-semibold">{t.integrations.sources}</h2>
        {sources.map((s) => (
          <ConnectionCard
            key={s.id}
            connection={s}
            onChange={reload}
            enriched={knowledge.data?.sources.find((k) => k.id === s.id)?.enriched}
            canManage={canManage}
          />
        ))}
        {canManage && <IntegrationGrid specs={meta?.sources ?? []} connected={sources} onPick={setPicked} />}
      </section>
      <ConnectDialog spec={picked} open={!!picked} onOpenChange={(o) => !o && setPicked(null)} onConnected={reload} />
    </div>
  );
}
