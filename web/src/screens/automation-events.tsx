import * as React from "react";
import { ChevronRight, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Field,
  Input,
  Select,
  Skeleton,
  Switch,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
} from "../components/ui";
import { catalogEvent, EventLabelField, eventLabel } from "../components/event-combobox";
import { useData } from "../lib/session";
import { eventsApi, type AutomationEvent, type EventSourceState, type EventsState } from "../lib/automation";
import { fmt, formatDate, num, t } from "../i18n";
import { AUTOMATION, PRODUCT } from "../../../shared/config";
import { cn } from "../lib/utils";
import { Chips } from "./workflow-steps";

// "Événements" (events) tab of the workflows: sources (activation, choice of tracked events, snapshot), names seen,
// latest events with what they triggered or why nothing happened, and, in development, fake events.

const V = () => t.automation.events;
// Name of an event, its content shown on demand.
function EventContent({ name, properties }: { name: string; properties: unknown }) {
  const [open, setOpen] = React.useState(false);
  const id = React.useId();
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        className="flex items-center gap-1 rounded font-mono text-xs outline-none hover:text-brand focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => setOpen(!open)}
      >
        <ChevronRight className={cn("size-3.5 transition-transform", open && "rotate-90")} aria-hidden />
        {eventLabel(name) !== name ? (
          <span className="grid text-left">
            <span className="font-sans text-sm">{eventLabel(name)}</span>
            <span>{name}</span>
          </span>
        ) : (
          name
        )}
      </button>
      {open && (
        <pre id={id} className="mt-1 max-w-md overflow-x-auto rounded bg-muted/50 p-2 text-xs">
          {JSON.stringify(properties, null, 2)}
        </pre>
      )}
    </div>
  );
}

const sourceName = (id: string) => (V().sourceNames[id] ?? id).replace("{product}", PRODUCT.name);

