import * as React from "react";
import { Clock, FlaskConical, Search, TrendingUp } from "lucide-react";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Field,
  Input,
  RadioGroup,
  RadioGroupItem,
  Select,
  Skeleton,
  Switch,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
  Tip,
} from "../components/ui";
import { type Preflight } from "../lib/api";
import {
  versionsApi,
  type Comparison,
  type HoldoutReport,
  type HoldoutSummary,
  type PooledOutcome,
  type NewsletterOptions,
  type Progress,
  type Reason,
  type Timeline,
  type TimingPreview,
} from "../lib/versions-api";
import { useEditionAllows } from "../lib/edition";
import { holdoutHint } from "../lib/holdout-hint";
import { Link, PATHS } from "../lib/router";
import { cn } from "../lib/utils";
import { attrName, fmt, formatDate, locale, num, people, provider, t } from "../i18n";
import { HOLDOUT, TIMING, type TimingMode, JOURNEY, UI_TIMING } from "../../../shared/config";
import { VALUE_LABELS } from "../../../shared/attributes";

// Send settings (single version, per-person send time), journey of each email, single version results.

const A = t.versions;
const pctOf = (r: number) => Math.round(r * 1000) / 10;

// ---------- Settings in the send window ----------

export function SendOptions({ nlId, pf, onChanged }: { nlId: string; pf: Preflight; onChanged: () => void }) {
  const allows = useEditionAllows();
  const [o, setO] = React.useState<NewsletterOptions | null>(null);
  React.useEffect(() => {
    void versionsApi.options(nlId).then(setO, () => setO(null));
  }, [nlId]);
  const save = async (body: Parameters<typeof versionsApi.setOptions>[1]) => {
    setO(await versionsApi.setOptions(nlId, body));
    onChanged();
  };
  if (!o) return <Skeleton className="h-24" />;
  const H = A.holdout;
  const T = A.timing;
  const support = pf.timing?.support;
  const shares = [HOLDOUT.minShare, HOLDOUT.defaultShare, 0.15, HOLDOUT.maxShare].filter((v, i, a) => a.indexOf(v) === i);
  return (
    <div className="grid gap-3" data-testid="send-options">
      <div className="grid gap-2 rounded-lg border px-3 py-3">
        <label className="flex items-start gap-3">
          <Switch
            checked={o.holdout.enabled && o.holdoutInfo.available}
            disabled={!o.holdoutInfo.available}
            onCheckedChange={(on) => void save({ holdout: { enabled: on } })}
            aria-label={H.toggle}
            data-testid="holdout-toggle"
          />
          <span className="grid gap-0.5 text-sm">
            <span className="font-medium">{H.toggle}</span>
            <span className="text-xs text-muted-foreground">{holdoutHint(o.holdoutInfo, pf.holdout?.count, allows("personalizationLimits"))}</span>
          </span>
        </label>
        {o.holdout.enabled && o.holdoutInfo.available && (
          <div className="flex items-center gap-3 pl-12">
            <span className="text-xs text-muted-foreground">{H.share}</span>
            <div className="flex rounded-md border p-0.5">
              {shares.map((s) => (
                <Button
                  key={s}
                  size="sm"
                  type="button"
                  variant={Math.abs(o.holdout.share - s) < 0.001 ? "secondary" : "ghost"}
                  onClick={() => void save({ holdout: { share: s } })}
                >
                  {Math.round(s * 100)} %
                </Button>
              ))}
            </div>
          </div>
        )}
      </div>
      <div className="grid gap-2 rounded-lg border px-3 py-3">
        <span className="text-sm font-medium">{T.title}</span>
        <RadioGroup className="gap-1.5" value={o.timing.mode} onValueChange={(m) => void save({ timing: { mode: m as TimingMode } })}>
          {TIMING.modes.map((m) => {
            const s = support?.[m];
            return (
              <label key={m} className={cn("flex items-start gap-2.5 text-sm", s && !s.ok && "text-muted-foreground")}>
                <RadioGroupItem className="mt-0.5" value={m} disabled={!!s && !s.ok} data-testid={`timing-${m}`} />
                <span className="grid gap-0.5">
                  <span>{T.modes[m]}</span>
                  {s && !s.ok && s.reason && <span className="text-xs">{s.reason}</span>}
                </span>
              </label>
            );
          })}
        </RadioGroup>
        {o.timing.mode === "local" && (
          <div className="grid grid-cols-2 gap-3 pl-6">
            <Field label={T.localTime} htmlFor="local-time">
              <Input
                id="local-time"
                type="time"
                value={o.timing.localTime}
                onChange={(e) => e.target.value && void save({ timing: { localTime: e.target.value } })}
              />
            </Field>
            <Field label={T.localDay} htmlFor="local-day">
              <Input id="local-day" type="date" value={o.timing.localDay ?? ""} onChange={(e) => void save({ timing: { localDay: e.target.value || null } })} />
            </Field>
          </div>
        )}
        {o.timing.mode === "best" && (
          <div className="grid grid-cols-2 gap-3 pl-6">
            <Field label={T.window}>
              <Select
                value={String(o.timing.bestWindowDays)}
                onValueChange={(v) => void save({ timing: { bestWindowDays: Number(v) } })}
                options={Array.from({ length: 7 }, (_, i) => ({ value: String(i + 1), label: fmt(T.windowDays, { n: i + 1 }) }))}
              />
            </Field>
            <Field label={T.localTime} htmlFor="best-time">
              <Input
                id="best-time"
                type="time"
                value={o.timing.localTime}
                onChange={(e) => e.target.value && void save({ timing: { localTime: e.target.value } })}
              />
            </Field>
          </div>
        )}
        {pf.timing && o.timing.mode !== "same" && <TimingDistribution d={pf.timing.distribution} />}
      </div>
    </div>
  );
}

