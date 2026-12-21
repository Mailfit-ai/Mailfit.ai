import * as React from "react";
import { Archive, ArchiveRestore, BarChart3, Copy, Mails, MoreHorizontal, Plus, Search, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  ErrorState,
  Input,
  PageHeader,
  Select,
  Skeleton,
} from "../components/ui";
import { useNewNewsletter } from "../components/app-shell";
import { GainBanner } from "./journey-panel";
import { useConfirm } from "../components/confirm";
import { api, type NewsletterStatus, type NewsletterSummary } from "../lib/api";
import { accountApi } from "../lib/account-api";
import { Link, navigate, PATHS } from "../lib/router";
import { useData } from "../lib/session";
import { cn } from "../lib/utils";
import { fmt, formatDate, plural, t } from "../i18n";
import { NEWSLETTER_LIST } from "../../../shared/config";

const T = t.newsletters;
const L = t.list;

export function StatusBadge({ status, className }: { status: NewsletterStatus; className?: string }) {
  const variant =
    status === "done"
      ? "success"
      : status === "draft"
        ? "secondary"
        : status === "sending" || status === "scheduled"
          ? "brand"
          : status === "attention"
            ? "destructive"
            : "warning";
  return (
    <Badge variant={variant} className={cn("shrink-0", className)}>
      {T.status[status]}
    </Badge>
  );
}

type Filter = "all" | "archived" | keyof typeof NEWSLETTER_LIST.filters;
const STATUS_ORDER: NewsletterStatus[] = ["attention", "paused", "launching", "sending", "awaiting_provider", "scheduled", "draft", "done"];

// Search ignoring accents and case.
const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

