import * as React from "react";
import {
  Badge,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Input,
  Skeleton,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
  Tip,
} from "../components/ui";
import { useData } from "../lib/session";
import { workflowsApi, type RunLog, type Step } from "../lib/automation";
import { fmt, formatDate, num, pct, t } from "../i18n";
import { logText } from "./workflow-simulate";
import { type Data } from "./workflow-steps";
import { stepName, stepTitle } from "./workflow-names";
import { PersonalizedShare } from "./unit-emails-personalization";

// Workflow editor: results, runs with their step log, and revisions.

const W = () => t.automation.wf;

export function ResultsTab({ d }: { d: Data }) {
  const R = W().results;
  const data = useData(() => workflowsApi.results(d.id), [d.id]);
  if (!data.data) return <Skeleton className="h-48" />;
  const r = data.data;
  const byId = new Map(d.graph.steps.map((s) => [s.id, s]));
  const tiles: [string, string][] = [
    [R.entered, num(r.entered)],
    [R.running, num(r.running)],
    [R.done, num(r.done)],
    [R.exited, num(r.exited)],
    [R.goal, num(r.goal)],
    [R.goalRate, r.goalRate === null ? "-" : `${pct(r.goal, r.entered)} %`],
  ];
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4" data-testid="wf-results">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-6">
        {tiles.map(([k, v]) => (
          <div key={k} className="rounded-lg border p-3">
            <p className="text-xs text-muted-foreground">{k}</p>
            <p className="text-xl font-semibold tabular-nums">{v}</p>
          </div>
        ))}
      </div>
      {r.personalization && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-6">
          <PersonalizedShare counts={r.personalization} />
        </div>
      )}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{R.steps}</CardTitle>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <Table>
            <THead>
              <TR>
                <TH>{R.colStep}</TH>
                <TH className="text-right">{R.colPassed}</TH>
                <TH className="text-right">{R.colWaiting}</TH>
                <TH className="text-right">{R.colSent}</TH>
                <TH className="text-right">{R.colOpened}</TH>
                <TH className="text-right">{R.colClicked}</TH>
                {r.personalization && r.personalization.personalized + r.personalization.fallback > 0 && <TH className="text-right">{R.colPersonalized}</TH>}
                <TH className="text-right">
                  <Tip content={R.colNoConsentHint}>
                    <span tabIndex={0} className="cursor-help underline decoration-dotted underline-offset-2">
                      {R.colNoConsent}
                    </span>
                  </Tip>
                </TH>
              </TR>
            </THead>
            <TBody>
              {r.steps.map((s) => (
                <TR key={s.id}>
                  <TD>{byId.get(s.id) ? stepName(byId.get(s.id)!, d) : W().steps.gone}</TD>
                  <TD className="text-right tabular-nums">{num(s.passed)}</TD>
                  <TD className="text-right tabular-nums">{num(s.waiting)}</TD>
                  <TD className="text-right tabular-nums">{s.type === "send" ? num(s.sent) : "-"}</TD>
                  <TD className="text-right tabular-nums">{s.type === "send" ? num(s.opened) : "-"}</TD>
                  <TD className="text-right tabular-nums">{s.type === "send" ? num(s.clicked) : "-"}</TD>
                  {r.personalization && r.personalization.personalized + r.personalization.fallback > 0 && (
                    <TD className="text-right tabular-nums">{s.type === "send" ? num(s.personalized ?? 0) : "-"}</TD>
                  )}
                  <TD className="text-right tabular-nums" data-testid={`wf-noconsent-${s.id}`}>
                    {s.type === "send" ? num(s.noConsent) : "-"}
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
          {Object.keys(r.exits).length > 0 && (
            <p className="mt-3 text-sm text-muted-foreground">
              {R.exits}
              {t.common.colon}
              {Object.entries(r.exits)
                .map(([k, n]) => `${W().reasons[k] ?? k} (${num(n)})`)
                .join(", ")}
            </p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

export function RunLogDialog({ runId, onClose, steps }: { runId: string | null; onClose: () => void; steps?: Step[] }) {
  const [log, setLog] = React.useState<RunLog | null>(null);
  React.useEffect(() => {
    setLog(null);
    if (runId) void workflowsApi.run(runId).then(setLog, () => undefined);
  }, [runId]);
  const byId = new Map((steps ?? []).map((s) => [s.id, s]));
  return (
    <Dialog open={!!runId} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{W().runs.log}</DialogTitle>
        </DialogHeader>
        {!log ? (
          <Skeleton className="h-40" />
        ) : (
          <ol className="grid max-h-[60vh] gap-2 overflow-y-auto text-sm" data-testid="run-log">
            <li className="text-muted-foreground">
              {log.email} · {W().runs.statuses[log.status] ?? log.status} · {fmt(W().revisionLine, { n: log.revision })}
            </li>
            {log.log.map((l, i) => (
              <li key={i} className="grid grid-cols-[9rem_1fr] gap-3 border-b pb-2 last:border-0">
                <span className="text-xs text-muted-foreground">{formatDate(l.at)}</span>
                <span>
                  {l.stepId && (
                    <span className="font-medium">
                      {byId.get(l.stepId) ? stepTitle(byId.get(l.stepId)!) : W().steps.gone}
                      {t.common.colon}
                    </span>
                  )}
                  {logText(l.kind, l.detail)}
                </span>
              </li>
            ))}
          </ol>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function RunsTab({ d }: { d: Data }) {
  const R = W().runs;
  const [q, setQ] = React.useState("");
  const [open, setOpen] = React.useState<string | null>(null);
  const data = useData(() => workflowsApi.runs(d.id, { email: q || undefined }), [d.id, q]);
  const byId = new Map(d.graph.steps.map((s) => [s.id, s]));
  return (
    <div className="grid gap-3">
      <Input className="max-w-xs" placeholder={R.search} aria-label={R.search} value={q} onChange={(e) => setQ(e.target.value)} />
      {!data.data ? (
        <Skeleton className="h-40" />
      ) : !data.data.data.length ? (
        <p className="text-sm text-muted-foreground">{R.empty}</p>
      ) : (
        <div className="overflow-x-auto rounded-lg border">
          <Table>
            <THead>
              <TR>
                <TH>{R.colEmail}</TH>
                <TH>{R.colStatus}</TH>
                <TH>{R.colStep}</TH>
                <TH>{R.colEntered}</TH>
                <TH>{R.colFinished}</TH>
                <TH>{R.colReason}</TH>
              </TR>
            </THead>
            <TBody>
              {data.data.data.map((r) => (
                <TR key={r.id} className="cursor-pointer" onClick={() => setOpen(r.id)} data-testid="run-row">
                  <TD>{r.email}</TD>
                  <TD>{R.statuses[r.status] ?? r.status}</TD>
                  <TD>{r.stepId ? (byId.get(r.stepId) ? stepName(byId.get(r.stepId)!, d) : W().steps.gone) : "-"}</TD>
                  <TD className="whitespace-nowrap">{formatDate(r.enteredAt)}</TD>
                  <TD className="whitespace-nowrap">{r.finishedAt ? formatDate(r.finishedAt) : "-"}</TD>
                  <TD>{r.exitReason ? (W().reasons[r.exitReason] ?? r.exitReason) : "-"}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
      )}
      <RunLogDialog runId={open} onClose={() => setOpen(null)} steps={d.graph.steps} />
    </div>
  );
}

export function RevisionsTab({ d }: { d: Data }) {
  const data = useData(() => workflowsApi.revisions(d.id), [d.id, d.revision]);
  if (!data.data) return <Skeleton className="h-32" />;
  return (
    <ul className="grid gap-2 text-sm">
      {data.data.map((r) => (
        <li key={r.revision} className="flex items-center gap-3 rounded-md border px-3 py-2">
          <span className="font-medium">{fmt(W().revisionLine, { n: r.revision })}</span>
          <span className="text-muted-foreground">{t.automation.detail.revisionNotes[r.note] ?? r.note}</span>
          <span className="text-muted-foreground">{formatDate(r.createdAt)}</span>
          {r.live && <Badge>{W().statuses.active}</Badge>}
        </li>
      ))}
    </ul>
  );
}
