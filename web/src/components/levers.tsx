import * as React from "react";
import { toast } from "sonner";
import { AlertTriangle, Orbit, Pencil, Plus, RefreshCw, Sparkles, Trash2, User } from "lucide-react";
import { Link, PATHS } from "../lib/router";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  EmptyState,
  ErrorState,
  Field,
  Input,
  Progress,
  Skeleton,
  Switch,
  Textarea,
} from "./ui";
import { api, type DataMap, type Lever, type MemoryItem } from "../lib/api";
import { useData } from "../lib/session";
import { attrName, fmt, formatDate, num, t } from "../i18n";
import { SaveDialogFooter } from "./dialog-actions";

const L = t.levers;

// Data map: started by the screen when it is missing or the sources have changed (the server only
// calls the AI again if the sources' fingerprint has changed).
function useDataMap() {
  const map = useData(() => api.dataMap());
  const started = React.useRef(false);
  const refresh = React.useCallback(
    async (force = false) => {
      map.setData((d) => (d ? { ...d, status: "running" } : d));
      try {
        map.setData(await api.refreshDataMap(force));
      } catch (e) {
        toast.error((e as Error).message);
        await map.reload();
      }
    },
    [map],
  );
  React.useEffect(() => {
    if (!map.data || started.current) return;
    if (map.data.status === "none" || map.data.status === "stale") {
      started.current = true;
      void refresh();
    }
  }, [map.data, refresh]);
  return { ...map, refresh };
}

function confidenceVariant(c: string) {
  return c === "high" ? "success" : c === "medium" ? "secondary" : "warning";
}

// ---------- A lever card ----------

