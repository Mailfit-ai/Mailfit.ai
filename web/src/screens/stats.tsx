import * as React from "react";
import { ArrowDown, ArrowUp, ArrowUpDown, BarChart3, RefreshCw } from "lucide-react";
import { GainBanner, HoldoutResults } from "./journey-panel";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  PageHeader,
  Skeleton,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
  Tip,
} from "../components/ui";
import { useNewNewsletter } from "../components/app-shell";
import { api, type Stats, type StatsOverview } from "../lib/api";
import { cn } from "../lib/utils";
import { STATS_VIEW } from "../../../shared/config";
import { Link, navigate, PATHS } from "../lib/router";
import { useData } from "../lib/session";
import { fmt, formatDate, locale, num, plural, provider, t } from "../i18n";
import { StatusBadge } from "./newsletters";

const S = t.stats;

export function StatsScreen({ id }: { id?: string }) {
  return id ? <NewsletterStats id={id} /> : <StatsList />;
}

type Item = StatsOverview["items"][number];
type SortKey = "sentAt" | "recipients" | "openRate" | "clickRate" | "name";

// Rate as a percentage, in the interface language.
const percent = (r: number) => new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 }).format(r);
const points = (gap: number) => `${gap > 0 ? "+" : ""}${gap.toLocaleString(locale, { maximumFractionDigits: 1 })}`;

// A newsletter's figures taken from its versions: recipients, opens, clicks, best and worst
// version (only with enough recipients), gap with the single version.
function figures(it: Item) {
  const sum = (k: "n" | "opens" | "clicks") => it.versions.reduce<number | null>((a, v) => (v[k] === null ? a : (a ?? 0) + (v[k] as number)), null);
  const recipients = sum("n") ?? 0;
  const opens = sum("opens");
  const clicks = sum("clicks");
  const rate = (v: { n: number; clicks: number | null }) => (v.clicks === null || v.n === 0 ? null : v.clicks / v.n);
  const ranked = it.versions.filter((v) => !v.holdout && v.n >= STATS_VIEW.minPerVersion && rate(v) !== null).sort((a, b) => rate(b)! - rate(a)!);
  const holdout = it.versions.find((v) => v.holdout && v.n >= STATS_VIEW.minPerVersion && rate(v) !== null);
  const vs = (v: (typeof ranked)[number] | undefined) => (v && holdout ? Math.round((rate(v)! - rate(holdout)!) * 1000) / 10 : null);
  const best = ranked.length >= 2 ? ranked[0] : undefined;
  const worst = ranked.length >= 2 ? ranked[ranked.length - 1] : undefined;
  return {
    recipients,
    opens,
    clicks,
    openRate: opens !== null && recipients ? opens / recipients : null,
    clickRate: clicks !== null && recipients ? clicks / recipients : null,
    best: best && { name: best.name, rate: rate(best)!, gap: vs(best) },
    worst: worst && { name: worst.name, rate: rate(worst)!, gap: vs(worst) },
  };
}

