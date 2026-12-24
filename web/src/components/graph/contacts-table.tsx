import { NO_CAPTURE } from "../../lib/analytics";
import * as React from "react";
import { ArrowDown, ArrowUp, Check, Columns3, Download, Filter, Search, X } from "lucide-react";
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  ErrorState,
  Input,
  Skeleton,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
  Tip,
} from "../ui";
import { graphApi, type GraphState, type TablePage, type TableRow } from "../../lib/graph-api";
import { fmt, t } from "../../i18n";
import { dotClass } from "./shared";
import { UI_TIMING } from "../../../../shared/config";

const G = t.graph;
const T = G.table;
const PAGE = 50;

// The Table view, equivalent to the graph: every contact and all its traits. Selectable
// columns, sorting, filters by value, search, server-side pagination, origin on hover, export.

export function ContactsTable({
  state,
  filters,
  onFilters,
  onContact,
}: {
  state: GraphState;
  filters: Record<string, number[]>;
  onFilters: (f: Record<string, number[]>) => void;
  onContact: (ref: { email: string }) => void;
}) {
  const [q, setQ] = React.useState("");
  const [query, setQuery] = React.useState("");
  const [offset, setOffset] = React.useState(0);
  const [sort, setSort] = React.useState<{ key: string; dir: "asc" | "desc" }>({ key: "", dir: "asc" });
  const defaultCols = React.useMemo(
    () =>
      state.axes
        .filter((a) => a.quality.flags.length === 0)
        .slice(0, 5)
        .map((a) => a.key),
    [state.axes],
  );
  const [cols, setCols] = React.useState<string[]>(defaultCols);
  const [page, setPage] = React.useState<TablePage | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  React.useEffect(() => {
    const id = setTimeout(() => {
      setQuery(q.trim());
      setOffset(0);
    }, UI_TIMING.tableSearchDebounceMs);
    return () => clearTimeout(id);
  }, [q]);
  React.useEffect(() => setOffset(0), [filters]);
  const params = { q: query, offset, limit: PAGE, sort: sort.key || undefined, dir: sort.dir, filters };
  React.useEffect(() => {
    let off = false;
    setError(null);
    graphApi
      .table(params)
      .then((p) => !off && setPage(p))
      .catch((e) => !off && setError((e as Error).message));
    return () => {
      off = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, offset, sort.key, sort.dir, JSON.stringify(filters), state.run?.id]);

  // Unsubscribe categories: a "Abonnement" (subscription) column as soon as the workspace has some.
  const cats = page?.categories ?? [];
  const subscription = (r: TableRow) => {
    if (r.unsubscribed?.all) return <Badge variant="destructive">{T.unsubscribedAll}</Badge>;
    const off = cats.filter((c) => r.unsubscribed?.categories.includes(c.id)).map((c) => c.name);
    if (off.length)
      return (
        <Badge variant="warning" className="max-w-56 truncate">
          {fmt(T.unsubscribedFrom, { names: off.join(", ") })}
        </Badge>
      );
    return <span className="text-muted-foreground">{T.receivesAll}</span>;
  };
  const traitCols = page?.columns.traits ?? [];
  const rawCols = page?.columns.raw ?? [];
  const colOf = (id: string) => traitCols.find((c) => c.id === id);
  const shown = cols.filter((id) => colOf(id) || rawCols.some((r) => r.id === id));
  const toggleCol = (id: string) => setCols((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));
  const toggleFilter = (key: string, index: number) => {
    const cur = filters[key] ?? [];
    const next = cur.includes(index) ? cur.filter((x) => x !== index) : [...cur, index];
    onFilters({ ...filters, [key]: next });
  };
  const sortBy = (key: string) => setSort((s) => (s.key === key ? { key, dir: s.dir === "asc" ? "desc" : "asc" } : { key, dir: "asc" }));
  const active = Object.entries(filters).filter(([, v]) => v.length > 0);

  return (
    <div className={`grid gap-4 ${NO_CAPTURE}`} data-testid="contacts-table">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-full max-w-xs">
          <Search className="absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
          <Input className="pl-8" placeholder={T.search} aria-label={T.search} value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline">
              <Filter />
              {T.filter}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-96 w-72 overflow-y-auto">
            {state.axes.map((a) => (
              <React.Fragment key={a.key}>
                <DropdownMenuLabel>{a.name}</DropdownMenuLabel>
                {a.values.map((v, k) => (
                  <DropdownMenuItem key={v.index} onSelect={(e) => (e.preventDefault(), toggleFilter(a.key, v.index))}>
                    <span className={`size-2 rounded-full ${dotClass(k)}`} />
                    <span className="flex-1 truncate">{v.label}</span>
                    {(filters[a.key] ?? []).includes(v.index) && <Check className="size-3.5 text-brand" />}
                  </DropdownMenuItem>
                ))}
                <DropdownMenuSeparator />
              </React.Fragment>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline">
              <Columns3 />
              {T.columns}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-96 w-72 overflow-y-auto">
            <DropdownMenuLabel>{T.traitsGroup}</DropdownMenuLabel>
            {traitCols.map((c) => (
              <DropdownMenuItem key={c.id} onSelect={(e) => (e.preventDefault(), toggleCol(c.id))}>
                <span className="flex-1 truncate">{c.name}</span>
                {cols.includes(c.id) && <Check className="size-3.5 text-brand" />}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{T.fieldsGroup}</DropdownMenuLabel>
            {rawCols.map((c) => (
              <DropdownMenuItem key={c.id} onSelect={(e) => (e.preventDefault(), toggleCol(c.id))}>
                <span className="flex-1 truncate">{c.name}</span>
                {cols.includes(c.id) && <Check className="size-3.5 text-brand" />}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <Button variant="outline" asChild>
          <a href={graphApi.csvUrl({ ...params, offset: 0, limit: undefined, columns: shown })} download>
            <Download />
            {T.export}
          </a>
        </Button>
      </div>
      {active.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {active.flatMap(([key, idx]) => {
            const c = colOf(key);
            return idx.map((i) => (
              <Badge key={`${key}-${i}`} variant="secondary" className="gap-1.5 pr-1">
                {c?.name}
                {t.common.colon}
                {i < 0 ? c?.unknownLabel : c?.values.find((v) => v.index === i)?.label}
                <button type="button" aria-label={t.common.remove} className="rounded-full p-0.5 hover:bg-accent" onClick={() => toggleFilter(key, i)}>
                  <X className="size-3" />
                </button>
              </Badge>
            ));
          })}
          <Button variant="ghost" size="sm" onClick={() => onFilters({})}>
            {T.clearFilters}
          </Button>
        </div>
      )}
      {error && <ErrorState message={error} retryLabel={t.common.retry} />}
      {!page && !error && <Skeleton className="h-96" />}
      {page && (
        <>
          <div className="overflow-x-auto rounded-xl border">
            <Table>
              <THead>
                <TR>
                  <TH>
                    <SortButton label={T.email} active={sort.key === "email"} dir={sort.dir} onClick={() => sortBy("email")} />
                  </TH>
                  {cats.length > 0 && <TH className="whitespace-nowrap">{T.subscription}</TH>}
                  {shown.map((id) => (
                    <TH key={id} className="whitespace-nowrap">
                      <SortButton
                        label={colOf(id)?.name ?? rawCols.find((r) => r.id === id)?.name ?? id}
                        active={sort.key === id}
                        dir={sort.dir}
                        onClick={() => sortBy(id)}
                      />
                    </TH>
                  ))}
                </TR>
              </THead>
              <TBody>
                {page.items.map((r) => (
                  <TR
                    key={r.email}
                    className="cursor-pointer"
                    onClick={() => onContact({ email: r.email })}
                    tabIndex={0}
                    onKeyDown={(e) => e.key === "Enter" && onContact({ email: r.email })}
                  >
                    <TD className="max-w-72 truncate font-medium">{r.email}</TD>
                    {cats.length > 0 && (
                      <TD className="whitespace-nowrap" data-testid="contact-subscription">
                        {subscription(r)}
                      </TD>
                    )}
                    {shown.map((id) => {
                      const c = colOf(id);
                      if (!c) {
                        const v = r.attrs[id];
                        return (
                          <TD key={id} className="max-w-48 truncate text-muted-foreground">
                            {v === undefined || v === null ? "" : String(v)}
                          </TD>
                        );
                      }
                      const code = r.traits[id];
                      const val = code === undefined || code < 0 ? null : c.values.find((v) => v.index === code);
                      return (
                        <TD key={id} className="max-w-56 whitespace-nowrap">
                          {val ? (
                            <Tip content={val.provenance}>
                              <span className="inline-flex max-w-full items-center gap-1.5 truncate">
                                <span className={`size-1.5 shrink-0 rounded-full ${dotClass(c.values.indexOf(val))}`} />
                                <span className="truncate">{val.label}</span>
                              </span>
                            </Tip>
                          ) : (
                            <span className="text-muted-foreground">{c.unknownLabel}</span>
                          )}
                        </TD>
                      );
                    })}
                  </TR>
                ))}
              </TBody>
            </Table>
            {page.items.length === 0 && <p className="p-6 text-center text-sm text-muted-foreground">{T.empty}</p>}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
            <span className="tabular-nums">
              {fmt(T.results, { from: page.total ? offset + 1 : 0, to: Math.min(offset + PAGE, page.total), total: page.total })}
            </span>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
                {T.previous}
              </Button>
              <Button variant="outline" size="sm" disabled={offset + PAGE >= page.total} onClick={() => setOffset(offset + PAGE)}>
                {T.next}
              </Button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function SortButton({ label, active, dir, onClick }: { label: string; active: boolean; dir: "asc" | "desc"; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={fmt(T.sortBy, { name: label })}
      className="inline-flex items-center gap-1 whitespace-nowrap rounded hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {label}
      {active && (dir === "asc" ? <ArrowUp className="size-3" /> : <ArrowDown className="size-3" />)}
    </button>
  );
}
