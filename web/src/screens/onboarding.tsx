import { ShowcaseEnterButton } from "../components/showcase";
import { capture } from "../lib/analytics";
import * as React from "react";
import { ArrowRight, Check, ChevronDown, Search, Sparkles } from "lucide-react";
import { Alert, AlertDescription, Button, Card, Eyebrow, Input, Skeleton } from "../components/ui";
import { LogoutButton } from "../components/public-layout";
import { LocaleSwitcher, ThemeToggle } from "../components/locale-switcher";
import { Logo } from "../components/logo";
import { WorkspaceSwitcher } from "../components/app-shell";
import { ExampleButton, IntegrationGrid, useSyncPolling } from "../components/integrations";
import { ConnectDialog } from "../components/integration-connect";
import { ConnectionCard } from "../components/connection-card";
import { ProviderMark } from "../components/provider-mark";
import { api, type Connection, type Detection } from "../lib/api";
import { graphApi } from "../lib/graph-api";
import { LeversOverview } from "../components/levers";
import { navigate, PATHS, useLocation } from "../lib/router";
import { useData, useSession } from "../lib/session";
import { cn } from "../lib/utils";
import { fmt, provider, t } from "../i18n";
import type { PlatformSpec, SourceSpec } from "../../../shared/integrations";

const O = t.onboarding;

