import * as React from "react";
import { CircleAlert, CircleCheck, ExternalLink } from "lucide-react";
import { toast } from "sonner";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  ErrorState,
  Field,
  Input,
  PasswordInput,
  Select,
  Skeleton,
} from "../components/ui";
import { call } from "../lib/api";
import { enrichApi } from "../lib/enrich-api";
import { useData, useSession } from "../lib/session";
import { fmt, t } from "../i18n";
import { AI } from "../../../shared/config";

const OPENROUTER_MODELS = AI.openrouter.modelsPage;

// Settings of the installation (local edition, server/instance/routes.ts): the AI provider, the public address used in
// emails, the enrichment key. Owners and administrators only; a stored key is never sent back, only "a key is set".

const X = t.edition;
const KINDS = ["openrouter", "openai-compatible", "anthropic", "demo"] as const;
type Kind = (typeof KINDS)[number];

interface AiSaved {
  kind: Kind;
  baseUrl: string;
  model: string;
  fastModel: string;
  hasKey: boolean;
}

interface InstanceView {
  ai: {
    saved: AiSaved | null;
    active: { mode: string; model: string };
    examples: Record<string, string>;
    defaultAnthropicModel: string;
    defaultOpenRouterModel: string;
  };
  publicAddress: { saved: string; current: string; local: boolean } | null;
  enrich: { hasKey: boolean } | null;
}

type AiTest = { ok: true; model: string } | { ok: false; kind: string; error: string };

const instanceApi = {
  get: () => call<InstanceView>("GET", "/instance"),
  saveAi: (body: Record<string, string>) => call<InstanceView>("PUT", "/instance/ai", body),
  clearAi: () => call<InstanceView>("DELETE", "/instance/ai"),
  testAi: (body: Record<string, string>) => call<AiTest>("POST", "/instance/ai/test", body),
  savePublicAddress: (url: string) => call<InstanceView>("PUT", "/instance/public-address", { url }),
  saveEnrichKey: (apiKey: string) => call<InstanceView>("PUT", "/instance/enrich-key", { apiKey }),
};

function useInstance() {
  const { account } = useSession();
  const owner = !!account?.permissions?.manageOrganization;
  return { owner, data: useData(() => (owner ? instanceApi.get() : Promise.resolve(null)), [owner]) };
}

// ---------- Settings > AI ----------

export function AiTab() {
  const { owner, data } = useInstance();
  const { refresh } = useSession();
  const enrich = useData(() => enrichApi.state().catch(() => null));
  if (!owner) return <p className="text-sm text-muted-foreground">{X.ownerOnly}</p>;
  if (data.error) return <ErrorState message={data.error} onRetry={() => void data.reload()} retryLabel={t.common.retry} />;
  if (!data.data) return <Skeleton className="h-64" />;
  const provider = enrich.data?.provider;
  return (
    <div className="grid gap-6" data-testid="ai-tab">
      <AiCard
        view={data.data}
        onSaved={(v) => {
          data.setData(v);
          // The "no AI set up" banner follows the new choice.
          void refresh();
        }}
      />
      {provider && <EnrichKeyCard provider={provider} onSaved={() => void enrich.reload()} />}
    </div>
  );
}

