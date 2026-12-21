import * as React from "react";
import { CircleAlert, Check, Pause, Play, RotateCcw, Send, X } from "lucide-react";
import { toast } from "sonner";
import {
  Checkbox,
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  Input,
  Progress,
  Select,
  Skeleton,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
} from "../components/ui";
import { api, ApiError, type Newsletter, type Preflight, type VersionItem } from "../lib/api";
import { Link, PATHS } from "../lib/router";
import { useData, useSession } from "../lib/session";
import { useEditionAllows } from "../lib/edition";
import { badgeLabel, eur, fmt, formatDate, num, provider, t } from "../i18n";
import { nextPlanOf } from "../../../shared/config";
import { SendOptions } from "./journey-panel";

// Newsletter editor: test send, send dialog and send progress.

const E = t.editor;

export function TestDialog({
  nl,
  versions,
  open,
  onOpenChange,
}: {
  nl: Newsletter;
  versions: VersionItem[];
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  const { account } = useSession();
  const allows = useEditionAllows();
  // Only the versions that go out: never a cohort set to "Pas d'envoi" (no send).
  const ready = versions.filter((v) => v.version && !v.cohort.skip);
  const [cohort, setCohort] = React.useState("");
  const [to, setTo] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (open) {
      setCohort((c) => (ready.some((v) => v.cohort.id === c) ? c : ready[0]?.cohort.id || ""));
      setTo((x) => x || account?.user?.email || "");
      setError(null);
    }
  }, [open, ready, account]);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{E.sendTestTitle}</DialogTitle>
          <DialogDescription>
            {E.sendTestHint}
            {/* "Does not count toward your plan": only where there are plans. */}
            {allows("personalizationLimits") && ` ${E.sendTestNotCounted}`}
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError(null);
            try {
              const r = await api.sendTest(nl.id, cohort, to.trim());
              toast.success(fmt(E.sendTestDone, { to: r.to }));
              onOpenChange(false);
            } catch (err) {
              setError((err as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          {ready.length === 0 ? (
            <Alert variant="warning">
              <AlertDescription>{E.sendTestNoVersion}</AlertDescription>
            </Alert>
          ) : (
            <Field label={E.sendTestCohort}>
              <Select value={cohort} onValueChange={setCohort} options={ready.map((v) => ({ value: v.cohort.id, label: v.cohort.name }))} />
            </Field>
          )}
          <Field label={E.sendTestTo} htmlFor="test-to">
            <Input id="test-to" type="email" required value={to} onChange={(e) => setTo(e.target.value)} />
          </Field>
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <DialogFooter>
            <Button type="submit" loading={busy} disabled={!cohort || !to.trim()} data-testid="send-test">
              {E.sendTest}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function SendDialog({
  nl,
  open,
  onOpenChange,
  onSent,
}: {
  nl: Newsletter;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onSent: () => Promise<void>;
}) {
  const { refresh, meta } = useSession();
  const allows = useEditionAllows();
  const [pf, setPf] = React.useState<Preflight | null>(null);
  const [confirmed, setConfirmed] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [when, setWhen] = React.useState<"now" | "later">("now");
  const [at, setAt] = React.useState("");
  React.useEffect(() => {
    if (!open) return;
    setPf(null);
    setConfirmed(false);
    setError(null);
    setWhen("now");
    api.preflight(nl.id).then(setPf, (e) => setError((e as Error).message));
  }, [open, nl.id]);
  // A changed setting (single version, send time) rereads the summary.
  const reloadPf = () => void api.preflight(nl.id).then(setPf, (e) => setError((e as Error).message));
  const S = t.sendDialog;
  const name = pf?.platform ? provider(pf.platform.provider).name : "";
  const nextPlan = pf && meta ? nextPlanOf(meta.plans, pf.quota.plan) : null;
  const blocks = pf?.checks.filter((c) => c.level === "block") ?? [];
  const warns = pf?.checks.filter((c) => c.level === "warn") ?? [];
  const quotaProblem = pf?.problems.includes("quotaExceeded") || pf?.problems.includes("freeQuotaShared");
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{fmt(S.title, { name: nl.name })}</DialogTitle>
          {pf?.platform && (
            <DialogDescription>
              {fmt(pf.platform.mode === "campaigns" ? S.modeCampaigns : pf.platform.mode === "direct" ? S.modeDirect : S.modeManual, { name })}
            </DialogDescription>
          )}
        </DialogHeader>
        {!pf && !error && <Skeleton className="h-40" />}
        {pf && (
          <div className="grid max-h-[65vh] gap-4 overflow-y-auto pr-1">
            <div className="rounded-lg border">
              <Table>
                <THead>
                  <TR>
                    <TH>{S.cohort}</TH>
                    <TH>{E.subject}</TH>
                    <TH className="text-right">{S.recipients}</TH>
                  </TR>
                </THead>
                <TBody>
                  {pf.recap.map((r) => (
                    <TR key={r.cohortId}>
                      <TD className="font-medium">{r.name}</TD>
                      <TD className="max-w-48 truncate text-muted-foreground">{r.subject}</TD>
                      <TD className="text-right tabular-nums">{num(r.count)}</TD>
                    </TR>
                  ))}
                  <TR>
                    <TD className="font-medium">{S.total}</TD>
                    <TD />
                    <TD className="text-right font-medium tabular-nums">{num(pf.recipientCount)}</TD>
                  </TR>
                </TBody>
              </Table>
            </div>
            <div className="grid gap-1 text-xs text-muted-foreground">
              <span>{fmt(S.excluded, { n: pf.excluded })}</span>
              {pf.notSubscribed > 0 && <span>{fmt(S.notSubscribed, { n: pf.notSubscribed })}</span>}
              {pf.skippedCohorts.length > 0 && <span>{fmt(S.skipped, { list: pf.skippedCohorts.map((s) => s.name).join(", ") })}</span>}
              {pf.from && <span>{fmt(S.from, { name: nl.sender.fromName || nl.sender.fromEmail, email: nl.sender.fromEmail })}</span>}
              {pf.replyTo && <span>{fmt(S.replyTo, { email: pf.replyTo })}</span>}
              {pf.badge && <span>{fmt(S.badge, { label: badgeLabel() })}</span>}
            </div>
            {allows("personalizationLimits") && (
              <Alert variant={quotaProblem ? "destructive" : "brand"} data-testid="quota-line">
                <AlertDescription>
                  {pf.problems.includes("freeQuotaShared")
                    ? S.freeQuotaShared
                    : pf.problems.includes("quotaExceeded")
                      ? fmt(S.quotaExceeded, { consume: num(pf.quota.consume), remaining: num(pf.quota.remaining) })
                      : fmt(S.quota, { consume: num(pf.quota.consume), after: num(pf.quota.after), limit: num(pf.quota.limit) })}
                  {quotaProblem && nextPlan && (
                    <span className="mt-1 block" data-testid="quota-next-plan">
                      {fmt(S.quotaNextPlan, { n: num(nextPlan.personalizationsPerMonth), price: eur(nextPlan.priceMonthlyEurHT) })}{" "}
                      <Link to={PATHS.settings("billing")} className="underline">
                        {E.plans}
                      </Link>
                    </span>
                  )}
                </AlertDescription>
              </Alert>
            )}
            <SendOptions nlId={nl.id} pf={pf} onChanged={reloadPf} />
            {blocks.length > 0 && (
              <Alert variant="warning" data-testid="send-blocks">
                <CircleAlert />
                <AlertTitle>{S.blocked}</AlertTitle>
                <AlertDescription>
                  <ul className="list-disc pl-4">
                    {blocks.map((c, i) => (
                      <li key={`${c.id}-${c.cohortId ?? i}`}>{c.message}</li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            )}
            {warns.length > 0 && (
              <div className="grid gap-1.5 rounded-lg border px-3 py-2.5 text-sm" data-testid="send-warnings">
                <span className="font-medium">{S.warnings}</span>
                <ul className="grid list-disc gap-1 pl-4 text-muted-foreground">
                  {warns.map((c, i) => (
                    <li key={`${c.id}-${c.cohortId ?? i}`}>{c.message}</li>
                  ))}
                </ul>
              </div>
            )}
            {blocks.length === 0 && (
              <>
                <div className="grid gap-2">
                  <span className="text-sm font-medium">{S.when}</span>
                  <div className="flex rounded-md border p-0.5">
                    {(["now", "later"] as const).map((w) => (
                      <Button
                        key={w}
                        type="button"
                        size="sm"
                        className="flex-1"
                        variant={when === w ? "secondary" : "ghost"}
                        onClick={() => setWhen(w)}
                        data-testid={`when-${w}`}
                      >
                        {w === "now" ? S.now : S.later}
                      </Button>
                    ))}
                  </div>
                  {when === "later" && (
                    <Field label={fmt(S.at, { tz: pf.timezone })} htmlFor="send-at">
                      <Input id="send-at" type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} />
                    </Field>
                  )}
                </div>
                <label className="flex items-start gap-2.5 text-sm">
                  <Checkbox className="mt-0.5" checked={confirmed} onCheckedChange={(on) => setConfirmed(on === true)} data-testid="confirm-send" />
                  {fmt(S.confirm, { n: pf.recipientCount })}
                </label>
              </>
            )}
          </div>
        )}
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t.common.cancel}
          </Button>
          <Button
            disabled={!pf?.ok || !confirmed || (when === "later" && !at)}
            loading={busy}
            data-testid="launch"
            onClick={async () => {
              if (!pf) return;
              setBusy(true);
              setError(null);
              try {
                if (when === "later") {
                  const r = await api.schedule(nl.id, pf.recipientCount, at);
                  toast.success(fmt(S.scheduled, { date: formatDate(r.scheduledAt) }));
                } else await api.launch(nl.id, pf.recipientCount);
                onOpenChange(false);
                await onSent();
                await refresh();
              } catch (e) {
                setError(e instanceof ApiError ? e.message : String(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            <Send />
            {when === "later" ? S.scheduleButton : S.confirmButton}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function SendProgress({ nl, onChange }: { nl: Newsletter; onChange: () => Promise<void> }) {
  const { meta } = useSession();
  const conns = useData(() => api.connections("platform"));
  const [busy, setBusy] = React.useState(false);
  // Resuming a send that never went out (stopped at the set time): number of recipients reread, then confirmed.
  const [resumeCount, setResumeCount] = React.useState<number | null>(null);
  const campaigns = nl.campaigns;
  // The sending software in use, never a disconnected integration.
  const platform = conns.data?.find((c) => c.status !== "disconnected");
  const name = provider(platform?.provider ?? meta?.platforms[0]?.id ?? "").name;
  const p = nl.progress;
  const done = campaigns.length
    ? campaigns.filter((c) => ["sent", "draft_ready", "uncertain", "failed"].includes(c.status)).length
    : p.sent + p.failed + p.skipped + p.uncertain;
  const total = campaigns.length || p.total;
  const uncertainCampaigns = campaigns.filter((c) => c.status === "uncertain");
  const uncertain = p.uncertain + uncertainCampaigns.length;
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      await onChange();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="grid gap-3 border-b bg-background px-4 py-3" data-testid="send-progress">
      {nl.status === "scheduled" ? (
        <div className="flex items-center gap-3">
          <span className="flex-1 text-sm font-medium">{fmt(E.scheduledFor, { date: formatDate(nl.scheduledAt) })}</span>
          <Button size="sm" variant="outline" loading={busy} onClick={() => void act(() => api.unschedule(nl.id))}>
            <X />
            {E.unschedule}
          </Button>
        </div>
      ) : (
        <div className="flex items-center gap-3">
          <div className="grid flex-1 gap-1.5">
            <div className="flex items-center justify-between text-sm">
              <span className="font-medium">{t.newsletters.status[nl.status]}</span>
              <span className="tabular-nums text-muted-foreground">
                {num(done)} / {num(total)}
              </span>
            </div>
            <Progress value={total ? (done / total) * 100 : 0} />
          </div>
          {(nl.status === "sending" || nl.status === "launching") && (
            <Button size="sm" variant="outline" loading={busy} onClick={() => void act(() => api.pause(nl.id))}>
              <Pause />
              {E.pause}
            </Button>
          )}
          {nl.status === "paused" && resumeCount === null && (
            <Button
              size="sm"
              loading={busy}
              onClick={() =>
                void act(async () => {
                  if (total > 0) return api.resume(nl.id);
                  setResumeCount((await api.preflight(nl.id)).recipientCount);
                })
              }
            >
              <Play />
              {E.resume}
            </Button>
          )}
          {(nl.status === "done" || nl.status === "attention") && (
            <Button size="sm" variant="outline" asChild>
              <Link to={PATHS.statsOf(nl.id)}>{t.nav.stats}</Link>
            </Button>
          )}
        </div>
      )}
      {nl.status === "paused" && resumeCount !== null && (
        <div className="flex items-center justify-between gap-3 text-sm" data-testid="resume-confirm">
          <span className="font-medium">{fmt(E.resumeConfirm, { n: num(resumeCount) })}</span>
          <span className="flex gap-2">
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setResumeCount(null)}>
              {t.common.cancel}
            </Button>
            <Button size="sm" loading={busy} onClick={() => void act(() => api.resume(nl.id, resumeCount).finally(() => setResumeCount(null)))}>
              <Play />
              {E.resumeConfirmButton}
            </Button>
          </span>
        </div>
      )}
      {nl.status === "paused" && nl.pauseMessage && (
        <Alert variant="warning" data-testid="pause-reason">
          <CircleAlert />
          <AlertDescription className="grid gap-2">
            <span>{nl.pauseMessage}</span>
            {/* Revoked key or disconnected integration: the fix happens in the integrations. */}
            {/^integration(Revoked|Disconnected)/.test(nl.pauseReason ?? "") && (
              <Button size="sm" variant="outline" className="w-fit" asChild>
                <Link to={PATHS.settings("integrations")}>{E.openIntegrations}</Link>
              </Button>
            )}
          </AlertDescription>
        </Alert>
      )}
      {p.failed > 0 && !campaigns.length && nl.status !== "sending" && (
        <div className="flex items-center justify-between gap-3 text-sm">
          <span className="text-muted-foreground">{fmt(E.retryFailed, { n: p.failed })}</span>
          <Button size="sm" variant="outline" loading={busy} onClick={() => void act(() => api.retryFailed(nl.id))} data-testid="retry-failed">
            <RotateCcw />
            {fmt(E.retryFailed, { n: p.failed })}
          </Button>
        </div>
      )}
      {uncertain > 0 && nl.status !== "sending" && (
        <Alert variant="warning" data-testid="uncertain">
          <CircleAlert />
          <AlertTitle>{fmt(E.uncertainTitle, { n: uncertain })}</AlertTitle>
          <AlertDescription className="grid gap-2">
            <span>{E.uncertainText}</span>
            {uncertainCampaigns.length > 0 && (
              <span>
                {fmt(E.uncertainCampaigns, {
                  name,
                  list: uncertainCampaigns.map((c) => nl.cohorts.find((x) => x.id === c.cohortId)?.name ?? c.cohortId).join(", "),
                })}
              </span>
            )}
            <span className="flex gap-2">
              <Button size="sm" variant="outline" loading={busy} onClick={() => void act(() => api.resolveUncertain(nl.id, "sent"))}>
                <Check />
                {E.uncertainSent}
              </Button>
              <Button size="sm" variant="outline" loading={busy} onClick={() => void act(() => api.resolveUncertain(nl.id, "resend"))}>
                <RotateCcw />
                {E.uncertainResend}
              </Button>
            </span>
          </AlertDescription>
        </Alert>
      )}
      {nl.status === "awaiting_provider" && (
        <Alert variant="warning">
          <AlertDescription className="flex items-center justify-between gap-3">
            <span>{fmt(E.awaitingProvider, { name })}</span>
            <Button size="sm" loading={busy} onClick={() => void act(() => api.providerSent(nl.id))}>
              <Check />
              {fmt(E.providerSent, { name })}
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {campaigns.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {campaigns.map((c) => {
            // A campaign per wave carries the key "version~vague" (version~wave).
            const [cohortKey, wave] = c.cohortId.split("~");
            const cohort = nl.cohorts.find((x) => x.id === cohortKey) ?? (cohortKey === "version-unique" ? { name: t.versions.holdout.recap } : undefined);
            const variant =
              c.status === "sent"
                ? "success"
                : c.status === "failed"
                  ? "destructive"
                  : c.status === "uncertain" || c.status === "draft_ready"
                    ? "warning"
                    : "secondary";
            return (
              <Badge key={c.cohortId} variant={variant}>
                {c.status === "sent" ? <Check /> : c.status === "failed" ? <X /> : null}
                {cohort?.name ?? cohortKey}
                {wave ? ` · ${formatDate(wave)}` : ""} · {E.campaignStatus[c.status] ?? c.status}
              </Badge>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ---------- Sender, replies, product mention ----------
