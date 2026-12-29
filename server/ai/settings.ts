import { AI, TRUNCATE } from "../../shared/config.js";
import { EDITION_TEXT } from "../../shared/messages.js";
import { UserError } from "../context.js";
import type { Db } from "../db/index.js";
import { readSecret, readSetting, settingStamp, writeSetting, deleteSetting, hasSecret } from "../instance/settings.js";
import { AiServiceError, baseUrlProblem, normalizeBaseUrl, OpenAiCompatibleProvider } from "./openai-compatible.js";
import { AiOutputError, AnthropicProvider, DemoProvider, type AiProvider, type AiRequest, type ChatRequest } from "./provider.js";

// The AI provider chosen in Settings > AI (self edition). Four kinds: OpenRouter (key and model, the address is known),
// any OpenAI-compatible service (base address, key, model), an Anthropic key (model optional), or the demo mode
// (recorded answers, nothing leaves the machine).
// The key is encrypted like the integration credentials, never sent back to the browser, never written to a log.
// Without a saved choice, the provider of the environment variables applies (server/ai/provider.ts, resolveProvider).

const AI_KINDS = ["openrouter", "openai-compatible", "anthropic", "demo"] as const;
type AiKind = (typeof AI_KINDS)[number];

export interface AiSettings {
  kind: AiKind;
  baseUrl: string;
  model: string;
  fastModel: string;
}

export interface AiSettingsInput {
  kind?: unknown;
  baseUrl?: unknown;
  model?: unknown;
  fastModel?: unknown;
  // Empty or absent: keep the stored key (same kind). A new value replaces it.
  apiKey?: unknown;
}

const str = (v: unknown, max = 300) =>
  String(v ?? "")
    .trim()
    .slice(0, max);

function readAiSettings(db: Db): AiSettings | null {
  const v = readSetting<AiSettings>(db, "ai");
  return v && (AI_KINDS as readonly string[]).includes(v.kind) ? v : null;
}

// What the browser sees: never the key, only whether one is stored.
export function aiSettingsView(db: Db, active: AiProvider) {
  const saved = readAiSettings(db);
  return {
    saved: saved ? { ...saved, hasKey: hasSecret(db, "ai") } : null,
    active: { mode: active.mode, model: active.model ?? "" },
    examples: AI.compatible.exampleBaseUrls,
    defaultAnthropicModel: AI.models.default,
    defaultOpenRouterModel: AI.openrouter.models.default,
  };
}

// Validates the form. The key may be left empty when one is stored for the same kind (it is kept).
function validate(db: Db, masterKey: string, input: AiSettingsInput): { settings: AiSettings; apiKey: string; keyChanged: boolean } {
  const kind = str(input.kind) as AiKind;
  if (!(AI_KINDS as readonly string[]).includes(kind)) throw new UserError(EDITION_TEXT.aiKindInvalid, 400, "aiKindInvalid");
  const saved = readAiSettings(db);
  const typed = str(input.apiKey, 500);
  const apiKey = typed || (saved?.kind === kind ? readSecret(db, "ai", masterKey) : "");
  const settings: AiSettings = { kind, baseUrl: "", model: "", fastModel: "" };
  if (kind === "openai-compatible") {
    const problem = baseUrlProblem(str(input.baseUrl));
    if (problem) throw new UserError(problem, 400, "aiBadAddress");
    settings.baseUrl = normalizeBaseUrl(str(input.baseUrl));
    settings.model = str(input.model, 200);
    settings.fastModel = str(input.fastModel, 200);
    if (!settings.model) throw new UserError(EDITION_TEXT.aiModelRequired, 400, "aiModelRequired");
    // A local server (Ollama, LM Studio) may need no key.
  }
  if (kind === "anthropic") {
    settings.model = str(input.model, 200);
    if (!apiKey) throw new UserError(EDITION_TEXT.aiKeyRequired, 400, "aiKeyRequired");
  }
  if (kind === "openrouter") {
    // The address is OpenRouter's; the model is the user's choice (openrouter.ai/models), the product's by default.
    settings.baseUrl = AI.openrouter.baseUrl;
    settings.model = str(input.model, 200) || AI.openrouter.models.default;
    settings.fastModel = str(input.fastModel, 200);
    if (!apiKey) throw new UserError(EDITION_TEXT.aiKeyRequired, 400, "aiKeyRequired");
  }
  return { settings, apiKey: kind === "demo" ? "" : apiKey, keyChanged: !!typed };
}

