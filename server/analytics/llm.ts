// AI calls as seen by PostHog ("LLM analytics"): one $ai_generation event per model call, in all four modes
// (anthropic, openrouter, claude-cli, demo). Names and properties: posthog.com/docs/llm-analytics/
// manual-capture. Requests and responses sent in full or not at all (ANALYTICS.ai.content), always masked
// (email addresses, keys). The content sent to the AI already holds only values shared by at least five
// records (server/ai/untrusted.ts): nothing here widens it.
import { AsyncLocalStorage } from "node:async_hooks";
import { ANALYTICS, TRUNCATE } from "../../shared/config.js";
import { redactDeep, redactText } from "../../shared/analytics.js";
import { analyticsEnabled, captureAi, currentRequest, type Who } from "./index.js";

const callers = new AsyncLocalStorage<Who>();

// Calls made during fn are attached to this person and these groups (tasks without a request included).
export function withAiCaller<T>(who: Who | undefined, fn: () => T): T {
  return who ? callers.run(who, fn) : fn();
}

export interface Generation {
  task: string;
  mode: string;
  model: string;
  input: unknown;
  output?: unknown;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  latencyMs: number;
  stopReason?: string | null;
  costUsd?: number | null;
  httpStatus?: number | null;
  error?: unknown;
  tools?: unknown;
  round?: number;
}

function clip(text: string): string {
  const max = ANALYTICS.ai.maxChars;
  return text.length > max ? `${text.slice(0, max)}… [coupé : ${text.length - max} caractères]` : text;
}

// Message text, images replaced by a mention (never their bytes), truncated and masked.
function aiContent(value: unknown): unknown {
  const strip = (v: unknown): unknown => {
    if (typeof v === "string") return clip(v);
    if (Array.isArray(v)) return v.map(strip);
    if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      if (o.type === "image" || o.type === "image_url") return { type: "text", text: "[image]" };
      return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, strip(x)]));
    }
    return v;
  };
  return redactDeep(strip(value));
}

const ERROR_STOPS = new Set(["refusal", "max_tokens", "length", "content_filter", "error"]);

export function reportGeneration(g: Generation): void {
  if (!analyticsEnabled()) return;
  try {
    const facts = currentRequest();
    const who = callers.getStore();
    const p = ANALYTICS.ai.providers[g.mode] ?? { provider: g.mode, baseUrl: g.mode };
    const isError = g.error !== undefined || (!!g.stopReason && ERROR_STOPS.has(g.stopReason));
    const withContent = ANALYTICS.ai.content === "complet";
    const props: Record<string, unknown> = {
      $ai_trace_id: facts?.traceId ?? `${g.task}:${Date.now()}`,
      ...(facts?.newsletterId ? { $ai_session_id: facts.newsletterId } : {}),
      $ai_span_name: g.task,
      $ai_model: g.model,
      $ai_provider: p.provider,
      $ai_base_url: p.baseUrl,
      $ai_latency: Math.round(g.latencyMs) / 1000,
      $ai_stream: false,
      $ai_is_error: isError,
      ...(g.inputTokens !== undefined ? { $ai_input_tokens: g.inputTokens } : {}),
      ...(g.outputTokens !== undefined ? { $ai_output_tokens: g.outputTokens } : {}),
      ...(g.cacheReadTokens ? { $ai_cache_read_input_tokens: g.cacheReadTokens } : {}),
      ...(g.cacheCreationTokens ? { $ai_cache_creation_input_tokens: g.cacheCreationTokens } : {}),
      ...(typeof g.costUsd === "number" ? { $ai_total_cost_usd: g.costUsd, $ai_cost_passthrough: true } : {}),
      ...(g.httpStatus ? { $ai_http_status: g.httpStatus } : {}),
      ...(g.stopReason ? { $ai_stop_reason: g.stopReason } : {}),
      ...(g.error !== undefined ? { $ai_error: redactText(String((g.error as Error)?.message ?? g.error)).slice(0, TRUNCATE.aiAnalyticsErrorChars) } : {}),
      ...(withContent ? { $ai_input: aiContent(g.input) } : {}),
      ...(withContent && g.output !== undefined
        ? { $ai_output_choices: aiContent(Array.isArray(g.output) ? g.output : [{ role: "assistant", content: g.output }]) }
        : {}),
      ...(withContent && g.tools ? { $ai_tools: aiContent(g.tools) } : {}),
      ai_mode: g.mode,
      ai_task: g.task,
      ...(g.round !== undefined ? { ai_round: g.round } : {}),
      content_sent: withContent,
    };
    captureAi("$ai_generation", props, who);
  } catch {
    // Never an exception toward the AI call.
  }
}

// Measures a call: duration, then a report on failure (the caller reports success with what it read).
export async function timed<T>(fn: () => Promise<T>, onError: (latencyMs: number, error: unknown) => void): Promise<{ value: T; latencyMs: number }> {
  const t0 = performance.now();
  try {
    const value = await fn();
    return { value, latencyMs: performance.now() - t0 };
  } catch (e) {
    onError(performance.now() - t0, e);
    throw e;
  }
}