// Two-step welcome: 1. the newsletter software; 2. the data sources.
export function OnboardingScreen() {
  const { meta, account, refresh } = useSession();
  const { query } = useLocation();
  const step = query.get("etape") === "2" ? 2 : 1;
  React.useEffect(() => capture("onboarding_step", { step }), [step]);
  const conns = useData(() => api.connections());
  useSyncPolling(conns.data, conns.reload);
  const knowledge = useData(() => api.knowledge(), [conns.data]);
  const [picked, setPicked] = React.useState<PlatformSpec | SourceSpec | null>(null);
  // A disconnected integration does not count as sending software.
  const platform = conns.data?.find((c) => c.kind === "platform" && c.status !== "disconnected");
  const sources = conns.data?.filter((c) => c.kind === "source") ?? [];
  const canManage = !!account?.permissions?.manageIntegrations;
  const onConnected = (_c: Connection) => void conns.reload();
  const goStep = (n: number) => navigate(`${PATHS.onboarding}${n === 2 ? "?etape=2" : ""}`);
  // End of the welcome flow: the arrival screen (what the AI understood about the contacts), only once per workspace.
  const [finishing, setFinishing] = React.useState(false);
  const finish = async () => {
    setFinishing(true);
    const a = await graphApi.arrival().catch(() => null);
    setFinishing(false);
    navigate(a && a.contacts > 0 && !a.seen ? PATHS.arrival : PATHS.newsletters);
  };
  return (
    <div className="min-h-full bg-canvas">
      {/* Header of pages outside the application (logo, steps, sign-out), readable from 360 px. */}
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 px-4 py-4 sm:px-8 sm:py-5">
        <Logo />
        <ol className="order-3 flex w-full items-center gap-3 text-sm sm:order-none sm:w-auto" aria-label={fmt(O.step, { n: step })}>
          {[1, 2].map((n) => (
            <li
              key={n}
              aria-current={n === step ? "step" : undefined}
              className={cn("flex items-center gap-2", n === step ? "text-foreground" : "text-muted-foreground")}
            >
              <span
                className={cn(
                  "flex size-6 items-center justify-center rounded-full border text-xs",
                  n < step && "border-success bg-success text-background",
                  n === step && "border-foreground",
                )}
              >
                {n < step ? <Check className="size-3.5" /> : n}
              </span>
              {n === 1 ? t.integrations.platform : t.integrations.sources}
            </li>
          ))}
        </ol>
        <div className="flex items-center gap-3">
          {((account?.workspaces?.length ?? 0) > 1 || (account?.organizations?.length ?? 0) > 1) && (
            <div className="w-56">
              <WorkspaceSwitcher />
            </div>
          )}
          <ShowcaseEnterButton />
          <LogoutButton />
        </div>
      </header>
      <main className="mx-auto grid max-w-4xl gap-8 px-4 pb-16 pt-4 sm:px-6 sm:pt-6">
        <div className="grid gap-3">
          <Eyebrow>{step === 1 && account?.user?.name ? fmt(t.welcome.title, { name: account.user.name.split(" ")[0] }) : fmt(O.step, { n: step })}</Eyebrow>
          <h1 className="text-[28px] font-semibold leading-tight tracking-[-0.03em] text-balance sm:text-3xl">
            {step === 1 ? O.platformTitle : O.sourcesTitle}
          </h1>
          <p className="max-w-2xl text-pretty text-muted-foreground">{step === 1 ? O.platformSubtitle : O.sourcesSubtitle}</p>
        </div>

        {conns.loading && !conns.data ? (
          <div className="grid gap-3 sm:grid-cols-3">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-20" />
            ))}
          </div>
        ) : step === 1 ? (
          <>
            {platform ? (
              <ConnectionCard connection={platform} onChange={() => void conns.reload()} canManage={canManage} />
            ) : (
              <>
                <DetectedPlatforms platforms={meta?.platforms ?? []} connected={conns.data ?? []} onPick={setPicked} />
                <div className="flex flex-wrap items-center gap-3 rounded-xl border border-dashed bg-background p-4">
                  <ExampleButton
                    onDone={async () => {
                      await conns.reload();
                      await refresh();
                      goStep(2);
                    }}
                  />
                  <span className="text-sm text-muted-foreground">{O.tryExampleHint}</span>
                </div>
              </>
            )}
            {/* Never blocking. Without sending software, we continue to the sources (the software is connected later, in Settings). */}
            <div className="flex flex-wrap items-center justify-end gap-2">
              {!platform && <span className="max-w-md text-right text-xs text-muted-foreground sm:basis-full">{t.integrations.noPlatform}</span>}
              <Button variant={platform ? "default" : "outline"} onClick={() => goStep(2)} data-testid="onboarding-next">
                {platform ? t.common.continue : t.integrations.continueWithout}
                <ArrowRight />
              </Button>
            </div>
          </>
        ) : (
          <>
            {sources.length > 0 && (
              <div className="grid gap-3">
                {sources.map((s) => (
                  <ConnectionCard
                    key={s.id}
                    connection={s}
                    onChange={() => void conns.reload()}
                    enriched={knowledge.data?.sources.find((k) => k.id === s.id)?.enriched}
                    canManage={canManage}
                  />
                ))}
              </div>
            )}
            <IntegrationGrid specs={meta?.sources ?? []} connected={sources} onPick={setPicked} />
            {/* After the sync: what can be personalized on (reread when the sources change). */}
            {(conns.data ?? []).some((c) => c.status === "ok") && (
              <LeversOverview
                key={(conns.data ?? [])
                  .filter((c) => c.status === "ok")
                  .map((c) => c.id)
                  .join(",")}
              />
            )}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button variant="ghost" onClick={() => goStep(1)}>
                {t.common.back}
              </Button>
              <Button loading={finishing} onClick={() => void finish()} data-testid="onboarding-finish">
                {sources.length ? O.finish : O.skipSources}
                <ArrowRight />
              </Button>
            </div>
          </>
        )}
      </main>
      <footer className="flex flex-wrap items-center justify-between gap-2 px-3 pb-4 sm:px-6">
        <LocaleSwitcher />
        <ThemeToggle />
      </footer>
      <ConnectDialog spec={picked} open={!!picked} onOpenChange={(o) => !o && setPicked(null)} onConnected={onConnected} />
    </div>
  );
}

