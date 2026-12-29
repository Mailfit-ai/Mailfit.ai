import * as React from "react";
import { CheckCircle2, CircleAlert } from "lucide-react";
import { toast } from "sonner";
import { Button, Field, Input, Select, Switch, Textarea } from "../components/ui";
import { automationApi, parsePairs, workflowsApi, type Checklist, type SimEntry, type Step } from "../lib/automation";
import { fmt, formatDate, plural, t } from "../i18n";
import { AUTOMATION, TIME } from "../../../shared/config";
import { CONDITIONS } from "../../../shared/workflow";
import { type Data } from "./workflow-steps";
import { stepName } from "./workflow-names";
import { SideBySide } from "./unit-emails-personalization";

// Workflow editor, Simulation in the panel on the right: one fictional contact walked through the workflow.

const W = () => t.automation.wf;

// Simulation: is the person subscribed to marketing emails? Their state in the contact book, or forced.
const SIM_SUBSCRIBED = ["book", "yes", "no"] as const;

export function logText(kind: string, detail: Record<string, any>): string {
  const L = W().log;
  if (kind === "branch")
    return detail.branch === -1 || detail.branch === undefined ? L.branchDefault : fmt(L.branch, { label: detail.label || String(detail.branch + 1) });
  const base = L[kind] ?? kind;
  const out = detail.until ? fmt(base, { until: formatDate(detail.until) }) : base;
  const reason = detail.reason && W().reasons[detail.reason] ? ` (${W().reasons[detail.reason]})` : "";
  const version = kind === "sent" && detail.version ? ` · ${fmt(L.version, { name: detail.version })}` : "";
  return `${out}${reason}${version}`;
}