function StatsList() {
  const data = useData(() => api.statsOverview());
  const { create, busy } = useNewNewsletter();
  const [sort, setSort] = React.useState<{ key: SortKey; desc: boolean }>({ key: "sentAt", desc: true });
  const rows = React.useMemo(() => {
    const list = (data.data?.items ?? []).map((it) => ({ it, f: figures(it) }));
    const value = (r: (typeof list)[number]): number | string => {
      if (sort.key === "name") return r.it.name.toLocaleLowerCase(locale);
      if (sort.key === "sentAt") return r.it.sentAt ?? "";
      if (sort.key === "recipients") return r.f.recipients;
      return (sort.key === "openRate" ? r.f.openRate : r.f.clickRate) ?? -1;
    };
    return list.sort((a, b) => {
      const x = value(a);
      const y = value(b);
      const c = typeof x === "string" ? x.localeCompare(String(y)) : x - (y as number);
      return sort.desc ? -c : c;
    });
  }, [data.data, sort]);
  const header = (key: SortKey, label: string, right = true) => (
    <TH className={right ? "text-right" : undefined} aria-sort={sort.key === key ? (sort.desc ? "descending" : "ascending") : "none"}>
      <button
        type="button"
        className={cn("inline-flex items-center gap-1 hover:text-foreground", sort.key === key && "text-foreground")}
        onClick={() => setSort((s) => ({ key, desc: s.key === key ? !s.desc : key !== "name" }))}
        data-testid={`stats-sort-${key}`}
      >
        {label}
        {sort.key === key ? sort.desc ? <ArrowDown className="size-3" /> : <ArrowUp className="size-3" /> : <ArrowUpDown className="size-3 opacity-40" />}
      </button>
    </TH>
  );
  const items = data.data?.items ?? [];
  return (
    <div className="mx-auto max-w-6xl px-4 py-6 sm:px-8 sm:py-8">
      <PageHeader title={S.title} />
      {data.error && <ErrorState message={data.error} onRetry={() => void data.reload()} retryLabel={t.common.retry} />}
      {data.loading && !data.data && <Skeleton className="h-40" />}
      {data.data && items.length === 0 && (
        <EmptyState
          icon={<BarChart3 />}
          title={S.empty}
          description={S.emptyHint}
          action={
            <Button loading={busy} onClick={() => void create()}>
              {S.overview.write}
            </Button>
          }
        />
      )}
      {items.length > 0 && (
        <div className="grid gap-6">
          {/* What personalization brings (vs. single version), then the curve and the branches. */}
          <div className="empty:hidden">
            <GainBanner />
          </div>
          <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            <Curve items={items} />
            <Branches branches={data.data!.branches} />
          </div>
          <div className="overflow-x-auto rounded-xl border" data-testid="stats-list">
            <Table>
              <THead>
                <TR>
                  {header("name", S.columns.name, false)}
                  {header("sentAt", S.columns.sent, false)}
                  {header("recipients", S.recipients)}
                  {header("openRate", S.columns.opens)}
                  {header("clickRate", S.columns.clicks)}
                  <TH>{S.overview.best}</TH>
                  <TH>{S.overview.worst}</TH>
                </TR>
              </THead>
              <TBody>
                {rows.map(({ it, f }) => (
                  <TR key={it.id} className="cursor-pointer" onClick={() => navigate(PATHS.statsOf(it.id))}>
                    <TD className="min-w-48 font-medium">
                      <Link to={PATHS.statsOf(it.id)} className="hover:underline" onClick={(e) => e.stopPropagation()}>
                        {it.name}
                      </Link>
                      {it.status !== "done" && (
                        <span className="ms-2 align-middle">
                          <StatusBadge status={it.status} />
                        </span>
                      )}
                    </TD>
                    <TD className="whitespace-nowrap text-muted-foreground">{formatDate(it.sentAt, false)}</TD>
                    <TD className="text-right tabular-nums">{num(f.recipients)}</TD>
                    <RateCell value={f.opens} rate={f.openRate} />
                    <RateCell value={f.clicks} rate={f.clickRate} />
                    <VersionCell v={f.best} />
                    <VersionCell v={f.worst} />
                  </TR>
                ))}
              </TBody>
            </Table>
          </div>
          {rows.some(({ f }) => f.best?.gap != null) && <p className="-mt-3 text-xs text-muted-foreground">{S.overview.gapNote}</p>}
        </div>
      )}
    </div>
  );
}

function RateCell({ value, rate }: { value: number | null; rate: number | null }) {
  if (value === null) return <TD className="text-right text-muted-foreground">{S.missing}</TD>;
  return (
    <TD className="text-right">
      <span className="grid justify-items-end">
        <span className="font-medium tabular-nums">{rate !== null ? percent(rate) : "–"}</span>
        <span className="text-xs tabular-nums text-muted-foreground">{num(value)}</span>
      </span>
    </TD>
  );
}

