import { NO_CAPTURE } from "../lib/analytics";
import * as React from "react";
import { toast } from "sonner";
import { Loader2, Lock, Pencil, RefreshCw, Users } from "lucide-react";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  Input,
  PageHeader,
  Progress,
  Skeleton,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "../components/ui";
import { ProviderMark } from "../components/provider-mark";
import { LeversPanel } from "../components/levers";
import { api, type Knowledge } from "../lib/api";
import { Link, PATHS, useLocation } from "../lib/router";
import { useData, useSession } from "../lib/session";
import { attrName, fmt, formatDate, num, pct, provider, t } from "../i18n";
// Contacts graph.
import { graphApi } from "../lib/graph-api";
import { GraphView } from "../components/graph/graph-view";
import { ContactsTable } from "../components/graph/contacts-table";
import { ContactCardDialog } from "../components/graph/contact-card";
import { TraitsPanel } from "../components/graph/traits-panel";
import { useNarrow, usePrefersReducedMotion } from "../components/graph/shared";
// Contact enrichment from their company.
import { EnrichBanner, EnrichButton, EnrichDialog, EnrichSuggest, useEnrich } from "../components/enrich-panel";
import { UI_TIMING } from "../../../shared/config";

const C = t.contacts;

// The Contacts page opens on the contacts graph (CONCEPTION.md). Graph and Table show the
// same thing; "reduced motion" or a small screen open the table. "What we know" keeps the
// sources, the traits (the graph axes) and the attributes; a lever there is an axis.
export function ContactsScreen() {
  const knowledge = useData(() => api.knowledge());
  const graph = useData(() => graphApi.state());
  const reduced = usePrefersReducedMotion();
  const narrow = useNarrow();
  // The URL can change without leaving the page ("Voir dans le graphe", i.e. "See in the graph", from the Levers tab).
  const { query } = useLocation();
  const tabParam = query.get("onglet");
  const leverParam = query.get("levier");
  const tabFromUrl = () =>
    tabParam === "leviers"
      ? "levers"
      : tabParam === "tableau"
        ? "table"
        : tabParam === "savoir"
          ? "knowledge"
          : tabParam === "graphe"
            ? "graph"
            : reduced || narrow
              ? "table"
              : "graph";
  const [tab, setTab] = React.useState(tabFromUrl);
  React.useEffect(() => {
    if (tabParam) setTab(tabFromUrl());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabParam, leverParam]);
  const [filters, setFilters] = React.useState<Record<string, number[]>>({});
  const [contact, setContact] = React.useState<{ i?: number; email?: string } | null>(null);
  const [rebuilding, setRebuilding] = React.useState(false);
  const g = graph.data;
  const enrich = useEnrich(() => void graph.reload());
  const [enrichOpen, setEnrichOpen] = React.useState(false);
  const [axisFocus, setAxisFocus] = React.useState<string | undefined>();
  // "Voir les groupes" (see the groups): the graph opens on the axis of the trait that appeared.
  const toGroups = async (attrs: string[]) => {
    const next = await graph.reload().then(() => graphApi.state());
    const axis = attrs.map((attr) => next.axes.find((a) => a.fields.includes(attr))).find(Boolean);
    setAxisFocus(axis?.id);
    setTab("graph");
  };
  // Sync in progress: the status is polled until the end.
  React.useEffect(() => {
    if (!g?.syncing) return;
    const id = window.setInterval(() => void graph.reload(), UI_TIMING.graphSyncPollMs);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [g?.syncing]);
  const toTable = (f: Record<string, number[]>) => {
    setFilters(f);
    setTab("table");
  };
  const rebuild = async () => {
    setRebuilding(true);
    try {
      await graphApi.rebuild();
      await graph.reload();
    } finally {
      setRebuilding(false);
    }
  };
  return (
    <div className={`mx-auto max-w-[1400px] px-4 py-6 sm:px-8 sm:py-8 ${NO_CAPTURE}`}>
      <PageHeader
        title={C.title}
        description={
          g?.run ? `${fmt(t.graph.updated, { date: formatDate(g.run.at) })}, ${fmt(t.graph.next, { date: formatDate(g.nextRunAt, false) })}` : undefined
        }
        actions={
          g?.status === "ok" ? (
            <div className="flex flex-wrap gap-2">
              <EnrichButton state={enrich.state} onOpen={() => setEnrichOpen(true)} />
              <Button variant="outline" loading={rebuilding} onClick={() => void rebuild()}>
                <RefreshCw />
                {t.graph.refresh}
              </Button>
            </div>
          ) : undefined
        }
      />
      {g?.syncing && (
        <Alert className="mb-6" data-testid="graph-syncing">
          <Loader2 className="animate-spin" />
          <AlertDescription>{t.graph.syncing}</AlertDescription>
        </Alert>
      )}
      {g?.status === "ok" && <EnrichBanner state={enrich.state} onOpen={() => setEnrichOpen(true)} />}
      {g?.status === "ok" && <EnrichSuggest enrich={enrich} />}
      <EnrichDialog open={enrichOpen} onOpenChange={setEnrichOpen} enrich={enrich} onGroups={(attrs) => void toGroups(attrs)} />
      {graph.error && <ErrorState message={graph.error} onRetry={() => void graph.reload()} retryLabel={t.common.retry} />}
      {!g && !graph.error && <Skeleton className="h-[640px]" />}
      {g && g.status !== "ok" && !g.syncing && (
        <EmptyState
          icon={<Users />}
          title={g.status === "none" ? C.emptyTitle : t.graph.noContacts}
          description={g.status === "none" ? C.emptyHint : t.graph.noContactsText}
          action={
            <Button asChild>
              <Link to={PATHS.settings()}>{t.integrations.connect}</Link>
            </Button>
          }
        />
      )}
      {g && g.status === "ok" && (
        <Tabs value={tab} onValueChange={setTab}>
          {/* At 390 px the tab bar scrolls, as in the settings. */}
          <TabsList className="mb-6 max-w-full justify-start overflow-x-auto">
            <TabsTrigger value="graph">{t.graph.tabGraph}</TabsTrigger>
            <TabsTrigger value="table">{t.graph.tabTable}</TabsTrigger>
            <TabsTrigger value="knowledge">{C.knowledgeTab}</TabsTrigger>
            <TabsTrigger value="levers">{C.leversTab}</TabsTrigger>
          </TabsList>
          {g.sources.length === 1 && g.missing.length >= 3 && <PoorSource missing={g.missing} />}
          <TabsContent value="graph">
            {tab === "graph" && (
              <GraphView
                key={`${leverParam ?? ""}${axisFocus ?? ""}`}
                state={g}
                lite={narrow}
                onContact={setContact}
                onTable={toTable}
                initialAxis={axisFocus ?? (leverParam ? g.axes.find((a) => a.levers.some((l) => l.id === leverParam))?.id : undefined)}
              />
            )}
          </TabsContent>
          <TabsContent value="table">
            <ContactsTable state={g} filters={filters} onFilters={setFilters} onContact={setContact} />
          </TabsContent>
          <TabsContent value="knowledge">
            {knowledge.error && <ErrorState message={knowledge.error} onRetry={() => void knowledge.reload()} retryLabel={t.common.retry} />}
            {knowledge.loading && !knowledge.data && <Skeleton className="h-80" />}
            {knowledge.data && <KnowledgeView k={knowledge.data} traits={<TraitsPanel state={g} onChange={() => graph.reload()} />} />}
          </TabsContent>
          <TabsContent value="levers">
            <LeversPanel />
          </TabsContent>
        </Tabs>
      )}
      <ContactCardDialog
        target={contact}
        onClose={() => setContact(null)}
        onValue={(key, index) => {
          setContact(null);
          toTable({ [key]: [index] });
        }}
      />
    </div>
  );
}

// A single, poor source: what one more source would bring to the graph.
function PoorSource({ missing }: { missing: string[] }) {
  return (
    <Card className="mb-6 flex flex-wrap items-center justify-between gap-4 p-5" data-testid="poor-source">
      <div className="grid gap-2">
        <h3 className="text-sm font-semibold">{t.graph.poorTitle}</h3>
        <ul className="flex flex-wrap gap-1.5">
          {missing.map((m) => (
            <li key={m}>
              <Badge variant="brand">{t.graph.families[m] ?? m}</Badge>
            </li>
          ))}
        </ul>
      </div>
      <Button asChild variant="outline">
        <Link to={PATHS.settings()}>{t.graph.connectSource}</Link>
      </Button>
    </Card>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <Card className="p-5">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="pt-1 text-2xl font-semibold tabular-nums">{num(value)}</p>
    </Card>
  );
}

// A field's name in the attribute table, and its renaming: the name shown everywhere instead of the technical one.
function FieldName({ name }: { name: string }) {
  const { account, refresh, bump } = useSession();
  const [editing, setEditing] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const canEdit = !!account?.permissions?.editNewsletters && !account?.showcase;
  const save = async (label: string) => {
    if (busy) return;
    if (label === attrName(name)) return setEditing(false);
    setBusy(true);
    try {
      await api.setFieldLabel(name, label);
      await refresh();
      bump();
      setEditing(false);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (editing)
    return (
      <span className="grid gap-1">
        <Input
          autoFocus
          aria-label={C.renameField}
          defaultValue={attrName(name)}
          disabled={busy}
          className="h-8 w-56"
          data-testid={`field-label-${name}`}
          onKeyDown={(e) => {
            if (e.key === "Enter") void save(e.currentTarget.value.trim());
            if (e.key === "Escape") setEditing(false);
          }}
          onBlur={(e) => void save(e.currentTarget.value.trim())}
        />
        <span className="text-xs font-normal text-muted-foreground">{C.renameFieldHint}</span>
      </span>
    );
  return (
    <span className="flex items-center gap-1" title={name}>
      {attrName(name)}
      {canEdit && (
        <Button variant="ghost" size="icon" className="size-6" aria-label={C.renameField} onClick={() => setEditing(true)}>
          <Pencil className="size-3" />
        </Button>
      )}
    </span>
  );
}

function KnowledgeView({ k, traits }: { k: Knowledge; traits: React.ReactNode }) {
  if (k.total === 0)
    return (
      <EmptyState
        icon={<Users />}
        title={C.emptyTitle}
        description={C.emptyHint}
        action={
          <Button asChild>
            <Link to={PATHS.settings()}>{t.integrations.connect}</Link>
          </Button>
        }
      />
    );
  return (
    <div className="grid gap-8" data-testid="knowledge">
      <div className="grid gap-1">
        <h2 className="text-base font-semibold">{C.knowledgeTitle}</h2>
        <p className="text-sm text-muted-foreground">{C.base[k.base]}</p>
      </div>
      <div className="grid grid-cols-3 gap-3">
        <Stat label={C.total} value={k.total} />
        <Stat label={C.sendable} value={k.sendable} />
        <Stat label={C.excluded} value={k.excluded} />
      </div>
      {k.sources.length > 0 && (
        <section className="grid gap-3">
          <h3 className="text-sm font-medium">{C.sourcesTitle}</h3>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {k.sources.map((s) => (
              <Card key={s.id} className="flex items-center gap-3 p-4">
                <ProviderMark id={s.provider} />
                <div className="grid min-w-0 flex-1">
                  <span className="truncate text-sm font-medium">{s.label || provider(s.provider).name}</span>
                  <span className="text-xs text-muted-foreground">{fmt(C.sourceCoverage, { n: num(s.enriched), total: num(k.total) })}</span>
                </div>
                <span className="text-sm font-medium tabular-nums">{pct(s.enriched, k.total)} %</span>
              </Card>
            ))}
          </div>
        </section>
      )}
      {traits}
      <section className="grid gap-3">
        <h3 className="text-sm font-medium">{C.attributes}</h3>
        <div className="rounded-xl border">
          <Table>
            <THead>
              <TR>
                <TH>{C.attribute}</TH>
                <TH>{C.type}</TH>
                <TH className="w-48">{C.fillRate}</TH>
                <TH>{C.values}</TH>
              </TR>
            </THead>
            <TBody>
              {k.dictionary.map((d) => (
                <TR key={d.name}>
                  <TD className="font-medium">
                    <span className="flex items-center gap-1.5">
                      <FieldName name={d.name} />
                      {d.pii && (
                        <Badge variant="outline">
                          <Lock />
                          {C.personal}
                        </Badge>
                      )}
                    </span>
                  </TD>
                  <TD className="text-muted-foreground">{C.types[d.type] ?? d.type}</TD>
                  <TD>
                    <div className="flex items-center gap-2">
                      <Progress value={d.fillRate * 100} className="h-1.5" />
                      <span className="w-10 text-right text-xs tabular-nums text-muted-foreground">{Math.round(d.fillRate * 100)} %</span>
                    </div>
                  </TD>
                  <TD className="max-w-80 truncate text-xs text-muted-foreground">
                    {d.pii
                      ? ""
                      : d.topValues
                          .slice(0, 4)
                          .map((v) => `${v.value} (${num(v.count)})`)
                          .join(", ")}
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
      </section>
    </div>
  );
}
