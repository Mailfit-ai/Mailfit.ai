import * as React from "react";
import { toast } from "sonner";
import { Brain, Check, Pencil, Plus, Trash2, X } from "lucide-react";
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
  ErrorState,
  Field,
  PageHeader,
  Select,
  Skeleton,
  Textarea,
} from "../components/ui";
import { useConfirm } from "../components/confirm";
import { api, type MemoryItem, type MemoryKind, type MemoryState } from "../lib/api";
import { useData } from "../lib/session";
import { fmt, formatDate, num, t } from "../i18n";
import { SaveDialogFooter } from "../components/dialog-actions";

const M = t.memory;
const KINDS: MemoryKind[] = ["fact", "answer", "vocabulary", "rule"];

// Origin of an item: where it was suggested, who accepted it and when.
function MemoryOrigin({ m }: { m: MemoryItem }) {
  const parts = [
    m.newsletterName ? fmt(M.originNewsletter, { name: m.newsletterName }) : M.originClient,
    m.validatedAt
      ? fmt(M.validatedBy, { name: m.validatedByName ?? "", date: formatDate(m.validatedAt, false) })
      : fmt(M.proposedOn, { date: formatDate(m.createdAt, false) }),
  ];
  return <p className="text-xs text-muted-foreground">{parts.join(", ")}</p>;
}

// Assistant suggestion: remember (possibly after correction) or ignore.
export function ProposalRow({ m, onDone }: { m: MemoryItem; onDone: () => void }) {
  const [text, setText] = React.useState(m.text);
  const [busy, setBusy] = React.useState<"keep" | "ignore" | null>(null);
  const act = async (what: "keep" | "ignore") => {
    setBusy(what);
    try {
      if (what === "keep") await api.validateMemory(m.id, text !== m.text ? { text } : {});
      else await api.deleteMemory(m.id);
      if (what === "keep") toast.success(M.kept);
      onDone();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="grid gap-2 rounded-lg border bg-card p-3" data-testid="memory-proposal">
      <div className="flex items-center gap-2">
        <Badge variant="brand">{M.kinds[m.kind]}</Badge>
        <MemoryOrigin m={m} />
      </div>
      <Textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} className="text-sm" />
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" loading={busy === "ignore"} onClick={() => void act("ignore")}>
          <X />
          {M.ignore}
        </Button>
        <Button size="sm" loading={busy === "keep"} disabled={!text.trim()} onClick={() => void act("keep")}>
          <Check />
          {M.keep}
        </Button>
      </div>
    </div>
  );
}

