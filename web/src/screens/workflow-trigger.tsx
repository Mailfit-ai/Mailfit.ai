import * as React from "react";
import { RefreshCw, Search, Webhook, Zap } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, Badge, Button, Field, Input, Skeleton, Switch } from "../components/ui";
import { CodeBlock } from "../components/copy";
import { useConfirm } from "../components/confirm";
import { workflowsApi, type EditorData, type HookView, type WorkflowSettings } from "../lib/automation";
import { useData } from "../lib/session";
import { cn } from "../lib/utils";
import { fmt, formatDate, t } from "../i18n";
import { AUTOMATION, PRODUCT } from "../../../shared/config";
import { ConditionsEditor, eventLabel } from "./workflow-steps";
import { catalogEvent, EventLabelField } from "../components/event-combobox";

// The trigger card of the canvas: choose what starts the workflow (an event of a connected source, an event sent through
// the API, or the workflow's own incoming address), then its conditions. The webhook panel: address, example, field of
// the person's address, optional signature, new secret, revocation, latest calls.

const W = () => t.automation.wf;
const T = () => t.automation.wf.trigger;

type Group = { id: "internal" | "stripe" | "posthog" | "api"; names: string[]; state: "on" | "off" | "notConnected" | null };

function groupsOf(data: EditorData): Group[] {
  const g = data.triggers;
  const state = (x: { enabled: boolean; connected: boolean }) => (x.enabled ? "on" : x.connected ? "off" : "notConnected");
  return [
    { id: "internal", names: g.internal.names, state: state(g.internal) },
    { id: "stripe", names: g.stripe.names, state: state(g.stripe) },
    { id: "posthog", names: g.posthog.names, state: g.posthog.names.length || g.posthog.enabled ? state(g.posthog) : "notConnected" },
    { id: "api", names: g.api.names, state: null },
  ];
}

const optionClass =
  "flex w-full items-center gap-3 rounded-lg border bg-background px-3 py-2.5 text-left text-sm outline-none transition-colors hover:border-input/60 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring";

// The list of triggers, by origin.
function TriggerPicker({ data, onPick }: { data: EditorData; onPick: (t: { source: "event" | "webhook"; event: string }) => void }) {
  const [q, setQ] = React.useState("");
  const [custom, setCustom] = React.useState("");
  const needle = q.trim().toLowerCase();
  const match = (n: string) => !needle || n.toLowerCase().includes(needle) || eventLabel(n).toLowerCase().includes(needle);
  const validCustom = AUTOMATION.events.namePattern.test(custom.trim()) && !custom.trim().startsWith(AUTOMATION.webhookTrigger.eventPrefix);
  return (
    <div className="grid gap-4" data-testid="wf-trigger-picker">
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input className="pl-9" value={q} onChange={(e) => setQ(e.target.value)} placeholder={T().search} aria-label={T().search} />
      </div>
      {(!needle || match(T().webhook) || match("webhook")) && (
        <section className="grid gap-2">
          <h4 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{T().groups.webhook}</h4>
          <button type="button" className={optionClass} onClick={() => onPick({ source: "webhook", event: "" })} data-testid="wf-trigger-webhook">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-brand [&_svg]:size-4">
              <Webhook />
            </span>
            <span className="grid min-w-0">
              <span className="font-medium">{T().webhook}</span>
              <span className="text-xs text-muted-foreground">{T().webhookHint}</span>
            </span>
          </button>
        </section>
      )}
      {groupsOf(data).map((g) => {
        const names = g.names.filter(match);
        if (!names.length && g.id !== "api") return null;
        if (g.id === "api" && needle && !names.length) return null;
        return (
          <section key={g.id} className="grid gap-2">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{T().groups[g.id].replace("{product}", PRODUCT.name)}</h4>
              {g.state && g.state !== "on" && <Badge variant="outline">{T().states[g.state]}</Badge>}
            </div>
            <div className="grid gap-1.5">
              {names.map((n) => (
                <button key={n} type="button" className={optionClass} onClick={() => onPick({ source: "event", event: n })} data-testid="wf-trigger-option">
                  <Zap className="size-4 shrink-0 text-muted-foreground" />
                  <span className="grid min-w-0">
                    <span className="truncate">{eventLabel(n)}</span>
                    {eventLabel(n) !== n && <span className="truncate font-mono text-[11px] text-muted-foreground">{n}</span>}
                  </span>
                </button>
              ))}
            </div>
            {g.id === "api" && (
              <form
                className="flex gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (validCustom) onPick({ source: "event", event: custom.trim() });
                }}
              >
                <Input
                  className="font-mono text-xs"
                  value={custom}
                  onChange={(e) => setCustom(e.target.value)}
                  placeholder={T().customPlaceholder}
                  aria-label={T().custom}
                  data-testid="wf-trigger-custom"
                />
                <Button type="submit" variant="outline" disabled={!validCustom}>
                  {T().use}
                </Button>
              </form>
            )}
          </section>
        );
      })}
    </div>
  );
}

