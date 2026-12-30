import * as React from "react";
import { Plus, RefreshCw, Sparkles, X } from "lucide-react";
import { toast } from "sonner";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Skeleton,
  Switch,
} from "../components/ui";
import { EmailViewer, type ViewerTarget } from "../components/email-viewer";
import { cn } from "../lib/utils";
import { useData, useSession } from "../lib/session";
import { useEditionAllows } from "../lib/edition";
import {
  automationApi,
  type PersonalizationCounts,
  type PersonalizationMonth,
  type PersonalizationPreview,
  type PersonalizationSettings,
  type UnitTemplate,
  type VariableDef,
  type Zone,
} from "../lib/automation";
import { attrName, fieldValues, fmt, formatDate, num, pct, plural, readableTags, t } from "../i18n";
import { PERSONALIZATION, UI_TIMING } from "../../../shared/config";

// Transactional email page, "Adapt to each person" tab: the switch, what the AI may read on the person, the passages chosen by
// clicking them on the rendered email, and next to it the result for three real contacts (nothing sent or counted).
// Also the month counter (Transactional emails and Workflows screens) and what was sent to one person (send log).

const P = () => t.automation.pz;

const reasonText = (r: string | null | undefined) => (r ? (P().reasons[r] ?? r) : "");

// Zone texts keep their markdown (links, bold) and their tags: shown as the reader reads them, the email's variables
// by their example value (Variables, set by the screen that knows the email).
const Variables = React.createContext<VariableDef[]>([]);
function usePlain(own?: VariableDef[]) {
  const shared = React.useContext(Variables);
  const defs = own ?? shared;
  return (text: string) => readableTags(text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/(\*\*|__)(.+?)\1/g, "$2"), defs);
}

function ZoneTexts({ zones, label }: { zones: Zone[]; label: string }) {
  const plain = usePlain();
  return (
    <div className="grid content-start gap-2 rounded-md border p-3">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      {zones.map((z) => (
        <p key={z.id} className={z.id === "subject" ? "text-sm font-medium" : "text-sm"}>
          {plain(z.text)}
        </p>
      ))}
    </div>
  );
}

// Group's version next to the adapted one, or the reason it stays the group's.
export function SideBySide({ personalized, reason, group, adapted }: { personalized: boolean; reason: string | null; group: Zone[]; adapted: Zone[] }) {
  if (!personalized)
    return (
      <div className="grid gap-2">
        <p className="text-sm text-muted-foreground">{fmt(P().notAdapted, { reason: reasonText(reason) })}</p>
        {group.length > 0 && <ZoneTexts zones={group} label={P().group} />}
      </div>
    );
  return (
    <div className="grid gap-3 md:grid-cols-2">
      <ZoneTexts zones={group} label={P().group} />
      <ZoneTexts zones={adapted} label={P().adapted} />
    </div>
  );
}

