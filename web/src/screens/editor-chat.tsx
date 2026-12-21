import * as React from "react";
import { ArrowUp, Brain, CircleAlert, Check, Loader2, Sparkles, Undo2 } from "lucide-react";
import { toast } from "sonner";
import { Badge, Button, Textarea } from "../components/ui";
import { ProposalRow } from "./memory";
import { api, type MemoryItem, type ChatMessage, type Newsletter } from "../lib/api";
import { cn } from "../lib/utils";
import { fmt, t } from "../i18n";
import { CHAT_RESUME, LIMITS } from "../../../shared/config";

// Newsletter editor: the assistant thread (messages, action cards, memory proposals, input).

const E = t.editor;

function ActionCardView({ card }: { card: ChatMessage["actions"][number] }) {
  // A refused action did nothing: label without figures. Singular when a single thing is concerned.
  const params = card.params as Record<string, string | number>;
  const template = !card.ok
    ? (E.cardsFailed[card.tool] ?? E.cardsFailed.error)
    : Number(params.count) === 1 && E.cardsOne[card.tool]
      ? E.cardsOne[card.tool]
      : (E.cards[card.tool] ?? card.tool);
  const label = fmt(template, params);
  return (
    <div
      className={cn("flex items-start gap-2 rounded-lg border bg-background px-3 py-2 text-sm", !card.ok && "border-destructive/30 bg-destructive-soft")}
      data-testid="action-card"
    >
      {card.ok ? <Check className="mt-0.5 size-4 shrink-0 text-success" /> : <CircleAlert className="mt-0.5 size-4 shrink-0 text-destructive" />}
      <div className="grid min-w-0 gap-0.5">
        <span className={cn("font-medium", !card.ok && "text-destructive")}>{card.ok ? label : `${E.cardFailed}${t.common.colon}${label}`}</span>
        {card.error && <span className="text-xs text-muted-foreground">{card.error}</span>}
      </div>
    </div>
  );
}

// What the assistant suggests remembering during this newsletter: the client accepts or ignores it in one click.
function MemoryProposals({ nlId, version }: { nlId: string; version: number }) {
  const [items, setItems] = React.useState<MemoryItem[]>([]);
  const load = React.useCallback(() => {
    api.memoryProposals(nlId).then(setItems, () => setItems([]));
  }, [nlId]);
  React.useEffect(load, [load, version]);
  const box = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (items.length) void box.current?.scrollIntoView({ block: "end" });
  }, [items.length]);
  if (items.length === 0) return null;
  return (
    <div className="grid gap-2" data-testid="memory-proposals" ref={box}>
      <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <Brain className="size-3.5" />
        {t.memory.chatTitle}
      </p>
      {items.map((m) => (
        <ProposalRow key={m.id} m={m} onDone={load} />
      ))}
    </div>
  );
}

