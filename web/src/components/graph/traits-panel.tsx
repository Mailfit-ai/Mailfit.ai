import * as React from "react";
import { Pencil, Plus, Sparkles, Trash2, UserRound } from "lucide-react";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Field,
  Input,
  Progress,
  Switch,
  Textarea,
} from "../ui";
import { graphApi, type GraphState, type GraphTrait } from "../../lib/graph-api";
import { fmt, num, t } from "../../i18n";
import { FormDialogFooter } from "../dialog-actions";

const G = t.graph;
const TR = G.traits;
const FOLDED = 12;

// Contact traits (the graph axes): computed, inferred by the AI or described
// by the client. Each one can be turned off or renamed; the client's own ones can be deleted. Gender is inferred in one click.

export function TraitsPanel({ state, onChange }: { state: GraphState; onChange: () => Promise<void> | void }) {
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [text, setText] = React.useState("");
  const [edit, setEdit] = React.useState<GraphTrait | null>(null);
  const [all, setAll] = React.useState(false);
  const run = async (key: string, job: () => Promise<unknown>) => {
    setBusy(key);
    setError(null);
    try {
      await job();
      await onChange();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const axisOf = (tr: GraphTrait) => state.axes.find((a) => a.traitId === tr.id);
  const visible = state.traits.filter((tr) => tr.available && tr.key !== "b-gender");
  const list = all ? visible : visible.slice(0, FOLDED);
  const ai = state.traitsAi;
  return (
    <section className="grid gap-4" data-testid="traits-panel">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold">{TR.title}</h2>
        <Button
          variant={ai.status === "ok" ? "outline" : "default"}
          loading={busy === "propose" || ai.status === "running"}
          onClick={() => void run("propose", () => graphApi.proposeTraits(ai.status === "ok"))}
        >
          <Sparkles />
          {ai.status === "ok" || ai.status === "stale" ? TR.repropose : TR.propose}
        </Button>
      </div>
      {ai.status === "stale" && <p className="text-xs text-warning">{TR.stale}</p>}
      {ai.status === "error" && <p className="text-xs text-destructive">{TR.error}</p>}
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <div className="grid gap-3 md:grid-cols-2">
        {list.map((tr) => {
          const a = axisOf(tr);
          return (
            <Card key={tr.id} className="grid gap-2 p-4" data-testid="trait">
              <div className="flex items-start justify-between gap-3">
                <div className="grid min-w-0 gap-0.5">
                  <span className="truncate font-medium">{tr.name}</span>
                  <span className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                    <Badge variant={tr.origin === "ai" ? "brand" : "secondary"}>{G.origins[tr.origin]}</Badge>
                    {G.kinds[tr.kind] ?? tr.kind}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button variant="ghost" size="icon" aria-label={TR.rename} onClick={() => setEdit(tr)}>
                    <Pencil />
                  </Button>
                  {tr.origin === "client" && (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={t.common.delete}
                      loading={busy === tr.id}
                      onClick={() => void run(tr.id, () => graphApi.deleteTrait(tr.id))}
                    >
                      <Trash2 />
                    </Button>
                  )}
                  <Switch
                    checked={tr.enabled}
                    aria-label={TR.use}
                    onCheckedChange={(v) => void run(`sw-${tr.id}`, () => graphApi.updateTrait(tr.id, { enabled: v }))}
                  />
                </div>
              </div>
              {tr.description && <p className="text-xs text-pretty text-muted-foreground">{tr.description}</p>}
              {tr.clientText && <p className="text-xs italic text-muted-foreground">{fmt(TR.asked, { text: tr.clientText })}</p>}
              {tr.supersededBy && <p className="text-xs text-muted-foreground">{fmt(TR.superseded, { name: tr.supersededBy })}</p>}
              {a && (
                <div className="grid gap-1.5">
                  <div className="flex items-center gap-2">
                    <Progress value={a.quality.coverage * 100} className="h-1.5" />
                    <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                      {fmt(TR.coverage, { pct: Math.round(a.quality.coverage * 100) })}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span>{fmt(TR.values, { n: a.values.length })}</span>
                    {a.quality.flags.map((f) => (
                      <Badge key={f} variant="warning">
                        {G.flags[f]}
                      </Badge>
                    ))}
                    {a.blocked && <Badge variant="outline">{TR.blocked}</Badge>}
                    {a.levers.map((l) => (
                      <Badge key={l.id} variant="outline">
                        {fmt(TR.lever, { name: l.name })}
                      </Badge>
                    ))}
                  </div>
                </div>
              )}
            </Card>
          );
        })}
      </div>
      {visible.length > FOLDED && (
        <Button variant="ghost" className="justify-self-start" onClick={() => setAll(!all)}>
          {all ? TR.showLess : fmt(TR.showAll, { n: visible.length })}
        </Button>
      )}
      <Card className="grid gap-3 p-5">
        <h3 className="text-sm font-semibold">{TR.addTitle}</h3>
        <form
          className="grid gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim()) void run("add", async () => (await graphApi.addTrait(text.trim()), setText("")));
          }}
        >
          <Textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder={TR.addPlaceholder} aria-label={TR.addTitle} />
          <Button type="submit" variant="outline" className="justify-self-start" loading={busy === "add"} disabled={!text.trim()}>
            <Plus />
            {TR.add}
          </Button>
        </form>
      </Card>
      <GenderCard state={state} busy={busy} run={run} />
      <RenameDialog trait={edit} onClose={() => setEdit(null)} onSave={(patch) => run(`edit-${edit!.id}`, () => graphApi.updateTrait(edit!.id, patch))} />
    </section>
  );
}

