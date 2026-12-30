import * as React from "react";
import { Expand, ExternalLink, Monitor, Smartphone, Sparkles, X } from "lucide-react";
import { Badge, Button, Combobox, Dialog, DialogContent, DialogHeader, DialogTitle, Select, Skeleton, Switch } from "./ui";
import { EmailPreview } from "./preview";
import { automationApi, type EmailView, type PersonalizationSettings, type ViewPerson } from "../lib/automation";
import { Link, PATHS } from "../lib/router";
import { cn } from "../lib/utils";
import { attrName, fieldValues, fmt, plural, t } from "../i18n";
import { UI_TIMING } from "../../../shared/config";

// The email viewer, written once: the email as it leaves (subject, preview text, body in the brand's colors), on a
// computer or a phone, and "See as": a group (its version) or a person of the contact book (the version of their
// group, their fields filled in, the passages adapted to them highlighted, with the group's text on hover or with a
// switch, or why nothing was adapted). Used by a transactional email's page and by a send step of a workflow. Nothing is sent,
// no credit is used (server/personalization/viewer.ts).

const V = () => t.automation.viewer;

export interface ViewerTarget {
  cohortId: string;
  email: string | null;
}

export function EmailViewer({
  templateId,
  groups,
  target,
  onTarget,
  personalization,
  choosing = false,
  onBlockClick,
  compact = false,
  className,
  onView,
}: {
  templateId: string;
  groups: { cohortId: string; name: string }[];
  // Controlled "See as" (a group, or a person whose group comes with the answer).
  target: ViewerTarget;
  onTarget: (t: ViewerTarget) => void;
  // Settings being chosen on screen (not saved yet).
  personalization?: PersonalizationSettings;
  choosing?: boolean;
  onBlockClick?: (cohortId: string, index: number) => void;
  // Workflow panel: small, the device and the large view in a dialog.
  compact?: boolean;
  className?: string;
  onView?: (v: EmailView) => void;
}) {
  const [view, setView] = React.useState<EmailView | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [device, setDevice] = React.useState<"desktop" | "mobile">("desktop");
  const [groupText, setGroupText] = React.useState(false);
  const [large, setLarge] = React.useState(false);
  const draft = personalization ? JSON.stringify(personalization) : "";
  const onViewRef = React.useRef(onView);
  onViewRef.current = onView;
  React.useEffect(() => {
    let live = true;
    const timer = window.setTimeout(
      () => {
        automationApi
          .view(templateId, {
            cohortId: target.email ? undefined : target.cohortId,
            email: target.email ?? undefined,
            personalization: draft ? (JSON.parse(draft) as PersonalizationSettings) : undefined,
            choosing,
          })
          .then(
            (v) => {
              if (!live) return;
              setView(v);
              setError(null);
              onViewRef.current?.(v);
            },
            (e) => live && setError((e as Error).message),
          );
      },
      draft ? UI_TIMING.searchDebounceMs : 0,
    );
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [templateId, target.cohortId, target.email, draft, choosing]);
  React.useEffect(() => setGroupText(false), [target.email]);

  const shown = view && groupText && view.group ? view.group : view;
  const cohortId = view?.version.cohortId ?? target.cohortId;
  const frame = (h: string) =>
    shown ? (
      <EmailPreview
        html={shown.html}
        device={device}
        title={view!.version.name}
        className={h}
        onBlockClick={onBlockClick ? (i) => onBlockClick(cohortId, i) : undefined}
      />
    ) : (
      <Skeleton className={h} />
    );
  return (
    <div className={cn("grid min-w-0 content-start gap-3", className)} data-testid="email-viewer">
      <SeeAs templateId={templateId} groups={groups} target={target} cohortId={cohortId} onTarget={onTarget} compact={compact}>
        {!compact && <DeviceSwitch device={device} onChange={setDevice} />}
      </SeeAs>
      {error && <p className="text-sm text-destructive">{fmt(V().error, { error })}</p>}
      {view?.person && <PersonLine view={view} groupText={groupText} onGroupText={setGroupText} />}
      {shown && (
        <div className="grid gap-0.5 rounded-lg border bg-background px-4 py-2.5 text-sm">
          <span>
            <span className="text-muted-foreground">
              {V().subject}
              {t.common.colon}
            </span>
            <span className={cn("font-medium", view?.adaptation?.subject && !groupText && "rounded-sm bg-highlight px-0.5")} data-testid="viewer-subject">
              {shown.subject}
            </span>
          </span>
          {shown.preheader && (
            <span className="text-muted-foreground">
              {V().preheader}
              {t.common.colon}
              {shown.preheader}
            </span>
          )}
        </div>
      )}
      {frame(compact ? "h-80" : "h-[70vh] min-h-96")}
      {compact && (
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => setLarge(true)} data-testid="viewer-large">
            <Expand /> {V().openLarge}
          </Button>
          <Button variant="ghost" size="sm" asChild>
            <Link to={PATHS.unitEmail(templateId)}>
              <ExternalLink /> {V().openPage}
            </Link>
          </Button>
        </div>
      )}
      {compact && (
        <Dialog open={large} onOpenChange={setLarge}>
          <DialogContent className="max-w-5xl">
            <DialogHeader>
              <DialogTitle>{shown?.subject ?? ""}</DialogTitle>
            </DialogHeader>
            <div className="flex justify-end">
              <DeviceSwitch device={device} onChange={setDevice} />
            </div>
            {frame("h-[70vh]")}
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

// The viewer in a dialog, opened on one person (a contact's page: the emails they received).
export function EmailViewerDialog({ templateId, email, onClose }: { templateId: string | null; email: string; onClose: () => void }) {
  const [tpl, setTpl] = React.useState<{ id: string; name: string; groups: { cohortId: string; name: string }[] } | null>(null);
  const [target, setTarget] = React.useState<ViewerTarget>({ cohortId: "", email });
  React.useEffect(() => {
    setTpl(null);
    setTarget({ cohortId: "", email });
    if (!templateId) return;
    let live = true;
    automationApi.get(templateId).then(
      (m) => live && setTpl({ id: m.id, name: m.name, groups: m.versions }),
      () => live && setTpl(null),
    );
    return () => {
      live = false;
    };
  }, [templateId, email]);
  return (
    <Dialog open={templateId !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-5xl">
        <DialogHeader>
          <DialogTitle>{tpl?.name ?? ""}</DialogTitle>
        </DialogHeader>
        {tpl ? <EmailViewer templateId={tpl.id} groups={tpl.groups} target={target} onTarget={setTarget} /> : <Skeleton className="h-96" />}
      </DialogContent>
    </Dialog>
  );
}

function DeviceSwitch({ device, onChange }: { device: "desktop" | "mobile"; onChange: (d: "desktop" | "mobile") => void }) {
  return (
    <div className="flex rounded-md border p-0.5">
      <Button variant={device === "desktop" ? "secondary" : "ghost"} size="sm" onClick={() => onChange("desktop")} aria-label={V().desktop}>
        <Monitor />
      </Button>
      <Button
        variant={device === "mobile" ? "secondary" : "ghost"}
        size="sm"
        onClick={() => onChange("mobile")}
        aria-label={V().mobile}
        data-testid="viewer-mobile"
      >
        <Smartphone />
      </Button>
    </div>
  );
}

// "See as": the group, or a person found in the contact book (address or name). Picking a person shows their group.
function SeeAs({
  templateId,
  groups,
  target,
  cohortId,
  onTarget,
  compact,
  children,
}: {
  templateId: string;
  groups: { cohortId: string; name: string }[];
  target: ViewerTarget;
  cohortId: string;
  onTarget: (t: ViewerTarget) => void;
  compact: boolean;
  children?: React.ReactNode;
}) {
  const [q, setQ] = React.useState(target.email ?? "");
  const [people, setPeople] = React.useState<ViewPerson[]>([]);
  React.useEffect(() => setQ(target.email ?? ""), [target.email]);
  React.useEffect(() => {
    const timer = window.setTimeout(
      () =>
        void automationApi.people(templateId, q === target.email ? "" : q).then(
          (r) => setPeople(r.data),
          () => setPeople([]),
        ),
      UI_TIMING.searchDebounceMs,
    );
    return () => window.clearTimeout(timer);
  }, [templateId, q, target.email]);
  return (
    <div className={cn("flex flex-wrap items-end gap-2", compact && "grid grid-cols-1")} data-testid="see-as">
      <span className="self-center text-sm font-medium">{V().seeAs}</span>
      <Select
        className={cn("h-9", compact ? "w-full" : "w-56")}
        aria-label={V().group}
        value={cohortId}
        onValueChange={(v) => onTarget({ cohortId: v, email: null })}
        options={groups.map((g) => ({ value: g.cohortId, label: g.name }))}
      />
      <div className={cn("flex items-center gap-1", compact ? "w-full" : "w-72")}>
        <Combobox
          className="min-w-0 flex-1"
          aria-label={V().person}
          placeholder={V().personPlaceholder}
          emptyText={V().personNone}
          value={q}
          onChange={(v) => {
            setQ(v);
            if (people.some((p) => p.email === v)) onTarget({ cohortId, email: v });
          }}
          options={people.map((p) => ({ value: p.email, label: [p.name ?? p.email, p.group].filter(Boolean).join(" · ") }))}
        />
        {target.email && (
          <Button variant="ghost" size="icon" aria-label={V().clearPerson} onClick={() => onTarget({ cohortId, email: null })} data-testid="see-as-clear">
            <X />
          </Button>
        )}
      </div>
      {!compact && <span className="ml-auto">{children}</span>}
    </div>
  );
}

// One person: the version they get, and what was adapted to them (or why not).
function PersonLine({ view, groupText, onGroupText }: { view: EmailView; groupText: boolean; onGroupText: (v: boolean) => void }) {
  const p = view.person!;
  const a = view.adaptation;
  const who = p.name ? `${p.name} (${p.email})` : p.email;
  const adapted = a?.zones.filter((z) => z.adapted !== null && z.adapted !== z.group && z.id !== "subject").length ?? 0;
  return (
    <div className="grid gap-2 rounded-lg border bg-background px-4 py-3 text-sm" data-testid="viewer-person">
      <p className="font-medium">{fmt(V().receives, { who, version: view.version.name })}</p>
      {a?.personalized ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="brand">
              <Sparkles /> {plural(adapted, V().adaptedCount)}
            </Badge>
            {a.subject && <Badge variant="outline">{V().subjectAdapted}</Badge>}
            <label className="ml-auto flex items-center gap-2 text-muted-foreground">
              <Switch checked={groupText} onCheckedChange={onGroupText} aria-label={V().groupText} data-testid="viewer-group-text" />
              {V().groupText}
            </label>
          </div>
          {p.known.length > 0 && (
            <p className="text-muted-foreground">
              {V().read}
              {t.common.colon}
              {fieldValues(p.known)}
            </p>
          )}
        </>
      ) : (
        <p className="text-muted-foreground" data-testid="viewer-not-adapted">
          {fmt(V().notAdapted, { reason: t.automation.pz.reasons[a?.reason ?? "off"] ?? a?.reason ?? "" })}
          {a?.reason === "notEnoughData" && p.missing.length > 0 && ` ${fmt(V().unknown, { fields: p.missing.map(attrName).join(", ") })}`}
        </p>
      )}
      <p className="text-xs text-muted-foreground">{V().free}</p>
    </div>
  );
}