export function MemoryScreen() {
  const mem = useData(() => api.memory());
  const [editing, setEditing] = React.useState<MemoryItem | "new" | null>(null);
  return (
    <div className="mx-auto max-w-5xl px-8 py-8">
      <PageHeader
        title={M.title}
        description={M.subtitle}
        actions={
          <Button onClick={() => setEditing("new")}>
            <Plus />
            {M.add}
          </Button>
        }
      />
      {mem.error && <ErrorState message={mem.error} onRetry={() => void mem.reload()} retryLabel={t.common.retry} />}
      {!mem.data && mem.loading && <Skeleton className="h-80" />}
      {mem.data && <MemoryBody data={mem.data} reload={() => void mem.reload()} onEdit={setEditing} />}
      {editing && <MemoryDialog item={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={() => void mem.reload()} />}
    </div>
  );
}

function MemoryBody({ data, reload, onEdit }: { data: MemoryState; reload: () => void; onEdit: (m: MemoryItem) => void }) {
  const confirm = useConfirm();
  const remove = async (m: MemoryItem) => {
    const ok = await confirm.ask({
      title: M.deleteConfirm,
      description: m.text,
      confirmLabel: t.common.delete,
      destructive: true,
      action: () => api.deleteMemory(m.id),
    });
    if (ok !== null) reload();
  };
  return (
    <div className="grid gap-8" data-testid="memory">
      {confirm.element}
      {data.proposed.length > 0 && (
        <section className="grid gap-3">
          <div className="grid gap-0.5">
            <h2 className="text-base font-semibold">{M.proposedTitle}</h2>
            <p className="text-xs text-muted-foreground">{M.proposedHint}</p>
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            {data.proposed.map((m) => (
              <ProposalRow key={m.id} m={m} onDone={reload} />
            ))}
          </div>
        </section>
      )}
      {KINDS.map((kind) => {
        const items = data.active.filter((m) => m.kind === kind);
        return (
          <section key={kind} className="grid gap-3">
            <h2 className="text-base font-semibold">{M.sections[kind]}</h2>
            {items.length === 0 ? (
              <p className="text-sm text-muted-foreground">{M.emptySection}</p>
            ) : (
              <ul className="grid gap-2">
                {items.map((m) => (
                  <li key={m.id} className="flex items-start gap-3 rounded-lg border bg-card px-4 py-3" data-testid="memory-item">
                    <div className="grid flex-1 gap-1">
                      <p className="text-sm">{m.text}</p>
                      <MemoryOrigin m={m} />
                    </div>
                    <Button variant="ghost" size="icon" aria-label={M.edit} onClick={() => onEdit(m)}>
                      <Pencil />
                    </Button>
                    <Button variant="ghost" size="icon" aria-label={t.common.delete} onClick={() => void remove(m)}>
                      <Trash2 />
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        );
      })}
      <p className="text-xs text-muted-foreground">{fmt(M.count, { n: data.active.length + data.proposed.length, limit: data.limit })}</p>
      <section className="grid gap-3">
        <div className="grid gap-0.5">
          <h2 className="text-base font-semibold">{M.pastTitle}</h2>
          <p className="text-xs text-muted-foreground">{M.pastHint}</p>
        </div>
        {data.pastGroups.length === 0 ? (
          <p className="text-sm text-muted-foreground">{M.pastEmpty}</p>
        ) : (
          <div className="grid gap-3">
            {data.pastGroups.map((n) => (
              <Card key={n.newsletterId}>
                <CardHeader className="pb-2">
                  <CardTitle className="text-base">{n.newsletterName}</CardTitle>
                  <p className="text-xs text-muted-foreground">{formatDate(n.sentAt, false)}</p>
                </CardHeader>
                <CardContent className="grid gap-2">
                  {n.groups.map((g) => (
                    <div key={g.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
                      <span className="font-medium">{g.name}</span>
                      <span className="text-xs text-muted-foreground">{g.ruleText}</span>
                      <span className="ml-auto text-xs tabular-nums text-muted-foreground">
                        {g.skipped
                          ? M.skipped
                          : [
                              fmt(M.recipients, { n: num(g.recipients) }),
                              ...(g.results
                                ? Object.entries(g.results)
                                    .filter(([k]) => M.results[k])
                                    .map(([k, v]) => `${num(v)} ${M.results[k]}`)
                                : [M.noResults]),
                            ].join(" · ")}
                      </span>
                    </div>
                  ))}
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function MemoryDialog({ item, onClose, onSaved }: { item: MemoryItem | null; onClose: () => void; onSaved: () => void }) {
  const [kind, setKind] = React.useState<MemoryKind>(item?.kind ?? "fact");
  const [text, setText] = React.useState(item?.text ?? "");
  const [busy, setBusy] = React.useState(false);
  const save = async () => {
    setBusy(true);
    try {
      if (item) await api.updateMemory(item.id, { kind, text });
      else await api.addMemory(kind, text);
      onSaved();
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
          <DialogTitle className="flex items-center gap-2">
            <Brain className="size-4" />
            {item ? M.edit : M.addTitle}
          </DialogTitle>
        </DialogHeader>
        <div className="grid gap-4">
          <Field label={M.kind} htmlFor="memory-kind">
            <Select
              id="memory-kind"
              value={kind}
              onValueChange={(v) => setKind(v as MemoryKind)}
              options={KINDS.map((k) => ({ value: k, label: M.kinds[k] }))}
            />
          </Field>
          <Field label={M.text} htmlFor="memory-text">
            <Textarea id="memory-text" rows={4} value={text} onChange={(e) => setText(e.target.value)} />
          </Field>
        </div>
        <SaveDialogFooter onCancel={onClose} onSave={() => void save()} busy={busy} disabled={!text.trim()} />
      </DialogContent>
    </Dialog>
  );
}
