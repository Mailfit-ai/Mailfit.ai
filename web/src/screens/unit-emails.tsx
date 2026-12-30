import * as React from "react";
import { ArrowLeft, MoreHorizontal, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  ErrorState,
  Field,
  Input,
  PageHeader,
  Select,
  Skeleton,
  Switch,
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
  Textarea,
} from "../components/ui";
import { EmailPreview } from "../components/preview";
import { EmailViewer, type ViewerTarget } from "../components/email-viewer";
import { HtmlTab } from "./editor-preview";
import { cn } from "../lib/utils";
import { useConfirm } from "../components/confirm";
import { useData, useSession } from "../lib/session";
import { Link, navigate, PATHS } from "../lib/router";
import { automationApi, parsePairs, type AutomationState, type UnitTemplate, type UnitTemplateDetail, type VariableDef } from "../lib/automation";
import { fmt, formatDate, num, plural, t } from "../i18n";
import { API, AUTOMATION, VARIABLE_TYPES, type TemplateKind, type VariableType } from "../../../shared/config";
import { CodeBlock } from "../components/copy";
import { ConnectSending, CreateEmail, CreateEmailButton, EmptyUnitEmails, KindChoice } from "./unit-emails-create";
import { PersonalizationMonthCard, PersonalizationTab, PersonalizedShare, TraceDialog } from "./unit-emails-personalization";

// Transactional emails ("automation" feature): emails frozen from a newsletter (one version per group), sent to one person
// through the API, the MCP or a workflow. The list, and an email's page: the email itself first (viewer, "See as"),
// what it is for, when it goes out and to whom; then adapting it to each person, sending it, its results; variables,
// HTML code and history under "Advanced".

const U = () => t.automation;

