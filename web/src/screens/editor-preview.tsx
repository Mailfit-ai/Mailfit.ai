import * as React from "react";
import { CircleAlert, Code2, Columns2, Copy, Eye, Layers, Monitor, Smartphone, GitBranch, Route, Shuffle, UserSearch } from "lucide-react";
import { Alert, AlertDescription, AlertTitle, Button, EmptyState, Select, Tabs, TabsContent, TabsList, TabsTrigger, Tip } from "../components/ui";
import { EmailPreview } from "../components/preview";
import { VersionImagesButton } from "../components/version-images";
import { api, type Newsletter, type VersionItem } from "../lib/api";
import { diffWords, type Piece } from "../lib/diff";
import { Link, PATHS } from "../lib/router";
import { cn } from "../lib/utils";
import { fmt, num, t } from "../i18n";
import { ChangesTab, PreviewForDialog, VersionsTab } from "./versions-panel";
import { JourneyTab } from "./journey-panel";
import { HOLDOUT } from "../../../shared/config";
import type { VersionContent } from "../../../shared/types";
import { copyWithToast } from "../components/copy";
import { BadgeNote, VersionReplyTo } from "./editor-sender";

// Newsletter editor: the right panel (version picker, figures and links checks, preview, comparison, HTML).

const E = t.editor;

function VersionPicker({ versions, current, onSelect }: { versions: VersionItem[]; current?: VersionItem; onSelect: (id: string) => void }) {
  return (
    <div className="flex flex-wrap gap-1.5" data-testid="version-picker">
      {versions.map((v) => {
        const active = v.cohort.id === current?.cohort.id;
        const blocking = (v.version?.blockingFigures.length ?? 0) + (v.version?.blockingLinks.length ?? 0) > 0;
        // Single version: readers drawn at random from all groups, apart from the other badges.
        const holdout = v.cohort.id === HOLDOUT.cohortId;
        const pill = (
          <button
            key={v.cohort.id}
            onClick={() => onSelect(v.cohort.id)}
            data-testid={holdout ? "version-pill-holdout" : undefined}
            className={cn(
              "flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition-colors hover:bg-accent",
              holdout && "border-dashed",
              active && "border-foreground bg-background font-medium",
              v.cohort.skip && "opacity-50 line-through",
            )}
          >
            {blocking && <CircleAlert className="size-3.5 text-warning" />}
            {holdout && <Shuffle className="size-3.5 text-muted-foreground" />}
            {v.cohort.name}
            <span className="tabular-nums text-muted-foreground">{num(v.cohort.count)}</span>
          </button>
        );
        return holdout ? (
          <Tip key={v.cohort.id} content={fmt(t.versions.holdout.hint, { n: v.cohort.count })}>
            {pill}
          </Tip>
        ) : (
          pill
        );
      })}
    </div>
  );
}

function FiguresBanner({ nl, item, onChange }: { nl: Newsletter; item: VersionItem; onChange: () => Promise<void> }) {
  const [busy, setBusy] = React.useState(false);
  const v = item.version;
  if (!v) return null;
  if (v.blockingFigures.length === 0) return null;
  return (
    <Alert variant="warning" data-testid="figures-banner">
      <CircleAlert />
      <AlertTitle>{E.figuresTitle}</AlertTitle>
      <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
        <span>{fmt(E.figuresText, { figures: v.blockingFigures.join(", ") })}</span>
        {nl.status === "draft" && (
          <Button
            size="sm"
            variant="outline"
            loading={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await api.validateFigures(nl.id, item.cohort.id, v.blockingFigures);
                await onChange();
              } finally {
                setBusy(false);
              }
            }}
          >
            {E.figuresValidate}
          </Button>
        )}
      </AlertDescription>
    </Alert>
  );
}

// Link to a domain absent from the brief, the messages and the brand: to confirm, or to remove through the thread.
function LinksBanner({ nl, item, onChange }: { nl: Newsletter; item: VersionItem; onChange: () => Promise<void> }) {
  const [busy, setBusy] = React.useState(false);
  const v = item.version;
  if (!v || v.blockingLinks.length === 0) return null;
  return (
    <Alert variant="warning" data-testid="links-banner">
      <CircleAlert />
      <AlertTitle>{E.linksTitle}</AlertTitle>
      <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
        <span>{fmt(E.linksText, { domains: v.blockingLinks.join(", ") })}</span>
        {nl.status === "draft" && (
          <Button
            size="sm"
            variant="outline"
            loading={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await api.validateLinks(nl.id, item.cohort.id, v.blockingLinks);
                await onChange();
              } finally {
                setBusy(false);
              }
            }}
          >
            {E.linksValidate}
          </Button>
        )}
      </AlertDescription>
    </Alert>
  );
}