function AiCard({ view, onSaved }: { view: InstanceView; onSaved: (v: InstanceView) => void }) {
  const saved = view.ai.saved;
  const [kind, setKind] = React.useState<Kind>(saved?.kind ?? "openrouter");
  const [baseUrl, setBaseUrl] = React.useState(saved?.baseUrl ?? "");
  const [model, setModel] = React.useState(saved?.model ?? "");
  const [fastModel, setFastModel] = React.useState(saved?.fastModel ?? "");
  const [apiKey, setApiKey] = React.useState("");
  const [busy, setBusy] = React.useState<"save" | "test" | "clear" | null>(null);
  const [result, setResult] = React.useState<AiTest | null>(null);
  const keyKept = !!saved?.hasKey && saved.kind === kind;
  const form = () => ({ kind, baseUrl, model, fastModel, apiKey });
  const act = async (what: "save" | "test" | "clear", fn: () => Promise<void>) => {
    setBusy(what);
    try {
      await fn();
    } catch (e) {
      if (what === "test") setResult({ ok: false, kind: "invalid", error: (e as Error).message });
      else toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const active = view.ai.active;
  return (
    <Card data-testid="ai-card">
      <CardHeader>
        <CardTitle className="text-base">{X.aiTitle}</CardTitle>
        <CardDescription>{X.aiHint}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-5">
        <p className="flex flex-wrap items-center gap-2 text-sm" data-testid="ai-active">
          <span className="text-muted-foreground">{X.aiActive}</span>
          <Badge variant="secondary">{X.kinds[active.mode] ?? active.mode}</Badge>
          {active.model && <span className="font-mono text-xs">{active.model}</span>}
        </p>
        <Field label={X.aiKind} htmlFor="ai-kind">
          <Select
            id="ai-kind"
            value={kind}
            onValueChange={(v) => {
              setKind(v as Kind);
              setResult(null);
            }}
            options={KINDS.map((k) => ({ value: k, label: X.kinds[k] }))}
          />
        </Field>
        {kind === "openai-compatible" && (
          <>
            <Field label={X.baseUrl} htmlFor="ai-base" hint={fmt(X.baseUrlHint, { examples: Object.values(view.ai.examples).join(", ") })}>
              <Input
                id="ai-base"
                className="font-mono text-sm"
                placeholder={view.ai.examples.openai}
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
              />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={X.model} htmlFor="ai-model">
                <Input id="ai-model" className="font-mono text-sm" value={model} onChange={(e) => setModel(e.target.value)} />
              </Field>
              <Field label={X.fastModel} htmlFor="ai-fast" hint={X.fastModelHint}>
                <Input id="ai-fast" className="font-mono text-sm" value={fastModel} onChange={(e) => setFastModel(e.target.value)} />
              </Field>
            </div>
          </>
        )}
        {kind === "openrouter" && (
          <>
            <p className="text-sm text-muted-foreground" data-testid="openrouter-address">
              {fmt(X.openrouterAddress, { url: view.ai.examples.openrouter })}
            </p>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label={X.model}
                htmlFor="ai-model"
                hint={
                  <>
                    {fmt(X.anthropicModelHint, { model: view.ai.defaultOpenRouterModel })}{" "}
                    <a href={OPENROUTER_MODELS} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 underline">
                      {X.openrouterModels}
                      <ExternalLink className="size-3" />
                    </a>
                  </>
                }
              >
                <Input
                  id="ai-model"
                  className="font-mono text-sm"
                  placeholder={view.ai.defaultOpenRouterModel}
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                />
              </Field>
              <Field label={X.fastModel} htmlFor="ai-fast" hint={X.fastModelHint}>
                <Input id="ai-fast" className="font-mono text-sm" value={fastModel} onChange={(e) => setFastModel(e.target.value)} />
              </Field>
            </div>
          </>
        )}
        {kind === "anthropic" && (
          <Field label={X.model} htmlFor="ai-model" hint={fmt(X.anthropicModelHint, { model: view.ai.defaultAnthropicModel })}>
            <Input
              id="ai-model"
              className="font-mono text-sm"
              placeholder={view.ai.defaultAnthropicModel}
              value={model}
              onChange={(e) => setModel(e.target.value)}
            />
          </Field>
        )}
        {kind !== "demo" && (
          <Field label={X.apiKey} htmlFor="ai-key" hint={keyKept ? X.apiKeyKept : kind === "openai-compatible" ? X.apiKeyOptional : undefined}>
            <PasswordInput id="ai-key" autoComplete="off" value={apiKey} placeholder={keyKept ? "••••••••" : ""} onChange={(e) => setApiKey(e.target.value)} />
          </Field>
        )}
        {kind === "demo" && <p className="text-sm text-muted-foreground">{X.demoHint}</p>}
        {result && (
          <Alert variant={result.ok ? "success" : "destructive"} data-testid="ai-test-result">
            {result.ok ? <CircleCheck /> : <CircleAlert />}
            <AlertDescription>{result.ok ? fmt(X.testOk, { model: result.model }) : result.error}</AlertDescription>
          </Alert>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            loading={busy === "test"}
            data-testid="ai-test"
            onClick={() =>
              void act("test", async () => {
                setResult(null);
                setResult(await instanceApi.testAi(form()));
              })
            }
          >
            {X.test}
          </Button>
          <Button
            loading={busy === "save"}
            data-testid="ai-save"
            onClick={() =>
              void act("save", async () => {
                onSaved(await instanceApi.saveAi(form()));
                setApiKey("");
                toast.success(t.common.saved);
              })
            }
          >
            {t.common.save}
          </Button>
          {saved && (
            <Button
              variant="ghost"
              loading={busy === "clear"}
              onClick={() =>
                void act("clear", async () => {
                  onSaved(await instanceApi.clearAi());
                  toast.success(t.common.saved);
                })
              }
            >
              {X.useEnvironment}
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

// ---------- Settings > Sending: public address ----------

export function PublicAddressCard() {
  const { owner, data } = useInstance();
  const [url, setUrl] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const pa = data.data?.publicAddress;
  if (!owner || !pa) return null;
  const value = url ?? pa.saved;
  return (
    <Card data-testid="public-address-card">
      <CardHeader>
        <CardTitle className="text-base">{X.publicAddressTitle}</CardTitle>
        <CardDescription>{X.publicAddressHint}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        {pa.local && (
          <Alert variant="warning" data-testid="public-address-local">
            <CircleAlert />
            <AlertDescription>{fmt(X.publicAddressLocal, { url: pa.current })}</AlertDescription>
          </Alert>
        )}
        <Field label={X.publicAddress} htmlFor="public-address" hint={X.publicAddressFormat}>
          <Input id="public-address" className="font-mono text-sm" placeholder="https://" value={value} onChange={(e) => setUrl(e.target.value)} />
        </Field>
        <div>
          <Button
            loading={busy}
            onClick={async () => {
              setBusy(true);
              try {
                data.setData(await instanceApi.savePublicAddress(value));
                setUrl(null);
                toast.success(t.common.saved);
              } catch (e) {
                toast.error((e as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            {t.common.save}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

// ---------- Settings > AI: enrichment key ----------

function EnrichKeyCard({ provider, onSaved }: { provider: { name: string; url: string }; onSaved: () => void }) {
  const { owner, data } = useInstance();
  const [key, setKey] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const enrich = data.data?.enrich;
  if (!owner || !enrich) return null;
  const save = async (value: string) => {
    setBusy(true);
    try {
      data.setData(await instanceApi.saveEnrichKey(value));
      setKey("");
      onSaved();
      toast.success(t.common.saved);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card data-testid="enrich-key-card">
      <CardHeader>
        <CardTitle className="text-base">{X.enrichTitle}</CardTitle>
        <CardDescription>
          {fmt(X.enrichHint, { name: provider.name })}{" "}
          <a href={provider.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 underline">
            {fmt(X.enrichGetKey, { name: provider.name })}
            <ExternalLink className="size-3" />
          </a>
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        <Field label={X.apiKey} htmlFor="enrich-key" hint={enrich.hasKey ? X.apiKeyKept : undefined}>
          <PasswordInput
            id="enrich-key"
            autoComplete="off"
            value={key}
            placeholder={enrich.hasKey ? "••••••••" : ""}
            onChange={(e) => setKey(e.target.value)}
          />
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button loading={busy} disabled={!key.trim()} onClick={() => void save(key)}>
            {t.common.save}
          </Button>
          {enrich.hasKey && (
            <Button variant="ghost" disabled={busy} onClick={() => void save("")}>
              {X.enrichRemove}
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