function VersionCell({ v }: { v?: { name: string; rate: number; gap: number | null } }) {
  if (!v) return <TD className="text-muted-foreground">–</TD>;
  return (
    <TD>
      <span className="grid min-w-36 max-w-56">
        <span className="truncate text-sm" title={v.name}>
          {v.name}
        </span>
        <span className="text-xs tabular-nums text-muted-foreground">
          {fmt(S.overview.clickRate, { rate: percent(v.rate) })}
          {v.gap !== null && (
            <span className={cn("ms-1", v.gap > 0 ? "text-success" : v.gap < 0 ? "text-destructive" : "")}>
              {fmt(S.overview.vsHoldout, { gap: points(v.gap) })}
            </span>
          )}
        </span>
      </span>
    </TD>
  );
}

// Click rate of the versions and of the single version, send after send (figures read from the provider).
function Curve({ items }: { items: Item[] }) {
  const points0 = [...items]
    .filter((it) => it.sentAt)
    .sort((a, b) => (a.sentAt! < b.sentAt! ? -1 : 1))
    .slice(-STATS_VIEW.curveMax)
    .map((it) => {
      const own = it.versions.filter((v) => !v.holdout && v.clicks !== null);
      const h = it.versions.find((v) => v.holdout && v.clicks !== null && v.n >= STATS_VIEW.minPerVersion);
      const n = own.reduce((a, v) => a + v.n, 0);
      return {
        id: it.id,
        name: it.name,
        sentAt: it.sentAt!,
        versions: n ? own.reduce((a, v) => a + (v.clicks ?? 0), 0) / n : null,
        holdout: h ? (h.clicks ?? 0) / h.n : null,
      };
    })
    .filter((p) => p.versions !== null);
  const W = 560;
  const H = 180;
  const pad = { l: 40, r: 12, t: 12, b: 26 };
  const max = Math.max(0.01, ...points0.flatMap((p) => [p.versions ?? 0, p.holdout ?? 0])) * 1.15;
  const x = (i: number) => pad.l + (points0.length < 2 ? (W - pad.l - pad.r) / 2 : (i * (W - pad.l - pad.r)) / (points0.length - 1));
  const y = (r: number) => pad.t + (1 - r / max) * (H - pad.t - pad.b);
  const path = (key: "versions" | "holdout") =>
    points0
      .map((p, i) => (p[key] === null ? null : `${x(i)},${y(p[key]!)}`))
      .filter(Boolean)
      .map((pt, i) => `${i ? "L" : "M"}${pt}`)
      .join(" ");
  const hasHoldout = points0.some((p) => p.holdout !== null);
  const ticks = [0, max / 2, max].map((v) => Math.round(v * 1000) / 1000);
  return (
    <Card className="grid min-w-0 content-start gap-3 p-5" data-testid="stats-curve">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-semibold">{S.overview.curveTitle}</h2>
        <span className="flex flex-wrap gap-3 text-xs text-muted-foreground">
          <span className="flex items-center gap-1.5">
            <span className="h-0.5 w-4 rounded bg-brand" />
            {S.overview.curveVersions}
          </span>
          {hasHoldout && (
            <span className="flex items-center gap-1.5">
              <span className="h-0.5 w-4 rounded border-t-2 border-dashed border-muted-foreground" />
              {S.overview.curveHoldout}
            </span>
          )}
        </span>
      </div>
      {points0.length < 2 ? (
        <p className="text-sm text-muted-foreground">{S.overview.curveEmpty}</p>
      ) : (
        <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full" role="img" aria-label={S.overview.curveTitle}>
          {ticks.map((v) => (
            <g key={v}>
              <line x1={pad.l} x2={W - pad.r} y1={y(v)} y2={y(v)} className="stroke-border" strokeWidth={1} />
              <text x={pad.l - 6} y={y(v) + 3} textAnchor="end" className="fill-muted-foreground text-[10px] tabular-nums">
                {percent(v)}
              </text>
            </g>
          ))}
          {hasHoldout && <path d={path("holdout")} fill="none" className="stroke-muted-foreground" strokeWidth={1.5} strokeDasharray="4 3" />}
          <path d={path("versions")} fill="none" className="stroke-brand" strokeWidth={2} />
          {points0.map((p, i) => (
            <g key={p.id}>
              <circle cx={x(i)} cy={y(p.versions!)} r={3.5} className="fill-brand">
                <title>{`${p.name} · ${formatDate(p.sentAt, false)} · ${percent(p.versions!)}${p.holdout !== null ? ` / ${percent(p.holdout)}` : ""}`}</title>
              </circle>
              {(i === 0 || i === points0.length - 1) && (
                <text x={x(i)} y={H - 8} textAnchor={i === 0 ? "start" : "end"} className="fill-muted-foreground text-[10px]">
                  {formatDate(p.sentAt, false)}
                </text>
              )}
            </g>
          ))}
        </svg>
      )}
    </Card>
  );
}

