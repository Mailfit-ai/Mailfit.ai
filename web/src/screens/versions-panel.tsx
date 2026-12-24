import * as React from "react";
import { Check, ChevronLeft, ChevronRight, Combine, GitBranch, Minus, Pencil, Plus, RotateCcw, Search, Users, X } from "lucide-react";
import { toast } from "sonner";
import {
  Checkbox,
  Alert,
  AlertDescription,
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
  EmptyState,
  Input,
  Select,
  Skeleton,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
} from "../components/ui";
import { EmailPreview } from "../components/preview";
import { api, type Newsletter } from "../lib/api";
import {
  versionsApi,
  type AxesView,
  type AxisCandidate,
  type ChangeView,
  type MembersPage,
  type NewsletterOptions,
  type PreviewFor,
  type VersionCost,
} from "../lib/versions-api";
import { Link, PATHS } from "../lib/router";
import { useEditionAllows } from "../lib/edition";
import { cn } from "../lib/utils";
import { attrName, fmt, formatDate, num, people, t } from "../i18n";
import { VERSIONS, UI_TIMING } from "../../../shared/config";
import type { CohortWithCount } from "../../../shared/types";

// Choose the versions (axis, count, groups), see what changes, see one person's email.

const A = t.versions;

// ---------- Variation axis ----------

function axisTitle(view: AxesView | null): string | null {
  if (!view?.chosen) return null;
  const names = view.chosen.ids.map((id) => view.candidates.find((c) => c.id === id)?.name ?? id);
  return names.length === 2 ? fmt(A.axis.crossed, { a: names[0], b: names[1] }) : names[0];
}

function AxisBanner({ nl, axes, onChange }: { nl: Newsletter; axes: AxesView | null; onChange: () => Promise<void> }) {
  const [open, setOpen] = React.useState(false);
  const editable = nl.status === "draft";
  // A newsletter sent with no written group (only "Tous les autres", i.e. "Everyone else") has no axis: same email for everyone.
  const title = axisTitle(axes) ?? (!editable && !nl.cohorts.some((c) => !c.isFallback) ? A.axis.sameForAll : null);
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-xl border border-brand/20 bg-brand-soft px-4 py-3" data-testid="axis-banner">
      <GitBranch className="size-4 shrink-0 text-brand" />
      <div className="grid min-w-0 flex-1 gap-0.5">
        <span className="text-sm">
          <span className="text-muted-foreground">
            {A.axis.label}
            {t.common.colon}
          </span>
          <span className="font-semibold">{title ?? A.axis.none}</span>
          {axes?.chosen && (
            <Badge variant="outline" className="ml-2 align-middle">
              {axes.chosen.by === "ai" ? A.axis.byAi : A.axis.byClient}
            </Badge>
          )}
        </span>
        {axes?.chosen?.reason && <span className="text-xs text-muted-foreground">{axes.chosen.reason}</span>}
      </div>
      {editable && axes && axes.candidates.length > 0 && (
        <Button size="sm" variant="outline" onClick={() => setOpen(true)} data-testid="axis-change">
          {A.axis.change}
        </Button>
      )}
      {axes && <AxisDialog nl={nl} axes={axes} open={open} onOpenChange={setOpen} onChange={onChange} />}
    </div>
  );
}

function AxisCard({ a, selected, crossing, onPick, busy }: { a: AxisCandidate; selected: boolean; crossing: boolean; onPick: () => void; busy: boolean }) {
  return (
    <div className={cn("grid gap-2 rounded-lg border bg-background p-3", (a.chosen || selected) && "border-brand")} data-testid={`axis-${a.id}`}>
      <div className="flex items-start gap-2">
        <div className="grid min-w-0 flex-1 gap-0.5">
          <span className="flex flex-wrap items-center gap-2 text-sm font-medium">
            {a.name}
            {a.chosen && <Badge variant="brand">{A.axis.chosen}</Badge>}
            <Badge variant="secondary">{a.versions === 1 ? A.axis.oneVersion : fmt(A.axis.versions, { n: a.versions })}</Badge>
          </span>
          {(a.discardReason || a.reason) && <span className="text-xs text-muted-foreground">{a.discardReason ?? a.reason}</span>}
        </div>
        {/* A graph crossing is chosen alone, it is not crossed a second time. */}
        {!a.discarded && !(crossing && a.id.includes("+")) && (
          <Button size="sm" variant={selected ? "secondary" : "outline"} loading={busy && !crossing} onClick={onPick}>
            {crossing ? selected ? <Check /> : <Plus /> : A.axis.choose}
          </Button>
        )}
      </div>
      {a.groups.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {a.groups.map((g, i) => (
            <Badge key={i} variant="outline" className="font-normal">
              {g.name} · {num(g.count)}
            </Badge>
          ))}
        </div>
      )}
    </div>
  );
}

