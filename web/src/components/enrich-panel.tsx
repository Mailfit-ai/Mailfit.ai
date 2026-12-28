import * as React from "react";
import { Building2, Loader2 } from "lucide-react";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  Progress,
  Switch,
} from "./ui";
import { enrichApi, type ContactEnrich as ContactEnrichInfo, type EnrichState } from "../lib/enrich-api";
import { ENRICH } from "../../../shared/config";
import { navigate, PATHS } from "../lib/router";
import { attrName, fmt, formatDate, num, pct, t } from "../i18n";

const E = t.enrich;
const active = (s: EnrichState | null) => s?.job?.status === "running" || s?.job?.status === "waiting";

// Contact enrichment from their company: button on the Contacts screen, summary before launch,
// progress (the job continues if you leave the page), result. Nothing here names where the data comes from.
export function useEnrich(onDone: () => void) {
  const [state, setState] = React.useState<EnrichState | null>(null);
  const load = React.useCallback(async () => {
    try {
      setState(await enrichApi.state());
    } catch {
      setState(null);
    }
  }, []);
  React.useEffect(() => {
    void load();
  }, [load]);
  // Job in progress: the status is polled until the end, then the graph reloads.
  const was = React.useRef(false);
  React.useEffect(() => {
    const on = active(state);
    if (was.current && !on) onDone();
    was.current = on;
    if (!on) return;
    const id = window.setTimeout(() => void load(), state?.pollMs ?? ENRICH.uiPollMs);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, load]);
  return { state, setState, load };
}

export function EnrichButton({ state, onOpen }: { state: EnrichState | null; onOpen: () => void }) {
  // Local edition without the user's key: offered, off, and it says where the key goes.
  if (state?.provider && !state.available)
    return (
      <Button variant="outline" onClick={() => navigate(PATHS.settings("ai"))} data-testid="enrich-needs-key">
        <Building2 />
        {E.button}
        <Badge variant="secondary">{t.edition.enrichOff}</Badge>
      </Button>
    );
  if (!state?.available) return null;
  return (
    <Button variant="outline" onClick={onOpen} data-testid="enrich-open">
      {active(state) ? <Loader2 className="animate-spin" /> : <Building2 />}
      {E.button}
    </Button>
  );
}

// Automatic enrichment suggestion (real count of contacts with a business address not yet enriched) and
// plan cap reached.
export function EnrichSuggest({ enrich }: { enrich: ReturnType<typeof useEnrich> }) {
  const { state, setState } = enrich;
  const [busy, setBusy] = React.useState(false);
  if (!state?.available) return null;
  if (state.capped)
    return (
      <Alert className="mb-6" data-testid="enrich-capped">
        <AlertDescription>{fmt(E.capped, { date: formatDate(state.capped.until, false) })}</AlertDescription>
      </Alert>
    );
  if (!state.suggestAuto || active(state)) return null;
  return (
    <Alert className="mb-6" data-testid="enrich-suggest">
      <Building2 />
      <AlertDescription className="flex w-full flex-wrap items-center justify-between gap-3">
        <span>{fmt(E.suggest, { n: num(state.suggestAuto) })}</span>
        <Button
          size="sm"
          variant="outline"
          loading={busy}
          onClick={async () => {
            setBusy(true);
            try {
              setState(await enrichApi.setAuto(true));
            } finally {
              setBusy(false);
            }
          }}
        >
          {E.suggestAction}
        </Button>
      </AlertDescription>
    </Alert>
  );
}

// A contact's detail page: enrich this one (fast path).
export function ContactEnrich({ email, onDone }: { email: string; onDone: () => void }) {
  const [info, setInfo] = React.useState<ContactEnrichInfo | null>(null);
  const [available, setAvailable] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const load = React.useCallback(async () => {
    try {
      const [st, c] = await Promise.all([enrichApi.state(), enrichApi.contact(email)]);
      setAvailable(st.available);
      setInfo(c);
    } catch {
      setAvailable(false);
    }
  }, [email]);
  React.useEffect(() => void load(), [load]);
  // Queued lookup: polled until the end.
  const pending = info?.quick?.status === "queued" || info?.quick?.status === "waiting";
  React.useEffect(() => {
    if (!pending) return;
    const id = window.setTimeout(async () => {
      const c = await enrichApi.contact(email);
      setInfo(c);
      if (c.enriched && !(c.quick?.status === "queued" || c.quick?.status === "waiting")) onDone();
    }, ENRICH.uiPollMs);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending, info, email]);
  if (!available) return null;
  const label =
    info?.status === "personal"
      ? E.contactPersonal
      : pending
        ? info?.quick?.status === "waiting"
          ? E.contactWaiting
          : E.contactQueued
        : info?.enriched
          ? E.contactKnown
          : null;
  return (
    <div className="flex flex-wrap items-center gap-3 text-sm" data-testid="contact-enrich">
      {label && <span className="text-muted-foreground">{label}</span>}
      {!pending && info?.status !== "personal" && (
        <Button
          size="sm"
          variant="outline"
          loading={busy}
          onClick={async () => {
            setBusy(true);
            try {
              const r = await enrichApi.enrichContact(email);
              setInfo({ ...r, enriched: r.status === "done" });
              if (r.status === "done") onDone();
            } finally {
              setBusy(false);
            }
          }}
        >
          <Building2 />
          {E.contactAction}
        </Button>
      )}
    </div>
  );
}

