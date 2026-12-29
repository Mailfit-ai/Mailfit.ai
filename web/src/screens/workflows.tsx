import * as React from "react";
import { Plus, Sparkles } from "lucide-react";
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  ErrorState,
  PageHeader,
  Skeleton,
  Textarea,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tip,
} from "../components/ui";
import { toast } from "sonner";
import { useData } from "../lib/session";
import { Link, navigate, PATHS } from "../lib/router";
import { workflowsApi, type EditorData, type Workflow } from "../lib/automation";
import { formatDate, num, t } from "../i18n";
import { AUTOMATION } from "../../../shared/config";
import { EventsTab } from "./automation-events";
import { eventLabel } from "./workflow-steps";
import { DirectSendingBanner } from "../components/direct-sending-banner";

// Workflows ("automation" feature): list of workflows, creation, and the tab of the events that trigger them.

const W = () => t.automation.wf;

export function NotDirectAlert({ data }: { data: Pick<EditorData, "direct"> }) {
  return <DirectSendingBanner direct={data.direct} />;
}

export function StatusBadge({ wf }: { wf: Pick<Workflow, "status" | "pausedReason"> }) {
  const variant = wf.status === "active" ? "default" : wf.status === "paused" ? "secondary" : "outline";
  const badge = <Badge variant={variant}>{W().statuses[wf.status]}</Badge>;
  if (!wf.pausedReason) return badge;
  return (
    <Tip content={W().pausedReasons[wf.pausedReason] ?? ""}>
      <span tabIndex={0} className="inline-flex rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring">
        {badge}
      </span>
    </Tip>
  );
}

// "Nouveau workflow": a draft with a default name, opened on its canvas; the trigger is chosen on the first card.
function CreateWorkflow() {
  const [busy, setBusy] = React.useState(false);
  return (
    <Button
      loading={busy}
      onClick={async () => {
        setBusy(true);
        try {
          const wf = await workflowsApi.create({});
          navigate(PATHS.workflow(wf.id));
        } catch (e) {
          toast.error((e as Error).message);
          setBusy(false);
        }
      }}
      data-testid="wf-new"
    >
      <Plus /> {W().newButton}
    </Button>
  );
}

// "Décrivez votre workflow" (describe your workflow): the AI suggests a draft, opened in the editor (nothing activates without review).
function DescribeWorkflow() {
  const A = t.automation.wfAi;
  const [open, setOpen] = React.useState(false);
  const [text, setText] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)} data-testid="wf-describe">
        <Sparkles /> {A.button}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{A.title}</DialogTitle>
          </DialogHeader>
          <Textarea
            rows={5}
            aria-label={A.title}
            placeholder={A.hint}
            maxLength={AUTOMATION.workflow.describeChars}
            value={text}
            onChange={(e) => setText(e.target.value)}
            data-testid="wf-describe-text"
          />
          {error && <p className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button
              loading={busy}
              disabled={!text.trim()}
              onClick={async () => {
                setBusy(true);
                setError(null);
                try {
                  const r = await workflowsApi.draft(text);
                  sessionStorage.setItem(`wf-draft-${r.workflow.id}`, JSON.stringify({ reason: r.reason, missing: r.missingTemplates }));
                  navigate(PATHS.workflow(r.workflow.id));
                } catch (e) {
                  setError((e as Error).message);
                } finally {
                  setBusy(false);
                }
              }}
              data-testid="wf-describe-submit"
            >
              {A.submit}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function WorkflowList() {
  const list = useData(() => workflowsApi.list(), []);
  if (list.error) return <ErrorState message={list.error} onRetry={() => void list.reload()} retryLabel={t.common.retry} />;
  if (!list.data) return <Skeleton className="h-64" />;
  const d = list.data;
  return (
    <div className="grid gap-4" data-testid="wf-list">
      <NotDirectAlert data={d} />
      {d.data.length > 0 && (
        <div className="flex flex-wrap justify-end gap-2">
          <DescribeWorkflow />
          <CreateWorkflow />
        </div>
      )}
      {!d.data.length ? (
        <EmptyState
          title={W().empty}
          description={W().emptyHint}
          action={
            <div className="flex flex-wrap justify-center gap-2">
              <CreateWorkflow />
              <DescribeWorkflow />
            </div>
          }
        />
      ) : (
        <div className="overflow-x-auto rounded-lg border">
          <Table>
            <THead>
              <TR>
                <TH>{W().colName}</TH>
                <TH>{W().colStatus}</TH>
                <TH>{W().colTrigger}</TH>
                <TH className="text-right">{W().colEntered}</TH>
                <TH className="text-right">{W().colRunning}</TH>
                <TH>{W().colUpdated}</TH>
              </TR>
            </THead>
            <TBody>
              {d.data.map((wf) => (
                <TR key={wf.id} className="cursor-pointer" onClick={() => navigate(PATHS.workflow(wf.id))} data-testid="wf-row">
                  <TD className="font-medium">
                    <Link to={PATHS.workflow(wf.id)} className="hover:underline" onClick={(e) => e.stopPropagation()}>
                      {wf.name}
                    </Link>
                  </TD>
                  <TD>
                    <StatusBadge wf={wf} />
                  </TD>
                  <TD className="text-sm">
                    {wf.settings.trigger.source === "webhook" ? (
                      W().trigger.webhook
                    ) : wf.settings.trigger.event ? (
                      eventLabel(wf.settings.trigger.event)
                    ) : (
                      <span className="text-muted-foreground">{W().trigger.none}</span>
                    )}
                  </TD>
                  <TD className="text-right tabular-nums">{num(wf.entered)}</TD>
                  <TD className="text-right tabular-nums">{num(wf.running)}</TD>
                  <TD className="whitespace-nowrap">{formatDate(wf.updatedAt)}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
      )}
    </div>
  );
}

export function WorkflowsScreen() {
  const T = t.automation.events.tabs;
  return (
    <div className="mx-auto grid max-w-6xl grid-cols-[minmax(0,1fr)] gap-6 px-4 py-6 sm:px-8 sm:py-8" data-testid="workflows">
      <PageHeader title={t.automation.nav.workflows} />
      <Tabs defaultValue="workflows">
        <TabsList>
          <TabsTrigger value="workflows">{T.workflows}</TabsTrigger>
          <TabsTrigger value="events">{T.events}</TabsTrigger>
        </TabsList>
        <TabsContent value="workflows">
          <WorkflowList />
        </TabsContent>
        <TabsContent value="events">
          <EventsTab />
        </TabsContent>
      </Tabs>
    </div>
  );
}