function providerFor(settings: AiSettings, apiKey: string, fetcher: typeof fetch): AiProvider {
  if (settings.kind === "openrouter")
    return new OpenAiCompatibleProvider(
      {
        baseUrl: AI.openrouter.baseUrl,
        apiKey,
        model: settings.model,
        // Empty: the product's fast model when the main one is the product's, else the same model.
        fastModel: settings.fastModel || (settings.model === AI.openrouter.models.default ? AI.openrouter.models.fast : ""),
        mode: "openrouter",
        headers: { "HTTP-Referer": AI.openrouter.referer, "X-OpenRouter-Title": AI.openrouter.title },
        extraBody: { provider: AI.openrouter.settingsProvider },
      },
      fetcher,
    );
  if (settings.kind === "openai-compatible")
    return new OpenAiCompatibleProvider({ baseUrl: settings.baseUrl, apiKey, model: settings.model, fastModel: settings.fastModel }, fetcher);
  if (settings.kind === "anthropic") return new AnthropicProvider(apiKey, settings.model, fetcher);
  return new DemoProvider();
}

export function saveAiSettings(db: Db, masterKey: string, input: AiSettingsInput, now: Date) {
  const { settings, apiKey } = validate(db, masterKey, input);
  writeSetting(db, "ai", settings, { secret: apiKey, masterKey, now });
}

// Back to the environment variables.
export function clearAiSettings(db: Db) {
  deleteSetting(db, "ai");
}

export type AiTestResult = { ok: true; model: string } | { ok: false; kind: string; error: string };

// The "Test" button: one tiny real call with what the form holds (saved or not). Says clearly what is wrong.
export async function testAiSettings(db: Db, masterKey: string, input: AiSettingsInput, fetcher: typeof fetch): Promise<AiTestResult> {
  const { settings, apiKey } = validate(db, masterKey, input);
  if (settings.kind === "demo") return { ok: true, model: "demo" };
  const provider = providerFor(settings, apiKey, fetcher) as OpenAiCompatibleProvider | AnthropicProvider;
  try {
    return { ok: true, model: (await provider.ping()).model };
  } catch (e) {
    return { ok: false, ...describeFailure(e, settings) };
  }
}

// Anthropic SDK errors carry a status; the OpenAI-compatible provider already says what is wrong.
function describeFailure(e: unknown, settings: AiSettings): { kind: string; error: string } {
  if (e instanceof AiServiceError) return { kind: e.kind, error: e.message };
  if (e instanceof AiOutputError) return { kind: "unusable", error: e.message };
  const status = Number((e as { status?: number }).status) || 0;
  const model = settings.model || AI.models.default;
  const fill = (s: string, vars: Record<string, string | number>) => Object.entries(vars).reduce((acc, [k, v]) => acc.split(`{${k}}`).join(String(v)), s);
  if (status === 401 || status === 403) return { kind: "keyRefused", error: EDITION_TEXT.aiKeyRefused };
  if (status === 404) return { kind: "modelUnknown", error: fill(EDITION_TEXT.aiModelUnknown, { model }) };
  if (status === 429) return { kind: "rateLimited", error: EDITION_TEXT.aiRateLimited };
  if (!status) return { kind: "unreachable", error: fill(EDITION_TEXT.aiUnreachable, { url: "api.anthropic.com" }) };
  return {
    kind: "serviceError",
    error: fill(EDITION_TEXT.aiServiceError, { status, detail: String((e as Error).message ?? "").slice(0, TRUNCATE.shortErrorChars) }),
  };
}

// The server's provider in the self edition: the saved choice when there is one, else the environment's. Rebuilt
// only when the saved choice changes.
export class SettingsAiProvider implements AiProvider {
  private cache: { stamp: string; provider: AiProvider } | null = null;
  constructor(
    private db: Db,
    private masterKey: string,
    private fallback: AiProvider,
    private fetcher: typeof fetch = fetch,
  ) {}

  current(): AiProvider {
    const stamp = settingStamp(this.db, "ai");
    if (!stamp) return this.fallback;
    if (this.cache?.stamp === stamp) return this.cache.provider;
    const settings = readAiSettings(this.db);
    const provider = settings ? providerFor(settings, readSecret(this.db, "ai", this.masterKey), this.fetcher) : this.fallback;
    this.cache = { stamp, provider };
    return provider;
  }

  get mode() {
    return this.current().mode;
  }
  get model() {
    return this.current().model;
  }
  generate<T>(req: AiRequest<T>): Promise<T> {
    return this.current().generate(req);
  }
  chat(req: ChatRequest) {
    return this.current().chat(req);
  }
}