export function PersonalizationTab({
  m,
  onSaved,
  target,
  onTarget: setTarget,
}: {
  m: UnitTemplate;
  onSaved: (m: UnitTemplate) => void;
  target: ViewerTarget;
  onTarget: (t: ViewerTarget) => void;
}) {
  const plain = usePlain(m.variables);
  const ed = useData(() => automationApi.personalization(m.id), [m.id, m.revision]);
  const { account } = useSession();
  const readOnly = account?.showcase === true;
  const [draft, setDraft] = React.useState<PersonalizationSettings | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!ed.data) return;
    const s = ed.data.settings;
    // Nothing chosen yet: the usual fields this workspace has, ready to be turned on.
    setDraft(s.fields.length || s.enabled ? s : { ...s, fields: ed.data.defaults });
  }, [ed.data]);
  if (!ed.data || !draft) return <Skeleton className="h-64" />;
  const { versions, fields } = ed.data;
  const dirty = JSON.stringify(draft) !== JSON.stringify(m.personalization);
  const toggle = (cohortId: string, index: number) => {
    const cur = new Set(draft.blocks[cohortId] ?? []);
    if (cur.has(index)) cur.delete(index);
    else cur.add(index);
    setDraft({ ...draft, blocks: { ...draft.blocks, [cohortId]: [...cur].sort((a, b) => a - b) } });
  };
  const others = fields.filter((f) => !draft.fields.includes(f));
  const version = versions.find((v) => v.cohortId === target.cohortId) ?? versions[0];
  const open = (version?.blocks ?? []).filter((b) => (draft.blocks[version.cohortId] ?? []).includes(b.index));
  return (
    <Variables.Provider value={m.variables}>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4" data-testid="pz-tab">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{P().title}</CardTitle>
            <CardDescription>{P().hint}</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4">
            <label className="flex items-center gap-3 text-sm font-medium">
              <Switch checked={draft.enabled} onCheckedChange={(c) => setDraft({ ...draft, enabled: c })} data-testid="pz-enabled" aria-label={P().enabled} />
              {P().enabled}
            </label>
            <div className={draft.enabled ? "grid gap-2" : "pointer-events-none grid gap-2 opacity-50"}>
              <p className="text-sm font-medium">{P().fields}</p>
              <div className="flex flex-wrap items-center gap-2">
                {draft.fields.length === 0 && <span className="text-sm text-muted-foreground">{P().noField}</span>}
                {draft.fields.map((f) => (
                  <Badge key={f} variant="secondary" className="gap-1 pr-1">
                    <span title={f}>{attrName(f)}</span>
                    <button
                      type="button"
                      className="rounded-full p-0.5 hover:bg-background"
                      aria-label={fmt(P().removeField, { field: attrName(f) })}
                      onClick={() => setDraft({ ...draft, fields: draft.fields.filter((x) => x !== f) })}
                    >
                      <X />
                    </button>
                  </Badge>
                ))}
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!others.length || draft.fields.length >= PERSONALIZATION.fieldsMax}
                      data-testid="pz-add-field"
                    >
                      <Plus /> {P().addField}
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="max-h-72 overflow-y-auto">
                    {others.map((f) => (
                      <DropdownMenuItem key={f} className="grid gap-0" onSelect={() => setDraft({ ...draft, fields: [...draft.fields, f] })}>
                        <span>{attrName(f)}</span>
                        <span className="font-mono text-xs text-muted-foreground">{f}</span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
              <p className="text-xs text-muted-foreground">{P().fieldsHint}</p>
            </div>
          </CardContent>
        </Card>
        <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-4 xl:grid-cols-[minmax(0,1fr)_24rem]">
          <Card className="min-w-0">
            <CardContent className="grid gap-3 pt-6">
              <div
                className={
                  draft.enabled ? "flex flex-wrap items-center gap-x-6 gap-y-2" : "pointer-events-none flex flex-wrap items-center gap-x-6 gap-y-2 opacity-50"
                }
              >
                <p className="text-sm font-medium">{P().pick}</p>
                <label className="flex items-center gap-2 text-sm">
                  <Switch
                    checked={draft.subject}
                    onCheckedChange={(c) => setDraft({ ...draft, subject: c })}
                    aria-label={P().subject}
                    data-testid="pz-subject"
                  />
                  {P().subject}
                </label>
              </div>
              <EmailViewer
                templateId={m.id}
                groups={m.versions}
                target={target}
                onTarget={setTarget}
                personalization={draft}
                choosing={draft.enabled}
                onBlockClick={draft.enabled ? toggle : undefined}
              />
              <div className="grid gap-2" data-testid="pz-open-list">
                <p className="text-sm font-medium">{P().chosen}</p>
                {open.length === 0 && <p className="text-sm text-muted-foreground">{P().chosenNone}</p>}
                {open.map((b) => (
                  <div
                    key={b.index}
                    className="flex items-start gap-2 rounded-md border bg-muted/30 p-2 text-sm"
                    data-testid={`pz-open-${version.cohortId}-${b.index}`}
                  >
                    <span className={cn("min-w-0 flex-1", b.type === "heading" && "font-medium")}>{plain(b.text)}</span>
                    <Button variant="ghost" size="icon" className="size-7" aria-label={P().close} onClick={() => toggle(version.cohortId, b.index)}>
                      <X />
                    </Button>
                  </div>
                ))}
                <p className="text-xs text-muted-foreground">{P().fixed}</p>
              </div>
            </CardContent>
          </Card>
          <ResultCard id={m.id} draft={draft} cohortId={version?.cohortId} group={version?.name} />
        </div>
        {!readOnly && (
          <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-end gap-3 rounded-lg border bg-background/95 p-3 shadow-sm backdrop-blur">
            {error && <p className="mr-auto text-sm text-destructive">{error}</p>}
            {dirty && <span className="text-sm text-muted-foreground">{P().unsaved}</span>}
            <Button
              loading={busy}
              disabled={!dirty}
              data-testid="pz-save"
              onClick={async () => {
                setBusy(true);
                setError(null);
                try {
                  const up = await automationApi.update(m.id, { personalization: draft });
                  toast.success(fmt(P().saved, { n: up.revision }));
                  onSaved(up);
                } catch (err) {
                  setError((err as Error).message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              {P().save}
            </Button>
          </div>
        )}
      </div>
    </Variables.Provider>
  );
}

// Three real people of the contact book, side by side: the group's text, what each one would receive, what the AI read,
// or why they get the group's version. Follows the settings being chosen; nothing is sent or counted.
function ResultCard({ id, draft, cohortId, group }: { id: string; draft: PersonalizationSettings; cohortId?: string; group?: string }) {
  const plain = usePlain();
  const [res, setRes] = React.useState<PersonalizationPreview | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [round, setRound] = React.useState(0);
  const key = JSON.stringify(draft);
  React.useEffect(() => {
    let live = true;
    const timer = window.setTimeout(() => {
      automationApi.previewPersonalization(id, [], JSON.parse(key) as PersonalizationSettings, cohortId).then(
        (r) => {
          if (!live) return;
          setRes(r);
          setError(null);
        },
        (e) => live && setError((e as Error).message),
      );
    }, UI_TIMING.searchDebounceMs * 3);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [id, key, round, cohortId]);
  return (
    <Card className="min-w-0 content-start xl:sticky xl:top-4" data-testid="pz-result">
      <CardHeader className="flex flex-row items-start justify-between gap-2">
        <div className="grid gap-1">
          <CardTitle className="text-base">{P().result}</CardTitle>
          <CardDescription>{P().resultHint}</CardDescription>
        </div>
        <Button variant="ghost" size="icon" aria-label={P().refresh} onClick={() => setRound((n) => n + 1)}>
          <RefreshCw />
        </Button>
      </CardHeader>
      <CardContent className="grid gap-4">
        {error && <p className="text-sm text-destructive">{error}</p>}
        {!res && !error && <Skeleton className="h-40" />}
        {res && !res.contacts.length && <p className="text-sm text-muted-foreground">{fmt(P().groupEmpty, { group: group ?? "" })}</p>}
        {res?.contacts.map((c) => (
          <div key={c.email} className="grid gap-2 border-t pt-3 first:border-t-0 first:pt-0" data-testid="pz-preview-contact">
            <p className="flex flex-wrap items-center gap-2 text-sm">
              <span className="font-medium">{c.email}</span>
              <Badge variant="outline">{c.version}</Badge>
              <Badge variant={c.personalized ? "brand" : "secondary"}>{c.personalized ? P().personalized : P().fallback}</Badge>
            </p>
            <p className="text-xs text-muted-foreground">
              {P().read}
              {t.common.colon}
              {c.known.length ? fieldValues(c.known) : P().readNone}
            </p>
            {c.personalized && c.adapted ? (
              c.group.map((z) => {
                const a = c.adapted!.find((x) => x.id === z.id)?.text ?? z.text;
                return (
                  <div key={z.id} className="grid gap-1 text-sm">
                    <p className="rounded-md bg-muted/40 p-2 text-muted-foreground">{plain(z.text)}</p>
                    <p className="rounded-md bg-highlight/60 p-2">{plain(a)}</p>
                  </div>
                );
              })
            ) : (
              <p className="text-sm text-muted-foreground">{fmt(P().notAdapted, { reason: reasonText(c.reason) })}</p>
            )}
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

// What was sent to one person (adapted zones), opened from a send log.
export function TraceDialog({ sendId, onClose, variables = [] }: { sendId: string | null; onClose: () => void; variables?: VariableDef[] }) {
  const trace = useData(() => (sendId ? automationApi.trace(sendId) : Promise.resolve(null)), [sendId]);
  const x = trace.data;
  return (
    <Variables.Provider value={variables}>
      <Dialog open={!!sendId} onOpenChange={(o) => !o && onClose()}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>{x ? fmt(P().traceTitle, { email: x.email }) : P().view}</DialogTitle>
          </DialogHeader>
          {!x ? (
            <Skeleton className="h-32" />
          ) : (
            <div className="grid gap-3" data-testid="pz-trace">
              <p className="text-xs text-muted-foreground">{formatDate(x.at)}</p>
              {x.group ? (
                <SideBySide personalized={x.personalized} reason={x.reason} group={x.group} adapted={x.adapted ?? []} />
              ) : (
                <p className="text-sm text-muted-foreground">{x.personalized ? P().traceGone : fmt(P().notAdapted, { reason: reasonText(x.reason) })}</p>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </Variables.Provider>
  );
}

// Month counter: personalizations of the quota in the cloud, only the number of adapted emails on a server of one's own.
export function PersonalizationMonthCard({ month }: { month: PersonalizationMonth }) {
  const allows = useEditionAllows();
  if (!month.personalized && !month.fallback) return null;
  return (
    <Card data-testid="pz-month">
      <CardContent className="flex flex-wrap items-center gap-x-6 gap-y-2 pt-6 text-sm">
        <span className="flex items-center gap-2 font-medium">
          <Sparkles className="size-4 text-brand" />
          {P().month}
        </span>
        <span className="tabular-nums">
          {allows("personalizationLimits") ? plural(month.credits, P().monthCredits) : plural(month.personalized, P().monthEmails)}
        </span>
        <span className="tabular-nums text-muted-foreground">{plural(month.fallback, P().monthFallback)}</span>
      </CardContent>
    </Card>
  );
}

// Personalized share in the results of a template or a workflow.
export function PersonalizedShare({ counts }: { counts: PersonalizationCounts }) {
  const total = counts.personalized + counts.fallback;
  if (!total) return null;
  const reasons = Object.entries(counts.reasons ?? {}).sort((a, b) => b[1] - a[1]);
  return (
    <div className="grid gap-1 rounded-md border p-3" data-testid="pz-share">
      <p className="text-xs text-muted-foreground">{P().share}</p>
      <p className="text-xl font-semibold tabular-nums">{pct(counts.personalized, total)} %</p>
      {reasons.length > 0 && (
        <p className="text-xs text-muted-foreground">
          {reasons
            .slice(0, 3)
            .map(([r, n]) => `${reasonText(r)} (${num(n)})`)
            .join(", ")}
        </p>
      )}
    </div>
  );
}