// Step 1: sending software guessed from the DNS of the sign-up address's domain. Never blocking:
// with no result (or when slow), the full list is shown as usual.
function DetectedPlatforms({ platforms, connected, onPick }: { platforms: PlatformSpec[]; connected: Connection[]; onPick: (s: PlatformSpec) => void }) {
  const D = O.detect;
  const [domain, setDomain] = React.useState<string | undefined>(undefined);
  const [input, setInput] = React.useState("");
  const [result, setResult] = React.useState<Detection | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [showAll, setShowAll] = React.useState(false);
  React.useEffect(() => {
    let live = true;
    setLoading(true);
    api
      .detectProvider(domain)
      .then((r) => live && setResult(r))
      .catch(() => live && setResult(null))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [domain]);
  const known = (result?.candidates ?? []).filter((c) => platforms.some((p) => p.id === c.provider));
  const strong = known.filter((c) => c.confidence !== "low");
  const top = strong.length ? strong : known;
  const specOf = (id: string) => platforms.find((p) => p.id === id)!;
  const rest = platforms.filter((p) => !top.some((c) => c.provider === p.id));
  const single = strong.length === 1 && strong[0].confidence === "high";
  const name = (id: string) => provider(id).name;
  const headline = !result?.domain
    ? null
    : single
      ? fmt(D.detectedSure, { name: name(strong[0].provider), domain: result.domain })
      : strong.length > 1
        ? fmt(D.detectedSeveral, { domain: result.domain })
        : strong.length === 1
          ? fmt(D.detectedLikely, { name: name(strong[0].provider), domain: result.domain })
          : known.length
            ? fmt(D.detectedWeak, { name: name(known[0].provider), domain: result.domain })
            : null;
  const domainForm = (
    <form
      className="flex max-w-md items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (input.trim()) setDomain(input.trim());
      }}
    >
      <Input aria-label={D.domainLabel} placeholder={D.domainPlaceholder} value={input} onChange={(e) => setInput(e.target.value)} />
      <Button type="submit" variant="outline" disabled={!input.trim()} data-testid="detect-run">
        <Search />
        {D.run}
      </Button>
    </form>
  );
  if (loading) return <Skeleton className="h-28" />;
  return (
    <div className="grid gap-5" data-testid="detected-platforms">
      {result?.consumer && (
        <Alert variant="brand">
          <AlertDescription className="grid gap-3">
            <span>{fmt(D.consumer, { domain: result.domain ?? "" })}</span>
            {domainForm}
          </AlertDescription>
        </Alert>
      )}
      {headline && (
        <div className="grid gap-3">
          <p className="flex items-center gap-2 text-sm font-medium">
            <Sparkles className="size-4 text-primary" />
            {headline}
          </p>
          <div className={single ? "grid" : "grid gap-3 sm:grid-cols-2"}>
            {top.map((c) => (
              <Card
                key={c.provider}
                className={single ? "flex flex-wrap items-center gap-4 p-5" : "flex items-start gap-3 p-4"}
                data-testid={`detected-${c.provider}`}
              >
                <ProviderMark id={c.provider} size={single ? 28 : undefined} className={single ? "size-12 text-lg" : undefined} />
                <div className="grid min-w-0 flex-1 gap-1">
                  <span className={single ? "text-lg font-semibold" : "font-medium"}>{name(c.provider)}</span>
                  <span className="text-xs text-muted-foreground">
                    {D.proof}
                    {t.common.colon}
                    {c.proofs
                      .slice(0, 2)
                      .map((p) => `${D.proofKinds[p.kind] ?? p.kind} ${p.host}`)
                      .join(" · ")}
                  </span>
                </div>
                <Button size={single ? "default" : "sm"} variant={single ? "default" : "outline"} onClick={() => onPick(specOf(c.provider))}>
                  {fmt(D.connectIt, { name: name(c.provider) })}
                </Button>
              </Card>
            ))}
          </div>
          {result?.partial && <span className="text-xs text-muted-foreground">{D.partial}</span>}
        </div>
      )}
      {single && !showAll ? (
        <Button variant="ghost" className="w-fit" onClick={() => setShowAll(true)} data-testid="detect-other">
          <ChevronDown />
          {D.other}
        </Button>
      ) : (
        <IntegrationGrid specs={headline ? rest : platforms} connected={connected} onPick={(sp) => onPick(sp as PlatformSpec)} />
      )}
      {!result?.consumer && (
        <div className="grid gap-1.5">
          <span className="text-xs text-muted-foreground">{D.domainLabel}</span>
          {domainForm}
        </div>
      )}
    </div>
  );
}
