import { LANGUAGES } from "../../../shared/locales";
import * as React from "react";
import { Eye, FlaskConical, Mail, Send } from "lucide-react";
import { toast } from "sonner";
import { Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, ErrorState, Select, Skeleton } from "../components/ui";
import { StatusBadge } from "./newsletters";
import { api, type ChatMessage, type Newsletter, type VersionItem } from "../lib/api";
import { Link, navigate, PATHS, useLocation } from "../lib/router";
import { versionsApi } from "../lib/versions-api";
import { useData, useSession } from "../lib/session";
import { cn } from "../lib/utils";
import { t } from "../i18n";
import { UI_TIMING } from "../../../shared/config";
// Versions per axis, what changes, journey, single version and per-person send time.
import { Languages, MessagesSquare, MoreHorizontal, Tags } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../components/ui";
import { ChatPanel } from "./editor-chat";
import { RightPanel } from "./editor-preview";
import { SendDialog, SendProgress, TestDialog } from "./editor-send";
import { SenderButton, SenderDialog } from "./editor-sender";
const E = t.editor;

interface EditorState {
  nl: Newsletter | null;
  versions: VersionItem[];
  messages: ChatMessage[];
  error: string | null;
}

export function EditorScreen({ id }: { id: string }) {
  const { refresh } = useSession();
  const [state, setState] = React.useState<EditorState>({ nl: null, versions: [], messages: [], error: null });
  const [selected, setSelected] = React.useState<string | null>(null);
  const load = React.useCallback(async () => {
    try {
      const [nl, versions, messages] = await Promise.all([api.newsletter(id), api.versions(id), api.messages(id)]);
      setState({ nl, versions, messages, error: null });
    } catch (e) {
      setState((s) => ({ ...s, error: (e as Error).message }));
    }
  }, [id]);
  // Opened from the graph's "Écrire à ces contacts" (write to these contacts), the newsletter takes that audience, once.
  const { query } = useLocation();
  const fromGraph = query.get("axe");
  React.useEffect(() => {
    if (!fromGraph) {
      void load();
      return;
    }
    const body = { axis: fromGraph, value: query.get("valeur"), axis2: query.get("axe2") ?? undefined, value2: query.get("valeur2") ?? undefined };
    void versionsApi
      .fromGraph(id, body)
      .catch((e) => toast.error((e as Error).message))
      .finally(() => {
        navigate(PATHS.newsletter(id), { replace: true });
        void load();
      });
  }, [load, fromGraph]);
  // During a send, the progress refreshes.
  React.useEffect(() => {
    if (state.nl?.status !== "sending") return;
    const timer = setInterval(() => {
      void load();
      void refresh();
    }, UI_TIMING.sendProgressPollMs);
    return () => clearInterval(timer);
  }, [state.nl?.status, load, refresh]);

  // Phone: panel shown, and a dot on "Aperçu" (preview) when versions have just been written.
  const [pane, setPane] = React.useState<"chat" | "preview">("chat");
  const [fresh, setFresh] = React.useState(false);
  const signature = state.versions.map((v) => `${v.cohort.id}:${v.version?.updatedAt ?? ""}`).join("|");
  const seen = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (!state.nl) return;
    if (seen.current !== null && seen.current !== signature && state.versions.some((v) => v.version)) setFresh(true);
    seen.current = signature;
  }, [signature, state.nl, state.versions]);
  React.useEffect(() => {
    if (pane === "preview") setFresh(false);
  }, [pane, fresh]);
  const withVersion = state.versions.filter((v) => v.version);
  const current = state.versions.find((v) => v.cohort.id === selected) ?? withVersion[0] ?? state.versions[0];

  if (state.error && !state.nl)
    return (
      <div className="p-8">
        <ErrorState message={state.error} onRetry={() => void load()} retryLabel={t.common.retry} />
      </div>
    );
  if (!state.nl)
    return (
      <div className="grid h-full md:grid-cols-[400px_minmax(0,1fr)]">
        <Skeleton className="m-4" />
        <Skeleton className="m-4" />
      </div>
    );
  const nl = state.nl;
  return (
    <div className="flex h-full flex-col">
      <TopBar nl={nl} versions={state.versions} onChange={load} />
      {/* Phone: one panel at a time, the thread or the preview, with a dot when versions arrive. */}
      <div className="grid shrink-0 grid-cols-2 gap-1 border-b bg-background p-1.5 md:hidden" role="tablist" aria-label={E.panes.label}>
        {(["chat", "preview"] as const).map((p) => (
          <button
            key={p}
            type="button"
            role="tab"
            aria-selected={pane === p}
            onClick={() => setPane(p)}
            data-testid={`mobile-tab-${p}`}
            className={cn(
              "relative flex h-9 items-center justify-center gap-1.5 rounded-md text-sm font-medium text-muted-foreground transition-colors",
              pane === p && "bg-accent text-foreground",
            )}
          >
            {p === "chat" ? <MessagesSquare className="size-4" /> : <Eye className="size-4" />}
            {E.panes[p]}
            {p === "preview" && fresh && pane !== "preview" && (
              <span className="size-2 rounded-full bg-brand" data-testid="mobile-preview-dot" aria-label={E.panes.fresh} />
            )}
          </button>
        ))}
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] md:grid-cols-[minmax(300px,400px)_minmax(0,1fr)]">
        <div className={cn("min-h-0 flex-col *:flex-1 md:flex", pane === "chat" ? "flex" : "hidden")}>
          <ChatPanel nl={nl} messages={state.messages} onChange={load} setMessages={(messages) => setState((s) => ({ ...s, messages }))} />
        </div>
        <div className={cn("min-h-0 flex-col bg-canvas md:flex md:border-l", pane === "preview" ? "flex" : "hidden")}>
          {nl.status !== "draft" && <SendProgress nl={nl} onChange={load} />}
          <RightPanel nl={nl} versions={state.versions} current={current} onSelect={setSelected} onChange={load} />
        </div>
      </div>
    </div>
  );
}

