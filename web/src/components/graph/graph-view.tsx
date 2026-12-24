import * as React from "react";
import { ArrowRight, Box, Mail, RefreshCw, Sparkles, Table2, X } from "lucide-react";
import { Badge, Button, Card, Select, Skeleton } from "../ui";
import { api } from "../../lib/api";
import { graphApi, type GraphAxis, type GraphCrossing, type GraphState, type Insight, type TableRow } from "../../lib/graph-api";
import { navigate, PATHS } from "../../lib/router";
import { fmt, num, t } from "../../i18n";
import type { Cluster, LayoutOutput } from "./layout";
import type { Graph3DHandle, SceneFlow, SceneLabel } from "./graph-3d";
import { GRAPH, UI_TIMING } from "../../../../shared/config";
import { axisById, decodeBytes, dotClass, rankOf, readPalette, typo, usePrefersReducedMotion } from "./shared";
import { percentPoints } from "../../../../shared/format";

const G = t.graph;
const Graph3D = React.lazy(() => import("./graph-3d"));

// The Graph view of the Contacts page. Points group by the chosen axis; crossed with a second
// axis, they take its color and each cluster shows its composition. Labels placed on the clusters (button: choose
// the value), notable crossings flagged on their cluster, flows of the movements of the last snapshot; hover (name,
// count, share, composition), click on a value (list and "Écrire à ces contacts", i.e. "Write to these contacts"),
// second click on a point (detail card); an AI finding takes the view to what it shows.