function TimingDistribution({ d }: { d: TimingPreview["distribution"] }) {
  const T = A.timing;
  const known = d.total - (d.sources.workspace ?? 0);
  return (
    <div className="grid gap-1.5 rounded-md bg-muted/50 px-3 py-2.5 text-xs" data-testid="timing-distribution">
      {d.lines.slice(0, 8).map((l, i) => (
        <span key={i}>
          {l.kind === "usage"
            ? fmt(T.lineUsage, { n: l.count })
            : l.kind === "group"
              ? fmt(T.lineGroup, { n: l.count })
              : l.kind === "fallback"
                ? fmt(T.lineFallback, { n: l.count, local: l.local ?? "" })
                : fmt(T.line, { n: l.count, local: l.local ?? "", tz: l.tz ?? "" })}
        </span>
      ))}
      <span className="pt-1 text-muted-foreground">
        {d.first && fmt(T.first, { date: formatDate(d.first) })}
        {d.last && d.last !== d.first && ` · ${fmt(T.last, { date: formatDate(d.last) })}`}
        {` · ${fmt(T.waves, { n: d.waves.length })} · ${fmt(T.sources, { known, total: d.total })}`}
      </span>
    </div>
  );
}

// ---------- Send journey ----------

const KEYS = ["planned", "sent", "delivered", "opened", "clicked", "bounced", "unsubscribed"] as const;