function AxisDialog({
  nl,
  axes,
  open,
  onOpenChange,
  onChange,
}: {
  nl: Newsletter;
  axes: AxesView;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onChange: () => Promise<void>;
}) {
  const [crossing, setCrossing] = React.useState(false);
  const [picked, setPicked] = React.useState<string[]>([]);
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => {
    if (open) {
      setCrossing(false);
      setPicked([]);
    }
  }, [open]);
  const choose = async (ids: string[]) => {
    setBusy(true);
    try {
      await versionsApi.chooseAxis(nl.id, ids);
      const names = ids.map((id) => axes.candidates.find((c) => c.id === id)?.name ?? id).join(" · ");
      toast.success(fmt(A.axis.applied, { name: names }));
      onOpenChange(false);
      await onChange();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const kept = axes.candidates.filter((a) => !a.discarded);
  const discarded = axes.candidates.filter((a) => a.discarded);
  const names = picked.map((id) => axes.candidates.find((c) => c.id === id)?.name ?? id);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{A.axis.title}</DialogTitle>
          <DialogDescription>{crossing ? A.axis.crossHint : A.axis.description}</DialogDescription>
        </DialogHeader>
        <div className="flex max-h-[60vh] flex-col gap-2 overflow-y-auto pr-1 [&>*]:shrink-0">
          {kept.map((a) => (
            <AxisCard
              key={a.id}
              a={a}
              crossing={crossing}
              busy={busy}
              selected={picked.includes(a.id)}
              onPick={() => {
                if (!crossing) return void choose([a.id]);
                setPicked((p) => (p.includes(a.id) ? p.filter((x) => x !== a.id) : [...p, a.id].slice(-2)));
              }}
            />
          ))}
          {discarded.length > 0 && (
            <>
              <p className="pt-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">{A.axis.discarded}</p>
              {discarded.map((a) => (
                <AxisCard key={a.id} a={a} crossing={false} busy={false} selected={false} onPick={() => undefined} />
              ))}
            </>
          )}
          <p className="text-xs text-muted-foreground">{A.axis.other}</p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setCrossing((c) => !c)}>
            <Combine />
            {crossing ? t.common.cancel : A.axis.cross}
          </Button>
          {crossing && (
            <Button disabled={picked.length !== 2} loading={busy} onClick={() => void choose(picked)}>
              {picked.length === 2 ? fmt(A.axis.crossApply, { a: names[0], b: names[1] }) : A.axis.cross}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------- Number of versions and cost ----------

function CountAndCost({
  nl,
  cost,
  options,
  onChange,
}: {
  nl: Newsletter;
  cost: VersionCost | null;
  options: NewsletterOptions | null;
  onChange: () => Promise<void>;
}) {
  const current = cost?.versions ?? 0;
  const [wanted, setWanted] = React.useState(current);
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => setWanted(current), [current]);
  const editable = nl.status === "draft";
  const allows = useEditionAllows();
  const apply = async (n: number) => {
    setBusy(true);
    try {
      const r = await versionsApi.setVersionCount(nl.id, n);
      toast.success(fmt(A.count.done, { n: r.count }));
      await onChange();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (!cost) return <Skeleton className="h-16" />;
  return (
    <div className="grid gap-3 rounded-xl border bg-background p-4" data-testid="version-count">
      <div className="flex flex-wrap items-center gap-3">
        <div className="grid min-w-0 flex-1 gap-0.5">
          <span className="text-sm font-medium">{A.count.title}</span>
          {options?.countReason && <span className="text-xs text-muted-foreground">{options.countReason}</span>}
        </div>
        {editable && (
          <div className="flex items-center gap-2">
            <div className="flex items-center rounded-md border">
              <Button variant="ghost" size="icon" aria-label="-" disabled={busy || wanted <= VERSIONS.min} onClick={() => setWanted((w) => w - 1)}>
                <Minus />
              </Button>
              <span className="w-8 text-center text-sm font-semibold tabular-nums" data-testid="version-count-value">
                {wanted}
              </span>
              <Button variant="ghost" size="icon" aria-label="+" disabled={busy || wanted >= VERSIONS.max} onClick={() => setWanted((w) => w + 1)}>
                <Plus />
              </Button>
            </div>
            {wanted !== current && (
              <Button size="sm" loading={busy} onClick={() => void apply(wanted)} data-testid="version-count-apply">
                {busy ? A.count.working : A.count.apply}
              </Button>
            )}
          </div>
        )}
      </div>
      {/* Local edition: versions without a cap, nothing to count. */}
      {allows("personalizationLimits") && (
        <Alert variant={cost.enough ? "brand" : "destructive"} data-testid="version-cost">
          <AlertDescription className="grid gap-1">
            <span>
              {cost.enough
                ? fmt(cost.versions === 1 ? A.cost.lineOne : A.cost.line, { n: cost.versions, after: num(cost.after) })
                : fmt(A.cost.short, { remaining: num(cost.remaining) })}
              {cost.holdout && !cost.holdoutCounted && <span className="text-muted-foreground"> {A.cost.holdoutFree}</span>}
            </span>
            {!cost.enough && (
              <span className="flex flex-wrap items-center gap-2">
                {cost.reduceTo !== null && cost.reduceTo >= VERSIONS.min && editable && (
                  <Button size="sm" variant="outline" loading={busy} onClick={() => void apply(cost.reduceTo!)}>
                    {fmt(A.cost.reduce, { n: cost.reduceTo })}
                  </Button>
                )}
                <Link to={PATHS.settings("billing")} className="underline">
                  {A.cost.plans}
                </Link>
              </span>
            )}
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}

// ---------- Groups ----------

function statusBadge(c: CohortWithCount) {
  if (c.refused) return <Badge variant="destructive">{A.group.refused}</Badge>;
  if (c.skip) return <Badge variant="outline">{A.group.noSend}</Badge>;
  if (c.status === "accepted") return <Badge variant="success">{A.group.accepted}</Badge>;
  if (c.edited) return <Badge variant="warning">{A.group.modified}</Badge>;
  return null;
}

function GroupCard({
  nl,
  c,
  all,
  onEdit,
  onMembers,
}: {
  nl: Newsletter;
  c: CohortWithCount;
  all: CohortWithCount[];
  onEdit: (edits: Record<string, unknown>[]) => Promise<void>;
  onMembers: () => void;
}) {
  const [renaming, setRenaming] = React.useState(false);
  const [name, setName] = React.useState(c.name);
  const [refusing, setRefusing] = React.useState(false);
  const editable = nl.status === "draft";
  const fallback = all.find((x) => x.isFallback);
  const closest = all.find((x) => x.id === c.closest && !x.refused) ?? fallback;
  const target = c.refused?.to === "closest" ? all.find((x) => x.id === c.refused?.target) : c.refused?.to === "fallback" ? fallback : null;
  const others = all.filter((x) => x.id !== c.id && !x.isFallback && !x.refused);
  return (
    <div className={cn("grid gap-3 rounded-xl border bg-background p-4", c.refused && "opacity-70")} data-testid={`group-${c.id}`}>
      <div className="flex items-start gap-2">
        <div className="grid min-w-0 flex-1 gap-1">
          {renaming ? (
            <form
              className="flex gap-2"
              onSubmit={async (e) => {
                e.preventDefault();
                await onEdit([{ op: "rename", id: c.id, name }]);
                setRenaming(false);
              }}
            >
              <Input value={name} onChange={(e) => setName(e.target.value)} autoFocus className="h-8" />
              <Button size="sm" type="submit">
                <Check />
              </Button>
            </form>
          ) : (
            <span className="flex flex-wrap items-center gap-2 font-medium">
              {c.isFallback ? t.editor.fallback : c.name}
              {statusBadge(c)}
            </span>
          )}
          <span className="text-sm tabular-nums text-muted-foreground">
            {people(c.count)}
            {c.drawn ? ` ${fmt(t.versions.holdout.drawn, { n: c.drawn })}` : null}
          </span>
        </div>
        {/* "Tous les autres" (everyone else) with no send (audience chosen in the graph) reopens in one click. */}
        {editable && c.isFallback && c.skip && (
          <Button size="sm" variant="outline" onClick={() => void onEdit([{ op: "skip", id: c.id, skip: false }])} data-testid="fallback-send">
            <RotateCcw />
            {A.group.sendToo}
          </Button>
        )}
        {editable && !c.isFallback && (
          <div className="flex shrink-0 gap-1">
            {c.refused ? (
              <Button size="sm" variant="outline" onClick={() => void onEdit([{ op: "restore", id: c.id }])}>
                <RotateCcw />
                {A.group.restore}
              </Button>
            ) : (
              <>
                {c.status !== "accepted" && (
                  <Button size="sm" variant="outline" onClick={() => void onEdit([{ op: "accept", id: c.id }])} data-testid={`accept-${c.id}`}>
                    <Check />
                    {A.group.accept}
                  </Button>
                )}
                <Button size="sm" variant="ghost" onClick={() => setRefusing(true)} data-testid={`refuse-${c.id}`}>
                  <X />
                  {A.group.refuse}
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button size="icon" variant="ghost" aria-label={A.group.rename}>
                      <Pencil />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onSelect={() => setRenaming(true)}>{A.group.rename}</DropdownMenuItem>
                    {others.length > 0 && <DropdownMenuLabel>{A.group.merge}</DropdownMenuLabel>}
                    {others.map((o) => (
                      <DropdownMenuItem key={o.id} onSelect={() => void onEdit([{ op: "merge", id: c.id, into: o.id }])}>
                        {fmt(A.group.mergeInto, { name: o.name })}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              </>
            )}
          </div>
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        <span className="font-medium text-foreground">
          {A.group.rule}
          {t.common.colon}
        </span>
        {c.ruleText}
      </p>
      {c.refused && (
        <p className="text-xs text-destructive">
          {target ? fmt(A.group.refusedTo, { name: target.isFallback ? t.editor.fallback : target.name }) : A.group.refusedNone}
        </p>
      )}
      {!c.refused && (c.differences?.length ?? 0) > 0 && (
        <div className="grid gap-1.5">
          {c.differences!.map((d, i) => (
            <div key={i} className="flex gap-2 text-sm">
              <Badge variant="brand" className="shrink-0">
                {A.aspects[d.aspect] ?? d.aspect}
              </Badge>
              <span>{d.text}</span>
            </div>
          ))}
        </div>
      )}
      {!c.refused && !c.differences?.length && c.angle && <p className="text-sm">{c.angle}</p>}
      <div>
        <Button size="sm" variant="link" onClick={onMembers}>
          <Users />
          {A.group.members}
        </Button>
      </div>
      <Dialog open={refusing} onOpenChange={setRefusing}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{fmt(A.group.refuseTitle, { name: c.name })}</DialogTitle>
            <DialogDescription>{fmt(A.group.refuseHint, { n: c.count })}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            {closest && !closest.isFallback && (
              <Button
                variant="outline"
                className="justify-start"
                onClick={() => void onEdit([{ op: "refuse", id: c.id, to: "closest", target: closest.id }]).then(() => setRefusing(false))}
                data-testid="refuse-closest"
              >
                {fmt(A.group.toClosest, { name: closest.name })}
              </Button>
            )}
            <Button
              variant="outline"
              className="justify-start"
              onClick={() => void onEdit([{ op: "refuse", id: c.id, to: "fallback" }]).then(() => setRefusing(false))}
            >
              {A.group.toFallback}
            </Button>
            <Button
              variant="outline"
              className="justify-start"
              onClick={() => void onEdit([{ op: "refuse", id: c.id, to: "none" }]).then(() => setRefusing(false))}
            >
              {A.group.toNone}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function MembersDialog({ nlId, cohortId, onClose }: { nlId: string; cohortId: string | null; onClose: () => void }) {
  const [page, setPage] = React.useState(1);
  const [q, setQ] = React.useState("");
  const [data, setData] = React.useState<MembersPage | null>(null);
  React.useEffect(() => {
    setPage(1);
    setQ("");
  }, [cohortId]);
  React.useEffect(() => {
    if (!cohortId) return;
    const timer = setTimeout(() => void versionsApi.members(nlId, cohortId, page, q).then(setData, () => setData(null)), UI_TIMING.searchDebounceMs);
    return () => clearTimeout(timer);
  }, [nlId, cohortId, page, q]);
  return (
    <Dialog open={!!cohortId} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{data?.cohort.name ?? A.group.members}</DialogTitle>
          {data && <DialogDescription>{data.cohort.ruleText}</DialogDescription>}
        </DialogHeader>
        <div className="relative">
          <Search className="absolute left-3 top-2.5 size-4 text-muted-foreground" />
          <Input className="pl-9" placeholder={A.group.search} value={q} onChange={(e) => (setQ(e.target.value), setPage(1))} />
        </div>
        {!data ? (
          <Skeleton className="h-60" />
        ) : (
          <div className="max-h-[50vh] overflow-y-auto rounded-lg border">
            <Table>
              <THead>
                <TR>
                  <TH>{A.group.email}</TH>
                  {data.fields.map((f) => (
                    <TH key={f}>{attrName(f)}</TH>
                  ))}
                </TR>
              </THead>
              <TBody>
                {data.items.map((m) => (
                  <TR key={m.email}>
                    <TD className="text-sm">
                      {m.email}
                      {m.holdout && (
                        <Badge variant="outline" className="ml-2">
                          {A.group.holdoutMember}
                        </Badge>
                      )}
                    </TD>
                    {data.fields.map((f) => (
                      <TD key={f} className="text-sm text-muted-foreground">
                        {m.values[f] === null || m.values[f] === undefined ? "" : String(m.values[f])}
                      </TD>
                    ))}
                  </TR>
                ))}
              </TBody>
            </Table>
          </div>
        )}
        {data && (
          <div className="flex items-center justify-between text-sm text-muted-foreground">
            <span>{people(data.total)}</span>
            <span className="flex items-center gap-2">
              <Button size="icon" variant="ghost" disabled={data.page <= 1} onClick={() => setPage((p) => p - 1)} aria-label="<">
                <ChevronLeft />
              </Button>
              {fmt(A.group.page, { page: data.page, pages: data.pages })}
              <Button size="icon" variant="ghost" disabled={data.page >= data.pages} onClick={() => setPage((p) => p + 1)} aria-label=">">
                <ChevronRight />
              </Button>
            </span>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function useVersionsData(nl: Newsletter) {
  const [axes, setAxes] = React.useState<AxesView | null>(null);
  const [cost, setCost] = React.useState<VersionCost | null>(null);
  const [options, setOptions] = React.useState<NewsletterOptions | null>(null);
  const key = `${nl.id}|${JSON.stringify(nl.cohorts.map((c) => [c.id, c.count, c.skip, c.refused, c.status]))}`;
  const reload = React.useCallback(async () => {
    const [a, c, o] = await Promise.all([
      versionsApi.axes(nl.id).catch(() => null),
      versionsApi.cost(nl.id).catch(() => null),
      versionsApi.options(nl.id).catch(() => null),
    ]);
    setAxes(a);
    setCost(c);
    setOptions(o);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  React.useEffect(() => {
    void reload();
  }, [reload]);
  return { axes, cost, options, reload };
}

export function VersionsTab({ nl, onChange }: { nl: Newsletter; onChange: () => Promise<void> }) {
  const { axes, cost, options, reload } = useVersionsData(nl);
  const [members, setMembers] = React.useState<string | null>(null);
  const refresh = async () => {
    await onChange();
    await reload();
  };
  const edit = async (edits: Record<string, unknown>[]) => {
    try {
      await api.editCohorts(nl.id, edits);
      await refresh();
    } catch (e) {
      toast.error((e as Error).message);
    }
  };
  return (
    <div className="grid gap-4" data-testid="versions-tab">
      <AxisBanner nl={nl} axes={axes} onChange={refresh} />
      {nl.cohorts.length === 0 ? (
        <EmptyState icon={<GitBranch />} title={t.editor.noCohorts} description={t.editor.noVersionsHint} />
      ) : (
        <>
          <CountAndCost nl={nl} cost={cost} options={options} onChange={refresh} />
          <div className="grid gap-3 xl:grid-cols-2">
            {nl.cohorts.map((c) => (
              <GroupCard key={c.id} nl={nl} c={c} all={nl.cohorts} onEdit={edit} onMembers={() => setMembers(c.id)} />
            ))}
          </div>
          <p className="text-xs text-muted-foreground">
            {people(nl.audience)} · {fmt(t.sendDialog.excluded, { n: nl.excluded })}
          </p>
          {nl.questions.length > 0 && (
            <div className="grid gap-2 rounded-xl border bg-background p-4">
              <p className="text-sm font-medium">{t.editor.questions}</p>
              {nl.questions.map((q) => (
                <div key={q.id} className="grid gap-0.5 text-sm">
                  <span>{q.question}</span>
                  <span className={cn("text-xs", q.answer ? "text-success" : "text-warning")}>
                    {q.answer ? fmt(t.editor.answered, { answer: q.answer }) : t.editor.questionsHint}
                  </span>
                </div>
              ))}
            </div>
          )}
        </>
      )}
      <MembersDialog nlId={nl.id} cohortId={members} onClose={() => setMembers(null)} />
    </div>
  );
}

// ---------- What changes ----------

export function ChangesTab({ nl, onOpen }: { nl: Newsletter; onOpen: (cohortId: string) => void }) {
  const [ref, setRef] = React.useState<string | null>(null);
  const [data, setData] = React.useState<ChangeView | null>(null);
  const [onlyChanged, setOnlyChanged] = React.useState(true);
  React.useEffect(() => {
    void versionsApi.changes(nl.id, ref).then(setData, () => setData(null));
  }, [nl.id, ref, nl.cohorts.length]);
  if (!data) return <Skeleton className="h-40" />;
  if (!data.reference || data.items.length === 0) return <EmptyState icon={<GitBranch />} title={A.changes.empty} />;
  const options = [data.reference, ...data.items].map((x) => ({ value: x.cohortId, label: x.name }));
  return (
    <div className="grid gap-4" data-testid="changes-tab">
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-sm text-muted-foreground">{A.changes.reference}</span>
        <div className="w-64">
          <Select value={data.reference.cohortId} onValueChange={(v) => setRef(v)} options={options} />
        </div>
        <label className="ml-auto flex items-center gap-2 text-sm">
          <Checkbox checked={onlyChanged} onCheckedChange={(on) => setOnlyChanged(on === true)} />
          {A.changes.onlyChanged}
        </label>
      </div>
      {data.items.map((it) => (
        <div key={it.cohortId} className="grid gap-3 rounded-xl border bg-background p-4">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{it.name}</span>
            <span className="text-sm text-muted-foreground">{people(it.count)}</span>
            <Badge variant={it.changedShare > 0 ? "brand" : "secondary"}>
              {it.changedShare > 0 ? fmt(A.changes.changedShare, { pct: it.changedShare }) : A.changes.same}
            </Badge>
            <Button size="sm" variant="link" className="ml-auto" onClick={() => onOpen(it.cohortId)}>
              {A.changes.open}
            </Button>
          </div>
          {it.differences.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {it.differences.map((d, i) => (
                <Badge key={i} variant="outline" className="font-normal">
                  {A.aspects[d.aspect] ?? d.aspect}
                  {t.common.colon}
                  {d.text}
                </Badge>
              ))}
            </div>
          )}
          <div className="grid gap-2 text-sm">
            {(!onlyChanged || it.subject.changed) && <ChangeLine label={A.changes.subject} text={it.subject.text} changed={it.subject.changed} />}
            {(!onlyChanged || it.preheader.changed) && it.preheader.text && (
              <ChangeLine label={A.changes.preheader} text={it.preheader.text} changed={it.preheader.changed} />
            )}
            {it.blocks
              .filter((b) => !onlyChanged || b.changed)
              .map((b, i) => (
                <ChangeLine key={i} label={A.changes.paragraphs} text={b.text} changed={b.changed} />
              ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function ChangeLine({ label, text, changed }: { label: string; text: string; changed: boolean }) {
  return (
    <div className={cn("grid gap-0.5 rounded-lg border-l-2 py-1 pl-3", changed ? "border-brand" : "border-border text-muted-foreground")}>
      <span className="text-[11px] uppercase tracking-wide text-muted-foreground">{label}</span>
      <span className="leading-relaxed">{text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1")}</span>
    </div>
  );
}

// ---------- One person's email ----------

export function PreviewForDialog({ nl, open, onOpenChange }: { nl: Newsletter; open: boolean; onOpenChange: (o: boolean) => void }) {
  const [q, setQ] = React.useState("");
  const [hits, setHits] = React.useState<{ email: string; cohortId: string }[]>([]);
  const [view, setView] = React.useState<PreviewFor | null>(null);
  React.useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => void versionsApi.audienceSearch(nl.id, q).then(setHits, () => setHits([])), UI_TIMING.searchDebounceMs);
    return () => clearTimeout(timer);
  }, [nl.id, q, open]);
  React.useEffect(() => {
    if (!open) setView(null);
  }, [open]);
  const W = A.previewFor;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-5xl">
        <DialogHeader>
          <DialogTitle>{W.title}</DialogTitle>
        </DialogHeader>
        <div className="grid gap-4 xl:grid-cols-[280px_minmax(0,1fr)]">
          <div className="grid content-start gap-2">
            <div className="relative">
              <Search className="absolute left-3 top-2.5 size-4 text-muted-foreground" />
              <Input className="pl-9" placeholder={W.search} value={q} onChange={(e) => setQ(e.target.value)} data-testid="preview-for-search" />
            </div>
            <div className="flex max-h-[50vh] flex-col gap-0.5 overflow-y-auto">
              {hits.length === 0 && <span className="px-2 py-1 text-sm text-muted-foreground">{W.none}</span>}
              {hits.map((h) => (
                <button
                  key={h.email}
                  className={cn(
                    "shrink-0 truncate rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent",
                    view?.email === h.email && "bg-accent font-medium",
                  )}
                  onClick={() => void versionsApi.previewFor(nl.id, h.email).then(setView, (e) => toast.error((e as Error).message))}
                >
                  {h.email}
                </button>
              ))}
            </div>
          </div>
          <div className="grid min-h-[60vh] content-start gap-3">
            {view && (
              <>
                <div className="grid gap-1 rounded-lg border bg-background px-4 py-3 text-sm">
                  <span className="font-medium">
                    {view.skipped
                      ? fmt(W.skipped, { email: view.email })
                      : view.holdout
                        ? fmt(W.receivesHoldout, { email: view.email })
                        : fmt(W.receives, { email: view.email, version: view.versionName })}
                  </span>
                  <span className="text-muted-foreground">{fmt(W.origin, { name: view.originName })}</span>
                  {view.due && (
                    <span className="text-muted-foreground">{fmt(W.when, { date: formatDate(view.due.dueAt), local: view.due.local, tz: view.due.tz })}</span>
                  )}
                  {view.subject && (
                    <span>
                      <span className="text-muted-foreground">
                        {t.editor.subject}
                        {t.common.colon}
                      </span>
                      <span className="font-medium">{view.subject}</span>
                    </span>
                  )}
                </div>
                {view.previewHtml && <EmailPreview html={view.previewHtml} device="desktop" title={view.versionName} className="h-[55vh]" />}
              </>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
