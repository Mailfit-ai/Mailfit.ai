import * as React from "react";
import { Check, Mail, Plus } from "lucide-react";
import { toast } from "sonner";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  Input,
  Select,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
} from "../components/ui";
import { useData } from "../lib/session";
import { useEditionAllows } from "../lib/edition";
import { DirectSendingBanner } from "../components/direct-sending-banner";
import { automationApi, type WriteResult } from "../lib/automation";
import { cn } from "../lib/utils";
import { fmt, plural, t } from "../i18n";
import { API, TEMPLATE_KINDS, type TemplateKind } from "../../../shared/config";

// Transactional emails screen: "New email" (from what it must say, the AI writes one version per group and its questions
// are asked here; or from an existing newsletter), the empty state in three steps, and the sending tool to connect.

const U = () => t.automation;

const C = () => t.automation.create;

export function KindChoice({ value, onChange }: { value: TemplateKind | ""; onChange: (k: TemplateKind) => void }) {
  return (
    <div className="grid gap-2" role="radiogroup" aria-label={U().unit.kind}>
      <p className="text-sm font-medium">{U().unit.kind}</p>
      {TEMPLATE_KINDS.map((k) => (
        <button
          key={k}
          type="button"
          role="radio"
          aria-checked={value === k}
          onClick={() => onChange(k)}
          data-testid={`kind-${k}`}
          className={cn(
            "flex items-start gap-3 rounded-md border p-3 text-left text-sm outline-none transition-colors hover:bg-accent/50 focus-visible:ring-[3px] focus-visible:ring-ring/30",
            value === k && "border-primary bg-accent/40",
          )}
        >
          <span
            className={cn(
              "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border",
              value === k && "border-primary bg-primary text-primary-foreground",
            )}
          >
            {value === k && <Check className="size-3" />}
          </span>
          <span className="grid gap-0.5">
            <span className="font-medium">{U().kinds[k]}</span>
            <span className="text-muted-foreground">{U().kindHints[k]}</span>
          </span>
        </button>
      ))}
    </div>
  );
}

// Sending blocked: no direct sending tool. Shown on opening the screen and in the dialog.
// The banner of the screen while no direct sending tool is connected (shared with Workflows).
export function ConnectSending() {
  return <DirectSendingBanner direct={false} />;
}

type Pending = Extract<WriteResult, { status: "questions" }>;