export function TriggerPanel({
  workflowId,
  settings,
  setSettings,
  data,
  saved,
}: {
  workflowId: string;
  settings: WorkflowSettings;
  setSettings: (s: WorkflowSettings) => void;
  data: EditorData;
  // The trigger in the saved revision (the webhook address exists once it is saved).
  saved: WorkflowSettings;
}) {
  const webhook = settings.trigger.source === "webhook";
  const chosen = webhook || !!settings.trigger.event;
  const [, onLabel] = React.useReducer((n: number) => n + 1, 0);
  const [picking, setPicking] = React.useState(!chosen);
  React.useEffect(() => setPicking(!chosen), [chosen]);
  const group = groupsOf(data).find((g) => g.names.includes(settings.trigger.event));
  if (picking)
    return (
      <div className="grid gap-4">
        {chosen && (
          <Button variant="ghost" size="sm" className="justify-self-start" onClick={() => setPicking(false)}>
            {t.common.cancel}
          </Button>
        )}
        <TriggerPicker
          data={data}
          onPick={(p) => {
            const { source: _s, ...rest } = settings.trigger;
            setSettings({ ...settings, trigger: p.source === "webhook" ? { ...rest, event: "", source: "webhook" } : { ...rest, event: p.event } });
            setPicking(false);
          }}
        />
      </div>
    );
  return (
    <div className="grid gap-5">
      <div className="flex items-center gap-3 rounded-lg border bg-background p-3">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-brand [&_svg]:size-4">
          {webhook ? <Webhook /> : <Zap />}
        </span>
        <span className="grid min-w-0 flex-1">
          <span className="truncate text-sm font-medium">{webhook ? T().webhook : eventLabel(settings.trigger.event)}</span>
          {!webhook && <span className="truncate font-mono text-[11px] text-muted-foreground">{settings.trigger.event}</span>}
        </span>
        <Button variant="outline" size="sm" onClick={() => setPicking(true)} data-testid="wf-trigger-change">
          {T().change}
        </Button>
      </div>
      {!webhook && !catalogEvent(settings.trigger.event) && (
        <Field label={t.automation.events.label} hint={t.automation.events.labelHint}>
          <EventLabelField name={settings.trigger.event} onSaved={onLabel} />
        </Field>
      )}
      {group?.state && group.state !== "on" && (
        <Alert>
          <AlertDescription>{T().sourceOff[group.state]}</AlertDescription>
        </Alert>
      )}
      {webhook &&
        (saved.trigger.source === "webhook" ? (
          <WebhookPanel workflowId={workflowId} />
        ) : (
          <Alert>
            <AlertDescription>{t.automation.wf.hook.saveFirst}</AlertDescription>
          </Alert>
        ))}
      <div className="grid gap-2">
        <p className="text-sm font-medium">{W().settings.triggerConditions}</p>
        <p className="text-xs text-muted-foreground">{webhook ? t.automation.wf.hook.conditionsHint : W().settings.triggerConditionsHint}</p>
        <ConditionsEditor
          list={settings.trigger.conditions}
          onChange={(l) => setSettings({ ...settings, trigger: { ...settings.trigger, conditions: l } })}
          match={settings.trigger.match}
          onMatch={(m) => setSettings({ ...settings, trigger: { ...settings.trigger, match: m === "any" ? "any" : undefined } })}
          data={data}
          idp="wf-trig"
          where="trigger"
        />
      </div>
    </div>
  );
}

// ---------- Webhook ----------

