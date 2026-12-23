import { NO_CAPTURE } from "../lib/analytics";
import * as React from "react";
import { Check, ChevronRight, CircleAlert, ExternalLink, FlaskConical, KeyRound, ShieldCheck, TriangleAlert, X } from "lucide-react";
import { toast } from "sonner";
import {
  Checkbox,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Alert,
  AlertDescription,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  Input,
  Select,
  Textarea,
} from "./ui";
import { api, ApiError, type Connection, type Discovery, type TestCheck, type TestFacts } from "../lib/api";
import { readCsvFile } from "../lib/images";
import { useSession } from "../lib/session";
import { cn } from "../lib/utils";
import { fmt, num, provider, t } from "../i18n";
import type { FieldSpec, PlatformSpec, SourceSpec } from "../../../shared/integrations";
import { PRODUCT, SOURCE_LIMITS } from "../../../shared/config";
import { ProviderMark } from "./provider-mark";

// Connecting an integration: the form of its fields, the guide, the connection test and its checks.

const I = t.integrations;
type Spec = PlatformSpec | SourceSpec;

export function FactsList({ facts }: { facts: TestFacts }) {
  const entries = Object.entries(facts).filter(([k, v]) => k !== "checks" && v !== undefined && v !== null && v !== "" && typeof v !== "object");
  if (!entries.length) return null;
  return (
    <dl className="grid grid-cols-2 gap-x-6 gap-y-1.5 text-sm sm:grid-cols-3">
      {entries.map(([k, v]) => (
        <div key={k} className="grid">
          <dt className="text-xs text-muted-foreground">{(I.facts as Record<string, string>)[k] ?? k}</dt>
          <dd className="font-medium tabular-nums">{typeof v === "number" ? num(v) : String(v)}</dd>
        </div>
      ))}
    </dl>
  );
}

// What the test checked (permissions, domains, settings), with what is missing.
export function ChecksList({ checks }: { checks?: TestCheck[] }) {
  const list = (checks ?? []).filter((c) => I.checks[c.id]);
  if (!list.length) return null;
  const order = { error: 0, warn: 1, ok: 2 } as const;
  return (
    <ul className="grid gap-1.5 text-sm" data-testid="connection-checks">
      {[...list]
        .sort((a, b) => order[a.level] - order[b.level])
        .map((c, i) => (
          <li key={`${c.id}-${i}`} className="flex items-start gap-2">
            {c.level === "ok" ? (
              <Check className="mt-0.5 size-4 shrink-0 text-success" />
            ) : c.level === "warn" ? (
              <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" />
            ) : (
              <CircleAlert className="mt-0.5 size-4 shrink-0 text-destructive" />
            )}
            <span className={cn(c.level === "error" && "text-destructive")}>{fmt(I.checks[c.id], (c.vars ?? {}) as Record<string, string | number>)}</span>
          </li>
        ))}
    </ul>
  );
}

export function CapabilitiesList({ spec }: { spec: PlatformSpec }) {
  const c = spec.capabilities;
  const name = provider(spec.id).name;
  const items: { ok: boolean; text: string }[] = [
    { ok: c.readAudience !== "no", text: c.readAudience === "optional" ? I.capabilities.readAudienceOptional : I.capabilities.readAudience },
    { ok: c.readUnsubscribed, text: I.capabilities.readUnsubscribed },
    {
      ok: c.pastCampaigns !== "no",
      text: c.pastCampaigns === "html" ? I.capabilities.pastHtml : c.pastCampaigns === "text" ? I.capabilities.pastText : I.capabilities.pastNo,
    },
    {
      ok: true,
      text: fmt(c.send === "campaigns" ? I.capabilities.sendCampaigns : c.send === "direct" ? I.capabilities.sendDirect : I.capabilities.sendManual, { name }),
    },
    { ok: c.sendTest, text: I.capabilities.sendTest },
    c.delivery.tracking === "webhook"
      ? { ok: true, text: c.delivery.trackingNeedsSetting ? I.capabilities.statsWebhookSetting : I.capabilities.statsWebhook }
      : {
          ok: c.stats.length > 0,
          text: c.stats.length ? fmt(I.capabilities.stats, { list: c.stats.map((k) => t.stats.keys[k].toLowerCase()).join(", ") }) : I.capabilities.noStats,
        },
  ];
  return (
    <ul className="grid gap-1.5 text-sm">
      {items.map((it) => (
        <li key={it.text} className={cn("flex items-start gap-2", !it.ok && "text-muted-foreground")}>
          {it.ok ? <Check className="mt-0.5 size-4 shrink-0 text-success" /> : <X className="mt-0.5 size-4 shrink-0" />}
          {it.text}
        </li>
      ))}
    </ul>
  );
}

