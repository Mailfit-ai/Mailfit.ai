import { NO_CAPTURE } from "../lib/analytics";
import * as React from "react";
import { KeyRound, Plus } from "lucide-react";
import { toast } from "sonner";
import {
  Checkbox,
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  ErrorState,
  Field,
  Input,
  Skeleton,
  Table,
  Textarea,
  TBody,
  TD,
  TH,
  THead,
  TR,
} from "../components/ui";
import { useConfirm } from "../components/confirm";
import { call } from "../lib/api";
import { automationApi } from "../lib/automation";
import { useEditionAllows } from "../lib/edition";
import { useData, useSession } from "../lib/session";
import { fmt, formatDate, t } from "../i18n";
import { API, API_SCOPES, PRODUCT, openapiUrlOf, type ApiScope } from "../../../shared/config";
import { CodeBlock } from "../components/copy";

// Internal permission of an OpenAPI public name (read, write, send, templates), for its translated label. "read or
// templates": each one translated.
const scopeOfPublic = (name: string): ApiScope => API_SCOPES.find((s) => API.publicScopes[s] === name) ?? (name as ApiScope);
const scopeLabel = (name: string) =>
  name
    .split(" or ")
    .map((n) => A.scope[scopeOfPublic(n)] ?? n)
    .join(" / ");

// API and MCP: Settings > API and MCP tab. Keys (created, shown once, revoked), first call,
// MCP setup, list of routes read from the OpenAPI documentation served by the server.

const A = t.apiMcp;

interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  scopes: ApiScope[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  templateIds: string[] | null;
  allowedIps: string[] | null;
}

const keysApi = {
  list: () => call<ApiKey[]>("GET", "/api-keys"),
  create: (name: string, scopes: ApiScope[], restrictions: { templateIds?: string[]; allowedIps?: string[] } = {}) =>
    call<ApiKey & { key: string }>("POST", "/api-keys", { name, scopes, ...restrictions }),
  revoke: (id: string) => call("DELETE", `/api-keys/${id}`),
};

interface OpenApiDoc {
  paths: Record<string, Record<string, { summary: string; tags: string[]; "x-mailfit-scope": string }>>;
}

// The organization's documentation: routes of gated features are there only if it has them.
async function loadRoutes() {
  const doc = await call<OpenApiDoc>("GET", "/api-docs");
  return Object.entries(doc.paths).flatMap(([path, ops]) =>
    Object.entries(ops).map(([method, op]) => ({ method: method.toUpperCase(), path, summary: op.summary, tag: op.tags[0], scope: op["x-mailfit-scope"] })),
  );
}

// Permissions offered: those of gated features only if the organization has them.
function useScopes(): ApiScope[] {
  const { account } = useSession();
  return API_SCOPES.filter((s) => {
    const f = API.featureScopes[s];
    return !f || !!account?.features?.includes(f);
  });
}

function Restrictions({
  templateIds,
  setTemplateIds,
  ips,
  setIps,
}: {
  templateIds: string[];
  setTemplateIds: (v: string[]) => void;
  ips: string;
  setIps: (v: string) => void;
}) {
  const K = t.automation.keys;
  const list = useData(() => automationApi.list());
  const templates = (list.data?.data ?? []).filter((m) => !m.archived);
  return (
    <fieldset className="grid gap-3">
      <legend className="mb-1 text-sm font-medium">{K.restrictions}</legend>
      {templates.length > 0 && (
        <div className="grid gap-1.5">
          <p className="text-sm">{K.templates}</p>
          <p className="text-xs text-muted-foreground">{K.templatesHint}</p>
          {templateIds.length > 0 && (
            <p className="text-xs text-muted-foreground" data-testid="api-key-templates-events">
              {K.templatesEvents}
            </p>
          )}
          {templates.map((m) => (
            <label key={m.id} className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={templateIds.includes(m.id)}
                onCheckedChange={(on) => setTemplateIds(on === true ? [...templateIds, m.id] : templateIds.filter((x) => x !== m.id))}
              />
              {m.name}
            </label>
          ))}
        </div>
      )}
      <Field label={K.ips} hint={K.ipsHint} htmlFor="api-key-ips">
        <Textarea id="api-key-ips" rows={2} value={ips} placeholder={K.ipsPlaceholder} onChange={(e) => setIps(e.target.value)} />
      </Field>
    </fieldset>
  );
}