function AutomationBanners({ state, onResumed }: { state: AutomationState | null; onResumed: () => void }) {
  const { account } = useSession();
  if (!state) return null;
  const owner = account?.role === "owner";
  return (
    <div className="grid gap-3">
      {!state.direct && <ConnectSending />}
      {state.paused && (
        <Alert variant="destructive" data-testid="automation-paused">
          <AlertTitle>{U().paused.title}</AlertTitle>
          <AlertDescription className="grid gap-2">
            <span>{state.detail}</span>
            {owner ? (
              <span>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={async () => {
                    await automationApi.resume();
                    toast.success(U().paused.resumed);
                    onResumed();
                  }}
                >
                  {U().paused.resume}
                </Button>
              </span>
            ) : (
              <span>{U().paused.ownerOnly}</span>
            )}
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}

function MonthCounts({ state }: { state: AutomationState }) {
  const months = [...new Set(state.counts.map((c) => c.month))];
  if (!months.length) return null;
  const sum = (m: string, sources: string[]) => state.counts.filter((c) => c.month === m && sources.includes(c.source)).reduce((a, c) => a + c.n, 0);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{U().unit.monthTitle}</CardTitle>
        <CardDescription>{U().unit.monthHint}</CardDescription>
      </CardHeader>
      <CardContent>
        <Table>
          <THead>
            <TR>
              <TH>{U().unit.colMonth}</TH>
              <TH className="text-right">{U().unit.colUnit}</TH>
              <TH className="text-right">{U().unit.colWorkflow}</TH>
            </TR>
          </THead>
          <TBody>
            {months.map((m) => (
              <TR key={m}>
                <TD className="font-mono text-xs">{m}</TD>
                <TD className="text-right tabular-nums">{num(sum(m, ["api", "mcp", "interface"]))}</TD>
                <TD className="text-right tabular-nums">{num(sum(m, ["workflow"]))}</TD>
              </TR>
            ))}
          </TBody>
        </Table>
      </CardContent>
    </Card>
  );
}

export function UnitEmailsScreen() {
  const list = useData(() => automationApi.list());
  const state = useData(() => automationApi.state());
  const [creating, setCreating] = React.useState(false);
  return (
    <div className="mx-auto grid max-w-6xl grid-cols-[minmax(0,1fr)] gap-6 px-4 py-6 sm:px-8 sm:py-8" data-testid="unit-emails">
      <PageHeader title={U().unit.title} description={U().unit.description} actions={<CreateEmailButton onClick={() => setCreating(true)} />} />
      <CreateEmail
        candidates={list.data?.candidates ?? []}
        direct={list.data?.direct ?? true}
        open={creating}
        onOpenChange={setCreating}
        onCreated={(id) => {
          setCreating(false);
          navigate(PATHS.unitEmail(id));
        }}
      />
      <AutomationBanners state={state.data} onResumed={() => void state.reload()} />
      {list.error ? (
        <ErrorState message={list.error} onRetry={() => void list.reload()} retryLabel={t.common.retry} />
      ) : !list.data ? (
        <Skeleton className="h-40" />
      ) : !list.data.data.length ? (
        <EmptyUnitEmails onCreate={() => setCreating(true)} />
      ) : (
        <Card>
          <CardContent className="overflow-x-auto pt-6">
            <Table>
              <THead>
                <TR>
                  <TH>{U().unit.colName}</TH>
                  <TH>{U().unit.colKind}</TH>
                  <TH className="text-right">{U().unit.colVersions}</TH>
                  <TH className="text-right">{U().unit.colRevision}</TH>
                  <TH>{U().unit.colCreated}</TH>
                </TR>
              </THead>
              <TBody>
                {list.data.data.map((m) => (
                  <TR key={m.id} className={m.archived ? "cursor-pointer opacity-60" : "cursor-pointer"} onClick={() => navigate(PATHS.unitEmail(m.id))}>
                    <TD className="font-medium">
                      <span className="flex flex-wrap items-center gap-2">
                        {m.name}
                        {m.archived && <Badge variant="outline">{U().unit.archived}</Badge>}
                        {m.unknownTags.length > 0 && <Badge variant="destructive">{U().unit.invalid}</Badge>}
                      </span>
                    </TD>
                    <TD>
                      <Badge variant="secondary">{U().kinds[m.kind]}</Badge>
                    </TD>
                    <TD className="text-right tabular-nums">{m.versions.length}</TD>
                    <TD className="text-right tabular-nums">{m.revision}</TD>
                    <TD className="whitespace-nowrap">{formatDate(m.createdAt, false)}</TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </CardContent>
        </Card>
      )}
      {state.data?.personalization && <PersonalizationMonthCard month={state.data.personalization} />}
      {state.data && <MonthCounts state={state.data} />}
    </div>
  );
}

// ---------- A template's detail page ----------

const emptyVar = (): VariableDef => ({ name: "", type: "text", required: false, example: "", fallback: "" });

function SettingsTab({ m, onSaved }: { m: UnitTemplate; onSaved: (m: UnitTemplate) => void }) {
  const [name, setName] = React.useState(m.name);
  const [kind, setKind] = React.useState<TemplateKind>(m.kind);
  const [vars, setVars] = React.useState<VariableDef[]>(m.variables);
  const [domains, setDomains] = React.useState(m.allowedDomains.join("\n"));
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const confirm = useConfirm();
  const set = (i: number, patch: Partial<VariableDef>) => setVars((cur) => cur.map((v, j) => (j === i ? { ...v, ...patch } : v)));
  return (
    <Card>
      <CardContent className="grid gap-5 pt-6">
        <Field label={U().unit.name} htmlFor="unit-edit-name">
          <Input id="unit-edit-name" value={name} maxLength={API.modelNameChars} onChange={(e) => setName(e.target.value)} />
        </Field>
        <KindChoice value={kind} onChange={setKind} />
        {kind !== m.kind && <p className="text-sm text-warning">{U().detail.kindChange}</p>}
        <div className="grid gap-2">
          <p className="text-sm font-medium">{U().detail.variables}</p>
          <p className="text-sm text-muted-foreground">{U().detail.variablesHint}</p>
          {vars.map((v, i) => (
            <div key={i} className="grid grid-cols-1 gap-2 rounded-md border p-3 sm:grid-cols-[1fr_1fr_9rem_1fr_1fr_auto_auto] sm:items-end">
              <Field label={U().detail.varLabel} htmlFor={`var-label-${i}`}>
                <Input
                  id={`var-label-${i}`}
                  value={v.label ?? ""}
                  maxLength={AUTOMATION.variables.labelChars}
                  placeholder={U().detail.varLabelPlaceholder}
                  onChange={(e) => set(i, { label: e.target.value || undefined })}
                />
              </Field>
              <Field label={U().detail.varName} htmlFor={`var-name-${i}`}>
                <Input
                  id={`var-name-${i}`}
                  value={v.name}
                  maxLength={AUTOMATION.variables.nameChars}
                  onChange={(e) => set(i, { name: e.target.value.toLowerCase() })}
                />
              </Field>
              <Field label={U().detail.varType} htmlFor={`var-type-${i}`}>
                <Select
                  id={`var-type-${i}`}
                  value={v.type}
                  onValueChange={(x) => set(i, { type: x as VariableType })}
                  options={VARIABLE_TYPES.map((x) => ({ value: x, label: U().variableTypes[x] }))}
                />
              </Field>
              <Field label={U().detail.varExample} htmlFor={`var-ex-${i}`}>
                <Input id={`var-ex-${i}`} value={v.example} onChange={(e) => set(i, { example: e.target.value })} />
              </Field>
              <Field label={U().detail.varFallback} htmlFor={`var-fb-${i}`}>
                <Input id={`var-fb-${i}`} value={v.fallback} onChange={(e) => set(i, { fallback: e.target.value })} />
              </Field>
              <label className="flex items-center gap-2 pb-2 text-sm">
                <Switch checked={v.required} onCheckedChange={(c) => set(i, { required: c })} aria-label={U().detail.varRequired} />
                {U().detail.varRequired}
              </label>
              <Button variant="ghost" size="icon" aria-label={U().detail.removeVariable} onClick={() => setVars((cur) => cur.filter((_, j) => j !== i))}>
                <Trash2 />
              </Button>
              {v.type === "amount" && (
                <div className="sm:col-span-full">
                  <Field label={U().detail.varCurrency} htmlFor={`var-cur-${i}`}>
                    <Input
                      id={`var-cur-${i}`}
                      className="w-28 font-mono"
                      maxLength={3}
                      placeholder={AUTOMATION.variables.defaultCurrency}
                      value={v.currency ?? ""}
                      onChange={(e) => set(i, { currency: e.target.value.toUpperCase() || undefined })}
                    />
                  </Field>
                </div>
              )}
            </div>
          ))}
          <span>
            <Button variant="outline" size="sm" onClick={() => setVars((cur) => [...cur, emptyVar()])} disabled={vars.length >= AUTOMATION.variables.max}>
              <Plus /> {U().detail.addVariable}
            </Button>
          </span>
        </div>
        <Field label={U().detail.domains} hint={U().detail.domainsHint} htmlFor="unit-domains">
          <Textarea id="unit-domains" rows={3} value={domains} placeholder={U().detail.domainsPlaceholder} onChange={(e) => setDomains(e.target.value)} />
        </Field>
        {error && <p className="text-sm text-destructive">{error}</p>}
        <div className="flex flex-wrap justify-between gap-2">
          <Button
            variant="outline"
            disabled={m.archived}
            onClick={() =>
              void confirm.ask({
                title: fmt(U().detail.archiveTitle, { name: m.name }),
                description: U().detail.archiveHint,
                confirmLabel: U().detail.archive,
                destructive: true,
                action: async () => {
                  onSaved(await automationApi.archive(m.id));
                  toast.success(U().detail.archivedToast);
                },
              })
            }
          >
            {U().detail.archive}
          </Button>
          <Button
            loading={busy}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try {
                const up = await automationApi.update(m.id, {
                  name,
                  kind,
                  variables: vars.filter((v) => v.name),
                  allowedDomains: domains.split(/[\s,;]+/).filter(Boolean),
                });
                toast.success(fmt(U().detail.saved, { n: up.revision }));
                onSaved(up);
              } catch (err) {
                setError((err as Error).message);
              } finally {
                setBusy(false);
              }
            }}
            data-testid="unit-save"
          >
            {U().detail.save}
          </Button>
        </div>
      </CardContent>
      {confirm.element}
    </Card>
  );
}

function TryTab({ m }: { m: UnitTemplate }) {
  const [email, setEmail] = React.useState("");
  const [traits, setTraits] = React.useState("");
  const [vars, setVars] = React.useState<Record<string, string>>(() => Object.fromEntries(m.variables.map((v) => [v.name, v.example])));
  const [result, setResult] = React.useState<Awaited<ReturnType<typeof automationApi.tryWith>> | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const body = () => ({
    email: email || undefined,
    traits: parsePairs(traits),
    variables: Object.fromEntries(Object.entries(vars).filter(([, v]) => v !== "")),
  });
  return (
    <div className="grid gap-4 lg:grid-cols-[22rem_1fr]">
      <Card>
        <CardContent className="grid gap-4 pt-6">
          <Field label={U().detail.tryEmail} hint={U().detail.tryEmailHint} htmlFor="try-email">
            <Input id="try-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
          </Field>
          <Field label={U().detail.tryTraits} hint={U().detail.tryTraitsHint} htmlFor="try-traits">
            <Textarea id="try-traits" rows={3} value={traits} onChange={(e) => setTraits(e.target.value)} />
          </Field>
          {m.variables.length > 0 && (
            <div className="grid gap-2">
              <p className="text-sm font-medium">{U().detail.tryVariables}</p>
              {m.variables.map((v) => (
                <Field key={v.name} label={v.label || v.name} htmlFor={`try-var-${v.name}`}>
                  <Input id={`try-var-${v.name}`} value={vars[v.name] ?? ""} onChange={(e) => setVars((cur) => ({ ...cur, [v.name]: e.target.value }))} />
                </Field>
              ))}
            </div>
          )}
          {error && <p className="text-sm text-destructive">{error}</p>}
          <div className="flex flex-wrap gap-2">
            <Button
              loading={busy}
              onClick={async () => {
                setBusy(true);
                setError(null);
                try {
                  setResult(await automationApi.tryWith(m.id, body()));
                } catch (err) {
                  setResult(null);
                  setError((err as Error).message);
                } finally {
                  setBusy(false);
                }
              }}
              data-testid="unit-try"
            >
              {U().detail.tryRun}
            </Button>
            <Button
              variant="outline"
              disabled={!result}
              onClick={async () => {
                try {
                  const r = await automationApi.sendTest(m.id, body());
                  toast.success(fmt(U().detail.trySent, { email: r.to }));
                } catch (err) {
                  setError((err as Error).message);
                }
              }}
            >
              {U().detail.trySendMe}
            </Button>
          </div>
        </CardContent>
      </Card>
      {result && (
        <Card className="min-w-0">
          <CardContent className="grid gap-3 pt-6" data-testid="unit-try-result">
            <dl className="grid gap-1 text-sm">
              <div className="flex flex-wrap gap-2">
                <dt className="text-muted-foreground">{U().detail.chosen}</dt>
                <dd className="font-medium">{result.version.name}</dd>
              </div>
              <div className="flex flex-wrap gap-2">
                <dt className="text-muted-foreground">{U().detail.reason}</dt>
                <dd>{result.version.reason}</dd>
              </div>
              <div className="flex flex-wrap gap-2">
                <dt className="text-muted-foreground">{U().detail.subject}</dt>
                <dd>{result.subject}</dd>
              </div>
            </dl>
            <EmailPreview html={result.html} device="desktop" title={result.version.name} className="h-[60vh]" />
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function ResultsTab({ m }: { m: UnitTemplate }) {
  const res = useData(() => automationApi.results(m.id), [m.id]);
  const [q, setQ] = React.useState("");
  const log = useData(() => automationApi.log(m.id, q), [m.id, q]);
  const [trace, setTrace] = React.useState<string | null>(null);
  const D = U().detail;
  const totals: [string, string][] = [
    ["sent", D.sent],
    ["failed", D.failed],
    ["opened", D.opened],
    ["clicked", D.clicked],
    ["bounced", D.bounced],
  ];
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      {res.data && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{D.results}</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-4">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-6">
              {totals.map(([k, label]) => (
                <div key={k} className="rounded-md border p-3">
                  <p className="text-xs text-muted-foreground">{label}</p>
                  <p className="text-xl font-semibold tabular-nums">{num(res.data!.totals[k] ?? 0)}</p>
                </div>
              ))}
              {res.data.personalization && <PersonalizedShare counts={res.data.personalization} />}
            </div>
            <p className="text-sm font-medium">{D.perVersion}</p>
            <div className="overflow-x-auto">
              <Table>
                <THead>
                  <TR>
                    <TH>{D.colVersion}</TH>
                    {totals.map(([k, label]) => (
                      <TH key={k} className="text-right">
                        {label}
                      </TH>
                    ))}
                  </TR>
                </THead>
                <TBody>
                  {res.data.versions.map((v) => (
                    <TR key={v.cohortId}>
                      <TD className="font-medium">{v.name}</TD>
                      {totals.map(([k]) => (
                        <TD key={k} className="text-right tabular-nums">
                          {num((k === "sent" || k === "failed" ? v.sends[k] : v.events[k]) ?? 0)}
                        </TD>
                      ))}
                    </TR>
                  ))}
                </TBody>
              </Table>
            </div>
          </CardContent>
        </Card>
      )}
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
          <CardTitle className="text-base">{D.log}</CardTitle>
          <Input className="max-w-xs" value={q} placeholder={D.logSearch} aria-label={D.logSearch} onChange={(e) => setQ(e.target.value)} />
        </CardHeader>
        <CardContent className="overflow-x-auto">
          {!log.data ? (
            <Skeleton className="h-24" />
          ) : !log.data.data.length ? (
            <p className="text-sm text-muted-foreground">{D.logEmpty}</p>
          ) : (
            <Table>
              <THead>
                <TR>
                  <TH>{D.colDate}</TH>
                  <TH>{D.colEmail}</TH>
                  <TH>{D.colVersion}</TH>
                  <TH>{D.colReason}</TH>
                  <TH>{D.colSource}</TH>
                  <TH>{D.colKey}</TH>
                  <TH>{D.colIp}</TH>
                  <TH>{D.colStatus}</TH>
                  <TH>{D.colPersonalized}</TH>
                </TR>
              </THead>
              <TBody>
                {log.data.data.map((r) => (
                  <TR key={r.id}>
                    <TD className="whitespace-nowrap">{formatDate(r.createdAt)}</TD>
                    <TD>{r.email}</TD>
                    <TD>{r.cohortName}</TD>
                    <TD className="min-w-48 text-muted-foreground">{r.reason}</TD>
                    <TD>
                      <Badge variant="secondary">{U().sources[r.source] ?? r.source}</Badge>
                    </TD>
                    <TD>{r.keyName}</TD>
                    <TD className="font-mono text-xs">{r.ip}</TD>
                    <TD>
                      <Badge variant={r.status === "sent" ? "secondary" : "outline"}>{U().statuses[r.status] ?? r.status}</Badge>
                    </TD>
                    <TD>
                      {r.personalization && (
                        <Button variant="ghost" size="sm" onClick={() => setTrace(r.id)} data-testid="pz-log-view">
                          {r.personalization.personalized ? U().pz.personalized : U().pz.fallback}
                        </Button>
                      )}
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>
      <TraceDialog sendId={trace} onClose={() => setTrace(null)} variables={m.variables} />
    </div>
  );
}

const CODE_LANGS = [
  { id: "curl", label: "cURL" },
  { id: "node", label: "Node.js" },
  { id: "python", label: "Python" },
] as const;

// Call examples: template id and declared variables (example values).
function snippets(apiUrl: string, m: Pick<UnitTemplate, "id" | "variables">, keyLabel: string) {
  const url = `${apiUrl}/templates/${m.id}/send`;
  const variables = Object.fromEntries(m.variables.map((v) => [v.name, v.example || v.name]));
  const body = { email: AUTOMATION.codeSample.email, variables };
  const json = JSON.stringify(body, null, 2);
  const curl = `curl -X POST ${url} \\\n  -H "Authorization: Bearer ${keyLabel}" \\\n  -H "Content-Type: application/json" \\\n  -H "Idempotency-Key: ${AUTOMATION.codeSample.idempotencyKey}" \\\n  -d '${JSON.stringify(body)}'`;
  const node = `await fetch("${url}", {\n  method: "POST",\n  headers: {\n    Authorization: \`Bearer \${process.env.MAILFIT_KEY}\`,\n    "Content-Type": "application/json",\n    "Idempotency-Key": "${AUTOMATION.codeSample.idempotencyKey}",\n  },\n  body: JSON.stringify(${json.replace(/\n/g, "\n  ")}),\n});`;
  const python = `import os, requests\n\nrequests.post(\n    "${url}",\n    headers={\n        "Authorization": f"Bearer {os.environ['MAILFIT_KEY']}",\n        "Idempotency-Key": "${AUTOMATION.codeSample.idempotencyKey}",\n    },\n    json=${json.replace(/\n/g, "\n    ")},\n)`;
  return { curl, node, python };
}

function CodeTab({ m }: { m: UnitTemplate }) {
  const { meta } = useSession();
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  const s = snippets(meta?.apiUrl ?? `${origin}${API.basePath}`, m, t.apiMcp.yourKey);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{U().detail.codeTitle}</CardTitle>
        <CardDescription>{U().detail.codeHint}</CardDescription>
      </CardHeader>
      <CardContent>
        <Tabs defaultValue="curl">
          <TabsList>
            {CODE_LANGS.map((l) => (
              <TabsTrigger key={l.id} value={l.id}>
                {l.label}
              </TabsTrigger>
            ))}
          </TabsList>
          {CODE_LANGS.map((l) => (
            <TabsContent key={l.id} value={l.id}>
              <CodeBlock code={s[l.id]} />
            </TabsContent>
          ))}
        </Tabs>
      </CardContent>
    </Card>
  );
}

function RevisionsTab({ m }: { m: UnitTemplate }) {
  const revs = useData(() => automationApi.revisions(m.id), [m.id, m.revision]);
  if (!revs.data) return <Skeleton className="h-24" />;
  if (!revs.data.length) return <p className="text-sm text-muted-foreground">{U().detail.revisionsEmpty}</p>;
  return (
    <Card>
      <CardContent className="pt-6">
        <Table>
          <TBody>
            {revs.data.map((r) => (
              <TR key={r.revision}>
                <TD className="font-medium">{fmt(U().detail.revision, { n: r.revision })}</TD>
                <TD className="text-muted-foreground">{U().detail.revisionNotes[r.note ?? ""] ?? r.note}</TD>
                <TD className="whitespace-nowrap">{formatDate(r.createdAt)}</TD>
              </TR>
            ))}
          </TBody>
        </Table>
      </CardContent>
    </Card>
  );
}

// What the email is for, when it goes out and to whom: the left column of the page, in the order a newcomer asks.
function About({
  m,
  cohortId,
  onGroup,
  onTab,
}: {
  m: UnitTemplateDetail;
  cohortId: string;
  onGroup: (cohortId: string) => void;
  onTab: (tab: string) => void;
}) {
  const D = U().detail;
  const open = Object.values(m.personalization.blocks).reduce((n, l) => n + l.length, 0) + (m.personalization.subject ? 1 : 0);
  return (
    <Card className="content-start" data-testid="unit-about">
      <CardContent className="grid gap-5 pt-6 text-sm">
        <section className="grid gap-1.5">
          <h2 className="font-medium">{D.briefTitle}</h2>
          <p className="whitespace-pre-line text-muted-foreground" data-testid="unit-brief-text">
            {m.brief || D.briefNone}
          </p>
        </section>
        <section className="grid gap-1.5">
          <h2 className="font-medium">{D.whenTitle}</h2>
          <p className="flex flex-wrap items-center gap-x-2 text-muted-foreground">
            {D.whenApi}
            <Button variant="link" size="sm" className="h-auto p-0" onClick={() => onTab("send")}>
              {D.whenApiLink}
            </Button>
          </p>
          {m.workflows.length ? (
            <ul className="grid gap-1">
              {m.workflows.map((w) => (
                <li key={w.id} className="flex flex-wrap items-center gap-2">
                  <span className="text-muted-foreground">{D.whenWorkflow}</span>
                  <Link to={PATHS.workflow(w.id)} className="font-medium underline-offset-2 hover:underline" data-testid="unit-workflow-link">
                    {w.name}
                  </Link>
                  <Badge variant={w.status === "active" ? "default" : "outline"}>{(U().wf.statuses as Record<string, string>)[w.status] ?? w.status}</Badge>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground">{D.whenNoWorkflow}</p>
          )}
        </section>
        <section className="grid gap-1.5">
          <h2 className="font-medium">{D.whoTitle}</h2>
          <p className="text-muted-foreground">{D.whoHint}</p>
          <ul className="grid gap-1" data-testid="unit-groups">
            {m.versions.map((v) => (
              <li key={v.cohortId}>
                <button
                  type="button"
                  onClick={() => onGroup(v.cohortId)}
                  className={cn(
                    "grid w-full gap-0.5 rounded-md border px-3 py-2 text-left transition-colors hover:bg-accent",
                    v.cohortId === cohortId && "border-brand bg-brand-soft",
                  )}
                >
                  <span className="font-medium">{v.name}</span>
                  <span className="text-xs text-muted-foreground">{v.rule}</span>
                </button>
              </li>
            ))}
          </ul>
          <p className="pt-1 text-muted-foreground">
            <Badge variant="secondary" className="mr-2">
              {U().kinds[m.kind]}
            </Badge>
            {U().kindHints[m.kind]}
          </p>
        </section>
        <section className="grid gap-1.5">
          <h2 className="font-medium">{D.adaptTitle}</h2>
          <p className="flex flex-wrap items-center gap-x-2 text-muted-foreground">
            {m.personalization.enabled ? plural(open, D.adaptOn) : D.adaptOff}
            <Button variant="link" size="sm" className="h-auto p-0" onClick={() => onTab("personalization")}>
              {D.adaptLink}
            </Button>
          </p>
        </section>
      </CardContent>
    </Card>
  );
}

// The HTML as it leaves, for the group shown.
function HtmlCode({ id, cohortId }: { id: string; cohortId: string }) {
  const v = useData(() => automationApi.view(id, { cohortId, plain: true }), [id, cohortId]);
  return v.data ? (
    <div className="h-[70vh]">
      <HtmlTab html={v.data.html} />
    </div>
  ) : (
    <Skeleton className="h-64" />
  );
}

const MAIN_TABS = ["email", "personalization", "send", "results"] as const;
const ADVANCED_TABS = ["settings", "html", "revisions"] as const;

export function UnitEmailScreen({ id }: { id: string }) {
  const m = useData(() => automationApi.get(id), [id]);
  const state = useData(() => automationApi.state());
  const [tab, setTab] = React.useState<string>("email");
  const [target, setTarget] = React.useState<ViewerTarget | null>(null);
  const D = U().detail;
  if (m.error) return <ErrorState message={m.error} onRetry={() => void m.reload()} retryLabel={t.common.retry} />;
  if (!m.data) return <Skeleton className="h-64" />;
  const tpl = m.data;
  const saved = (x: UnitTemplate) => m.setData({ ...tpl, ...x });
  const see = target ?? { cohortId: tpl.versions[0]?.cohortId ?? "", email: null };
  const advanced = (ADVANCED_TABS as readonly string[]).includes(tab);
  return (
    <div className="mx-auto grid max-w-7xl grid-cols-[minmax(0,1fr)] gap-4 px-4 py-6 sm:px-8 sm:py-8" data-testid="unit-email">
      <PageHeader
        title={tpl.name}
        back={
          <button
            type="button"
            className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
            onClick={() => navigate(PATHS.unitEmails)}
          >
            <ArrowLeft className="size-4" /> {U().unit.back}
          </button>
        }
        actions={tpl.archived ? <Badge variant="outline">{U().unit.archived}</Badge> : undefined}
      />
      <AutomationBanners state={state.data} onResumed={() => void state.reload()} />
      {tpl.unknownTags.length > 0 && (
        <Alert variant="destructive">
          <AlertDescription>{fmt(D.unknownTags, { tags: tpl.unknownTags.join(", ") })}</AlertDescription>
        </Alert>
      )}
      <div className={cn("grid grid-cols-[minmax(0,1fr)] gap-6", tab !== "personalization" && "lg:grid-cols-[20rem_minmax(0,1fr)]")}>
        <div className={cn("order-2 lg:order-1", tab === "personalization" && "hidden")}>
          <About
            m={tpl}
            cohortId={see.cohortId}
            onGroup={(cohortId) => {
              setTarget({ cohortId, email: null });
              setTab("email");
            }}
            onTab={setTab}
          />
        </div>
        <Tabs value={tab} onValueChange={setTab} className="order-1 min-w-0 lg:order-2">
          <div className="flex flex-wrap items-center gap-2">
            <TabsList className="max-w-full justify-start overflow-x-auto">
              {MAIN_TABS.map((k) => (
                <TabsTrigger key={k} value={k} data-testid={`unit-tab-${k}`}>
                  {D.tabs[k]}
                </TabsTrigger>
              ))}
            </TabsList>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant={advanced ? "secondary" : "ghost"} size="sm" className="ml-auto" data-testid="unit-advanced">
                  <MoreHorizontal /> {advanced ? D.advancedTabs[tab as (typeof ADVANCED_TABS)[number]] : D.advanced}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {ADVANCED_TABS.map((k) => (
                  <DropdownMenuItem key={k} onSelect={() => setTab(k)} data-testid={`unit-advanced-${k}`}>
                    {D.advancedTabs[k]}
                    {k === "revisions" && <span className="ml-auto pl-3 text-xs text-muted-foreground">{fmt(D.revision, { n: tpl.revision })}</span>}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          <TabsContent value="email">
            <Card>
              <CardContent className="pt-6">
                <EmailViewer templateId={tpl.id} groups={tpl.versions} target={see} onTarget={setTarget} />
              </CardContent>
            </Card>
          </TabsContent>
          <TabsContent value="personalization">
            <PersonalizationTab m={tpl} onSaved={saved} target={see} onTarget={setTarget} />
          </TabsContent>
          <TabsContent value="send" className="grid gap-4">
            <CodeTab m={tpl} />
            <TryTab key={tpl.revision} m={tpl} />
          </TabsContent>
          <TabsContent value="results">
            <ResultsTab m={tpl} />
          </TabsContent>
          <TabsContent value="settings">
            <SettingsTab key={tpl.revision} m={tpl} onSaved={saved} />
          </TabsContent>
          <TabsContent value="html">
            <HtmlCode id={tpl.id} cohortId={see.cohortId} />
          </TabsContent>
          <TabsContent value="revisions">
            <RevisionsTab m={tpl} />
          </TabsContent>
        </Tabs>
      </div>
    </div>
  );
}