function SourceCard({ src, state, onChange }: { src: EventSourceState; state: EventsState; onChange: () => void }) {
  const [events, setEvents] = React.useState<string[]>(src.events);
  const [names, setNames] = React.useState<string[] | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  React.useEffect(() => setEvents(src.events), [src.events]);
  const save = async (enabled: boolean, list = events) => {
    setBusy(true);
    setError(null);
    try {
      await eventsApi.setSource(src.id, { enabled, events: list });
      toast.success(V().saved);
      onChange();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const choices =
    src.id === "stripe"
      ? state.stripeTypes.map((x) => ({ id: x.type, label: x.name }))
      : src.id === "posthog"
        ? [...new Set([...(names ?? []), ...events])].map((n) => ({ id: n, label: n }))
        : [];
  const max = src.id === "posthog" ? AUTOMATION.sources.posthogEventsMax : choices.length;
  const usable = src.connected || src.simulated;
  return (
    <div className="grid gap-3 rounded-lg border p-4" data-testid={`source-${src.id}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="grid gap-0.5">
          <span className="flex flex-wrap items-center gap-2 font-medium">
            {sourceName(src.id)}
            {src.simulated && <Badge variant="outline">{V().simulated}</Badge>}
            {!usable && <Badge variant="outline">{V().notConnected}</Badge>}
          </span>
          <span className="text-sm text-muted-foreground">{V().sourceHints[src.id]}</span>
        </div>
        <Switch checked={src.enabled} disabled={busy || !usable} onCheckedChange={(on) => void save(on)} aria-label={sourceName(src.id)} />
      </div>
      {src.enabled && (
        <p className="text-xs text-muted-foreground">
          {src.activatedAt && fmt(V().activatedOn, { date: formatDate(src.activatedAt) })}
          {src.activatedAt && " · "}
          {src.lastPollAt ? fmt(V().lastPoll, { date: formatDate(src.lastPollAt), n: num(src.lastCount) }) : V().neverPolled}
        </p>
      )}
      {src.lastError && <p className="text-sm text-destructive">{src.lastError}</p>}
      {choices.length > 0 || src.id === "posthog" ? (
        <div className="grid gap-2">
          <p className="text-sm font-medium">{src.id === "stripe" ? V().chooseStripe : V().choosePosthog}</p>
          {src.id === "posthog" && (
            <span>
              <Button
                size="sm"
                variant="outline"
                disabled={!usable}
                onClick={async () => {
                  try {
                    setNames((await eventsApi.posthogNames()).names);
                  } catch (e) {
                    setError((e as Error).message);
                  }
                }}
              >
                {V().posthogLoad}
              </Button>
              <span className="ml-2 text-xs text-muted-foreground">{fmt(V().posthogMax, { n: AUTOMATION.sources.posthogEventsMax })}</span>
            </span>
          )}
          <Chips
            label={src.id === "stripe" ? V().chooseStripe : V().choosePosthog}
            options={choices.map((c) => ({ value: c.id, label: c.label }))}
            value={events}
            onChange={(next) => setEvents(next.slice(0, max))}
          />
          <span className="flex flex-wrap gap-2">
            <Button size="sm" loading={busy} onClick={() => void save(src.enabled)}>
              {V().save}
            </Button>
            {src.enabled && (
              <Button
                size="sm"
                variant="ghost"
                onClick={async () => {
                  const r = await eventsApi.poll(src.id);
                  if (r.error) setError(r.error);
                  else toast.success(fmt(V().polled, { n: r.added }));
                  onChange();
                }}
              >
                <RefreshCw /> {V().pollNow}
              </Button>
            )}
          </span>
        </div>
      ) : (
        src.enabled && (
          <span>
            <Button
              size="sm"
              variant="ghost"
              onClick={async () => {
                const r = await eventsApi.poll(src.id);
                if (r.error) setError(r.error);
                else toast.success(fmt(V().polled, { n: r.added }));
                onChange();
              }}
            >
              <RefreshCw /> {V().pollNow}
            </Button>
          </span>
        )
      )}
      {error && <p className="text-sm text-destructive">{error}</p>}
    </div>
  );
}

function OutcomeText({ e }: { e: AutomationEvent }) {
  if (e.status === "new") return <span className="text-muted-foreground">{V().pending}</span>;
  if (!e.outcome.length) return <span className="text-muted-foreground">{V().noWorkflow}</span>;
  return (
    <ul className="grid gap-0.5">
      {e.outcome.map((o, i) => (
        <li key={i} className={o.started ? "" : "text-muted-foreground"}>
          {o.started
            ? fmt(V().started, { name: o.workflowName ?? "" })
            : `${o.workflowName ? `${o.workflowName}${t.common.colon}` : ""}${t.automation.wf.reasons[o.reason ?? ""] ?? o.reason}`}
        </li>
      ))}
    </ul>
  );
}

function DevEmitter({ state, onDone }: { state: EventsState; onDone: () => void }) {
  const D = V().dev;
  const [source, setSource] = React.useState("stripe");
  const [type, setType] = React.useState(state.stripeTypes[0]?.type ?? "");
  const [name, setName] = React.useState("user.signed_up");
  const [email, setEmail] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const typeOptions =
    source === "stripe"
      ? state.stripeTypes.map((x) => ({ value: x.type, label: x.name }))
      : (state.sources.find((s) => s.id === "posthog")?.events ?? []).map((n) => ({ value: n, label: `posthog.${n}` }));
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{D.title}</CardTitle>
        <CardDescription>{D.hint}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3 sm:grid-cols-[10rem_1fr_1fr_auto] sm:items-end">
        <Field label={D.source} htmlFor="dev-source">
          <Select
            id="dev-source"
            value={source}
            onValueChange={(v) => {
              setSource(v);
              setType(v === "stripe" ? (state.stripeTypes[0]?.type ?? "") : "");
            }}
            options={["stripe", "posthog", "api"].map((x) => ({ value: x, label: sourceName(x) }))}
          />
        </Field>
        {source === "api" ? (
          <Field label={D.apiName} htmlFor="dev-name">
            <Input id="dev-name" value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
        ) : (
          <Field label={D.type} htmlFor="dev-type">
            <Select id="dev-type" value={type} onValueChange={setType} options={typeOptions} />
          </Field>
        )}
        <Field label={D.email} htmlFor="dev-email">
          <Input id="dev-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        </Field>
        <Button
          loading={busy}
          disabled={!email || (source !== "api" && !type)}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              await eventsApi.emit(source === "api" ? { source, name, email } : { source, type, email });
              toast.success(D.emitted);
              onDone();
            } catch (e) {
              setError((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
          data-testid="dev-emit"
        >
          {D.emit}
        </Button>
        {error && <p className="text-sm text-destructive sm:col-span-4">{error}</p>}
      </CardContent>
    </Card>
  );
}

export function EventsTab() {
  const [filter, setFilter] = React.useState("");
  const data = useData(() => eventsApi.state({ name: filter || undefined }), [filter]);
  if (!data.data) return <Skeleton className="h-64" />;
  const st = data.data;
  const reload = () => void data.reload();
  return (
    <div className="grid gap-6" data-testid="events-tab">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{V().sourcesTitle}</CardTitle>
          <CardDescription>{V().sourcesHint}</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3">
          {st.sources.map((s) => (
            <SourceCard key={s.id} src={s} state={st} onChange={reload} />
          ))}
          <p className="text-sm text-muted-foreground">{V().apiHint}</p>
        </CardContent>
      </Card>
      {st.devTools && <DevEmitter state={st} onDone={reload} />}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{V().namesTitle}</CardTitle>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          {!st.names.length ? (
            <p className="text-sm text-muted-foreground">{V().namesEmpty}</p>
          ) : (
            <Table>
              <THead>
                <TR>
                  <TH>{V().colName}</TH>
                  <TH>{V().label}</TH>
                  <TH>{V().colSource}</TH>
                  <TH className="text-right">{V().colCount}</TH>
                  <TH>{V().colLast}</TH>
                </TR>
              </THead>
              <TBody>
                {st.names.map((n) => (
                  <TR key={n.name} className="cursor-pointer" onClick={() => setFilter(n.name)}>
                    <TD className="font-mono text-xs">{n.name}</TD>
                    <TD className="min-w-48">
                      {catalogEvent(n.name) ? <span className="text-sm">{eventLabel(n.name)}</span> : <EventLabelField name={n.name} className="h-8" />}
                    </TD>
                    <TD>{sourceName(n.source)}</TD>
                    <TD className="text-right tabular-nums">{num(n.count)}</TD>
                    <TD className="whitespace-nowrap">{formatDate(n.last)}</TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
          <CardTitle className="text-base">{V().recentTitle}</CardTitle>
          <Select
            className="max-w-xs"
            value={filter}
            onValueChange={setFilter}
            aria-label={V().filterName}
            options={[{ value: "", label: V().filterName }, ...st.names.map((n) => ({ value: n.name, label: eventLabel(n.name) }))]}
          />
        </CardHeader>
        <CardContent className="overflow-x-auto">
          {!st.recent.length ? (
            <p className="text-sm text-muted-foreground">{V().namesEmpty}</p>
          ) : (
            <Table>
              <THead>
                <TR>
                  <TH>{V().colDate}</TH>
                  <TH>{V().colName}</TH>
                  <TH>{V().colPerson}</TH>
                  <TH>{V().colSource}</TH>
                  <TH>{V().colOutcome}</TH>
                </TR>
              </THead>
              <TBody>
                {st.recent.map((e) => (
                  <TR key={e.id} data-testid="event-row">
                    <TD className="whitespace-nowrap">{formatDate(e.occurredAt)}</TD>
                    <TD>
                      <EventContent name={e.name} properties={e.properties} />
                    </TD>
                    <TD>{e.email}</TD>
                    <TD>
                      <Badge variant="secondary">{sourceName(e.source)}</Badge>
                    </TD>
                    <TD className="min-w-56 text-sm">
                      <OutcomeText e={e} />
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