// Per branch (saved axis, otherwise the fields that split the groups): clicks of the versions against the single version, with the same
// test as the measurement; no figure as long as the sample does not allow a conclusion.
function Branches({ branches }: { branches: StatsOverview["branches"] }) {
  return (
    <Card className="grid min-w-0 content-start gap-3 p-5" data-testid="stats-branches">
      <div className="grid gap-1">
        <h2 className="text-base font-semibold">{S.overview.branchesTitle}</h2>
        <p className="text-xs text-muted-foreground">{S.overview.branchesHint}</p>
      </div>
      {branches.length === 0 ? (
        <p className="text-sm text-muted-foreground">{S.overview.branchesEmpty}</p>
      ) : (
        <ul className="grid gap-2">
          {branches.slice(0, STATS_VIEW.branchesMax).map((b) => {
            const c = b.clicks!;
            const conclusive = c.verdict !== "insufficient";
            // Measured on too few newsletters: listed after the others (server), gap without a verdict color.
            const confirmed = b.newsletters >= STATS_VIEW.branchMinNewsletters;
            return (
              <li key={b.attrs.join("+")} className="grid gap-0.5 rounded-lg border bg-background p-3 text-sm">
                <span className="flex items-baseline justify-between gap-3">
                  <span className="min-w-0 truncate font-medium">{b.names.join(" × ")}</span>
                  {conclusive && c.gapPoints !== null && (
                    <span
                      className={cn(
                        "shrink-0 tabular-nums font-medium",
                        !confirmed
                          ? "text-muted-foreground"
                          : c.verdict === "better"
                            ? "text-success"
                            : c.verdict === "worse"
                              ? "text-destructive"
                              : "text-muted-foreground",
                      )}
                    >
                      {c.verdict === "noDifference" ? S.overview.same : fmt(S.overview.gap, { gap: points(c.gapPoints) })}
                    </span>
                  )}
                </span>
                <span className="text-xs text-muted-foreground">
                  {plural(b.newsletters, confirmed ? S.overview.newsletters : S.overview.toConfirm)}
                  {" · "}
                  {conclusive ? fmt(S.overview.rates, { p: percent(c.personalized.rate), h: percent(c.holdout.rate) }) : S.overview.insufficient}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

function Cell({ stats, values, k, recipients }: { stats: Stats; values: Partial<Record<string, number>> | null; k: string; recipients: number }) {
  if (!stats.available.includes(k as never))
    return <span className="text-xs text-muted-foreground">{fmt(S.unavailable, { name: provider(stats.provider).name })}</span>;
  const v = values?.[k];
  if (v === undefined || v === null)
    return (
      <Tip content={S.notYet}>
        <span tabIndex={0} className="text-muted-foreground" aria-label={S.notYet}>
          {S.missing}
        </span>
      </Tip>
    );
  const base = k === "sent" || k === "delivered" ? 0 : (values?.delivered ?? values?.sent ?? recipients);
  return (
    <span className="grid justify-items-end">
      <span className="font-medium tabular-nums">{num(v)}</span>
      {base > 0 && <span className="text-xs tabular-nums text-muted-foreground">{fmt(S.rate, { pct: ((v / base) * 100).toFixed(1).replace(".", ",") })}</span>}
    </span>
  );
}

function NewsletterStats({ id }: { id: string }) {
  const [refreshing, setRefreshing] = React.useState(false);
  const data = useData(() => api.newsletterStats(id, true), [id]);
  const s = data.data;
  // Separate unsubscribes (from everything / from the category) when the newsletter has a category and the send is direct.
  const byCategory = !!s?.category && s.keys.includes("unsubscribes") && s.cohorts.some((c) => c.categoryUnsubscribes != null);
  return (
    <div className="mx-auto max-w-6xl px-8 py-8">
      <PageHeader
        title={s?.name ?? S.title}
        description={s ? `${provider(s.provider).name} · ${formatDate(s.sentAt)}` : undefined}
        back={
          <Link to={PATHS.stats} className="text-sm text-muted-foreground hover:text-foreground">
            {S.title}
          </Link>
        }
        actions={
          <Button
            variant="outline"
            loading={refreshing}
            onClick={async () => {
              setRefreshing(true);
              try {
                data.setData(await api.newsletterStats(id, true));
              } finally {
                setRefreshing(false);
              }
            }}
          >
            {!refreshing && <RefreshCw />}
            {S.refresh}
          </Button>
        }
      />
      {data.error && <ErrorState message={data.error} onRetry={() => void data.reload()} retryLabel={t.common.retry} />}
      {data.loading && !s && <Skeleton className="h-60" />}
      {s && (
        <div className="grid gap-4" data-testid="stats-table">
          {s.example && (
            <Badge variant="brand" className="w-fit">
              {S.exampleBadge}
            </Badge>
          )}
          {s.disconnected && (
            <Badge variant="secondary" className="w-fit" data-testid="stats-disconnected">
              {S.disconnected}
            </Badge>
          )}
          {!!s.uncertain && (
            <Alert variant="warning">
              <AlertDescription>
                {fmt(S.uncertain, { n: s.uncertain })} ·{" "}
                <Link to={PATHS.newsletter(s.id)} className="underline">
                  {s.name}
                </Link>
              </AlertDescription>
            </Alert>
          )}
          {s.errors.map((e) => (
            <Alert key={e} variant="destructive">
              <AlertDescription>{e}</AlertDescription>
            </Alert>
          ))}
          <div className="overflow-x-auto rounded-xl border">
            <Table>
              <THead>
                <TR>
                  <TH>{S.cohort}</TH>
                  <TH className="text-right">{S.recipients}</TH>
                  {s.keys.map((k) => (
                    <React.Fragment key={k}>
                      <TH className="text-right">{k === "unsubscribes" && byCategory ? S.unsubscribedAll : S.keys[k]}</TH>
                      {k === "unsubscribes" && byCategory && (
                        <TH className="text-right" data-testid="stats-category-unsubscribes">
                          {fmt(S.unsubscribedCategory, { name: s.category!.name })}
                        </TH>
                      )}
                    </React.Fragment>
                  ))}
                </TR>
              </THead>
              <TBody>
                {s.cohorts.map((c) => (
                  <TR key={c.cohortId}>
                    <TD className="font-medium">{c.name}</TD>
                    <TD className="text-right tabular-nums">{num(c.recipients)}</TD>
                    {s.keys.map((k) => (
                      <React.Fragment key={k}>
                        <TD className="text-right">
                          <Cell stats={s} values={c.values} k={k} recipients={c.recipients} />
                        </TD>
                        {k === "unsubscribes" && byCategory && (
                          <TD className="text-right tabular-nums">{c.categoryUnsubscribes == null ? S.missing : num(c.categoryUnsubscribes)}</TD>
                        )}
                      </React.Fragment>
                    ))}
                  </TR>
                ))}
              </TBody>
            </Table>
          </div>
          {s.cohorts.some((c) => s.keys.some((k) => s.available.includes(k as never) && c.values?.[k] == null)) && (
            <p className="text-xs text-muted-foreground">{fmt(S.notYetNote, { missing: S.missing })}</p>
          )}
          {/* Versions vs. single version. */}
          <HoldoutResults nlId={id} />
        </div>
      )}
    </div>
  );
}