export function RightPanel({
  nl,
  versions,
  current,
  onSelect,
  onChange,
}: {
  nl: Newsletter;
  versions: VersionItem[];
  current?: VersionItem;
  onSelect: (id: string) => void;
  onChange: () => Promise<void>;
}) {
  const [device, setDevice] = React.useState<"desktop" | "mobile">("desktop");
  const [tab, setTab] = React.useState("preview");
  const [previewFor, setPreviewFor] = React.useState(false);
  return (
    <Tabs value={tab} onValueChange={setTab} className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-3 border-b bg-background px-4 py-2.5">
        <TabsList className="max-w-full justify-start overflow-x-auto">
          <TabsTrigger value="preview">
            <Eye className="max-xl:hidden" />
            {E.tabs.preview}
          </TabsTrigger>
          <TabsTrigger value="cohorts" data-testid="tab-cohorts">
            <Layers className="max-xl:hidden" />
            {t.versions.tabs.versions}
          </TabsTrigger>
          <TabsTrigger value="changes" data-testid="tab-changes">
            <GitBranch className="max-xl:hidden" />
            {t.versions.tabs.changes}
          </TabsTrigger>
          {nl.status !== "draft" && nl.status !== "scheduled" && (
            <TabsTrigger value="journey" data-testid="tab-journey">
              <Route className="max-xl:hidden" />
              {t.versions.tabs.journey}
            </TabsTrigger>
          )}
          <TabsTrigger value="compare" data-testid="tab-compare">
            <Columns2 className="max-xl:hidden" />
            {E.tabs.compare}
          </TabsTrigger>
          <TabsTrigger value="html">
            <Code2 className="max-xl:hidden" />
            {E.tabs.html}
          </TabsTrigger>
        </TabsList>
        {tab === "preview" && versions.some((v) => v.version) && (
          <Button variant="outline" size="sm" className="ml-auto" onClick={() => setPreviewFor(true)} data-testid="preview-for">
            <UserSearch />
            {t.versions.previewFor.button}
          </Button>
        )}
        {tab === "preview" && (
          <div className="flex rounded-md border p-0.5">
            <Button variant={device === "desktop" ? "secondary" : "ghost"} size="sm" onClick={() => setDevice("desktop")} aria-label={E.desktop}>
              <Monitor />
            </Button>
            <Button
              variant={device === "mobile" ? "secondary" : "ghost"}
              size="sm"
              onClick={() => setDevice("mobile")}
              aria-label={E.mobile}
              data-testid="device-mobile"
            >
              <Smartphone />
            </Button>
          </div>
        )}
      </div>
      {versions.length > 0 && tab !== "cohorts" && tab !== "compare" && tab !== "changes" && tab !== "journey" && (
        <div className="border-b bg-background px-4 py-2.5">
          <VersionPicker versions={versions} current={current} onSelect={onSelect} />
        </div>
      )}
      <TabsContent value="preview" className="min-h-0 flex-1 overflow-hidden p-4">
        {!current?.version ? (
          <EmptyState icon={<Eye />} title={E.noVersions} description={E.noVersionsHint} />
        ) : (
          <div className="flex h-full flex-col gap-3">
            <FiguresBanner nl={nl} item={current} onChange={onChange} />
            <LinksBanner nl={nl} item={current} onChange={onChange} />
            {!current.version.hasUnsubscribe && (
              <Alert variant="destructive">
                <CircleAlert />
                <AlertDescription>
                  {E.noUnsubscribe}{" "}
                  <Link to={PATHS.brand} className="underline">
                    {t.nav.brand}
                  </Link>
                </AlertDescription>
              </Alert>
            )}
            <div className="grid gap-0.5 rounded-lg border bg-background px-4 py-2.5 text-sm">
              <span>
                <span className="text-muted-foreground">
                  {E.subject}
                  {t.common.colon}
                </span>
                <span className="font-medium" data-testid="preview-subject">
                  {current.version.content.subject}
                </span>
              </span>
              <span className="text-muted-foreground">
                {E.preheader}
                {t.common.colon}
                {current.version.content.preheader}
              </span>
              <VersionReplyTo nl={nl} item={current} onChange={onChange} />
              {/* Images of the version (all versions or this one). */}
              <div className="pt-1.5">
                <VersionImagesButton nl={nl} current={current} versions={versions} onChange={onChange} />
              </div>
            </div>
            <EmailPreview html={current.version.previewHtml || current.version.html} device={device} title={current.cohort.name} className="min-h-0 flex-1" />
            {current.version.badge && <BadgeNote locked={current.version.badgeLocked} />}
          </div>
        )}
      </TabsContent>
      <TabsContent value="cohorts" className="min-h-0 flex-1 overflow-y-auto p-4">
        <VersionsTab nl={nl} onChange={onChange} />
      </TabsContent>
      <TabsContent value="changes" className="min-h-0 flex-1 overflow-y-auto p-4">
        <ChangesTab
          nl={nl}
          onOpen={(id) => {
            onSelect(id);
            setTab("preview");
          }}
        />
      </TabsContent>
      <TabsContent value="journey" className="min-h-0 flex-1 overflow-y-auto p-4">
        <JourneyTab nlId={nl.id} status={nl.status} />
      </TabsContent>
      <TabsContent value="compare" className="min-h-0 flex-1 overflow-y-auto p-4">
        <CompareTab versions={versions.filter((v) => v.version)} />
      </TabsContent>
      <TabsContent value="html" className="min-h-0 flex-1 overflow-hidden p-4">
        {current?.version ? <HtmlTab html={current.version.html} /> : <EmptyState icon={<Code2 />} title={E.noVersions} />}
      </TabsContent>
      <PreviewForDialog nl={nl} open={previewFor} onOpenChange={setPreviewFor} />
    </Tabs>
  );
}