function sortList(list: NewsletterSummary[], sort: string): NewsletterSummary[] {
  const by = [...list];
  if (sort === "name") return by.sort((a, b) => a.name.localeCompare(b.name, t.dates.locale, { sensitivity: "base", numeric: true }));
  if (sort === "status") return by.sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || b.updatedAt.localeCompare(a.updatedAt));
  if (sort === "sent") return by.sort((a, b) => (b.sentAt ?? "").localeCompare(a.sentAt ?? "") || b.updatedAt.localeCompare(a.updatedAt));
  return by.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function NewslettersScreen() {
  const list = useData(() => Promise.all([api.newsletters(), accountApi.archived()]));
  const { create, busy } = useNewNewsletter();
  const confirm = useConfirm();
  const [query, setQuery] = React.useState("");
  const [filter, setFilter] = React.useState<Filter>("all");
  const [sort, setSort] = React.useState<string>(NEWSLETTER_LIST.defaultSort);

  const [all, archivedIds] = list.data ?? [[], []];
  const archived = new Set(archivedIds);
  const live = all.filter((n) => !archived.has(n.id));
  const counts: Record<string, number> = { all: live.length, archived: all.length - live.length };
  for (const [k, statuses] of Object.entries(NEWSLETTER_LIST.filters)) counts[k] = live.filter((n) => statuses.includes(n.status)).length;
  const base =
    filter === "archived"
      ? all.filter((n) => archived.has(n.id))
      : filter === "all"
        ? live
        : live.filter((n) => NEWSLETTER_LIST.filters[filter].includes(n.status));
  const q = fold(query.trim());
  const shown = sortList(q ? base.filter((n) => fold(n.name).includes(q)) : base, sort);
  const filters: Filter[] = ["all", ...(Object.keys(NEWSLETTER_LIST.filters) as Filter[]), "archived"];

  const act = async (fn: () => Promise<unknown>, done: string) => {
    try {
      await fn();
      toast.success(done);
      await list.reload();
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  const actions = (n: NewsletterSummary) => {
    const isArchived = archived.has(n.id);
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" className="size-9 shrink-0" aria-label={fmt(L.actions, { name: n.name })} data-testid="newsletter-actions">
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          {n.status === "done" && (
            <DropdownMenuItem onSelect={() => navigate(PATHS.statsOf(n.id))}>
              <BarChart3 />
              {L.stats}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            onSelect={() =>
              void act(async () => {
                const copy = await accountApi.duplicate(n.id);
                navigate(PATHS.newsletter(copy.id));
              }, L.duplicated)
            }
            data-testid="newsletter-duplicate"
          >
            <Copy />
            {L.duplicate}
          </DropdownMenuItem>
          {(isArchived || (NEWSLETTER_LIST.archivable as readonly string[]).includes(n.status)) && (
            <DropdownMenuItem
              onSelect={() => void act(() => accountApi.archive(n.id, !isArchived), isArchived ? L.unarchived : L.archived)}
              data-testid="newsletter-archive"
            >
              {isArchived ? <ArchiveRestore /> : <Archive />}
              {isArchived ? L.unarchive : L.archive}
            </DropdownMenuItem>
          )}
          {n.status === "draft" && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                className="text-destructive focus:text-destructive [&_svg]:text-destructive!"
                onSelect={() =>
                  void confirm
                    .ask({
                      title: fmt(L.deleteTitle, { name: n.name }),
                      description: L.deleteText,
                      confirmLabel: L.delete,
                      destructive: true,
                      action: () => api.deleteNewsletter(n.id),
                    })
                    .then((ok) => {
                      if (ok === null) return;
                      toast.success(L.deleted);
                      void list.reload();
                    })
                }
                data-testid="newsletter-delete"
              >
                <Trash2 />
                {L.delete}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    );
  };

  return (
    <div className="mx-auto max-w-5xl px-4 py-6 sm:px-8 sm:py-8">
      <PageHeader title={T.title} description={list.data && all.length > 0 ? plural(counts.all, L.count) : undefined} />
      {/* Cumulative gain from personalization (vs. single version). */}
      <div className="pb-6 empty:hidden">
        <GainBanner />
      </div>
      {list.error && <ErrorState message={list.error} onRetry={() => void list.reload()} retryLabel={t.common.retry} />}
      {list.loading && !list.data && (
        <div className="grid gap-2" aria-busy="true">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-16" />
          ))}
        </div>
      )}
      {list.data && all.length === 0 && (
        <EmptyState
          icon={<Mails />}
          title={L.emptyTitle}
          description={L.emptyText}
          action={
            <Button onClick={() => void create()} loading={busy}>
              {!busy && <Plus />}
              {t.nav.newNewsletter}
            </Button>
          }
        />
      )}
      {list.data && all.length > 0 && (
        <div className="grid gap-4">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-0 flex-1 basis-56">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                type="search"
                className="h-10 pl-9"
                placeholder={L.search}
                aria-label={L.search}
                maxLength={NEWSLETTER_LIST.searchChars}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                data-testid="newsletter-search"
              />
            </div>
            <Select
              className="h-10 w-full min-[480px]:w-56"
              aria-label={L.sort}
              value={sort}
              onValueChange={setSort}
              options={NEWSLETTER_LIST.sorts.map((s) => ({ value: s, label: L.sorts[s] }))}
            />
          </div>
          <div role="tablist" aria-label={L.filterLabel} className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-1" data-testid="newsletter-filters">
            {filters
              .filter((f) => f === "all" || counts[f] > 0 || f === filter)
              .map((f) => (
                <button
                  key={f}
                  type="button"
                  role="tab"
                  aria-selected={filter === f}
                  onClick={() => setFilter(f)}
                  className={cn(
                    "inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                    filter === f ? "border-primary bg-primary text-primary-foreground" : "bg-card text-muted-foreground hover:bg-accent hover:text-foreground",
                  )}
                >
                  {L.filters[f]}
                  <span className={cn("tabular-nums text-xs", filter === f ? "text-primary-foreground" : "text-muted-foreground/80")}>{counts[f]}</span>
                </button>
              ))}
          </div>
          {shown.length === 0 ? (
            <EmptyState
              icon={<Search />}
              title={L.noMatch}
              description={L.noMatchHint}
              action={
                <Button
                  variant="outline"
                  onClick={() => {
                    setQuery("");
                    setFilter("all");
                  }}
                >
                  {L.showAll}
                </Button>
              }
            />
          ) : (
            <ul className="divide-y rounded-xl border bg-card" data-testid="newsletter-list">
              {shown.map((n) => (
                <li key={n.id} className="flex items-center gap-3 px-3 py-3 transition-colors hover:bg-accent/50 sm:px-4">
                  <Link
                    to={PATHS.newsletter(n.id)}
                    className="grid min-w-0 flex-1 gap-1 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    data-testid="newsletter-row"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="truncate font-medium">{n.name}</span>
                    </span>
                    <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                      <StatusBadge status={n.status} className="sm:hidden" />
                      <span>{n.sentAt ? fmt(L.sentOn, { date: formatDate(n.sentAt) }) : fmt(L.updatedOn, { date: formatDate(n.updatedAt) })}</span>
                      {n.cohortCount > 0 && <span>{plural(n.cohortCount, L.cohorts)}</span>}
                      {n.versionCount > 0 && <span>{plural(n.versionCount, L.versions)}</span>}
                    </span>
                  </Link>
                  <StatusBadge status={n.status} className="max-sm:hidden" />
                  {actions(n)}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {confirm.element}
    </div>
  );
}
