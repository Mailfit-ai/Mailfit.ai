import * as React from "react";
import { ArrowRight, GitBranch, PenLine, RefreshCw, Sparkles } from "lucide-react";
import { Button, Card, Eyebrow, Skeleton } from "../components/ui";
import { LogoutButton } from "../components/public-layout";
import { LocaleSwitcher, ThemeToggle } from "../components/locale-switcher";
import { Logo } from "../components/logo";
import { useNewNewsletter } from "../components/app-shell";
import { graphApi, type Arrival } from "../lib/graph-api";
import { Link, navigate, PATHS } from "../lib/router";
import { dotClass, typo } from "../components/graph/shared";
import { fmt, num, plural, t } from "../i18n";
import { GRAPH } from "../../../shared/config";

const A = t.arrival;

// End of the welcome flow: what the AI understood about the contacts, before the first newsletter. Shown once per workspace.
export function ArrivalScreen() {
  const [data, setData] = React.useState<Arrival | null>(null);
  const [busy, setBusy] = React.useState(false);
  const { create, busy: creating } = useNewNewsletter();
  React.useEffect(() => {
    let off = false;
    graphApi.arrival().then(
      (d) => {
        if (off) return;
        // Already seen (or no contact): the screen does not come back.
        if (d.seen || d.contacts === 0) return navigate(PATHS.newsletters, { replace: true });
        setData(d);
        void graphApi.arrivalSeen().catch(() => undefined);
      },
      () => !off && navigate(PATHS.newsletters, { replace: true }),
    );
    return () => {
      off = true;
    };
  }, []);
  // Findings being written: the screen waits, without blocking anything.
  const running = data?.insights.status === "running";
  React.useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => {
      graphApi.arrival().then(
        (d) => setData((cur) => (cur ? { ...d, seen: false } : cur)),
        () => undefined,
      );
    }, GRAPH.insights.pollMs);
    return () => clearInterval(timer);
  }, [running]);
  const readAgain = async () => {
    setBusy(true);
    try {
      const insights = await graphApi.refreshInsights(false);
      setData((cur) => (cur ? { ...cur, insights } : cur));
    } catch {
      setData((cur) => (cur ? { ...cur, insights: { ...cur.insights, status: "error" } } : cur));
    } finally {
      setBusy(false);
    }
  };
  const items = (data?.insights.items ?? []).slice(0, GRAPH.arrival.insights);
  const first = data?.branches[0];
  const max = first ? Math.max(...first.groups.map((g) => g.count), 1) : 1;
  return (
    <div className="min-h-full bg-canvas">
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 px-4 py-4 sm:px-8 sm:py-5">
        <Logo />
        <LogoutButton />
      </header>
      <main className="mx-auto grid max-w-4xl gap-8 px-4 pb-16 pt-4 sm:px-6 sm:pt-6" data-testid="arrival">
        <div className="grid gap-3">
          <Eyebrow>{A.eyebrow}</Eyebrow>
          <h1 className="text-[28px] font-semibold leading-tight tracking-[-0.03em] text-balance sm:text-3xl">{A.title}</h1>
          {data ? (
            <p className="text-pretty text-muted-foreground" data-testid="arrival-counts">
              {fmt(A.counts, { contacts: plural(data.contacts, A.contacts), sources: plural(data.sources, A.sources) })}
            </p>
          ) : (
            <Skeleton className="h-5 w-72" />
          )}
        </div>

        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
          <Card className="grid min-w-0 content-start gap-3 p-5" data-testid="arrival-insights" aria-busy={running}>
            <h2 className="flex items-center gap-2 text-base font-semibold">
              <Sparkles className="size-4 text-brand" />
              {A.insightsTitle}
            </h2>
            {!data || (running && items.length === 0) ? (
              <div className="grid gap-2">
                <p className="flex items-center gap-2 text-sm text-muted-foreground">
                  <RefreshCw className="size-3.5 animate-spin motion-reduce:animate-none" />
                  {t.graph.insightsReading}
                </p>
                {[0, 1, 2].map((k) => (
                  <Skeleton key={k} className="h-16" />
                ))}
              </div>
            ) : items.length === 0 ? (
              <div className="grid justify-items-start gap-2">
                <p className="text-sm text-muted-foreground">{data.insights.error === "aiMonthlyCap" ? t.graph.insightsCap : t.graph.insightsError}</p>
                <Button variant="outline" loading={busy} onClick={() => void readAgain()}>
                  <Sparkles />
                  {t.graph.insightsRead}
                </Button>
              </div>
            ) : (
              <ol className="grid gap-2">
                {items.map((it, k) => (
                  <li key={k} className="flex gap-3 rounded-lg border bg-background p-3 text-sm leading-snug">
                    <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-brand-soft text-xs font-medium text-brand">{k + 1}</span>
                    <span className="text-pretty">{typo(it.text)}</span>
                  </li>
                ))}
              </ol>
            )}
          </Card>

          {/* Graph preview: the groups of the first branch, sized by their count. */}
          <Link
            to={first ? `${PATHS.contacts}?onglet=graphe` : PATHS.contacts}
            className="group relative grid min-h-64 overflow-hidden rounded-xl border border-night-line bg-night bg-[image:var(--graph-stage)] p-5 text-night-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="arrival-graph"
          >
            <div className="grid grid-cols-2 place-items-center gap-x-3 gap-y-4 py-4" aria-hidden>
              {first?.groups.map((g, k) => (
                <span key={g.name} className="grid place-items-center gap-1 text-center">
                  <span
                    className={`block rounded-full opacity-85 ${dotClass(k)}`}
                    style={{ width: `${Math.round(18 + 46 * Math.sqrt(g.count / max))}px`, height: `${Math.round(18 + 46 * Math.sqrt(g.count / max))}px` }}
                  />
                  <span className="max-w-24 truncate text-[11px] text-night-body">{g.name}</span>
                </span>
              ))}
            </div>
            <span className="flex items-center gap-1.5 self-end text-sm font-medium">
              {first ? fmt(A.graphBy, { axis: first.name }) : A.graphOpen}
              <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" />
            </span>
          </Link>
        </div>

        {data && data.branches.length > 0 && (
          <section className="grid gap-3" data-testid="arrival-branches">
            <div className="grid gap-1">
              <h2 className="flex items-center gap-2 text-base font-semibold">
                <GitBranch className="size-4 text-brand" />
                {A.branchesTitle}
              </h2>
              <p className="text-sm text-muted-foreground">{A.branchesHint}</p>
            </div>
            <div className="grid gap-3 md:grid-cols-3">
              {data.branches.map((b) => (
                <Card key={b.axis} className="grid min-w-0 content-start gap-2 p-4">
                  <p className="font-medium">{b.name}</p>
                  <ul className="grid gap-1 text-sm">
                    {b.groups.map((g, k) => (
                      <li key={g.name} className="flex items-center gap-2">
                        <span className={`size-2 shrink-0 rounded-full ${dotClass(k)}`} />
                        <span className="min-w-0 flex-1 truncate">{g.name}</span>
                        <span className="tabular-nums text-muted-foreground">{num(g.count)}</span>
                      </li>
                    ))}
                  </ul>
                </Card>
              ))}
            </div>
          </section>
        )}

        <div className="flex flex-wrap items-center justify-end gap-3">
          <Button variant="ghost" onClick={() => navigate(PATHS.newsletters)} data-testid="arrival-skip">
            {A.skip}
          </Button>
          <Button size="lg" loading={creating} onClick={() => void create()} data-testid="arrival-write">
            {!creating && <PenLine />}
            {A.write}
          </Button>
        </div>
      </main>
      <footer className="flex flex-wrap items-center justify-between gap-2 px-3 pb-4 sm:px-6">
        <LocaleSwitcher />
        <ThemeToggle />
      </footer>
    </div>
  );
}