export function GraphView({
  state,
  lite,
  onContact,
  onTable,
  initialAxis,
}: {
  state: GraphState;
  lite: boolean;
  // Axis opened right away (link "Voir dans le graphe", i.e. "See in the graph", from a lever).
  initialAxis?: string;
  onContact: (ref: { i?: number; email?: string }) => void;
  onTable: (filters: Record<string, number[]>) => void;
}) {
  const reduced = usePrefersReducedMotion();
  const usable = state.axes.filter((a) => a.values.length >= 2);
  const first = usable.find((a) => a.kind === "offer") ?? usable[0];
  const [axisA, setAxisA] = React.useState<string>(usable.find((a) => a.id === initialAxis)?.id ?? first?.id ?? "");
  const [axisB, setAxisB] = React.useState<string>("");
  // Value chosen on the first axis (a cluster) and value highlighted on the second (a color).
  const [va, setVa] = React.useState<number | null>(null);
  const [vb, setVb] = React.useState<number | null>(null);
  const [layout, setLayout] = React.useState<LayoutOutput | null>(null);
  const [points, setPoints] = React.useState<{ total: number; count: number; sampled: boolean; index: Uint32Array | null } | null>(null);
  const [hover, setHover] = React.useState<{ c: Cluster; x: number; y: number } | null>(null);
  const [unsupported, setUnsupported] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const graph = React.useRef<Graph3DHandle>(null);
  const stage = React.useRef<HTMLDivElement>(null);
  const pendingFocus = React.useRef<string | null>(null);
  const worker = React.useRef<Worker | null>(null);
  const job = React.useRef(0);
  const colors = React.useMemo(() => readPalette(), []);

  const A = axisById(state, axisA);
  const B = axisById(state, axisB);

  // Points (one byte per contact and per axis) then positions, computed by the worker.
  React.useEffect(() => {
    if (!worker.current) {
      worker.current = new Worker(new URL("./layout.worker.ts", import.meta.url), { type: "module" });
      worker.current.onerror = (e) => setError(e.message || G.unsupported);
    }
    const w = worker.current;
    const id = ++job.current;
    const axes = [axisA, axisB].filter(Boolean);
    let cancelled = false;
    graphApi
      .points(axes, lite ? state.maxPointsMobile : state.maxPoints)
      .then((p) => {
        if (cancelled) return;
        const a = axisA ? decodeBytes(p.codes[axisA]) : null;
        const b = axisB ? decodeBytes(p.codes[axisB]) : null;
        setPoints({ total: p.total, count: p.count, sampled: p.sampled, index: p.index ? new Uint32Array(decodeBytes(p.index).buffer) : null });
        w.onmessage = (e: MessageEvent<LayoutOutput & { id: number; ms: number }>) => {
          if (e.data.id !== job.current) return;
          document.documentElement.dataset.graphLayoutMs = String(Math.round(e.data.ms));
          setLayout({
            positions: e.data.positions,
            colors: e.data.colors,
            cluster: e.data.cluster,
            clusters: e.data.clusters,
            bounds: e.data.bounds,
            floor: e.data.floor,
            extent: e.data.extent,
          });
        };
        w.postMessage({ id, n: p.count, a, b, orderA: A ? A.values.map((v) => v.index) : [], orderB: B ? B.values.map((v) => v.index) : [] });
      })
      .catch((e) => setError((e as Error).message));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [axisA, axisB, state.run?.id, lite]);

  React.useEffect(
    () => () => {
      worker.current?.terminate();
      worker.current = null;
    },
    [],
  );

  // View driven by a finding: we wait for the new positions, then fly to the cluster.
  React.useEffect(() => {
    if (!layout || !pendingFocus.current) return;
    const c = layout.clusters.find((x) => x.key === pendingFocus.current);
    pendingFocus.current = null;
    if (c) window.setTimeout(() => graph.current?.focus(c), reduced ? 0 : UI_TIMING.graphFocusDelayMs);
  }, [layout, reduced]);

  const selectedKey = va !== null ? `${va}` : null;
  // The second axis only applies to the displayed grouping (the worker may lag behind).
  const crossed = !!B && !!layout?.clusters[0]?.compo;
  const highlight = crossed && B && vb !== null ? rankOf(B, vb) : null;

  const countOf = (c: Cluster) => (c.a === null ? state.contacts : (A?.values.find((v) => v.index === c.a)?.count ?? c.count));
  const nameOf = (c: Cluster) => (c.a === null ? G.everyone : (A?.values.find((v) => v.index === c.a)?.label ?? ""));
  const clusterIndex = (value: number) => layout?.clusters.findIndex((c) => c.a === value) ?? -1;

  // Notable crossings of the displayed axis: with the second axis if there is one, otherwise with any axis
  // (the strongest per value). They are flagged on the cluster concerned.
  const common = React.useMemo(() => {
    const by = new Map<number, GraphCrossing>();
    if (!A) return by;
    const strength = (c: GraphCrossing) => c.shareInA - c.shareAll;
    for (const c of state.crossings) {
      if (c.axisA !== A.id || (B && c.axisB !== B.id) || !axisById(state, c.axisB)) continue;
      const cur = by.get(c.valueA);
      if (!cur || strength(c) > strength(cur)) by.set(c.valueA, c);
    }
    return by;
  }, [state, A, B]);
  const shown = React.useMemo(
    () =>
      new Set(
        [...common.values()]
          .filter((c) => c.shareInA / Math.max(1e-6, c.shareAll) >= GRAPH.scene.badgeMinLift)
          .sort((p, q) => q.shareInA - q.shareAll - (p.shareInA - p.shareAll))
          .slice(0, GRAPH.scene.badgesShown)
          .map((c) => c.valueA),
      ),
    [common],
  );

  const marked = React.useMemo(() => {
    if (!crossed || !B || !layout) return [];
    return [...common.values()].map((c) => ({ cluster: clusterIndex(c.valueA), color: rankOf(B, c.valueB) })).filter((m) => m.cluster >= 0 && m.color >= 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [common, crossed, B, layout]);

  // Flows: movements of the last snapshot on the displayed axis (without crossing, to stay readable).
  const movements = React.useMemo(() => (A ? state.movements.filter((m) => m.axis === A.id) : []), [state.movements, A]);
  const flows = React.useMemo<SceneFlow[]>(() => {
    if (!A || !layout || crossed) return [];
    const at = (label: string) => clusterIndex(A.values.find((v) => v.label === label)?.index ?? -1);
    return movements
      .filter((m) => m.count >= GRAPH.scene.flowMin)
      .map((m) => ({ from: at(m.from), to: at(m.to), count: m.count, label: fmt(G.flowLabel, { n: m.count, from: m.from, to: m.to }) }))
      .filter((f) => f.from >= 0 && f.to >= 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [movements, layout, crossed, A]);

  const crossWith = (c: GraphCrossing) => {
    setAxisB(c.axisB);
    setVa(c.valueA);
    setVb(c.valueB);
    pendingFocus.current = `${c.valueA}`;
  };

  const badgeOf = (c: Cluster): SceneLabel["badge"] => {
    const cr = c.a !== null ? common.get(c.a) : undefined;
    if (!cr) return null;
    const visible = crossed || shown.has(cr.valueA) || selectedKey === c.key || hover?.c === c;
    if (!visible) return null;
    const other = axisById(state, cr.axisB);
    const rank = other ? rankOf(other, cr.valueB) : -1;
    return {
      text: fmt(G.badge, { pct: percentPoints(cr.shareInA), value: cr.labelB, base: percentPoints(cr.shareAll) }),
      title: crossed ? cr.text : fmt(G.badgeTitle, { axis: other?.name ?? "" }),
      dot: rank >= 0 ? dotClass(rank) : null,
      onClick: () => (crossed ? (setVa(cr.valueA), setVb(vb === cr.valueB ? null : cr.valueB)) : crossWith(cr)),
    };
  };

  const labelFor = (c: Cluster): SceneLabel | null => {
    const n = countOf(c);
    return {
      title: nameOf(c),
      count: num(n),
      share: fmt(G.labelShare, { pct: percentPoints(n / Math.max(1, state.contacts)) }),
      dot: crossed || c.a === null ? null : dotClass(c.color),
      badge: badgeOf(c),
    };
  };

  const choose = (c: Cluster | null) => {
    if (!c || c.a === null) {
      setVa(null);
      graph.current?.focus(null);
      return;
    }
    setVa(c.a);
    graph.current?.focus(c);
  };

  const showInsight = (it: Insight) => {
    const a = axisById(state, it.axis);
    if (!a) return;
    const b = it.crossAxis ? axisById(state, it.crossAxis) : undefined;
    const nva = it.value !== null ? (a.values.find((v) => v.label === it.value)?.index ?? null) : null;
    const nvb = b && it.crossValue !== null ? (b.values.find((v) => v.label === it.crossValue)?.index ?? null) : null;
    const sameView = a.id === axisA && (b?.id ?? "") === axisB;
    setAxisA(a.id);
    setAxisB(b?.id ?? "");
    setVa(nva);
    setVb(nvb);
    if (nva === null) return;
    const key = `${nva}`;
    if (sameView && layout) {
      const c = layout.clusters.find((x) => x.key === key);
      if (c) graph.current?.focus(c);
    } else pendingFocus.current = key;
  };

  const axisOptions = usable.map((a) => ({ value: a.id, label: a.name }));
  const crossOptions = [
    { value: "none", label: G.noCross },
    ...usable.filter((a) => a.id !== axisA && !a.fields.some((f) => A?.fields.includes(f))).map((a) => ({ value: a.id, label: a.name })),
  ];

  const status =
    layout && A
      ? [
          fmt(G.statusContacts, { n: state.contacts }),
          layout.clusters.length === 1 ? G.statusGroup : fmt(G.statusGroups, { n: layout.clusters.length }),
          A.unknown > 0 ? fmt(G.statusUnknown, { n: A.unknown }) : null,
        ]
          .filter(Boolean)
          .join(", ")
      : "";
  const ariaLabel = A
    ? crossed && B
      ? fmt(G.sceneLabelCrossed, { n: state.contacts, axis: A.name, cross: B.name })
      : fmt(G.sceneLabel, { n: state.contacts, axis: A.name })
    : G.tabGraph;

  return (
    <div className="grid gap-4" data-testid="graph-view">
      <div className="flex flex-wrap items-end gap-3">
        <label className="grid gap-1 text-xs text-muted-foreground">
          {G.groupBy}
          <Select
            value={axisA}
            onValueChange={(v) => {
              setAxisA(v);
              if (v === axisB) setAxisB("");
              setVa(null);
              setVb(null);
            }}
            options={axisOptions}
            className="w-64"
          />
        </label>
        <label className="grid gap-1 text-xs text-muted-foreground">
          {G.crossWith}
          <Select
            value={axisB || "none"}
            onValueChange={(v) => {
              setAxisB(v === "none" ? "" : v);
              setVb(null);
            }}
            options={crossOptions}
            className="w-64"
          />
        </label>
        {points?.sampled && <span className="pb-2 text-xs text-muted-foreground">{fmt(G.sampled, { count: points.count, total: points.total })}</span>}
      </div>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
        <div
          ref={stage}
          className="relative h-[560px] overflow-hidden rounded-xl border border-night-line bg-night bg-[image:var(--graph-stage)] md:h-[640px]"
          data-testid="graph-stage"
        >
          {unsupported ? (
            <div className="grid h-full place-items-center p-8 text-center">
              <div className="grid justify-items-center gap-3">
                <Box className="size-8 text-night-body" />
                <p className="text-sm text-night-foreground">{G.unsupported}</p>
                <Button variant="secondary" onClick={() => onTable({})}>
                  <Table2 />
                  {G.seeTable}
                </Button>
              </div>
            </div>
          ) : layout ? (
            <React.Suspense fallback={<Skeleton className="h-full rounded-none bg-night-2" />}>
              <Graph3D
                ref={graph}
                layout={layout}
                palette={colors.palette}
                unknownColor={colors.unknown}
                linkColor={colors.link}
                coreColor={colors.core}
                crossed={crossed}
                selected={selectedKey}
                highlight={highlight}
                marked={marked}
                flows={flows}
                reducedMotion={reduced}
                lite={lite}
                ariaLabel={ariaLabel}
                labelFor={labelFor}
                onHover={(c, at) => setHover(c && at ? { c, ...at } : null)}
                onCluster={choose}
                onPoint={(k) => onContact({ i: points?.index ? points.index[k] : k })}
                onUnsupported={() => setUnsupported(true)}
              />
            </React.Suspense>
          ) : error ? (
            <div className="grid h-full place-items-center text-sm text-night-body">{error}</div>
          ) : (
            <Skeleton className="h-full rounded-none bg-night-2" />
          )}
          <div className="pointer-events-none absolute inset-0 bg-[image:var(--graph-vignette)]" aria-hidden />
          {crossed && B && <ColorLegend axis={B} selected={vb} onPick={(v) => setVb(vb === v ? null : v)} />}
          {status && (
            <p className="pointer-events-none absolute bottom-4 left-4 z-20 text-xs tabular-nums text-night-body" data-testid="graph-status">
              {status}
            </p>
          )}
          {hover && (
            <HoverCard
              hover={hover}
              box={{ w: stage.current?.clientWidth ?? 9999, h: stage.current?.clientHeight ?? 9999 }}
              name={nameOf(hover.c)}
              count={countOf(hover.c)}
              total={state.contacts}
              B={crossed ? (B ?? null) : null}
              common={hover.c.a !== null ? common.get(hover.c.a) : undefined}
              movements={movements.filter((m) => m.from === nameOf(hover.c) || m.to === nameOf(hover.c))}
            />
          )}
        </div>

        <div className="grid content-start gap-4">
          {va !== null && A ? (
            <ValuePanel
              state={state}
              A={A}
              B={crossed ? (B ?? null) : null}
              va={va}
              vb={crossed ? vb : null}
              onClose={() => choose(null)}
              onContact={onContact}
              onTable={onTable}
            />
          ) : (
            <InsightsPanel state={state} onShow={showInsight} />
          )}
        </div>
      </div>
    </div>
  );
}

// Hover card of a cluster: name, count, share; composition when the color follows the second axis; notable
// common point; movements of the last snapshot.
function HoverCard({
  hover,
  box,
  name,
  count,
  total,
  B,
  common,
  movements,
}: {
  hover: { c: Cluster; x: number; y: number };
  box: { w: number; h: number };
  name: string;
  count: number;
  total: number;
  B: GraphAxis | null;
  common: GraphCrossing | undefined;
  movements: GraphState["movements"];
}) {
  const compo = hover.c.compo;
  const sum = compo ? compo.reduce((s, x) => s + x, 0) : 0;
  const parts =
    B && compo
      ? compo
          .map((n, k) => ({ n, k, label: k < B.values.length ? B.values[k].label : G.unknownLegend }))
          .filter((p) => p.n > 0)
          .sort((p, q) => q.n - p.n)
          .slice(0, 4)
      : [];
  return (
    <div
      className="pointer-events-none absolute z-30 grid w-64 gap-2 rounded-lg border border-white/10 bg-night/90 px-3 py-2.5 text-xs text-night-foreground shadow-lg backdrop-blur"
      style={{
        left: hover.x + 16 + 256 > box.w - 8 ? Math.max(8, hover.x - 16 - 256) : hover.x + 16,
        top: hover.y > box.h * 0.6 ? undefined : hover.y + 16,
        bottom: hover.y > box.h * 0.6 ? box.h - hover.y + 16 : undefined,
      }}
    >
      <div>
        <p className="font-semibold">{name}</p>
        <p className="tabular-nums text-night-body">
          {fmt(G.hoverCount, { n: count })} · {fmt(G.hoverShare, { pct: percentPoints(count / Math.max(1, total)) })}
        </p>
      </div>
      {parts.length > 0 && (
        <div className="grid gap-1">
          <p className="text-night-body">{G.composition}</p>
          {parts.map((p) => (
            <div key={p.k} className="flex items-center gap-2">
              <span className={`size-2 shrink-0 rounded-full ${dotClass(p.k < B!.values.length ? p.k : -1)}`} />
              <span className="min-w-0 flex-1 truncate">{p.label}</span>
              <span className="tabular-nums text-night-body">{fmt(G.labelShare, { pct: percentPoints(p.n / Math.max(1, sum)) })}</span>
            </div>
          ))}
        </div>
      )}
      {common && (
        <p className="text-pretty text-night-body">
          <span className="text-night-foreground">{G.commonTitle} : </span>
          {typo(common.text)}
        </p>
      )}
      {movements.slice(0, 2).map((m, k) => (
        <p key={k} className="text-pretty text-night-body">
          {typo(m.text)}
        </p>
      ))}
    </div>
  );
}

// Color legend when it follows the second axis: each value is a button that highlights it in
// every cluster (and keeps it for "Écrire à ces contacts").
function ColorLegend({ axis, selected, onPick }: { axis: GraphAxis; selected: number | null; onPick: (v: number) => void }) {
  return (
    <div className="absolute left-3 top-3 z-20 grid max-w-[calc(100%-1.5rem)] gap-1.5" role="group" aria-label={fmt(G.colorLegend, { axis: axis.name })}>
      <p className="text-[11px] text-night-body">{fmt(G.colorLegend, { axis: axis.name })}</p>
      <div className="flex flex-wrap gap-1">
        {axis.values.map((v, k) => (
          <button
            key={v.index}
            type="button"
            onClick={() => onPick(v.index)}
            aria-pressed={selected === v.index}
            title={G.colorLegendHint}
            className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] text-night-foreground backdrop-blur transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${selected === v.index ? "border-night-foreground/60 bg-night-3/80" : selected !== null ? "border-white/10 bg-night/50 opacity-60 hover:opacity-100" : "border-white/10 bg-night/60 hover:bg-night-2/80"}`}
          >
            <span className={`size-2 rounded-full ${dotClass(k)}`} />
            <span>{v.label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function InsightsPanel({ state, onShow }: { state: GraphState; onShow: (it: Insight) => void }) {
  const [insights, setInsights] = React.useState(state.insights);
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => setInsights(state.insights), [state.insights]);
  // The AI speaks first: while the background reading runs, the screen waits without blocking anything.
  const running = insights.status === "running";
  React.useEffect(() => {
    if (!running) return;
    let off = false;
    const timer = setInterval(() => {
      graphApi.insights().then(
        (r) => !off && setInsights(r),
        () => undefined,
      );
    }, GRAPH.insights.pollMs);
    return () => {
      off = true;
      clearInterval(timer);
    };
  }, [running]);
  const read = async (force: boolean) => {
    setBusy(true);
    try {
      setInsights(await graphApi.refreshInsights(force));
    } catch (e) {
      setInsights({ ...insights, status: "error", error: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const items = insights.items;
  return (
    <>
      <Card className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3 p-5" data-testid="insights" aria-busy={running}>
        <div className="flex items-center justify-between gap-2">
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            <Sparkles className="size-4 text-brand" />
            {G.insightsTitle}
          </h3>
          {items.length > 0 && !running && (
            <Button variant="ghost" size="sm" loading={busy} onClick={() => void read(true)}>
              <RefreshCw />
              {G.insightsReread}
            </Button>
          )}
        </div>
        {insights.status === "stale" && <p className="text-xs text-warning">{G.insightsStale}</p>}
        {insights.status === "error" && <p className="text-xs text-destructive">{insights.error === "aiMonthlyCap" ? G.insightsCap : G.insightsError}</p>}
        {running && items.length === 0 ? (
          <div className="grid gap-2" data-testid="insights-reading">
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <RefreshCw className="size-3.5 animate-spin motion-reduce:animate-none" />
              {G.insightsReading}
            </p>
            {[0, 1, 2].map((k) => (
              <Skeleton key={k} className="h-14" />
            ))}
          </div>
        ) : items.length === 0 ? (
          <Button loading={busy} onClick={() => void read(false)} className="justify-self-start">
            <Sparkles />
            {G.insightsRead}
          </Button>
        ) : (
          <ol className="grid gap-2">
            {items.map((it, k) => (
              <li key={k}>
                <button
                  type="button"
                  onClick={() => onShow(it)}
                  className="group grid w-full gap-1 rounded-lg border p-3 text-left text-sm leading-snug transition-colors hover:border-brand/40 hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="text-pretty">{typo(it.text)}</span>
                  <span className="flex items-center gap-1 text-xs text-brand opacity-80 group-hover:opacity-100">
                    {G.insightShow}
                    <ArrowRight className="size-3" />
                  </span>
                </button>
              </li>
            ))}
          </ol>
        )}
      </Card>
      {state.movements.length > 0 && (
        <Card className="grid gap-2 p-5">
          <h3 className="text-sm font-semibold">{G.movementsTitle}</h3>
          <ul className="grid gap-1.5 text-sm text-muted-foreground">
            {state.movements.slice(0, 5).map((m, k) => (
              <li key={k}>{typo(m.text)}</li>
            ))}
          </ul>
        </Card>
      )}
    </>
  );
}

function ValuePanel({
  state,
  A,
  B,
  va,
  vb,
  onClose,
  onContact,
  onTable,
}: {
  state: GraphState;
  A: GraphAxis;
  B: GraphAxis | null;
  va: number | null;
  vb: number | null;
  onClose: () => void;
  onContact: (ref: { email: string }) => void;
  onTable: (filters: Record<string, number[]>) => void;
}) {
  const a = A.values.find((v) => v.index === va);
  const b = B && vb !== null ? B.values.find((v) => v.index === vb) : undefined;
  const filters: Record<string, number[]> = { [A.key]: va !== null ? [va] : [] };
  if (B && vb !== null) filters[B.key] = [vb];
  const [rows, setRows] = React.useState<{ total: number; items: TableRow[] } | null>(null);
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => {
    setRows(null);
    let off = false;
    graphApi.table({ filters, limit: 8 }).then((r) => !off && setRows(r));
    return () => {
      off = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [A.key, B?.key, va, vb, state.run?.id]);
  if (!a) return null;
  const name = b ? `${a.label} · ${b.label}` : a.label;
  const count = rows?.total ?? (b ? null : a.count);
  const write = async () => {
    setBusy(true);
    try {
      const nl = await api.createNewsletter(fmt(G.newsletterName, { value: name }));
      const q = new URLSearchParams({ axe: A.id, valeur: String(va) });
      if (B && vb !== null) {
        q.set("axe2", B.id);
        q.set("valeur2", String(vb));
      }
      navigate(`${PATHS.newsletter(nl.id)}?${q}`);
    } finally {
      setBusy(false);
    }
  };
  const rank = rankOf(A, a.index);
  return (
    <Card className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4 p-5" data-testid="value-panel">
      <div className="flex items-start justify-between gap-2">
        <div className="grid gap-1">
          <p className="text-xs text-muted-foreground">{B ? `${A.name} · ${B.name}` : A.name}</p>
          <h3 className="flex items-center gap-2 text-lg font-semibold leading-tight">
            <span className={`size-2.5 shrink-0 rounded-full ${dotClass(rank)}`} />
            {name}
          </h3>
          {count !== null && (
            <p className="text-sm tabular-nums text-muted-foreground">
              {fmt(G.hoverCount, { n: count })} · {fmt(G.hoverShare, { pct: Math.round((count / Math.max(1, state.contacts)) * 100) })}
            </p>
          )}
        </div>
        <Button variant="ghost" size="icon" aria-label={G.clear} onClick={onClose}>
          <X />
        </Button>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button loading={busy} onClick={() => void write()}>
          <Mail />
          {G.write}
        </Button>
        <Button variant="outline" onClick={() => onTable(filters)}>
          <Table2 />
          {G.seeInTable}
        </Button>
      </div>
      {A.levers.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          {G.valueLevers}
          {A.levers.map((l) => (
            <Badge key={l.id} variant="secondary">
              {l.name}
            </Badge>
          ))}
        </div>
      )}
      <div className="grid gap-1.5">
        <p className="text-xs font-medium text-muted-foreground">{G.someContacts}</p>
        {!rows ? (
          <Skeleton className="h-40" />
        ) : (
          <ul className="grid min-w-0 grid-cols-[minmax(0,1fr)]">
            {rows.items.map((r) => (
              <li key={r.email}>
                <button
                  type="button"
                  onClick={() => onContact({ email: r.email })}
                  className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="min-w-0 truncate">{r.email}</span>
                  <ArrowRight className="size-3.5 shrink-0 text-muted-foreground" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}