export function JourneyTab({ nlId, status }: { nlId: string; status: string }) {
  const [p, setP] = React.useState<Progress | null>(null);
  React.useEffect(() => {
    let alive = true;
    const load = () =>
      versionsApi.progress(nlId).then(
        (x) => alive && setP(x),
        () => undefined,
      );
    void load();
    if (status !== "sending" && status !== "scheduled") return () => void (alive = false);
    const timer = setInterval(load, JOURNEY.pollMs);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [nlId, status]);
  if (!p) return <Skeleton className="h-40" />;
  const J = A.journey;
  const name = p.provider ? provider(p.provider).name : "";
  return (
    <div className="grid gap-4" data-testid="journey-tab">
      {p.nextWave && (
        <Alert variant="brand">
          <Clock />
          <AlertDescription>{fmt(J.next, { date: formatDate(p.nextWave) })}</AlertDescription>
        </Alert>
      )}
      <div className="overflow-x-auto rounded-xl border bg-background">
        <Table>
          <THead>
            <TR>
              <TH>{J.version}</TH>
              <TH>{J.wave}</TH>
              {KEYS.map((k) => (
                <TH key={k} className="text-right">
                  {J.keys[k]}
                </TH>
              ))}
            </TR>
          </THead>
          <TBody>
            {p.versions.map((v) =>
              v.waves.map((w, i) => (
                <TR key={`${v.cohortId}-${w.wave ?? i}`} className={cn(w.upcoming && "text-muted-foreground")}>
                  <TD className="font-medium">{i === 0 ? v.name : ""}</TD>
                  <TD className="whitespace-nowrap text-xs">
                    {w.wave ? formatDate(w.wave) : J.now}
                    {w.upcoming && (
                      <Badge variant="outline" className="ml-2">
                        {J.upcoming}
                      </Badge>
                    )}
                  </TD>
                  {KEYS.map((k) => (
                    <TD key={k} className="text-right tabular-nums">
                      {w.counts[k] === null ? (
                        <Tip content={fmt(J.notGiven, { name })}>
                          <span tabIndex={0} aria-label={fmt(J.notGiven, { name })}>
                            ·
                          </span>
                        </Tip>
                      ) : (
                        num(w.counts[k] ?? 0)
                      )}
                    </TD>
                  ))}
                </TR>
              )),
            )}
          </TBody>
        </Table>
      </div>
      {KEYS.some((k) => !p.given[k]) && name && (
        <p className="text-xs text-muted-foreground">
          · {fmt(J.notGiven, { name })}
          {t.common.colon}
          {KEYS.filter((k) => !p.given[k])
            .map((k) => J.keys[k].toLowerCase())
            .join(", ")}
        </p>
      )}
      <PersonTimeline nlId={nlId} />
    </div>
  );
}

function PersonTimeline({ nlId }: { nlId: string }) {
  const [q, setQ] = React.useState("");
  const [hits, setHits] = React.useState<{ email: string; cohortId: string; status: string }[]>([]);
  const [tl, setTl] = React.useState<Timeline | null>(null);
  React.useEffect(() => {
    if (!q.trim()) return setHits([]);
    const timer = setTimeout(() => void versionsApi.recipients(nlId, q).then(setHits, () => setHits([])), UI_TIMING.searchDebounceMs);
    return () => clearTimeout(timer);
  }, [nlId, q]);
  const J = A.journey;
  return (
    <div className="grid gap-3 rounded-xl border bg-background p-4">
      <span className="text-sm font-medium">{J.person}</span>
      <div className="relative">
        <Search className="absolute left-3 top-2.5 size-4 text-muted-foreground" />
        <Input className="pl-9" placeholder={J.personSearch} value={q} onChange={(e) => setQ(e.target.value)} data-testid="journey-search" />
      </div>
      {q.trim() && hits.length === 0 && <span className="text-sm text-muted-foreground">{J.noPerson}</span>}
      {hits.length > 0 && !tl && (
        <div className="grid gap-0.5">
          {hits.map((h) => (
            <button
              key={h.email}
              className="rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent"
              onClick={() => void versionsApi.timeline(nlId, h.email).then(setTl)}
            >
              {h.email}
            </button>
          ))}
        </div>
      )}
      {tl && (
        <div className="grid gap-3">
          <div className="flex items-center justify-between gap-2">
            <Link to={PATHS.contact(tl.email)} className="text-sm font-medium underline-offset-4 hover:underline">
              {tl.email}
            </Link>
            <Button size="sm" variant="ghost" onClick={() => setTl(null)}>
              {J.close}
            </Button>
          </div>
          <EmailTimeline tl={tl} />
        </div>
      )}
    </div>
  );
}

export function EmailTimeline({ tl, showName = false }: { tl: Timeline; showName?: boolean }) {
  const J = A.journey;
  return (
    <div className="grid gap-3" data-testid="email-timeline">
      {showName && (
        <div className="grid gap-0.5">
          <span className="font-medium">{tl.newsletterName}</span>
          <span className="text-xs text-muted-foreground">
            {tl.versionName} · {tl.subject}
          </span>
        </div>
      )}
      <ol className="grid gap-1.5 border-l pl-4">
        {tl.steps.map((s, i) => (
          <li key={i} className="relative text-sm">
            <span
              className={cn(
                "absolute -left-[21px] top-1.5 size-2.5 rounded-full border-2 border-background",
                s.kind === "paid" || s.kind === "returned"
                  ? "bg-success"
                  : s.kind === "bounced" || s.kind === "failed" || s.kind === "complained"
                    ? "bg-destructive"
                    : s.kind === "waiting"
                      ? "bg-muted-foreground"
                      : "bg-brand",
              )}
            />
            <span className="font-medium">{J.steps[s.kind] ?? s.kind}</span>
            {s.at && <span className="text-muted-foreground"> · {formatDate(s.at)}</span>}
          </li>
        ))}
      </ol>
      {tl.reason && <WhyThisVersion r={tl.reason} />}
    </div>
  );
}

// Readable field value (an ISO date becomes a calendar date).
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T/;
// A known value ("active", "year") goes through the label table; a list of numbers is read
// with its spaces (otherwise "Heures d'activité" (activity hours) is shown glued into one word).
export function valueText(v: unknown, attr = ""): string {
  if (typeof v === "number") return num(v);
  if (Array.isArray(v)) return v.map((x) => valueText(x)).join(", ");
  const s = String(v);
  if (ISO_DATE.test(s)) return formatDate(s, false);
  const known = VALUE_LABELS[attr]?.[s];
  return known ? known.charAt(0).toUpperCase() + known.slice(1) : s;
}

function WhyThisVersion({ r }: { r: Reason }) {
  const W = A.why;
  const values = Object.entries(r.values)
    .filter(([, v]) => v !== null && v !== "")
    .map(([k, v]) => `${attrName(k)}${t.common.colon}${valueText(v, k)}`)
    .join(" · ");
  return (
    <div className="grid gap-1 rounded-lg bg-muted/50 px-3 py-2.5 text-xs" data-testid="why-version">
      <span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{W.title}</span>
      {r.holdout && <span className="font-medium">{W.holdout}</span>}
      <span>{fmt(W.group, { name: r.cohortName })}</span>
      {r.rule && <span className="text-muted-foreground">{fmt(W.rule, { rule: r.rule })}</span>}
      {values && <span className="text-muted-foreground">{fmt(W.values, { values })}</span>}
      {r.routedFrom && <span>{fmt(W.routed, { name: r.routedFrom.name })}</span>}
      <span className="text-muted-foreground">
        {fmt(W.timing[r.timing.kind] ?? "", { local: r.timing.local, tz: r.timing.tz })}{" "}
        {r.timing.kind !== "same" && `(${W.tzSource[r.timing.tzSource] ?? r.timing.tzSource})`}
      </span>
    </div>
  );
}

// ---------- Single version results ----------

function verdictText(c: Comparison): string {
  const R = A.results;
  if (c.verdict === "better")
    return c.ratio ? fmt(R.better, { ratio: c.ratio.toLocaleString(locale) }) : fmt(R.betterNoRatio, { gap: (c.gapPoints ?? 0).toLocaleString(locale) });
  if (c.verdict === "worse") return fmt(R.worse, { gap: (c.gapPoints ?? 0).toLocaleString(locale) });
  if (c.verdict === "noDifference") return R.noDifference;
  return R.insufficient;
}

export function HoldoutResults({ nlId }: { nlId: string }) {
  const [r, setR] = React.useState<HoldoutReport | null | undefined>(undefined);
  React.useEffect(() => {
    void versionsApi.holdout(nlId).then(setR, () => setR(null));
  }, [nlId]);
  if (r === undefined) return <Skeleton className="h-32" />;
  if (!r) return null;
  const R = A.results;
  if (!r.hasHoldout) return <p className="text-sm text-muted-foreground">{R.noHoldout}</p>;
  const c = r.primary?.comparison ?? null;
  return (
    <div className="grid min-w-0 gap-4 rounded-xl border bg-background p-5" data-testid="holdout-results">
      <div className="flex flex-wrap items-center gap-2">
        <FlaskConical className="size-4 text-brand" />
        <span className="text-base font-semibold">{R.title}</span>
        {r.primary && (
          <Badge variant="outline">
            {R.outcome[r.primary.outcome]} {fmt(R.within, { n: r.windowDays })}
          </Badge>
        )}
      </div>
      {c && (
        <>
          <p className={cn("text-sm font-medium", c.verdict === "better" ? "text-success" : c.verdict === "worse" ? "text-destructive" : "")}>
            {verdictText(c)}
          </p>
          {c.verdict === "insufficient" && c.missing && (
            <ul className="grid list-disc gap-0.5 pl-5 text-sm text-muted-foreground">
              {c.missing.holdoutPeople && <li>{fmt(R.missingHoldout, { n: c.missing.holdoutPeople })}</li>}
              {c.missing.personalizedPeople && <li>{fmt(R.missingPersonalized, { n: c.missing.personalizedPeople })}</li>}
              {c.missing.conversions && <li>{fmt(R.missingConversions, { n: c.missing.conversions })}</li>}
            </ul>
          )}
          <div className="grid gap-2">
            {[
              { label: R.personalized, arm: c.personalized, tone: "bg-brand" },
              { label: R.holdout, arm: c.holdout, tone: "bg-muted-foreground" },
            ].map((x) => {
              const max = Math.max(c.personalized.rate, c.holdout.rate, 0.0001);
              return (
                <div
                  key={x.label}
                  className="grid grid-cols-[110px_minmax(0,1fr)] items-center gap-x-3 gap-y-1 text-sm sm:grid-cols-[140px_minmax(0,1fr)_auto]"
                >
                  <span>{x.label}</span>
                  <div className="h-2.5 rounded-full bg-muted">
                    <div className={cn("h-2.5 rounded-full", x.tone)} style={{ width: `${(x.arm.rate / max) * 100}%` }} />
                  </div>
                  <span className="col-span-2 tabular-nums text-muted-foreground sm:col-span-1">
                    {fmt(R.rate, { pct: num(pctOf(x.arm.rate)) })} · {fmt(R.conversions, { n: x.arm.conversions })} / {people(x.arm.n)}
                  </span>
                </div>
              );
            })}
          </div>
        </>
      )}
      {!r.final && r.windowEndsAt && <p className="text-xs text-muted-foreground">{fmt(R.open, { date: formatDate(r.windowEndsAt, false) })}</p>}
      <div className="flex flex-wrap gap-1.5">
        {r.outcomes
          .filter((o) => o.outcome !== r.primary?.outcome)
          .map((o) => (
            <Badge key={o.outcome} variant="outline" className="h-auto whitespace-normal text-left font-normal">
              {R.outcome[o.outcome]}
              {t.common.colon}
              {o.comparison ? verdictText(o.comparison) : (R.notAvailable[o.missing ?? ""] ?? "")}
            </Badge>
          ))}
      </div>
      {r.perVersion.length > 0 && (
        <div className="grid gap-1.5">
          <span className="text-sm font-medium">{R.perVersion}</span>
          <Table>
            <TBody>
              {r.perVersion.map((v) => (
                <TR key={v.cohortId}>
                  <TD className="font-medium">{v.name}</TD>
                  <TD className="text-right tabular-nums text-muted-foreground">{people(v.n)}</TD>
                  <TD className="text-right tabular-nums">{fmt(R.rate, { pct: num(pctOf(v.rate)) })}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
      )}
    </div>
  );
}

// What personalization brings, over the last measured newsletters decided together: what is measured, both rates,
// then the verdict (or what is still missing). The clicks too when the measure that counts is another one: they are
// what the statistics curve shows, so the banner never says something else than the curve.
export function GainBanner({ compact = false }: { compact?: boolean }) {
  const [s, setS] = React.useState<HoldoutSummary | null>(null);
  React.useEffect(() => {
    void versionsApi.holdoutSummary().then(setS, () => setS(null));
  }, []);
  if (!s || s.measured === 0 || !s.primary) return null;
  const lines = [s.primary, ...(s.clicks && s.primary.outcome !== "clicks" ? [s.clicks] : [])];
  return (
    <Alert variant="brand" className={cn(!compact && "py-4")} data-testid="gain-banner">
      <TrendingUp />
      <AlertDescription className="grid gap-0.5">
        <span className="font-medium">{A.gain.title}</span>
        {lines.map((l) => (
          <span key={l.outcome}>{gainText(l)}</span>
        ))}
      </AlertDescription>
    </Alert>
  );
}

function gainText({ outcome, comparison: c }: PooledOutcome): string {
  const G = A.gain;
  const R = A.results;
  const rate = (r: number) => fmt(R.rate, { pct: num(pctOf(r)) });
  const scope = fmt(c.newsletters === 1 ? G.scopeOne : G.scopeMany, {
    what: R.outcome[outcome],
    n: c.newsletters,
    personalized: rate(c.personalized.rate),
    holdout: rate(c.holdout.rate),
  });
  const gap = num(c.gapPoints ?? 0);
  const verdict =
    c.verdict === "better"
      ? fmt(c.ratio ? G.betterRatio : G.better, { gap, ratio: num(c.ratio ?? 0) })
      : c.verdict === "worse"
        ? fmt(G.worse, { gap })
        : c.verdict === "noDifference"
          ? G.same
          : [
              R.insufficient,
              c.missing?.holdoutPeople && fmt(R.missingHoldout, { n: c.missing.holdoutPeople }),
              c.missing?.personalizedPeople && fmt(R.missingPersonalized, { n: c.missing.personalizedPeople }),
              c.missing?.conversions && fmt(R.missingConversions, { n: c.missing.conversions }),
            ]
              .filter(Boolean)
              .join(" ");
  return `${scope} ${verdict}`;
}
