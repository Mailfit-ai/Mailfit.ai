import * as React from "react";
import { Archive, ArchiveRestore, ArrowDown, ArrowUp, Pencil, Plus, Tags, Trash2 } from "lucide-react";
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
  DialogDescription,
  DialogHeader,
  DialogTitle,
  EmptyState,
  ErrorState,
  Field,
  Input,
  Skeleton,
  Textarea,
} from "../components/ui";
import { useConfirm } from "../components/confirm";
import { api, type Category } from "../lib/api";
import { useData } from "../lib/session";
import { CATEGORIES, PRODUCT } from "../../../shared/config";
import { fmt, plural, t } from "../i18n";
import { FormDialogFooter } from "../components/dialog-actions";

// Settings: unsubscribe categories of the workspace. The reader can leave one category without leaving the rest.
const C = t.categoriesSettings;
const errorOf = (e: unknown) => (e as Error).message;

type Draft = { id: string | null; name: string; description: string };

export function CategoriesTab() {
  const list = useData(() => api.categories(true));
  const confirm = useConfirm();
  const [draft, setDraft] = React.useState<Draft | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  if (list.error) return <ErrorState message={list.error} onRetry={() => void list.reload()} retryLabel={t.common.retry} />;
  const all = list.data ?? [];
  const active = all.filter((c) => !c.archived);
  const archived = all.filter((c) => c.archived);
  const full = active.length >= CATEGORIES.maxPerWorkspace;

  const run = async (fn: () => Promise<unknown>, done?: string) => {
    try {
      await fn();
      if (done) toast.success(done);
      await list.reload();
    } catch (e) {
      toast.error(errorOf(e));
    }
  };
  const save = async () => {
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      if (draft.id) await api.updateCategory(draft.id, { name: draft.name, description: draft.description });
      else await api.createCategory({ name: draft.name, description: draft.description });
      toast.success(draft.id ? C.saved : C.created);
      setDraft(null);
      await list.reload();
    } catch (e) {
      setError(errorOf(e));
    } finally {
      setBusy(false);
    }
  };
  const addExamples = () =>
    run(async () => {
      for (const k of CATEGORIES.examples) await api.createCategory({ name: C.examples[k].name, description: C.examples[k].description });
    }, C.examplesAdded);

  const row = (c: Category, i: number) => (
    <li key={c.id} className="flex flex-wrap items-start gap-3 px-4 py-3" data-testid="category-row">
      <div className="grid min-w-0 flex-1 gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{c.name}</span>
          {c.archived && <Badge variant="secondary">{C.archivedBadge}</Badge>}
        </div>
        {c.description && <p className="text-sm text-muted-foreground">{c.description}</p>}
        <p className="text-xs text-muted-foreground">
          {plural(c.newsletters, C.newsletters)} · {plural(c.unsubscribed, C.unsubscribed)}
        </p>
      </div>
      <div className="flex items-center gap-1">
        {!c.archived && (
          <>
            <Button variant="ghost" size="icon" aria-label={C.up} disabled={i === 0} onClick={() => run(() => api.moveCategory(c.id, -1))}>
              <ArrowUp />
            </Button>
            <Button variant="ghost" size="icon" aria-label={C.down} disabled={i === active.length - 1} onClick={() => run(() => api.moveCategory(c.id, 1))}>
              <ArrowDown />
            </Button>
            <Button variant="ghost" size="icon" aria-label={C.edit} onClick={() => setDraft({ id: c.id, name: c.name, description: c.description })}>
              <Pencil />
            </Button>
          </>
        )}
        {c.newsletters || c.unsubscribed ? (
          c.archived ? (
            <Button
              variant="ghost"
              size="icon"
              aria-label={C.restore}
              disabled={full}
              onClick={() => run(() => api.updateCategory(c.id, { archived: false }), C.restored)}
            >
              <ArchiveRestore />
            </Button>
          ) : (
            <Button
              variant="ghost"
              size="icon"
              aria-label={C.archive}
              onClick={async () => {
                const ok = await confirm.ask({ title: fmt(C.archiveTitle, { name: c.name }), description: C.archiveText, confirmLabel: C.archive });
                if (ok !== null) await run(() => api.updateCategory(c.id, { archived: true }), C.archived);
              }}
            >
              <Archive />
            </Button>
          )
        ) : (
          <Button
            variant="ghost"
            size="icon"
            aria-label={C.delete}
            onClick={async () => {
              const ok = await confirm.ask({ title: fmt(C.deleteTitle, { name: c.name }), confirmLabel: C.delete, destructive: true });
              if (ok !== null) await run(() => api.deleteCategory(c.id), C.deleted);
            }}
          >
            <Trash2 />
          </Button>
        )}
      </div>
    </li>
  );

  return (
    <div className="grid gap-6">
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3 space-y-0">
          <div className="grid gap-1.5">
            <CardTitle className="text-base">{C.title}</CardTitle>
            <CardDescription>{C.hint}</CardDescription>
          </div>
          {active.length > 0 && (
            <Button variant="outline" disabled={full} onClick={() => setDraft({ id: null, name: "", description: "" })} data-testid="category-add">
              <Plus /> {C.add}
            </Button>
          )}
        </CardHeader>
        <CardContent className="grid gap-4">
          {!list.data ? (
            <Skeleton className="h-32" />
          ) : active.length === 0 ? (
            <EmptyState
              icon={<Tags />}
              title={C.emptyTitle}
              description={C.emptyText}
              action={
                <div className="grid justify-items-center gap-3">
                  <ul className="flex flex-wrap justify-center gap-2">
                    {CATEGORIES.examples.map((k) => (
                      <li key={k}>
                        <Badge variant="outline">{C.examples[k].name}</Badge>
                      </li>
                    ))}
                  </ul>
                  <div className="flex flex-wrap justify-center gap-2">
                    <Button onClick={() => void addExamples()} data-testid="category-examples">
                      {C.useExamples}
                    </Button>
                    <Button variant="outline" onClick={() => setDraft({ id: null, name: "", description: "" })}>
                      <Plus /> {C.add}
                    </Button>
                  </div>
                </div>
              }
            />
          ) : (
            <ul className="divide-y rounded-lg border">{active.map(row)}</ul>
          )}
          {full && <p className="text-sm text-muted-foreground">{fmt(C.full, { max: CATEGORIES.maxPerWorkspace })}</p>}
          <p className="text-xs text-muted-foreground">{fmt(C.directOnly, { product: PRODUCT.name })}</p>
        </CardContent>
      </Card>
      {archived.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{C.archivedTitle}</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="divide-y rounded-lg border">{archived.map(row)}</ul>
          </CardContent>
        </Card>
      )}
      <Dialog open={!!draft} onOpenChange={(o) => !o && setDraft(null)}>
        <DialogContent>
          <form
            className="grid gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <DialogHeader>
              <DialogTitle>{draft?.id ? C.editTitle : C.addTitle}</DialogTitle>
              <DialogDescription>{C.dialogHint}</DialogDescription>
            </DialogHeader>
            <Field label={C.name} htmlFor="cat-name" error={error ?? undefined}>
              <Input
                id="cat-name"
                maxLength={CATEGORIES.nameChars}
                value={draft?.name ?? ""}
                onChange={(e) => setDraft((d) => d && { ...d, name: e.target.value })}
                autoFocus
              />
            </Field>
            <Field label={C.description} htmlFor="cat-description" hint={C.descriptionHint}>
              <Textarea
                id="cat-description"
                rows={2}
                maxLength={CATEGORIES.descriptionChars}
                value={draft?.description ?? ""}
                onChange={(e) => setDraft((d) => d && { ...d, description: e.target.value })}
              />
            </Field>
            <FormDialogFooter onCancel={() => setDraft(null)} busy={busy} disabled={!draft?.name.trim()} />
          </form>
        </DialogContent>
      </Dialog>
      {confirm.element}
    </div>
  );
}