function CreateKey({ onCreated }: { onCreated: () => void }) {
  const offered = useScopes();
  const { account } = useSession();
  const automation = !!account?.features?.includes("automation");
  const [templateIds, setTemplateIds] = React.useState<string[]>([]);
  const [ips, setIps] = React.useState("");
  const [open, setOpen] = React.useState(false);
  const [name, setName] = React.useState("");
  const [scopes, setScopes] = React.useState<ApiScope[]>(["lecture"]);
  const [created, setCreated] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const reset = () => {
    setName("");
    setScopes(["lecture"]);
    setCreated(null);
    setError(null);
    setTemplateIds([]);
    setIps("");
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o && created) onCreated();
        setOpen(o);
        if (!o) reset();
      }}
    >
      <Button onClick={() => setOpen(true)} data-testid="api-key-create">
        <Plus /> {A.create}
      </Button>
      <DialogContent>
        {created ? (
          <div className="grid gap-4">
            <DialogHeader>
              <DialogTitle>{A.createdTitle}</DialogTitle>
              <DialogDescription>{A.createdHint}</DialogDescription>
            </DialogHeader>
            {/* Key shown only once: never recorded nor captured by audience measurement. */}
            <div className={NO_CAPTURE}>
              <CodeBlock code={created} label={A.colKey} />
            </div>
            <DialogFooter>
              <Button
                onClick={() => {
                  onCreated();
                  setOpen(false);
                  reset();
                }}
              >
                {A.done}
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <form
            className="grid gap-4"
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              setError(null);
              try {
                const allowedIps = ips.split(/[\s,;]+/).filter(Boolean);
                const k = await keysApi.create(
                  name,
                  scopes,
                  automation ? { ...(templateIds.length ? { templateIds } : {}), ...(allowedIps.length ? { allowedIps } : {}) } : {},
                );
                setCreated(k.key);
              } catch (err) {
                setError((err as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            <DialogHeader>
              <DialogTitle>{A.createTitle}</DialogTitle>
            </DialogHeader>
            <Field label={A.name} htmlFor="api-key-name" error={error ?? undefined}>
              <Input
                id="api-key-name"
                value={name}
                maxLength={API.keyNameChars}
                placeholder={A.namePlaceholder}
                onChange={(e) => setName(e.target.value)}
                autoFocus
                required
              />
            </Field>
            <fieldset className="grid gap-2">
              <legend className="mb-1 text-sm font-medium">{A.scopes}</legend>
              {offered.map((s) => (
                <label key={s} className="flex items-start gap-3 rounded-md border p-3 text-sm has-[:checked]:border-primary">
                  <Checkbox
                    className="mt-0.5"
                    checked={scopes.includes(s)}
                    onCheckedChange={(on) => setScopes((cur) => (on === true ? offered.filter((x) => x === s || cur.includes(x)) : cur.filter((x) => x !== s)))}
                    data-testid={`api-scope-${s}`}
                  />
                  <span className="grid gap-0.5">
                    <span className="font-medium">{A.scope[s]}</span>
                    <span className="text-muted-foreground">{A.scopeHint[s]}</span>
                    {s === "envoi" && (
                      <span className="text-destructive" data-testid="api-scope-envoi-warning">
                        {A.sendScopeWarning}
                      </span>
                    )}
                  </span>
                </label>
              ))}
            </fieldset>
            {automation && <Restrictions templateIds={templateIds} setTemplateIds={setTemplateIds} ips={ips} setIps={setIps} />}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOpen(false)}>
                {t.common.cancel}
              </Button>
              <Button type="submit" loading={busy} disabled={!name.trim() || scopes.length === 0}>
                {A.create}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

function KeysCard() {
  const { account } = useSession();
  const canManage = !!account?.role && (API.manageRoles as readonly string[]).includes(account.role);
  const keys = useData(() => (canManage ? keysApi.list() : Promise.resolve([] as ApiKey[])), [canManage]);
  const confirm = useConfirm();
  return (
    <Card className="min-w-0">
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div className="grid min-w-0 gap-1.5">
          <CardTitle className="text-base">{A.keysTitle}</CardTitle>
          <CardDescription>{A.keysHint}</CardDescription>
        </div>
        {canManage && <CreateKey onCreated={() => void keys.reload()} />}
      </CardHeader>
      <CardContent>
        {!canManage ? (
          <Alert>
            <AlertDescription>{A.keysManageOnly}</AlertDescription>
          </Alert>
        ) : keys.error ? (
          <ErrorState message={keys.error} onRetry={() => void keys.reload()} retryLabel={t.common.retry} />
        ) : keys.loading && !keys.data ? (
          <Skeleton className="h-24" />
        ) : !keys.data?.length ? (
          <EmptyState icon={<KeyRound />} title={A.empty} description={fmt(A.emptyHint, { product: PRODUCT.name })} />
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <THead>
                <TR>
                  <TH>{A.colName}</TH>
                  <TH>{A.colKey}</TH>
                  <TH>{A.colScopes}</TH>
                  <TH>{A.colCreated}</TH>
                  <TH>{A.colUsed}</TH>
                  <TH />
                </TR>
              </THead>
              <TBody>
                {keys.data.map((k) => (
                  <TR key={k.id} className={k.revokedAt ? "opacity-60" : undefined}>
                    <TD className="font-medium">{k.name}</TD>
                    <TD className="font-mono text-xs whitespace-nowrap">{k.prefix}…</TD>
                    <TD>
                      <div className="flex flex-wrap gap-1">
                        {k.scopes.map((s) => (
                          <Badge key={s} variant="secondary">
                            {A.scope[s]}
                          </Badge>
                        ))}
                        {k.templateIds && <Badge variant="outline">{fmt(t.automation.keys.templatesBadge, { n: k.templateIds.length })}</Badge>}
                        {k.allowedIps && <Badge variant="outline">{fmt(t.automation.keys.ipsBadge, { n: k.allowedIps.length })}</Badge>}
                      </div>
                    </TD>
                    <TD className="whitespace-nowrap">{formatDate(k.createdAt, false)}</TD>
                    <TD className="whitespace-nowrap">{k.lastUsedAt ? formatDate(k.lastUsedAt) : A.never}</TD>
                    <TD className="text-right">
                      {k.revokedAt ? (
                        <Badge variant="outline">{A.revoked}</Badge>
                      ) : (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() =>
                            void confirm.ask({
                              title: fmt(A.revokeTitle, { name: k.name }),
                              description: A.revokeHint,
                              confirmLabel: A.revoke,
                              destructive: true,
                              action: async () => {
                                await keysApi.revoke(k.id);
                                toast.success(A.revokedToast);
                                await keys.reload();
                              },
                            })
                          }
                        >
                          {A.revoke}
                        </Button>
                      )}
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </div>
        )}
      </CardContent>
      {confirm.element}
    </Card>
  );
}

export function ApiTab() {
  // Advertised addresses (API_PUBLIC_URL, MCP_PUBLIC_URL), otherwise those of the page's host.
  const { meta } = useSession();
  const allows = useEditionAllows();
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  const apiUrl = meta?.apiUrl ?? `${origin}${API.basePath}`;
  const openapiUrl = openapiUrlOf(apiUrl);
  const routes = useData(loadRoutes);
  const mcpUrl = meta?.mcpUrl ?? `${origin}${API.mcpPath}`;
  const curl = `curl ${apiUrl}${API.mePath} \\\n  -H "Authorization: Bearer ${A.yourKey}"`;
  const claude = `claude mcp add --transport http ${PRODUCT.slug} ${mcpUrl} \\\n  --header "Authorization: Bearer ${A.yourKey}"`;
  const cursor = JSON.stringify({ mcpServers: { [PRODUCT.slug]: { url: mcpUrl, headers: { Authorization: `Bearer ${A.yourKey}` } } } }, null, 2);
  return (
    <div className="grid min-w-0 grid-cols-1 gap-6 [&>*]:min-w-0" data-testid="api-tab">
      <KeysCard />
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2 [&>*]:min-w-0">
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle className="text-base">{A.startTitle}</CardTitle>
            <CardDescription>{A.startHint}</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4">
            <CodeBlock code={curl} label={A.startTitle} />
            {/* What counts against the quota: only where there is one. */}
            {allows("personalizationLimits") && (
              <div className="grid gap-1.5 text-sm" data-testid="api-costs">
                <p className="font-medium">{A.costTitle}</p>
                <ul className="grid list-disc gap-1 pl-5 text-muted-foreground">
                  {A.costs.map((c) => (
                    <li key={c}>{c}</li>
                  ))}
                </ul>
                <p className="text-muted-foreground">{A.costHint}</p>
              </div>
            )}
          </CardContent>
        </Card>
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle className="text-base">{A.mcpTitle}</CardTitle>
            <CardDescription>{A.mcpHint}</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3">
            <p className="text-sm font-medium">{A.mcpUrl}</p>
            <CodeBlock code={mcpUrl} label={A.mcpUrl} />
            <p className="text-sm font-medium">{A.mcpClaude}</p>
            <CodeBlock code={claude} label={A.mcpClaude} />
            <p className="text-sm font-medium">{A.mcpCursor}</p>
            <CodeBlock code={cursor} label={A.mcpCursor} />
          </CardContent>
        </Card>
      </div>
      <Card className="min-w-0" data-testid="api-routes">
        <CardHeader>
          <CardTitle className="text-base">{A.routesTitle}</CardTitle>
          <CardDescription>
            {A.routesHint}{" "}
            <a className="font-mono text-foreground underline underline-offset-4" href={openapiUrl} target="_blank" rel="noreferrer">
              {openapiUrl}
            </a>
          </CardDescription>
        </CardHeader>
        <CardContent>
          {routes.error ? (
            <ErrorState message={routes.error} onRetry={() => void routes.reload()} retryLabel={t.common.retry} />
          ) : !routes.data ? (
            <Skeleton className="h-40" aria-label={A.routesLoading} />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TBody>
                  {routes.data.map((r) => (
                    <TR key={`${r.method} ${r.path}`}>
                      <TD className="w-16 font-mono text-xs font-semibold">{r.method}</TD>
                      <TD className="font-mono text-xs whitespace-nowrap">{r.path}</TD>
                      <TD className="min-w-64 text-muted-foreground">{r.summary}</TD>
                      <TD>
                        <Badge variant="secondary">{scopeLabel(r.scope)}</Badge>
                      </TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
