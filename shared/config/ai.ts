import type { Plan } from "./plans.js";

// AI providers, models, call limits and the rules every produced text follows.

export const AI = {
  models: {
    // Ids taken from the claude-api skill (December 2026).
    default: "claude-opus-5-5",
    fast: "claude-haiku-5-5",
  },
  effort: {
    default: "medium",
    fast: "low",
  },
  maxTokens: 16000,
  // "fallbacks" beta of the Anthropic API: switches model if the request is refused.
  fallbackBeta: "server-side-fallback-2026-07-01",
  // Modes that call a real model through an API: native tool loop (the model fixes a refused action)
  // and reading of attached images.
  apiModes: ["anthropic", "openrouter", "openai-compatible"],
  // OpenRouter mode: same Claude models, through OpenRouter's OpenAI-compatible API (openrouter.ai/docs).
  // Ids checked in https://openrouter.ai/api/v1/models on 2026-12-22.
  openrouter: {
    url: "https://openrouter.ai/api/v1/chat/completions",
    // Settings > AI (self edition): OpenRouter with the model the user picks, through the OpenAI-compatible provider
    // (JSON schema, then plain JSON, then the prompt). Same privacy preferences as below, without require_parameters:
    // the provider then falls back on its own when a model does not take a parameter.
    baseUrl: "https://openrouter.ai/api/v1",
    modelsPage: "https://openrouter.ai/models",
    settingsProvider: { data_collection: "deny", zdr: true },
    models: {
      default: "anthropic/claude-opus-5.5",
      fast: "anthropic/claude-haiku-5.5",
    },
    timeoutMs: 300_000,
    // New attempts on 408, 429, 502, 503 or a network failure (like the Anthropic SDK), with a growing wait.
    retries: 2,
    retryDelayMs: 1_000,
    // Optional headers: they identify the app at OpenRouter.
    referer: "https://mailfit.ai",
    title: "Mailfit",
    // Provider preferences (openrouter.ai/docs/features/provider-routing). Requests carry
    // contact data: only providers that neither keep nor reuse the data
    // (data_collection "deny") and zero-retention endpoints (zdr). require_parameters: only
    // providers that accept every parameter (structured output, tools).
    provider: { data_collection: "deny", zdr: true, require_parameters: true },
  },
  // Any service that speaks the OpenAI "chat completions" API (OpenAI, OpenRouter, Mistral, Kimi, Ollama, LM Studio...):
  // base address, key and model chosen by the user (docs/ai-providers.md). Self edition, or AI_MODE=openai-compatible.
  compatible: {
    path: "/chat/completions",
    timeoutMs: 300_000,
    // New attempts on 408, 429, 502, 503 or a network failure, with a growing wait.
    retries: 2,
    retryDelayMs: 1_000,
    retryStatus: [408, 429, 502, 503],
    // The "Test" button: one tiny real call.
    testTimeoutMs: 30_000,
    testMaxTokens: 16,
    // Ways to ask for JSON, tried in this order; a service that refuses one gets the next (remembered per model).
    structuredModes: ["json_schema", "json_object", "prompt"],
    // Shown when no model is set (Ollama and LM Studio list theirs locally).
    exampleBaseUrls: {
      openai: "https://api.openai.com/v1",
      openrouter: "https://openrouter.ai/api/v1",
      mistral: "https://api.mistral.ai/v1",
      ollama: "http://127.0.0.1:11434/v1",
      lmstudio: "http://127.0.0.1:1234/v1",
    },
  },
  // Local development provider: `claude -p`.
  cli: {
    command: "claude",
    model: "sonnet",
    timeoutMs: 300_000,
    // Isolation: no tool, no setting, MCP server, CLAUDE.md, extension or command of the user.
    isolationArgs: ["--tools", "", "--safe-mode", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"],
    // Variables passed to the child process (the others, including the server's secrets, do not pass).
    envKeys: ["PATH", "HOME", "USER", "LOGNAME", "LANG", "TMPDIR", "SHELL"],
  },
  // An invalid output is asked for again once, then reported.
  maxAttempts: 2,
  // Rounds of the tool loop in API mode (the model can fix a refused action).
  maxToolRounds: 4,
  // Thread messages sent back to the model on each round.
  chatHistory: 16,
} as const;

// Rate of the routes that call the AI. The monthly call cap is in PLANS (aiCallsPerMonth).
export const AI_LIMITS = {
  // Per-user rate on the routes that call the AI (thread, brand, sample data).
  routeWindowSeconds: 60,
  routeMaxRequests: 20,
} as const;

// Mode that calls a real model through an API (image reading, tool loop where the model fixes itself).
export function isApiMode(mode: string | null | undefined): boolean {
  return (AI.apiModes as readonly string[]).includes(String(mode));
}

export function aiCallsPerMonth(plan: Pick<Plan, "aiCallsPerMonth">): number {
  return plan.aiCallsPerMonth;
}

export const WRITING = {
  // Characters forbidden in any produced text (long dashes).
  forbiddenChars: ["\u2014", "\u2013"],
} as const;