// ---------- Top bar ----------

// Languages offered to write a newsletter: those of the catalog, per language.
function languageOptions() {
  return (Object.keys(LANGUAGES) as (keyof typeof LANGUAGES)[]).map((l) => ({ value: l, label: LANGUAGES[l].nativeName }));
}

function TopBar({ nl, versions, onChange }: { nl: Newsletter; versions: VersionItem[]; onChange: () => Promise<void> }) {
  const [name, setName] = React.useState(nl.name);
  const [testOpen, setTestOpen] = React.useState(false);
  const [sendOpen, setSendOpen] = React.useState(false);
  const [senderOpen, setSenderOpen] = React.useState(false);
  const [languageOpen, setLanguageOpen] = React.useState(false);
  const [categoryOpen, setCategoryOpen] = React.useState(false);
  // Unsubscribe categories of the workspace: the choice only appears if there are some.
  const categories = useData(() => api.categories());
  React.useEffect(() => {
    setName(nl.name);
  }, [nl.name]);
  const hasVersions = versions.some((v) => v.version);
  const draft = nl.status === "draft";
  const language = (
    <Select
      className="h-8 w-32"
      aria-label={E.languageLabel}
      disabled={!draft}
      value={nl.brief.languages[0] ?? ""}
      onValueChange={async (l) => {
        await api.setNewsletterLanguage(nl.id, l);
        await onChange();
        setLanguageOpen(false);
      }}
      options={languageOptions()}
    />
  );
  const cats = categories.data ?? [];
  const category = cats.length ? (
    <Select
      className="h-8 w-52"
      aria-label={E.categoryLabel}
      placeholder={E.categoryNone}
      disabled={!draft}
      value={nl.category && !nl.category.archived ? nl.category.id : ""}
      onValueChange={async (id) => {
        try {
          await api.setNewsletterCategory(nl.id, id);
          await onChange();
          setCategoryOpen(false);
        } catch (e) {
          toast.error((e as Error).message);
        }
      }}
      options={cats.map((c) => ({ value: c.id, label: c.name }))}
    />
  ) : null;
  // The main button always stays visible; below 1,280 px, language and sender move into a menu,
  // and on phones the test send does too.
  return (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b px-3 sm:gap-3 sm:px-4">
      <Link to={PATHS.newsletters} className="hidden text-sm text-muted-foreground hover:text-foreground sm:inline">
        {t.newsletters.title}
      </Link>
      <span className="hidden text-muted-foreground sm:inline">/</span>
      <input
        aria-label={E.nameLabel}
        value={name}
        disabled={!draft}
        onChange={(e) => setName(e.target.value)}
        onBlur={async () => {
          if (name.trim() && name !== nl.name) {
            await api.renameNewsletter(nl.id, name.trim());
            await onChange();
          }
        }}
        className="min-w-0 max-w-sm flex-1 truncate rounded-md bg-transparent px-1.5 py-1 text-sm font-medium outline-none hover:bg-accent focus:bg-accent"
      />
      <span className="hidden sm:inline-flex">
        <StatusBadge status={nl.status} />
      </span>
      <div className="ml-auto flex shrink-0 items-center gap-2">
        <div className="hidden items-center gap-2 xl:flex">
          {category}
          {language}
          <SenderButton nl={nl} onOpen={() => setSenderOpen(true)} />
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" className="size-8 xl:hidden" aria-label={E.moreActions} data-testid="editor-more">
              <MoreHorizontal />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-64">
            <DropdownMenuItem onSelect={() => setSenderOpen(true)} data-testid="more-sender">
              <Mail />
              <span className="grid min-w-0">
                <span>{E.senderTitle}</span>
                <span className={cn("truncate text-xs text-muted-foreground", !nl.sender.fromEmail && "text-destructive")}>
                  {nl.sender.fromEmail || E.senderMissing}
                </span>
              </span>
            </DropdownMenuItem>
            {category && (
              <DropdownMenuItem onSelect={() => setCategoryOpen(true)} data-testid="more-category">
                <Tags />
                <span className="grid min-w-0">
                  <span>{E.categoryLabel}</span>
                  <span className={cn("truncate text-xs text-muted-foreground", !nl.category && draft && "text-destructive")}>
                    {nl.category?.name ?? E.categoryNone}
                  </span>
                </span>
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onSelect={() => setLanguageOpen(true)} data-testid="more-language">
              <Languages />
              <span className="grid min-w-0">
                <span>{E.languageLabel}</span>
                <span className="truncate text-xs text-muted-foreground">{LANGUAGES[nl.brief.languages[0] as keyof typeof LANGUAGES]?.nativeName ?? ""}</span>
              </span>
            </DropdownMenuItem>
            {draft && (
              <DropdownMenuItem className="sm:hidden" disabled={!hasVersions} onSelect={() => setTestOpen(true)}>
                <FlaskConical />
                {E.sendTest}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        {draft && (
          <>
            <Button
              variant="outline"
              size="sm"
              className="hidden sm:inline-flex"
              disabled={!hasVersions}
              onClick={() => setTestOpen(true)}
              data-testid="open-test"
            >
              <FlaskConical />
              {E.sendTest}
            </Button>
            <Button size="sm" disabled={!hasVersions} onClick={() => setSendOpen(true)} data-testid="open-send">
              <Send />
              {E.launch}
            </Button>
          </>
        )}
      </div>
      <Dialog open={languageOpen} onOpenChange={setLanguageOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{E.languageLabel}</DialogTitle>
          </DialogHeader>
          {language}
        </DialogContent>
      </Dialog>
      <Dialog open={categoryOpen} onOpenChange={setCategoryOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{E.categoryLabel}</DialogTitle>
            <DialogDescription>{E.categoryHint}</DialogDescription>
          </DialogHeader>
          {category}
        </DialogContent>
      </Dialog>
      <SenderDialog nl={nl} open={senderOpen} onOpenChange={setSenderOpen} onChange={onChange} />
      <TestDialog nl={nl} versions={versions} open={testOpen} onOpenChange={setTestOpen} />
      <SendDialog nl={nl} open={sendOpen} onOpenChange={setSendOpen} onSent={onChange} />
    </header>
  );
}

// ---------- Assistant thread ----------