function MessageView({ m, nlId, onUndo, editable = true }: { m: ChatMessage; nlId: string; onUndo: (msgs: ChatMessage[]) => void; editable?: boolean }) {
  const [busy, setBusy] = React.useState(false);
  if (m.role === "user")
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-primary px-3.5 py-2 text-sm text-primary-foreground">{m.text}</div>
      </div>
    );
  return (
    <div className={cn("grid gap-2", m.undone && "opacity-50")}>
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <span className="flex size-5 items-center justify-center rounded-full bg-brand-soft text-brand">
          <Sparkles className="size-3" />
        </span>
        {m.undone && <Badge variant="outline">{E.undone}</Badge>}
      </div>
      {m.text && <p className="whitespace-pre-wrap text-sm leading-relaxed">{m.text}</p>}
      {m.actions.length > 0 && (
        <div className="grid gap-1.5">
          {m.actions.map((a, i) => (
            <ActionCardView key={i} card={a} />
          ))}
        </div>
      )}
      {m.canUndo && editable && (
        <Button
          variant="ghost"
          size="sm"
          className="w-fit text-muted-foreground"
          loading={busy}
          data-testid="undo"
          onClick={async () => {
            setBusy(true);
            try {
              onUndo(await api.undo(nlId));
            } catch (e) {
              toast.error((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          {!busy && <Undo2 />}
          {E.undo}
        </Button>
      )}
    </div>
  );
}

export function ChatPanel({
  nl,
  messages,
  onChange,
  setMessages,
}: {
  nl: Newsletter;
  messages: ChatMessage[];
  onChange: () => Promise<void>;
  setMessages: (m: ChatMessage[]) => void;
}) {
  const [text, setText] = React.useState("");
  const [pending, setPending] = React.useState<string | null>(null);
  const [resuming, setResuming] = React.useState(false);
  const end = React.useRef<HTMLDivElement>(null);
  // Page reloaded while the assistant is working: the last message is the user's and the
  // server says a turn is in progress. We resume waiting and show the answer as soon as it arrives.
  const last = messages[messages.length - 1];
  const waitingReply = !pending && last?.role === "user";
  React.useEffect(() => {
    if (!waitingReply) return;
    let stop = false;
    const started = Date.now();
    const tick = async () => {
      try {
        const { pending: running } = await api.chatPending(nl.id);
        if (stop) return;
        setResuming(running);
        if (!running || Date.now() - started > CHAT_RESUME.maxWaitMs) {
          const msgs = await api.messages(nl.id);
          if (stop) return;
          setResuming(false);
          if (msgs.length !== messages.length) {
            setMessages(msgs);
            await onChange();
          }
          return;
        }
      } catch {
        if (stop) return;
      }
      setTimeout(() => void tick(), CHAT_RESUME.pollMs);
    };
    void tick();
    return () => {
      stop = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waitingReply, nl.id]);
  const editable = nl.status === "draft";
  const open = nl.questions.filter((q) => !q.answer && q.cohortIds.some((id) => nl.cohorts.some((c) => c.id === id && !c.skip)));
  // scrollIntoView can return a promise in recent browsers: never as the return value of an effect.
  React.useEffect(() => {
    void end.current?.scrollIntoView({ block: "end" });
  }, [messages.length, pending]);
  const submit = async (value: string) => {
    const clean = value.trim();
    if (!clean || pending || resuming) return;
    setPending(clean);
    setText("");
    try {
      setMessages(await api.sendMessage(nl.id, clean));
      await onChange();
    } catch (e) {
      toast.error((e as Error).message);
      setText(clean);
    } finally {
      setPending(null);
    }
  };
  return (
    <section className="flex min-h-0 flex-col bg-background">
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-5">
        <div className="grid gap-5">
          {messages.length === 0 && !pending && (
            <div className="grid gap-4">
              <div className="flex items-start gap-2">
                <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-brand-soft text-brand">
                  <Sparkles className="size-3" />
                </span>
                <p className="text-sm text-muted-foreground">{E.welcome}</p>
              </div>
              <div className="grid gap-2">
                {E.starters.map((s) => (
                  <button
                    key={s}
                    onClick={() => setText(s)}
                    className="rounded-lg border px-3 py-2 text-left text-sm text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    {s}
                  </button>
                ))}
              </div>
            </div>
          )}
          {messages.map((m) => (
            <MessageView
              key={m.id}
              m={m}
              nlId={nl.id}
              editable={editable}
              onUndo={async (msgs) => {
                setMessages(msgs);
                await onChange();
              }}
            />
          ))}
          {pending && (
            <>
              <MessageView
                m={{ id: "p", role: "user", text: pending, actions: [], undone: false, aiMode: null, createdAt: "", canUndo: false }}
                nlId={nl.id}
                onUndo={() => {}}
              />
              <div className="flex items-center gap-2 text-sm text-muted-foreground" data-testid="thinking">
                <Loader2 className="size-4 animate-spin" />
                {E.thinking}
              </div>
            </>
          )}
          {resuming && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground" data-testid="thinking">
              <Loader2 className="size-4 animate-spin" />
              {E.resumeWaiting}
            </div>
          )}
          {editable && <MemoryProposals nlId={nl.id} version={messages.length} />}
          <div ref={end} />
        </div>
      </div>
      {open.length > 0 && editable && (
        <div className="border-t bg-warning-soft/60 px-4 py-3">
          <p className="pb-1.5 text-xs font-medium text-warning">{E.questions}</p>
          <ul className="grid gap-1.5 text-sm">
            {open.map((q) => (
              <li key={q.id} className="grid gap-0.5">
                <span>{q.question}</span>
                <span className="text-xs text-muted-foreground">{q.why}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {editable && (
        <form
          className="border-t p-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submit(text);
          }}
        >
          <div className="relative">
            <Textarea
              value={text}
              maxLength={LIMITS.chatMessageChars}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void submit(text);
                }
              }}
              placeholder={messages.length ? E.chatPlaceholderNext : E.chatPlaceholder}
              rows={3}
              className="resize-none pr-12"
              data-testid="chat-input"
            />
            <Button
              type="submit"
              size="icon"
              className="absolute bottom-2 right-2 size-8"
              disabled={!text.trim() || !!pending || resuming}
              aria-label={E.send}
              data-testid="chat-send"
            >
              <ArrowUp />
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}

// ---------- Right panel ----------