function GenderCard({ state, busy, run }: { state: GraphState; busy: string | null; run: (k: string, job: () => Promise<unknown>) => Promise<void> }) {
  const g = state.gender;
  const axis = state.axes.find((a) => a.key === "b-gender");
  return (
    <Card className="grid gap-3 p-5" data-testid="gender">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <UserRound className="size-4 text-muted-foreground" />
          <span className="text-sm font-semibold">{g.enabled ? G.gender.enabled : G.gender.enable}</span>
        </div>
        <Switch
          checked={g.enabled}
          disabled={!g.available || busy === "gender" || g.running}
          aria-label={G.gender.enable}
          onCheckedChange={(v) => void run("gender", () => (v ? graphApi.enableGender() : graphApi.disableGender()))}
        />
      </div>
      {!g.available && <p className="text-xs text-muted-foreground">{G.gender.unavailable}</p>}
      {g.enabled && axis && (
        <>
          <p className="text-xs text-muted-foreground">{axis.description}</p>
          <div className="flex flex-wrap gap-1.5 text-xs">
            {axis.values.map((v) => (
              <Badge key={v.index} variant="secondary">
                {v.label} · {num(v.count)}
              </Badge>
            ))}
            <Badge variant="outline">
              {axis.unknownLabel} · {num(axis.unknown)}
            </Badge>
          </div>
          <Button
            variant="ghost"
            size="sm"
            className="justify-self-start text-destructive"
            loading={busy === "gender"}
            onClick={() => void run("gender", () => graphApi.disableGender())}
          >
            <Trash2 />
            {G.gender.remove}
          </Button>
        </>
      )}
    </Card>
  );
}

function RenameDialog({
  trait,
  onClose,
  onSave,
}: {
  trait: GraphTrait | null;
  onClose: () => void;
  onSave: (p: { name: string; description: string }) => Promise<void>;
}) {
  const [name, setName] = React.useState("");
  const [description, setDescription] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => {
    setName(trait?.name ?? "");
    setDescription(trait?.description ?? "");
  }, [trait]);
  return (
    <Dialog open={!!trait} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{TR.rename}</DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            await onSave({ name, description });
            setBusy(false);
            onClose();
          }}
        >
          <Field label={TR.name} htmlFor="trait-name">
            <Input id="trait-name" value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label={TR.description} htmlFor="trait-desc">
            <Textarea id="trait-desc" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
          <FormDialogFooter onCancel={onClose} busy={busy} disabled={!name.trim()} />
        </form>
      </DialogContent>
    </Dialog>
  );
}
