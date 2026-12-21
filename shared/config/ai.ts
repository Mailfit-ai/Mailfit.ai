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