function LeverCard({ lever, onChange, compact }: { lever: Lever; onChange?: (l: Lever | null) => void; compact?: boolean }) {
  const [editing, setEditing] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const toggle = async (enabled: boolean) => {
    setBusy(true);
    try {
      onChange?.(await api.updateLever(lever.id, { enabled }));
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    try {
      await api.deleteLever(lever.id);
      toast.success(L.deleted);
      onChange?.(null);
    } catch (e) {
      toast.error((e as Error).message);
    }
  };
  const total = lever.groups.reduce((n, g) => n + g.count, 0);
  return (
    <Card className={lever.enabled ? "" : "opacity-70"} data-testid="lever">
      <CardHeader className="gap-2 pb-3">
        <div className="flex items-start justify-between gap-3">
          <div className="grid min-w-0 gap-1">
            <CardTitle className="text-base">{lever.name}</CardTitle>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="secondary">{L.kinds[lever.kind] ?? lever.kind}</Badge>
              <Badge variant={confidenceVariant(lever.confidence) as any}>{L.confidence[lever.confidence]}</Badge>
              {lever.origin === "client" && (
                <Badge variant="outline">
                  <User />
                  {L.fromClient}
                </Badge>
              )}
              {lever.edited && lever.origin === "ai" && <Badge variant="outline">{L.edited}</Badge>}
            </div>
          </div>
          {onChange && !compact && (
            <div className="flex shrink-0 items-center gap-1">
              <Button variant="ghost" size="icon" aria-label={L.editTitle} onClick={() => setEditing(true)}>
                <Pencil />
              </Button>
              {lever.origin === "client" && (
                <Button variant="ghost" size="icon" aria-label={t.common.delete} onClick={() => void remove()}>
                  <Trash2 />
                </Button>
              )}
              <Switch checked={lever.enabled} disabled={busy} onCheckedChange={(v) => void toggle(v)} aria-label={lever.enabled ? L.enabled : L.disabled} />
            </div>
          )}
        </div>
        <p className="text-sm text-muted-foreground">{lever.description}</p>
        {!compact && onChange && <p className="text-xs text-muted-foreground">{lever.enabled ? L.enabled : L.disabled}</p>}
        <div className="flex items-center gap-3">
          <Progress value={lever.coverage * 100} className="h-1.5" />
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{fmt(L.coverage, { pct: Math.round(lever.coverage * 100) })}</span>
        </div>
      </CardHeader>
      <CardContent className="grid gap-3">
        {!lever.available && (
          <p className="flex items-center gap-1.5 text-xs text-warning">
            <AlertTriangle className="size-3.5" />
            {L.unavailable}
          </p>
        )}
        {lever.groups.length > 0 && (
          <div className="grid gap-1.5">
            <p className="text-xs text-muted-foreground">{L.groups}</p>
            {lever.groups.map((g, i) => (
              <div key={i} className="flex items-center gap-2 text-sm" title={g.ruleText}>
                <span className="min-w-0 flex-1 truncate">{g.name}</span>
                <span className="tabular-nums text-muted-foreground">{num(g.count)}</span>
                <span className="w-16">
                  <Progress value={total ? (g.count / total) * 100 : 0} className="h-1" />
                </span>
              </div>
            ))}
          </div>
        )}
        {!compact && (
          <p className="text-xs text-muted-foreground">
            {L.fields}
            {t.common.colon}
            {lever.fields.map((f) => (f.present ? attrName(f.name) : `${attrName(f.name)} (${L.missingField.toLowerCase()})`)).join(", ")}
          </p>
        )}
        {!compact && lever.ambiguities.map((a) => <AmbiguityRow key={a.id} lever={lever} amb={a} onChange={onChange} />)}
        {lever.available && (
          <Button asChild variant="outline" size="sm" className="justify-self-start">
            <Link to={PATHS.leverInGraph(lever.id)}>
              <Orbit />
              {L.inGraph}
            </Link>
          </Button>
        )}
      </CardContent>
      {editing && <EditLeverDialog lever={lever} onClose={() => setEditing(false)} onSaved={(l) => onChange?.(l)} />}
    </Card>
  );
}

function AmbiguityRow({ lever, amb, onChange }: { lever: Lever; amb: Lever["ambiguities"][number]; onChange?: (l: Lever | null) => void }) {
  const [value, setValue] = React.useState(amb.answer ?? "");
  const [busy, setBusy] = React.useState(false);
  const save = async () => {
    setBusy(true);
    try {
      onChange?.(await api.answerAmbiguity(lever.id, amb.id, value));
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="grid gap-2 rounded-lg border border-dashed p-3" data-testid="ambiguity">
      <p className="text-xs font-medium text-muted-foreground">{L.question}</p>
      <p className="text-sm">{amb.question}</p>
      <div className="flex gap-2">
        <Input
          value={value}
          placeholder={L.answer}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && value.trim() && void save()}
        />
        <Button size="sm" variant="outline" loading={busy} disabled={!value.trim() || value === amb.answer} onClick={() => void save()}>
          {L.answerSave}
        </Button>
      </div>
      {amb.answer && amb.answeredAt && (
        <p className="text-xs text-muted-foreground">{fmt(L.answered, { name: amb.answeredBy ?? "", date: formatDate(amb.answeredAt, false) })}</p>
      )}
    </div>
  );
}

function EditLeverDialog({ lever, onClose, onSaved }: { lever: Lever; onClose: () => void; onSaved: (l: Lever) => void }) {
  const [name, setName] = React.useState(lever.name);
  const [description, setDescription] = React.useState(lever.description);
  const [busy, setBusy] = React.useState(false);
  const save = async () => {
    setBusy(true);
    try {
      onSaved(await api.updateLever(lever.id, { name, description }));
      onClose();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{L.editTitle}</DialogTitle>
        </DialogHeader>
        <div className="grid gap-4">
          <Field label={L.name} htmlFor="lever-name">
            <Input id="lever-name" value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label={L.description} htmlFor="lever-desc">
            <Textarea id="lever-desc" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
        </div>
        <SaveDialogFooter onCancel={onClose} onSave={() => void save()} busy={busy} disabled={!name.trim()} />
      </DialogContent>
    </Dialog>
  );
}

// ---------- Full screen (Levers tab of Contacts) ----------

export function LeversPanel() {
  const map = useDataMap();
  const setLever = (id: string, l: Lever | null) =>
    map.setData((d) => (d ? { ...d, levers: l ? d.levers.map((x) => (x.id === id ? l : x)) : d.levers.filter((x) => x.id !== id) } : d));
  return (
    <div className="grid gap-8" data-testid="levers">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="grid max-w-3xl gap-1">
          <h2 className="text-base font-semibold">{L.title}</h2>
          <p className="text-sm text-muted-foreground">{L.subtitle}</p>
        </div>
        {map.data && map.data.status !== "empty" && (
          <Button variant="outline" size="sm" loading={map.data.status === "running"} onClick={() => void map.refresh(true)}>
            <RefreshCw />
            {L.refresh}
          </Button>
        )}
      </div>
      {map.error && <ErrorState message={map.error} onRetry={() => void map.reload()} retryLabel={t.common.retry} />}
      {map.data && <MapBody map={map.data} onLever={setLever} onAdd={(l) => map.setData((d) => (d ? { ...d, levers: [...d.levers, l] } : d))} />}
      {!map.data && map.loading && <Skeleton className="h-64" />}
      <RulesSection />
    </div>
  );
}

function MapBody({ map, onLever, onAdd }: { map: DataMap; onLever: (id: string, l: Lever | null) => void; onAdd: (l: Lever) => void }) {
  if (map.status === "empty") return <EmptyState icon={<Sparkles />} title={L.empty} description={L.emptyData} />;
  if (map.status === "running" && map.levers.length === 0) return <Reading />;
  return (
    <div className="grid gap-4">
      {map.status === "stale" && <p className="text-sm text-warning">{L.stale}</p>}
      {map.status === "error" && map.error && <p className="text-sm text-destructive">{fmt(L.error, { error: map.error })}</p>}
      {map.overview && <p className="max-w-3xl text-sm">{map.overview}</p>}
      {map.generatedAt && <p className="text-xs text-muted-foreground">{fmt(L.generatedAt, { date: formatDate(map.generatedAt) })}</p>}
      <div className="grid gap-4 lg:grid-cols-2">
        {map.levers.map((l) => (
          <LeverCard key={l.id} lever={l} onChange={(x) => onLever(l.id, x)} />
        ))}
      </div>
      <AddLever onAdd={onAdd} />
    </div>
  );
}

function Reading() {
  return (
    <Card className="flex items-center gap-4 p-6" data-testid="map-reading">
      <Sparkles className="size-5 animate-pulse text-primary" />
      <div className="grid gap-0.5">
        <p className="text-sm font-medium">{L.reading}</p>
        <p className="text-xs text-muted-foreground">{L.readingHint}</p>
      </div>
    </Card>
  );
}

function AddLever({ onAdd }: { onAdd: (l: Lever) => void }) {
  const [text, setText] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const add = async () => {
    setBusy(true);
    try {
      onAdd(await api.addLever(text));
      setText("");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card className="grid gap-3 p-5">
      <div className="grid gap-1">
        <p className="text-sm font-medium">{L.addTitle}</p>
        <p className="text-xs text-muted-foreground">{L.addHint}</p>
      </div>
      <div className="flex gap-2">
        <Input
          value={text}
          placeholder={L.addPlaceholder}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && text.trim() && void add()}
        />
        <Button loading={busy} disabled={!text.trim()} onClick={() => void add()}>
          <Plus />
          {L.add}
        </Button>
      </div>
    </Card>
  );
}

// Standing instructions: memory items of type "rule", active as soon as they are written.
function RulesSection() {
  const mem = useData(() => api.memory());
  const [text, setText] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const rules = (mem.data?.active ?? []).filter((m) => m.kind === "rule");
  const add = async () => {
    setBusy(true);
    try {
      await api.addMemory("rule", text);
      setText("");
      await mem.reload();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const remove = async (m: MemoryItem) => {
    try {
      await api.deleteMemory(m.id);
      await mem.reload();
    } catch (e) {
      toast.error((e as Error).message);
    }
  };
  return (
    <section className="grid gap-3" data-testid="rules">
      <div className="grid gap-1">
        <h3 className="text-sm font-medium">{L.rulesTitle}</h3>
        <p className="text-xs text-muted-foreground">{L.rulesHint}</p>
      </div>
      {rules.length === 0 ? (
        <p className="text-sm text-muted-foreground">{L.rulesEmpty}</p>
      ) : (
        <ul className="grid gap-2">
          {rules.map((r) => (
            <li key={r.id} className="flex items-center gap-3 rounded-lg border px-3 py-2 text-sm">
              <span className="flex-1">{r.text}</span>
              <Button variant="ghost" size="icon" aria-label={t.common.delete} onClick={() => void remove(r)}>
                <Trash2 />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex max-w-3xl gap-2">
        <Input
          value={text}
          placeholder={L.rulePlaceholder}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && text.trim() && void add()}
        />
        <Button variant="outline" loading={busy} disabled={!text.trim()} onClick={() => void add()}>
          {L.ruleAdd}
        </Button>
      </div>
    </section>
  );
}

// ---------- Home: read-only preview ----------

export function LeversOverview() {
  const map = useDataMap();
  if (!map.data || map.data.status === "empty") return null;
  return (
    <div className="grid gap-3" data-testid="levers-overview">
      <div className="grid gap-1">
        <h3 className="text-base font-semibold">{L.onboardingTitle}</h3>
        <p className="text-sm text-muted-foreground">{L.onboardingSubtitle}</p>
      </div>
      {map.data.status === "running" && map.data.levers.length === 0 ? (
        <Reading />
      ) : (
        <>
          {map.data.overview && <p className="text-sm">{map.data.overview}</p>}
          <div className="grid gap-3 md:grid-cols-2">
            {map.data.levers
              .filter((l) => l.enabled)
              .slice(0, 6)
              .map((l) => (
                <LeverCard key={l.id} lever={l} compact />
              ))}
          </div>
        </>
      )}
    </div>
  );
}