function WebhookPanel({ workflowId }: { workflowId: string }) {
  const H = t.automation.wf.hook;
  const view = useData(() => workflowsApi.hook(workflowId), [workflowId]);
  const confirm = useConfirm();
  const [path, setPath] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  if (view.error) return <p className="text-sm text-destructive">{view.error}</p>;
  if (!view.data) return <Skeleton className="h-40" />;
  const v = view.data;
  const run = async (fn: () => Promise<HookView>, ok?: string) => {
    setBusy(true);
    try {
      view.setData(await fn());
      if (ok) toast.success(ok);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const emailPath = path ?? v.emailPath;
  const sample = samplePayload(v.emailPath);
  const curl = v.url
    ? [
        `curl -X POST '${v.url}' \\`,
        `  -H 'content-type: application/json' \\`,
        ...(v.signing.required ? [`  -H '${v.headers.timestamp}: <unix>' \\`, `  -H '${v.headers.signature}: sha256=<hmac>' \\`] : []),
        `  -d '${JSON.stringify(sample)}'`,
      ].join("\n")
    : "";
  return (
    <div className="grid gap-5" data-testid="wf-hook">
      <div className="grid gap-2">
        <p className="text-sm font-medium">{H.address}</p>
        {v.url ? (
          <>
            <CodeBlock code={v.url} label={H.address} wrap />
            {v.local && (
              <Alert>
                <AlertDescription>{H.local}</AlertDescription>
              </Alert>
            )}
          </>
        ) : (
          <p className="text-sm text-muted-foreground">{H.revoked}</p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            loading={busy}
            onClick={() =>
              v.url
                ? void confirm
                    .ask({
                      title: H.rotateTitle,
                      description: H.rotateHint,
                      confirmLabel: H.rotate,
                      action: () => workflowsApi.hookRotate(workflowId).then(view.setData),
                    })
                    .then((ok) => ok !== null && toast.success(H.rotated))
                : void run(() => workflowsApi.hookRotate(workflowId), H.created)
            }
            data-testid="wf-hook-rotate"
          >
            <RefreshCw />
            {v.url ? H.rotate : H.create}
          </Button>
          {v.url && (
            <Button
              variant="outline"
              size="sm"
              className="text-destructive hover:text-destructive"
              onClick={() =>
                void confirm
                  .ask({
                    title: H.revokeTitle,
                    description: H.revokeHint,
                    confirmLabel: H.revoke,
                    destructive: true,
                    action: () => workflowsApi.hookRevoke(workflowId).then(view.setData),
                  })
                  .then((ok) => ok !== null && toast.success(H.revoked))
              }
              data-testid="wf-hook-revoke"
            >
              {H.revoke}
            </Button>
          )}
        </div>
      </div>
      {curl && (
        <div className="grid gap-2">
          <p className="text-sm font-medium">{H.example}</p>
          <CodeBlock code={curl} label={H.example} wrap />
          <p className="text-xs text-muted-foreground">{fmt(H.exampleHint, { header: v.headers.id })}</p>
        </div>
      )}
      <form
        className="grid gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void run(() => workflowsApi.hookOptions(workflowId, { emailPath }), t.common.saved).then(() => setPath(null));
        }}
      >
        <Field label={H.emailPath} htmlFor="wf-hook-path" hint={H.emailPathHint}>
          <div className="flex gap-2">
            <Input
              id="wf-hook-path"
              className="font-mono text-xs"
              value={emailPath}
              maxLength={AUTOMATION.webhookTrigger.emailPathChars}
              onChange={(e) => setPath(e.target.value)}
            />
            <Button type="submit" variant="outline" disabled={emailPath === v.emailPath || !AUTOMATION.webhookTrigger.emailPathPattern.test(emailPath)}>
              {t.common.save}
            </Button>
          </div>
        </Field>
      </form>
      <div className="grid gap-3 rounded-lg border p-3">
        <div className="flex items-center justify-between gap-3">
          <div className="grid gap-0.5">
            <p className="text-sm font-medium">{H.signing}</p>
            <p className="text-xs text-muted-foreground">{fmt(H.signingHint, { signature: v.headers.signature, timestamp: v.headers.timestamp })}</p>
          </div>
          <Switch
            checked={v.signing.required}
            onCheckedChange={(on) => void run(() => workflowsApi.hookOptions(workflowId, { signing: on }))}
            aria-label={H.signing}
          />
        </div>
        {v.signing.secret && <CodeBlock code={v.signing.secret} label={H.signingSecret} wrap />}
      </div>
      <div className="grid gap-2">
        <div className="flex items-center justify-between gap-2">
          <p className="text-sm font-medium">{H.calls}</p>
          <Button variant="ghost" size="sm" onClick={() => void view.reload()} aria-label={H.refresh}>
            <RefreshCw />
          </Button>
        </div>
        {!v.calls.length ? (
          <p className="text-sm text-muted-foreground">{H.noCalls}</p>
        ) : (
          <ul className="grid gap-1" data-testid="wf-hook-calls">
            {v.calls.map((c, i) => (
              <li key={i} className="flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs">
                <Badge variant={c.status < 300 ? "secondary" : "outline"} className={cn("font-mono", c.status >= 400 && "text-destructive")}>
                  {c.status}
                </Badge>
                <span className="min-w-0 flex-1 truncate">
                  {H.outcomes[c.outcome] ?? c.outcome}
                  {c.email && <span className="text-muted-foreground"> · {c.email}</span>}
                </span>
                <span className="shrink-0 text-muted-foreground">{formatDate(c.receivedAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      {confirm.element}
    </div>
  );
}

// Example body: the person's address at the field set in the panel, one property.
function samplePayload(path: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const keys = path.split(".");
  let cur = out;
  keys.forEach((k, i) => {
    if (i === keys.length - 1) cur[k] = AUTOMATION.codeSample.email;
    else cur = cur[k] = {} as Record<string, unknown>;
  });
  return { ...out, ...AUTOMATION.codeSample.hookProperties };
}