// Step-by-step guide: steps, links to the right provider pages, minimal permissions, note.
function Guide({ spec }: { spec: Spec }) {
  const p = provider(spec.id);
  if (!p.steps.length) return null;
  const links = (["key", "setup", "docs"] as const).filter((k) => spec.links?.[k]);
  return (
    <div className="grid gap-3 rounded-lg bg-muted/60 p-4" data-testid="connect-guide">
      <p className="flex items-center gap-2 text-sm font-medium">
        <KeyRound className="size-4" />
        {spec.fields.some((f) => f.type === "secret") ? I.howTo : I.howToSteps}
      </p>
      <ol className="grid list-decimal gap-1 pl-5 text-sm text-muted-foreground">
        {p.steps.map((s) => (
          <li key={s}>{fmt(s, { product: PRODUCT.name, productSlug: PRODUCT.slug })}</li>
        ))}
      </ol>
      {links.length > 0 && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
          {links.map((k) => (
            <a
              key={k}
              href={spec.links![k]}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex items-center gap-1 font-medium text-primary underline-offset-4 hover:underline"
            >
              {I.links[k]}
              <ExternalLink className="size-3.5" />
            </a>
          ))}
        </div>
      )}
      {p.permissions && (
        <p className="flex items-start gap-2 text-xs text-muted-foreground">
          <ShieldCheck className="mt-0.5 size-3.5 shrink-0" />
          <span>
            <span className="font-medium text-foreground">
              {I.permissions}
              {t.common.colon}
            </span>
            {p.permissions}
          </span>
        </p>
      )}
      {p.note && <p className="text-xs text-muted-foreground">{p.note}</p>}
    </div>
  );
}