// Readable text of a block: without the formatting syntax (bold, links), as the recipient reads it.
function plain(s: string): string {
  return s.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1");
}

function contentText(c: VersionContent): { label: string; text: string }[] {
  return [
    { label: E.subject, text: c.subject },
    { label: E.preheader, text: c.preheader },
    ...c.blocks.map((b, i) => ({ label: `${i + 1}`, text: plain([b.title, b.text, ...b.items, b.url].filter(Boolean).join(" ")) })),
  ];
}

function Pieces({ pieces }: { pieces: Piece[] }) {
  return (
    <>
      {pieces.map((p, i) =>
        p.changed ? (
          <mark key={i} className="rounded-sm bg-highlight px-0.5 text-foreground">
            {p.text}
          </mark>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </>
  );
}

function CompareTab({ versions }: { versions: VersionItem[] }) {
  const [a, setA] = React.useState(versions[0]?.cohort.id ?? "");
  const [b, setB] = React.useState(versions[1]?.cohort.id ?? versions[0]?.cohort.id ?? "");
  if (versions.length < 2) return <EmptyState icon={<Columns2 />} title={E.noVersions} />;
  const va = versions.find((v) => v.cohort.id === a)?.version;
  const vb = versions.find((v) => v.cohort.id === b)?.version;
  const options = versions.map((v) => ({ value: v.cohort.id, label: v.cohort.name }));
  const left = va ? contentText(va.content) : [];
  const right = vb ? contentText(vb.content) : [];
  const rows = Math.max(left.length, right.length);
  return (
    <div className="grid gap-3" data-testid="compare">
      <div className="grid grid-cols-2 gap-3">
        <Select value={a} onValueChange={setA} options={options} />
        <Select value={b} onValueChange={setB} options={options} />
      </div>
      <p className="text-xs text-muted-foreground">{E.compareHint}</p>
      <div className="grid gap-2">
        {Array.from({ length: rows }, (_, i) => {
          const l = left[i]?.text ?? "";
          const r = right[i]?.text ?? "";
          const d = diffWords(l, r);
          const same = l === r;
          return (
            <div key={i} className="grid grid-cols-2 gap-3">
              {[d.left, d.right].map((pieces, side) => (
                <div key={side} className={cn("rounded-lg border bg-background p-3 text-sm leading-relaxed", same && "text-muted-foreground")}>
                  <span className="block pb-1 text-[11px] uppercase tracking-wide text-muted-foreground">
                    {(side === 0 ? left[i] : right[i])?.label}
                    {same && ` · ${E.identical}`}
                  </span>
                  <Pieces pieces={pieces} />
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function HtmlTab({ html }: { html: string }) {
  return (
    <div className="relative h-full">
      <Button variant="outline" size="sm" className="absolute right-3 top-3" onClick={async () => await copyWithToast(html, false)}>
        <Copy />
        {t.common.copy}
      </Button>
      <pre className="h-full overflow-auto rounded-lg border bg-background p-4 font-mono text-xs leading-relaxed">{html}</pre>
    </div>
  );
}

// ---------- Send ----------