// Banner under the title during the job: visible when coming back to the page.
export function EnrichBanner({ state, onOpen }: { state: EnrichState | null; onOpen: () => void }) {
  const job = state?.job;
  if (!state?.available || !job || !active(state)) return null;
  return (
    <Alert className="mb-6" data-testid="enrich-banner">
      <Loader2 className="animate-spin" />
      <AlertDescription className="flex w-full flex-wrap items-center justify-between gap-3">
        <span>{job.status === "waiting" ? E.waiting : fmt(E.progress, { done: job.done, total: job.total })}</span>
        <Button size="sm" variant="ghost" onClick={onOpen}>
          {E.details}
        </Button>
      </AlertDescription>
    </Alert>
  );
}

export function EnrichDialog({
  open,
  onOpenChange,
  enrich,
  onGroups,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  enrich: ReturnType<typeof useEnrich>;
  onGroups: (attrs: string[]) => void;
}) {
  const { state, setState } = enrich;
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  // "Relancer" (restart): back to the summary before launch.
  const [summaryMode, setSummaryMode] = React.useState(false);
  React.useEffect(() => {
    if (open) setError(null);
  }, [open]);
  if (!state?.available) return null;
  const job = state.job;
  const s = state.summary;
  const act = async (fn: () => Promise<EnrichState>) => {
    setBusy(true);
    setError(null);
    try {
      setState(await fn());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  // Result of the last finished job when nothing is running.
  const showResult = !active(state) && !summaryMode && job?.status === "done" && !!job.result;
  const r = job?.result;
  const rank = (a: string) => (ENRICH.groupOrder as readonly string[]).indexOf(a) + 1 || 99;
  const traits = [...(r?.traits ?? [])].sort((a, b) => rank(a.attr) - rank(b.attr));
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg" data-testid="enrich-dialog">
        <DialogHeader>
          <DialogTitle>{active(state) ? (job!.status === "waiting" ? E.waiting : E.running) : showResult ? E.doneTitle : E.title}</DialogTitle>
          {!active(state) && !showResult && <DialogDescription>{E.description}</DialogDescription>}
        </DialogHeader>

        {active(state) && job && (
          <div className="space-y-3" data-testid="enrich-progress">
            <Progress value={pct(job.done, job.total)} />
            <p className="text-sm text-muted-foreground">{fmt(E.progress, { done: job.done, total: job.total })}</p>
            {job.found > 0 && <p className="text-sm">{fmt(E.foundSoFar, { n: job.found })}</p>}
            <p className="text-sm text-muted-foreground">{E.leave}</p>
          </div>
        )}

        {showResult && r && (
          <div className="grid grid-cols-3 gap-3" data-testid="enrich-result">
            <Stat label={E.found} value={num(r.companies)} />
            <Stat label={E.enrichedShare} value={`${pct(r.enriched, r.contacts)} %`} />
            <Stat label={E.newTraits} value={num(traits.length)} />
            {traits.length > 0 && (
              <ul className="col-span-3 flex flex-wrap gap-2 text-sm">
                {traits.map((x) => (
                  <li key={x.attr} className="rounded-full border px-3 py-1">
                    {attrName(x.attr)}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {!active(state) && !showResult && s && (
          <div className="grid grid-cols-2 gap-3" data-testid="enrich-summary">
            <Stat label={E.contacts} value={num(s.contacts)} />
            <Stat label={E.companies} value={num(s.companies)} />
            <Stat label={E.ignored} value={num(s.ignored)} />
            <Stat label={E.known} value={`${Math.round(s.knownShare * 100)} %`} />
          </div>
        )}

        <div className="flex items-center gap-3 border-t pt-4">
          <Switch id="enrich-auto" checked={state.auto} onCheckedChange={(v) => void act(() => enrichApi.setAuto(v))} disabled={busy} />
          <Label htmlFor="enrich-auto" className="text-sm font-normal">
            {E.auto}
          </Label>
        </div>

        {error && <p className="text-sm text-destructive">{error}</p>}

        <DialogFooter>
          {active(state) ? (
            <Button variant="outline" loading={busy} onClick={() => void act(enrichApi.cancel)}>
              {E.cancel}
            </Button>
          ) : showResult ? (
            <>
              <Button variant="outline" onClick={() => setSummaryMode(true)}>
                {E.again}
              </Button>
              {traits.length > 0 && (
                <Button
                  onClick={() => {
                    onOpenChange(false);
                    onGroups(traits.map((x) => x.attr));
                  }}
                >
                  {E.seeGroups}
                </Button>
              )}
            </>
          ) : (
            <Button
              loading={busy}
              disabled={!s?.companies}
              onClick={() => {
                setSummaryMode(false);
                void act(enrichApi.start);
              }}
              data-testid="enrich-start"
            >
              {s?.companies ? E.start : E.nothing}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border p-3">
      <div className="text-xl font-semibold tabular-nums">{value}</div>
      <div className="text-xs text-muted-foreground">{label}</div>
    </div>
  );
}