function FromText({ name, kind, direct, onCreated }: { name: string; kind: TemplateKind | ""; direct: boolean; onCreated: (id: string) => void }) {
  const [brief, setBrief] = React.useState("");
  const [pending, setPending] = React.useState<Pending | null>(null);
  const [answers, setAnswers] = React.useState<string[]>([]);
  const [step, setStep] = React.useState(0);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  // The AI's questions, one after the other; without a listed question, its last message is the question.
  const questions = pending ? (pending.questions.length ? pending.questions : pending.message && !pending.blocking.length ? [pending.message] : []) : [];
  const run = async (body: { brief?: string; draftId?: string; answer?: string; confirm?: boolean }) => {
    if (!kind) return;
    setBusy(true);
    setError(null);
    try {
      const r = await automationApi.write({ name, kind, ...body });
      if (r.status === "created") {
        toast.success(C().created);
        onCreated(r.template.id);
        return;
      }
      setPending(r);
      setAnswers([]);
      setStep(0);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (pending && questions.length) {
    const last = step === questions.length - 1;
    return (
      <div className="grid gap-3" data-testid="unit-questions">
        <Badge variant="outline" className="w-fit">
          {fmt(C().question, { n: step + 1, total: questions.length })}
        </Badge>
        <p className="text-sm">{questions[step]}</p>
        <Field label={C().answer} htmlFor="unit-answer" error={error ?? undefined}>
          <Textarea
            id="unit-answer"
            rows={3}
            value={answers[step] ?? ""}
            onChange={(e) => setAnswers((cur) => Object.assign([...cur], { [step]: e.target.value }))}
          />
        </Field>
        <DialogFooter>
          <Button
            loading={busy}
            disabled={!(answers[step] ?? "").trim()}
            data-testid="unit-answer-next"
            onClick={() => {
              if (!last) return setStep(step + 1);
              void run({ draftId: pending.draftId, answer: questions.map((q, i) => `${q}\n${answers[i] ?? ""}`).join("\n\n") });
            }}
          >
            {last ? C().reply : C().next}
          </Button>
        </DialogFooter>
      </div>
    );
  }
  if (pending && pending.blocking.length) {
    return (
      <div className="grid gap-3" data-testid="unit-confirm">
        <p className="text-sm font-medium">{C().confirmTitle}</p>
        {pending.blocking.map((b) => (
          <div key={b.cohortId} className="grid gap-1 rounded-md border p-3 text-sm">
            <p className="font-medium">{b.name}</p>
            {b.figures.length > 0 && (
              <p>
                <span className="text-muted-foreground">{C().figures}</span>
                {t.common.colon}
                {b.figures.join(", ")}
              </p>
            )}
            {b.links.length > 0 && (
              <p className="break-all">
                <span className="text-muted-foreground">{C().links}</span>
                {t.common.colon}
                {b.links.join(", ")}
              </p>
            )}
          </div>
        ))}
        {error && <p className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          <Button loading={busy} onClick={() => void run({ draftId: pending.draftId, confirm: true })} data-testid="unit-confirm-create">
            {C().confirm}
          </Button>
        </DialogFooter>
      </div>
    );
  }
  return (
    <div className="grid gap-4">
      <Field label={C().brief} htmlFor="unit-brief" error={error ?? undefined}>
        <Textarea
          id="unit-brief"
          rows={5}
          value={brief}
          placeholder={C().briefPlaceholder}
          onChange={(e) => setBrief(e.target.value)}
          data-testid="unit-brief"
        />
      </Field>
      <DialogFooter>
        <Button loading={busy} disabled={!direct || !kind || !brief.trim()} onClick={() => void run({ brief })} data-testid="unit-write">
          {C().write}
        </Button>
      </DialogFooter>
    </div>
  );
}

function FromNewsletter({
  name,
  setName,
  kind,
  direct,
  candidates,
  onCreated,
}: {
  name: string;
  setName: (n: string) => void;
  kind: TemplateKind | "";
  direct: boolean;
  candidates: { id: string; name: string }[];
  onCreated: (id: string) => void;
}) {
  const [nl, setNl] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const cost = useData(() => (nl ? automationApi.cost(nl) : Promise.resolve(null)), [nl]);
  const allows = useEditionAllows();
  if (!candidates.length)
    return (
      <Alert>
        <AlertDescription>{U().unit.noCandidate}</AlertDescription>
      </Alert>
    );
  return (
    <div className="grid gap-4">
      <Field label={U().unit.from} hint={U().unit.fromHint} htmlFor="unit-from" error={error ?? undefined}>
        <Select
          id="unit-from"
          value={nl}
          onValueChange={(v) => {
            setNl(v);
            if (!name) setName(candidates.find((c) => c.id === v)?.name ?? "");
          }}
          options={candidates.map((c) => ({ value: c.id, label: c.name }))}
        />
      </Field>
      {/* Local edition: no cost to show, only whether the newsletter is ready. */}
      {cost.data && (allows("personalizationLimits") || !cost.data.ready) && (
        <p className="text-sm text-muted-foreground" data-testid="unit-cost">
          {cost.data.ready ? (cost.data.consume ? plural(cost.data.consume, U().unit.cost) : U().unit.costZero) : U().unit.notReady}
        </p>
      )}
      <DialogFooter>
        <Button
          loading={busy}
          disabled={!direct || !nl || !kind || !cost.data?.ready}
          data-testid="unit-create-from-newsletter"
          onClick={async () => {
            if (!kind) return;
            setBusy(true);
            setError(null);
            try {
              const m = await automationApi.create({ newsletterId: nl, name, kind });
              toast.success(C().created);
              onCreated(m.id);
            } catch (err) {
              setError((err as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          {C().button}
        </Button>
      </DialogFooter>
    </div>
  );
}

export function CreateEmail({
  candidates,
  direct,
  open,
  onOpenChange,
  onCreated,
}: {
  candidates: { id: string; name: string }[];
  direct: boolean;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onCreated: (id: string) => void;
}) {
  const [name, setName] = React.useState("");
  const [kind, setKind] = React.useState<TemplateKind | "">("");
  const [session, setSession] = React.useState(0);
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (o) setSession((n) => n + 1);
        onOpenChange(o);
      }}
    >
      <DialogContent className="max-w-xl" data-testid="unit-create-dialog">
        <DialogHeader>
          <DialogTitle>{C().title}</DialogTitle>
        </DialogHeader>
        <div className="grid gap-4" key={session}>
          {!direct && <ConnectSending />}
          <Field label={U().unit.name} htmlFor="unit-name">
            <Input id="unit-name" value={name} maxLength={API.modelNameChars} onChange={(e) => setName(e.target.value)} data-testid="unit-name" />
          </Field>
          <KindChoice value={kind} onChange={setKind} />
          <Tabs defaultValue="text">
            <TabsList>
              <TabsTrigger value="text">{C().fromText}</TabsTrigger>
              <TabsTrigger value="newsletter" data-testid="unit-from-newsletter">
                {C().fromNewsletter}
              </TabsTrigger>
            </TabsList>
            <TabsContent value="text" className="pt-3">
              <FromText name={name} kind={kind} direct={direct} onCreated={onCreated} />
            </TabsContent>
            <TabsContent value="newsletter" className="pt-3">
              <FromNewsletter name={name} setName={setName} kind={kind} direct={direct} candidates={candidates} onCreated={onCreated} />
            </TabsContent>
          </Tabs>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function CreateEmailButton({ onClick }: { onClick: () => void }) {
  return (
    <Button onClick={onClick} data-testid="unit-create">
      <Plus /> {C().button}
    </Button>
  );
}

// Empty screen: three short steps and the create button.
export function EmptyUnitEmails({ onCreate }: { onCreate: () => void }) {
  const E = U().empty;
  return (
    <div className="flex flex-col items-center gap-6 rounded-xl border border-dashed bg-canvas/60 px-6 py-12 text-center" data-testid="unit-empty">
      <div className="flex size-11 items-center justify-center rounded-xl border border-brand/15 bg-brand-soft text-brand shadow-xs [&_svg]:size-5">
        <Mail />
      </div>
      <p className="font-semibold tracking-[-0.01em]">{E.title}</p>
      <ol className="grid w-full max-w-2xl gap-3 text-left sm:grid-cols-3">
        {E.steps.map((s, i) => (
          <li key={i} className="flex gap-3 rounded-lg border bg-card p-3 text-sm">
            <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-brand-soft text-xs font-semibold text-brand">{i + 1}</span>
            <span>{s}</span>
          </li>
        ))}
      </ol>
      <CreateEmailButton onClick={onCreate} />
    </div>
  );
}