function FieldInput({
  spec,
  field,
  value,
  onChange,
  secretSet,
  onFileName,
}: {
  spec: Spec;
  field: FieldSpec;
  value: string;
  onChange: (v: string) => void;
  secretSet: boolean;
  onFileName?: (name: string) => void;
}) {
  const label = provider(spec.id).fields[field.key] ?? field.key;
  const id = `f-${spec.id}-${field.key}`;
  if (field.type === "select")
    return (
      <Field label={label} htmlFor={id}>
        <Select
          id={id}
          value={value || field.default || ""}
          onValueChange={onChange}
          options={(field.options ?? []).map((o) => ({ value: o, label: o.replace(/^https:\/\//, "") }))}
        />
      </Field>
    );
  if (field.type === "textarea")
    return (
      <Field label={label} htmlFor={id}>
        <Textarea id={id} value={value} onChange={(e) => onChange(e.target.value)} rows={3} className="font-mono text-xs" />
      </Field>
    );
  if (field.type === "file")
    return (
      <Field label={label} htmlFor={id} hint={fmt(I.fileHint, csvCaps)}>
        <Input
          id={id}
          type="file"
          accept=".csv,text/csv"
          onChange={async (e) => {
            const f = e.target.files?.[0];
            if (!f) return;
            // Caps shown before the upload: a file that is too big is not sent (the server refuses it too).
            if (f.size > SOURCE_LIMITS.csv.maxBytes) {
              e.target.value = "";
              return void toast.error(fmt(I.fileTooBig, csvCaps));
            }
            const content = await readCsvFile(f);
            if (countLines(content) > SOURCE_LIMITS.csv.maxRows + 1) {
              e.target.value = "";
              return void toast.error(fmt(I.fileTooManyRows, csvCaps));
            }
            // The source takes the file name, not "Fichier CSV" (CSV file) for all of them.
            onFileName?.(f.name.replace(/\.[^.]+$/, ""));
            onChange(content);
          }}
        />
      </Field>
    );
  return (
    <Field label={label} htmlFor={id} hint={field.type === "secret" && secretSet ? I.secretSet : undefined}>
      <Input
        id={id}
        type={field.type === "secret" ? "password" : field.type === "number" ? "number" : "text"}
        autoComplete="off"
        value={value}
        placeholder={field.default ?? ""}
        onChange={(e) => onChange(e.target.value)}
      />
    </Field>
  );
}

// Caps of a CSV file, written in the field help (shared/config.ts).
const csvCaps = { rows: num(SOURCE_LIMITS.csv.maxRows), mb: String(Math.floor(SOURCE_LIMITS.csv.maxBytes / 1024 / 1024)) };

// Non-empty lines of a text, without splitting it into an array (a 200,000-line file).
function countLines(text: string): number {
  let n = 0;
  let start = 0;
  for (;;) {
    const i = text.indexOf("\n", start);
    const end = i < 0 ? text.length : i;
    if (text.slice(start, end).trim()) n++;
    if (i < 0) return n;
    start = i + 1;
  }
}

// Readable integration error: a required field is named by its label, never by its technical key.
function connectionError(spec: Spec, err: unknown): string {
  const code = err instanceof ApiError ? (err.code ?? "") : "";
  if (code.startsWith("requiredField:")) {
    const key = code.slice("requiredField:".length);
    return fmt(I.requiredField, { field: provider(spec.id).fields[key] ?? key });
  }
  return (err as Error).message;
}

// Help for choosing fields (MongoDB): readable collections and fields seen in a sample.
function DiscoverHelper({
  spec,
  config,
  connectionId,
  onAdd,
}: {
  spec: Spec;
  config: Record<string, string>;
  connectionId?: string;
  onAdd: (path: string) => void;
}) {
  const [busy, setBusy] = React.useState(false);
  const [found, setFound] = React.useState<Discovery | null>(null);
  const [error, setError] = React.useState("");
  return (
    <div className="grid gap-2">
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="w-fit"
        loading={busy}
        onClick={async () => {
          setBusy(true);
          setError("");
          try {
            setFound(await api.discoverConnection({ provider: spec.id, config, connectionId }));
          } catch (e) {
            setError(connectionError(spec, e));
          } finally {
            setBusy(false);
          }
        }}
      >
        {I.discover.run}
      </Button>
      {error && <p className="text-xs text-destructive">{error}</p>}
      {found && (
        <div className="grid gap-2 rounded-lg border p-3 text-xs">
          {found.collections.length > 0 && (
            <p>
              <span className="font-medium">
                {I.discover.collections}
                {t.common.colon}
              </span>
              <span className="text-muted-foreground">{found.collections.join(", ")}</span>
            </p>
          )}
          {found.fields.length > 0 && (
            <div className="grid gap-1">
              <span className="font-medium">{I.discover.fields}</span>
              <div className="flex max-h-40 flex-wrap gap-1.5 overflow-auto">
                {found.fields.map((f) => (
                  <button key={f.path} type="button" onClick={() => onAdd(f.path)} className="rounded-md border px-2 py-0.5 font-mono hover:bg-accent">
                    {f.path} <span className="text-muted-foreground">{fmt(I.discover.share, { p: Math.round(f.share * 100) })}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

type DialogMode = { kind: "connect" } | { kind: "replace"; connection: Connection } | { kind: "reconnect"; connection: Connection };

// Connecting an integration, replacing its key or reconnecting: guide, a test that says what is missing,
// advanced settings collapsed.
export function ConnectDialog({
  spec,
  open,
  onOpenChange,
  onConnected,
  mode = { kind: "connect" },
}: {
  spec: Spec | null;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onConnected: (c: Connection) => void;
  mode?: DialogMode;
}) {
  const [values, setValues] = React.useState<Record<string, string>>({});
  const [fileName, setFileName] = React.useState("");
  const [test, setTest] = React.useState<{ ok: true; facts: TestFacts } | { ok: false; error: string } | null>(null);
  const [testing, setTesting] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  // Workspace with example data: a real platform always removes them; for a source, the box is checked by default.
  const { account, refresh } = useSession();
  const [removeExample, setRemoveExample] = React.useState(true);
  const exampleHere = !!account?.exampleRemovable && mode.kind === "connect" && !!spec && !spec.example;
  const existing = mode.kind === "connect" ? null : mode.connection;
  React.useEffect(() => {
    // Non-secret settings taken from the existing integration; secrets stay empty (never sent back).
    const start: Record<string, string> = {};
    if (existing)
      for (const [k, v] of Object.entries(existing.fields)) if (typeof v === "string" && spec?.fields.find((f) => f.key === k)?.type !== "file") start[k] = v;
    setValues(start);
    setFileName("");
    setTest(null);
    setRemoveExample(true);
  }, [spec?.id, open, existing?.id]);
  if (!spec) return null;
  const p = provider(spec.id);
  const config = Object.fromEntries(spec.fields.map((f) => [f.key, values[f.key] ?? f.default ?? ""]));
  const basic = spec.fields.filter((f) => !f.advanced);
  const advanced = spec.fields.filter((f) => f.advanced);
  const title = mode.kind === "replace" ? I.replaceTitle : mode.kind === "reconnect" ? I.reconnectTitle : I.connectTitle;
  const field = (f: FieldSpec) => (
    <FieldInput
      key={f.key}
      spec={spec}
      field={f}
      value={values[f.key] ?? ""}
      onChange={(v) => setValues((s) => ({ ...s, [f.key]: v }))}
      secretSet={mode.kind === "replace" && existing?.fields[f.key] === true}
      onFileName={setFileName}
    />
  );
  const submit = async () => {
    if (mode.kind === "replace") {
      // Only filled-in fields are sent: a secret left empty is kept.
      const changed = Object.fromEntries(Object.entries(values).filter(([k, v]) => v !== "" || spec.fields.find((f) => f.key === k)?.type !== "secret"));
      return api.updateConnection(mode.connection.id, { config: changed });
    }
    if (mode.kind === "reconnect") return api.reconnectConnection(mode.connection.id, { config });
    return api.createConnection({
      provider: spec.id,
      label: fileName || p.name,
      config,
      ...(exampleHere ? { exampleData: removeExample ? "remove" : "keep" } : {}),
    });
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto">
        <DialogHeader>
          <div className="flex items-center gap-3">
            <ProviderMark id={spec.id} />
            <div className="grid gap-1">
              <DialogTitle>{fmt(title, { name: p.name })}</DialogTitle>
              <DialogDescription>{mode.kind === "replace" ? I.replaceHint : mode.kind === "reconnect" ? I.reconnectHint : p.tagline}</DialogDescription>
            </div>
          </div>
        </DialogHeader>
        <Guide spec={spec} />
        {spec.kind === "platform" && mode.kind === "connect" && <CapabilitiesList spec={spec} />}
        <form
          // Tool keys and passwords: never recorded nor captured by audience measurement.
          className={`grid gap-4 ${NO_CAPTURE}`}
          onSubmit={async (e) => {
            e.preventDefault();
            setSaving(true);
            try {
              const c = await submit();
              if (exampleHere && (spec.kind === "platform" || removeExample)) await refresh();
              onConnected(c);
              onOpenChange(false);
              toast.success(mode.kind === "replace" ? I.keyReplaced : `${p.name}${t.common.colon}${I.testOk.toLowerCase()}`);
            } catch (err) {
              setTest({ ok: false, error: connectionError(spec, err) });
            } finally {
              setSaving(false);
            }
          }}
        >
          {basic.map(field)}
          {spec.kind === "source" && spec.discover && (
            <DiscoverHelper
              spec={spec}
              config={config}
              connectionId={existing?.id}
              onAdd={(path) => {
                const key = path
                  .split(".")
                  .pop()!
                  .replace(/[^A-Za-z0-9_]/g, "_")
                  .toLowerCase();
                setValues((s) => ({ ...s, mapping: `${(s.mapping ?? "").trim()}${s.mapping?.trim() ? "\n" : ""}${key}=${path}` }));
              }}
            />
          )}
          {advanced.length > 0 && (
            <Collapsible className="group rounded-lg border px-4 py-3">
              <CollapsibleTrigger className="flex w-full cursor-pointer items-center gap-2 text-sm font-medium" data-testid="connect-advanced">
                <ChevronRight className="size-4 transition-transform group-data-[state=open]:rotate-90" />
                {I.advanced}
              </CollapsibleTrigger>
              <CollapsibleContent className="grid gap-4 pt-4">{advanced.map(field)}</CollapsibleContent>
            </Collapsible>
          )}
          {exampleHere && spec.kind === "platform" && (
            <Alert variant="warning" data-testid="example-platform-notice">
              <FlaskConical />
              <AlertDescription>{t.exampleData.platformNotice}</AlertDescription>
            </Alert>
          )}
          {exampleHere && spec.kind === "source" && (
            <label className="flex items-start gap-2 rounded-lg border px-4 py-3 text-sm">
              <Checkbox
                className="mt-0.5"
                checked={removeExample}
                onCheckedChange={(on) => setRemoveExample(on === true)}
                data-testid="example-remove-on-connect"
              />
              <span className="grid gap-0.5">
                <span className="font-medium">{t.exampleData.sourceCheckbox}</span>
                <span className="text-xs text-muted-foreground">{t.exampleData.sourceCheckboxHint}</span>
              </span>
            </label>
          )}
          {test?.ok === true && (
            <Alert variant="success">
              <Check />
              <AlertDescription className="grid gap-3">
                <span className="font-medium">{I.testOk}</span>
                <FactsList facts={test.facts} />
              </AlertDescription>
            </Alert>
          )}
          {test?.ok === true && test.facts.checks?.length ? (
            <div className="grid gap-2 rounded-lg border p-4">
              <p className="text-xs font-medium text-muted-foreground">{I.checksTitle}</p>
              <ChecksList checks={test.facts.checks} />
            </div>
          ) : null}
          {test?.ok === false && (
            <Alert variant="destructive">
              <CircleAlert />
              <AlertDescription>{test.error}</AlertDescription>
            </Alert>
          )}
          <DialogFooter>
            {spec.fields.length > 0 && mode.kind === "connect" && (
              <Button
                type="button"
                variant="outline"
                loading={testing}
                onClick={async () => {
                  setTesting(true);
                  try {
                    setTest(await api.testConnection({ provider: spec.id, config }));
                  } catch (err) {
                    setTest({ ok: false, error: connectionError(spec, err) });
                  } finally {
                    setTesting(false);
                  }
                }}
              >
                {testing ? I.testing : I.test}
              </Button>
            )}
            <Button type="submit" loading={saving} data-testid="connect-submit">
              {mode.kind === "replace" ? I.saveKey : mode.kind === "reconnect" ? I.reconnect : I.save}
            </Button>
          </DialogFooter>
          {saving && (
            <p className="text-xs text-muted-foreground" data-testid="connect-patience">
              {I.importPatience}
            </p>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------- Upcoming integrations: "Me prévenir" (notify me) ----------
