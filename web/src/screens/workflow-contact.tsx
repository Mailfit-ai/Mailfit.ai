import * as React from "react";
import { useData } from "../lib/session";
import { workflowsApi } from "../lib/automation";
import { formatDate, t } from "../i18n";
import { RunLogDialog } from "./workflow-history";
import { EmailViewerDialog } from "../components/email-viewer";

const W = () => t.automation.wf;

// A contact's detail page: their events, their journeys in the workflows and the automatic emails received.
export function ContactAutomationPanel({ email }: { email: string }) {
  const C = W().contact;
  const data = useData(() => workflowsApi.contact(email), [email]);
  const [open, setOpen] = React.useState<string | null>(null);
  const [seen, setSeen] = React.useState<string | null>(null);
  if (!data.data) return null;
  const d = data.data;
  const none = <p className="text-sm text-muted-foreground">{C.none}</p>;
  return (
    <section className="grid gap-3 rounded-xl border bg-background p-5" data-testid="contact-automation">
      <h2 className="text-base font-semibold">{C.title}</h2>
      <div className="grid gap-1">
        <p className="text-sm font-medium">{C.runs}</p>
        {!d.runs.length
          ? none
          : d.runs.map((r) => (
              <button
                key={r.id}
                type="button"
                className="flex flex-wrap items-center justify-between gap-2 rounded-md px-1 py-0.5 text-left text-sm hover:bg-accent"
                onClick={() => setOpen(r.id)}
              >
                <span>{r.workflowName ?? r.workflowId}</span>
                <span className="text-xs text-muted-foreground">
                  {W().runs.statuses[r.status] ?? r.status}
                  {r.exitReason && ` · ${W().reasons[r.exitReason] ?? r.exitReason}`} · {formatDate(r.enteredAt)}
                </span>
              </button>
            ))}
      </div>
      <div className="grid gap-1">
        <p className="text-sm font-medium">{C.sends}</p>
        {!d.sends.length
          ? none
          : d.sends.map((s) => (
              <button
                key={s.id}
                type="button"
                className="flex flex-wrap items-center justify-between gap-2 rounded-md px-1 py-0.5 text-left text-sm hover:bg-accent"
                onClick={() => setSeen(s.templateId)}
                data-testid="contact-send"
              >
                <span>
                  {s.templateName ?? s.templateId}
                  {s.version && <span className="text-muted-foreground"> · {s.version}</span>}
                </span>
                <span className="text-xs text-muted-foreground">{formatDate(s.createdAt)}</span>
              </button>
            ))}
      </div>
      <div className="grid gap-1">
        <p className="text-sm font-medium">{C.events}</p>
        {!d.events.length
          ? none
          : d.events.map((e) => (
              <div key={e.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span className="font-mono text-xs">{e.name}</span>
                <span className="text-xs text-muted-foreground">{formatDate(e.occurredAt)}</span>
              </div>
            ))}
      </div>
      <RunLogDialog runId={open} onClose={() => setOpen(null)} />
      <EmailViewerDialog templateId={seen} email={email} onClose={() => setSeen(null)} />
    </section>
  );
}