// beforeRun: what the editor has not saved yet is saved first (the simulation runs the saved workflow).
export function SimulateTab({ d, onDone, beforeRun }: { d: Data; onDone: (c: Checklist) => void; beforeRun?: () => Promise<void> }) {
  const S = W().sim;
  const [email, setEmail] = React.useState("");
  const [traits, setTraits] = React.useState("");
  const [events, setEvents] = React.useState("");
  const [enrichment, setEnrichment] = React.useState("none");
  const [opened, setOpened] = React.useState(false);
  const [subscribed, setSubscribed] = React.useState<(typeof SIM_SUBSCRIBED)[number]>("book");
  const [arrives, setArrives] = React.useState<Record<string, boolean>>({});
  const [clicks, setClicks] = React.useState<Record<string, boolean>>({});
  const [res, setRes] = React.useState<{ ok: boolean; timeline: SimEntry[]; end: { reason: string }; durationMs: number } | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [testing, setTesting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const eventWaits = d.graph.steps.filter((s): s is Extract<Step, { type: "wait" }> => s.type === "wait" && s.wait.mode === "event");
  const byId = new Map(d.graph.steps.map((s) => [s.id, s]));
  // The links the workflow's conditions wait for ("A cliqué sur le lien"): clicked or not by the person.
  const links = [
    ...new Set(
      d.graph.steps.flatMap((s) =>
        s.type === "condition"
          ? s.branches.flatMap((b) =>
              b.conditions.flatMap((c) => (CONDITIONS[c.id]?.params.some((p) => p.kind === "link") && c.params.url ? [String(c.params.url)] : [])),
            )
          : [],
      ),
    ),
  ];
  const clickedLinks = links.filter((u) => clicks[u]);
  return (
    <div className="grid gap-5">
      <div className="grid gap-3">
        <p className="text-xs text-muted-foreground">{S.hint}</p>
        <Field label={S.email} htmlFor="sim-email">
          <Input id="sim-email" type="email" placeholder={AUTOMATION.codeSample.email} value={email} onChange={(e) => setEmail(e.target.value)} />
        </Field>
        <Field label={S.traits} htmlFor="sim-traits" hint={S.traitsHint}>
          <Textarea id="sim-traits" rows={3} value={traits} onChange={(e) => setTraits(e.target.value)} />
        </Field>
        <Field label={S.enrichment} htmlFor="sim-enrich">
          <Select
            id="sim-enrich"
            value={enrichment}
            onValueChange={setEnrichment}
            options={(["none", "pending", "timeout"] as const).map((m) => ({ value: m, label: S.enrichModes[m] }))}
          />
        </Field>
        <Field label={S.subscribed} htmlFor="sim-subscribed">
          <Select
            id="sim-subscribed"
            value={subscribed}
            onValueChange={(v) => setSubscribed(v as never)}
            options={SIM_SUBSCRIBED.map((m) => ({ value: m, label: S.subscribedModes[m] }))}
          />
        </Field>
        <Field label={S.events} htmlFor="sim-events" hint={S.eventsHint}>
          <Textarea id="sim-events" rows={2} value={events} onChange={(e) => setEvents(e.target.value)} />
        </Field>
        {eventWaits.map((s) => {
          const label = fmt(S.arrives, { event: s.wait.mode === "event" ? s.wait.event : "" });
          return (
            <div key={s.id} className="flex items-center justify-between gap-3 text-sm">
              <span>{label}</span>
              <Switch checked={!!arrives[s.id]} onCheckedChange={(on) => setArrives({ ...arrives, [s.id]: on })} aria-label={label} />
            </div>
          );
        })}
        <div className="flex items-center justify-between gap-3 text-sm">
          <span>{S.opened}</span>
          <Switch checked={opened} onCheckedChange={setOpened} aria-label={S.opened} />
        </div>
        {links.map((u) => {
          const label = fmt(S.clicksLink, { url: u });
          return (
            <div key={u} className="flex items-center justify-between gap-3 text-sm">
              <span className="min-w-0 break-all">{label}</span>
              <Switch checked={!!clicks[u]} onCheckedChange={(on) => setClicks({ ...clicks, [u]: on })} aria-label={label} data-testid="sim-click-link" />
            </div>
          );
        })}
        <Button
          loading={busy}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              await beforeRun?.();
              const counts = Object.fromEntries(Object.entries(parsePairs(events)).map(([k, v]) => [k, Number(v) || 1]));
              const r = await workflowsApi.simulate(d.id, {
                email: email || undefined,
                traits: parsePairs(traits),
                enrichment,
                events: counts,
                eventArrives: arrives,
                opened,
                clicked: opened || clickedLinks.length > 0,
                clickedLinks,
                ...(subscribed === "book" ? {} : { subscribed: subscribed === "yes" }),
              });
              setRes(r);
              onDone(r.checklist);
            } catch (e) {
              setError((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
          data-testid="sim-run"
        >
          {S.run}
        </Button>
        {error && <p className="text-sm text-destructive">{error}</p>}
      </div>
      {res && (
        <div className="grid gap-3 border-t pt-4" data-testid="sim-result">
          <div className="grid gap-1">
            <p className="flex items-center gap-2 text-sm font-medium">
              {res.ok ? <CheckCircle2 className="size-4 text-success" /> : <CircleAlert className="size-4 text-destructive" />}
              {res.ok ? S.ok : S.failed}
            </p>
            <p className="text-xs text-muted-foreground">
              {fmt(S.end, { reason: W().reasons[res.end.reason] ?? res.end.reason })}
              {" · "}
              {fmt(S.duration, { d: plural(Math.round(res.durationMs / TIME.dayMs), S.afterDays) })}
            </p>
          </div>
          {res.timeline.some((e) => e.kind === "sent") && (
            <span>
              <Button
                size="sm"
                variant="outline"
                loading={testing}
                onClick={async () => {
                  setTesting(true);
                  try {
                    const sent = res.timeline.filter((e) => e.kind === "sent" && e.detail.templateId);
                    for (const e of sent)
                      await automationApi.sendTest(String(e.detail.templateId), {
                        email: email || undefined,
                        traits: parsePairs(traits),
                        variables: (e.detail.variables ?? {}) as Record<string, string>,
                      });
                    toast.success(fmt(t.automation.wfAi.testSent, { n: sent.length }));
                  } catch (err) {
                    setError((err as Error).message);
                  } finally {
                    setTesting(false);
                  }
                }}
                data-testid="sim-send-test"
              >
                {t.automation.wfAi.sendTest}
              </Button>
            </span>
          )}
          <ol className="grid gap-2 text-sm">
            {res.timeline.map((e, i) => (
              <li key={i} className="grid gap-0.5 border-b pb-2 last:border-0">
                <span className="text-xs text-muted-foreground">{formatDate(e.at)}</span>
                <span>
                  {e.stepId && byId.get(e.stepId) && (
                    <span className="font-medium">
                      {stepName(byId.get(e.stepId)!, d)}
                      {t.common.colon}
                    </span>
                  )}
                  {logText(e.kind, e.detail)}
                  {e.kind === "sent" && e.detail.subject && <span className="block text-xs text-muted-foreground">{e.detail.subject}</span>}
                  {e.kind === "sent" && e.detail.reason && <span className="block text-xs text-muted-foreground">{e.detail.reason}</span>}
                  {e.kind === "sent" && e.detail.personalization && (
                    <div className="mt-2" data-testid="sim-personalization">
                      <SideBySide {...(e.detail.personalization as React.ComponentProps<typeof SideBySide>)} />
                    </div>
                  )}
                  {e.detail.message && <span className="block text-xs text-destructive">{e.detail.message}</span>}
                </span>
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  );
}
