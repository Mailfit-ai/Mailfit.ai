import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { AI, PATHS, TRUNCATE } from "../../shared/config.js";
import { EDITION_TEXT } from "../../shared/messages.js";
import { UserError } from "../context.js";
import type { AiMode } from "../../shared/types.js";
import type { TaskName } from "./schemas.js";
import { demoAnswer, recordAnswer, type Fixtures } from "./demo/index.js";
import { OpenAiCompatibleProvider } from "./openai-compatible.js";
// Audience analytics: each model call becomes an $ai_generation event (server/analytics/llm.ts).
import { reportGeneration, timed } from "../analytics/llm.js";
import { textOf, parseArguments } from "./chat-format.js";

const here = path.dirname(fileURLToPath(import.meta.url));

export function loadPrompt(task: string, vars: Record<string, string | number> = {}): string {
  const raw = fs.readFileSync(path.join(here, "prompts", `${task}.md`), "utf8");
  return raw.replace(/\{\{(\w+)\}\}/g, (_, k) => String(vars[k] ?? ""));
}

// ---------- Contracts ----------

export interface AiRequest<T> {
  task: TaskName;
  system: string;
  user: string;
  schema: z.ZodType<T>;
  fast?: boolean;
  // Key of the recorded answer (demo mode).
  demoKey?: string;
  // Attached images (proposed alternative text). Read only by the API modes (AI.apiModes).
  images?: { mime: string; base64: string }[];
  // Languages: output language ("de", "de-DE"); content = text of a newsletter (else: for the user, the
  // language of their interface by default). Set by withOutputLanguage (server/ai/budget.ts).
  language?: string;
  content?: boolean;
}

export interface ChatTool {
  name: string;
  description: string;
  schema: z.ZodType<unknown>;
}

interface ChatMessage {
  role: "user" | "assistant";
  text: string;
}

export type ToolOutcome = { ok: true; result: string } | { ok: false; error: string };

// The assistant acts through actions validated by schema (tool calls), never through free text.
export interface ChatRequest {
  system: string;
  messages: ChatMessage[];
  tools: ChatTool[];
  // Runs an action already validated by its schema; the result is sent back to the model if it can read it.
  execute: (tool: string, input: unknown) => Promise<ToolOutcome>;
  demoKey?: string;
  language?: string;
}

export interface ChatResult {
  reply: string;
  actions: { tool: string; input: unknown; outcome: ToolOutcome }[];
}

export interface AiProvider {
  mode: AiMode;
  // Model chosen by the user (self edition), named in error messages. Absent: the product's own models.
  model?: string;
  generate<T>(req: AiRequest<T>): Promise<T>;
  chat(req: ChatRequest): Promise<ChatResult>;
}

export class AiOutputError extends Error {}

// Tokens and text of an Anthropic API response (audience analytics).
function anthropicUsage(u: any) {
  return {
    inputTokens: Number(u?.input_tokens ?? 0) + Number(u?.cache_read_input_tokens ?? 0) + Number(u?.cache_creation_input_tokens ?? 0),
    outputTokens: Number(u?.output_tokens ?? 0),
    cacheReadTokens: Number(u?.cache_read_input_tokens ?? 0),
    cacheCreationTokens: Number(u?.cache_creation_input_tokens ?? 0),
  };
}
function anthropicText(content: any): string {
  return Array.isArray(content) ? content.map((b: any) => (b?.type === "text" ? String(b.text ?? "") : "")).join("") : "";
}

export async function runAction(req: ChatRequest, name: string, input: unknown): Promise<ToolOutcome> {
  const tool = req.tools.find((t) => t.name === name);
  if (!tool) return { ok: false, error: `Outil inconnu : ${name}` };
  const parsed = tool.schema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: `Paramètres invalides : ${parsed.error.issues
        .slice(0, 4)
        .map((i) => `${i.path.join(".")} ${i.message}`)
        .join(" ; ")}`,
    };
  }
  try {
    return await req.execute(name, parsed.data);
  } catch (e) {
    return { ok: false, error: (e as Error).message.slice(0, TRUNCATE.aiErrorChars) };
  }
}

// ---------- (a) Anthropic API ----------

export class AnthropicProvider implements AiProvider {
  mode: AiMode = "anthropic";
  model?: string;
  private client: Anthropic;
  private models: { default: string; fast: string };
  // model: chosen by the user (self edition); empty: the product's models (AI.models).
  constructor(apiKey: string, model = "", fetcher?: typeof fetch) {
    this.client = new Anthropic({ apiKey, ...(fetcher ? { fetch: fetcher } : {}) });
    this.models = model ? { default: model, fast: model } : AI.models;
    if (model) this.model = model;
  }

  // The "Test" button: a tiny real call with the chosen model.
  async ping(): Promise<{ model: string }> {
    const res: any = await this.client.messages.create({
      model: this.models.default,
      max_tokens: AI.compatible.testMaxTokens,
      messages: [{ role: "user", content: "Reply with the single word OK." }],
    } as any);
    return { model: String(res?.model ?? this.models.default) };
  }

  async generate<T>(req: AiRequest<T>): Promise<T> {
    const model = req.fast ? this.models.fast : this.models.default;
    const input = [
      { role: "system", content: req.system },
      { role: "user", content: req.images?.length ? [...req.images.map(() => ({ type: "image" })), { type: "text", text: req.user }] : req.user },
    ];
    const { value: res, latencyMs } = await timed(
      () =>
        this.client.beta.messages.parse({
          model,
          max_tokens: AI.maxTokens,
          betas: [AI.fallbackBeta],
          fallbacks: "default",
          thinking: { type: "adaptive" },
          system: req.system,
          messages: [
            {
              role: "user",
              content: req.images?.length
                ? [
                    ...req.images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.mime, data: i.base64 } })),
                    { type: "text", text: req.user },
                  ]
                : req.user,
            },
          ],
          output_config: {
            format: betaZodOutputFormat(req.schema),
            effort: req.fast ? AI.effort.fast : AI.effort.default,
          },
        } as any),
      (ms, error) =>
        reportGeneration({ task: req.task, mode: this.mode, model, input, latencyMs: ms, error, httpStatus: (error as { status?: number })?.status ?? null }),
    );
    reportGeneration({
      task: req.task,
      mode: this.mode,
      model: String(res.model ?? model),
      input,
      output: res.parsed_output ?? anthropicText(res.content),
      ...anthropicUsage(res.usage),
      latencyMs,
      stopReason: res.stop_reason,
      httpStatus: 200,
    });
    if (res.stop_reason === "refusal") throw new AiOutputError("Le modèle a refusé la demande");
    if (res.stop_reason === "max_tokens") throw new AiOutputError("Réponse tronquée");
    if (!res.parsed_output) throw new AiOutputError("Réponse illisible");
    return res.parsed_output as T;
  }

  // Manual tool loop: each action is validated then run, its result (or its error)
  // goes back to the model, which can correct itself. tool_choice stays "auto" (forcing a tool is refused by the model).
  async chat(req: ChatRequest): Promise<ChatResult> {
    const tools = req.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: z.toJSONSchema(t.schema) as Anthropic.Tool.InputSchema,
    }));
    const messages: any[] = req.messages.map((m) => ({ role: m.role, content: m.text }));
    const actions: ChatResult["actions"] = [];
    const texts: string[] = [];
    for (let round = 0; round < AI.maxToolRounds; round++) {
      const input = [{ role: "system", content: req.system }, ...messages];
      const { value: res, latencyMs }: { value: any; latencyMs: number } = await timed(
        () =>
          this.client.beta.messages.create({
            model: this.models.default,
            max_tokens: AI.maxTokens,
            betas: [AI.fallbackBeta],
            fallbacks: "default",
            thinking: { type: "adaptive" },
            output_config: { effort: AI.effort.default },
            system: req.system,
            tools,
            tool_choice: { type: "auto" },
            messages,
          } as any),
        (ms, error) =>
          reportGeneration({
            task: "chat",
            mode: this.mode,
            model: this.models.default,
            input,
            tools,
            latencyMs: ms,
            error,
            round,
            httpStatus: (error as { status?: number })?.status ?? null,
          }),
      );
      reportGeneration({
        task: "chat",
        mode: this.mode,
        model: String(res.model ?? this.models.default),
        input,
        output: [{ role: "assistant", content: res.content }],
        tools,
        ...anthropicUsage(res.usage),
        latencyMs,
        stopReason: res.stop_reason,
        round,
        httpStatus: 200,
      });
      if (res.stop_reason === "refusal") throw new AiOutputError("Le modèle a refusé la demande");
      if (res.stop_reason === "max_tokens") throw new AiOutputError("Réponse tronquée");
      messages.push({ role: "assistant", content: res.content });
      const results: any[] = [];
      for (const block of res.content) {
        if (block.type === "text" && block.text.trim()) texts.push(block.text.trim());
        if (block.type !== "tool_use") continue;
        const outcome = await runAction(req, block.name, block.input);
        actions.push({ tool: block.name, input: block.input, outcome });
        results.push({
          type: "tool_result",
          tool_use_id: block.id,
          is_error: !outcome.ok,
          content: outcome.ok ? outcome.result : outcome.error,
        });
      }
      if (res.stop_reason !== "tool_use" || results.length === 0) break;
      messages.push({ role: "user", content: results });
    }
    return { reply: texts.join("\n\n"), actions };
  }
}

// ---------- (a bis) OpenRouter: same Claude models, through the OpenAI-compatible API ----------
// openrouter.ai/docs: POST chat/completions, structured output through response_format (json_schema), tools in
// "function" format, images as data URLs. Provider preferences (data): AI.openrouter.provider.

// OpenRouter API error (HTTP status, message returned by OpenRouter; never the key).
export class OpenRouterError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

const OPENROUTER_RETRY_STATUS = [408, 429, 502, 503];

// Refusal, truncated answer, error during generation: same errors as the Anthropic mode.
function openRouterChoice(data: any): any {
  const choice = data?.choices?.[0];
  if (!choice?.message) throw new AiOutputError("Réponse illisible");
  if (choice.finish_reason === "content_filter" || choice.native_finish_reason === "refusal" || choice.message.refusal)
    throw new AiOutputError("Le modèle a refusé la demande");
  if (choice.finish_reason === "length" || choice.native_finish_reason === "max_tokens") throw new AiOutputError("Réponse tronquée");
  if (choice.finish_reason === "error" || choice.error)
    throw new OpenRouterError(
      Number(choice.error?.code) || 502,
      `OpenRouter : ${String(choice.error?.message ?? "erreur du fournisseur").slice(0, TRUNCATE.shortErrorChars)}`,
    );
  return choice;
}

export class OpenRouterProvider implements AiProvider {
  mode: AiMode = "openrouter";
  constructor(
    private apiKey: string,
    private fetcher: typeof fetch = fetch,
    private sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  private async call(body: Record<string, unknown>, task: string, round?: number): Promise<any> {
    const t0 = performance.now();
    const input = body.messages;
    const report = (extra: { output?: unknown; error?: unknown; httpStatus?: number | null; data?: any }) => {
      const u = extra.data?.usage;
      reportGeneration({
        task,
        mode: this.mode,
        model: String(extra.data?.model ?? body.model),
        input,
        output: extra.output,
        ...(u
          ? {
              inputTokens: Number(u.prompt_tokens ?? 0),
              outputTokens: Number(u.completion_tokens ?? 0),
              cacheReadTokens: Number(u.prompt_tokens_details?.cached_tokens ?? 0),
            }
          : {}),
        costUsd: typeof u?.cost === "number" ? u.cost : null,
        latencyMs: performance.now() - t0,
        stopReason: extra.data?.choices?.[0]?.finish_reason ?? null,
        httpStatus: extra.httpStatus ?? null,
        error: extra.error,
        tools: body.tools,
        round,
      });
    };
    try {
      const data = await this.callOnce(body);
      report({ data, output: data?.choices?.map((c: any) => c?.message) ?? [], httpStatus: 200 });
      return data;
    } catch (e) {
      report({ error: e, httpStatus: (e as OpenRouterError).status || null });
      throw e;
    }
  }

  private async callOnce(body: Record<string, unknown>): Promise<any> {
    const cfg = AI.openrouter;
    for (let attempt = 0; ; attempt++) {
      const retry = attempt < cfg.retries;
      let res: Response;
      try {
        res = await this.fetcher(cfg.url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            "Content-Type": "application/json",
            "HTTP-Referer": cfg.referer,
            "X-OpenRouter-Title": cfg.title,
          },
          body: JSON.stringify({ ...body, max_tokens: AI.maxTokens, provider: cfg.provider }),
          signal: AbortSignal.timeout(cfg.timeoutMs),
        });
      } catch (e) {
        const timeout = (e as Error).name === "TimeoutError";
        if (retry && !timeout) {
          await this.sleep(cfg.retryDelayMs * (attempt + 1));
          continue;
        }
        throw new OpenRouterError(0, timeout ? "OpenRouter : délai dépassé" : "OpenRouter injoignable");
      }
      const text = await res.text();
      let data: any = null;
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
      if (!res.ok || (data?.error && !data?.choices)) {
        const status = res.ok ? Number(data?.error?.code) || 502 : res.status;
        if (retry && OPENROUTER_RETRY_STATUS.includes(status)) {
          await this.sleep(cfg.retryDelayMs * (attempt + 1));
          continue;
        }
        throw new OpenRouterError(status, `OpenRouter ${status} : ${String(data?.error?.message ?? "réponse illisible").slice(0, TRUNCATE.shortErrorChars)}`);
      }
      if (!data) throw new AiOutputError("Réponse illisible");
      return data;
    }
  }

  async generate<T>(req: AiRequest<T>): Promise<T> {
    const content = req.images?.length
      ? [{ type: "text", text: req.user }, ...req.images.map((i) => ({ type: "image_url", image_url: { url: `data:${i.mime};base64,${i.base64}` } }))]
      : req.user;
    const data = await this.call(
      {
        model: req.fast ? AI.openrouter.models.fast : AI.openrouter.models.default,
        messages: [
          { role: "system", content: req.system },
          { role: "user", content },
        ],
        reasoning: { effort: req.fast ? AI.effort.fast : AI.effort.default },
        response_format: {
          type: "json_schema",
          // Same schema as the Anthropic mode (subset accepted by Claude's structured outputs).
          json_schema: { name: req.task.replace(/[^a-zA-Z0-9_-]/g, "_"), strict: true, schema: betaZodOutputFormat(req.schema).schema },
        },
      },
      req.task,
    );
    const text = textOf(openRouterChoice(data).message.content);
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      try {
        raw = extractJson(text);
      } catch {
        throw new AiOutputError("Réponse illisible");
      }
    }
    const parsed = req.schema.safeParse(raw);
    if (!parsed.success)
      throw new AiOutputError(
        `Réponse non conforme : ${parsed.error.issues
          .slice(0, 3)
          .map((i) => `${i.path.join(".")} ${i.message}`)
          .join(" ; ")}`,
      );
    return parsed.data;
  }

  // Same loop as the Anthropic mode: each action is validated then run, its result (or its error)
  // goes back to the model. The assistant's message is sent back as is (thinking included, required by the docs).
  async chat(req: ChatRequest): Promise<ChatResult> {
    const tools = req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: z.toJSONSchema(t.schema) } }));
    const messages: any[] = [{ role: "system", content: req.system }, ...req.messages.map((m) => ({ role: m.role, content: m.text }))];
    const actions: ChatResult["actions"] = [];
    const texts: string[] = [];
    for (let round = 0; round < AI.maxToolRounds; round++) {
      const data = await this.call(
        {
          model: AI.openrouter.models.default,
          messages,
          tools,
          tool_choice: "auto",
          reasoning: { effort: AI.effort.default },
        },
        "chat",
        round,
      );
      const choice = openRouterChoice(data);
      const message = choice.message;
      const text = textOf(message.content).trim();
      if (text) texts.push(text);
      messages.push(message);
      const calls: any[] = message.tool_calls ?? [];
      for (const call of calls) {
        const name = String(call.function?.name ?? "");
        const input = parseArguments(call.function?.arguments);
        const outcome = await runAction(req, name, input);
        actions.push({ tool: name, input, outcome });
        // No error flag in this format: the error is stated in the content.
        messages.push({ role: "tool", tool_call_id: call.id, content: outcome.ok ? outcome.result : `Error: ${outcome.error}` });
      }
      if (choice.finish_reason !== "tool_calls" || calls.length === 0) break;
    }
    return { reply: texts.join("\n\n"), actions };
  }
}

// ---------- (b) `claude -p` locally (development only) ----------

export function extractJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end < start) throw new AiOutputError("Aucun JSON dans la réponse");
  return JSON.parse(body.slice(start, end + 1));
}

// Each call is logged (date, task, outcome), successful or not.
function traceCli(label: string, outcome: string) {
  fs.mkdirSync(path.dirname(PATHS.cliLog), { recursive: true });
  fs.appendFileSync(PATHS.cliLog, `${new Date().toISOString()} ${label} ${outcome}\n`);
}

// Minimal environment of the child process: never the server's secrets (MASTER_KEY, BETTER_AUTH_SECRET,
// API keys). Only what is needed to find the command and the user's local login.
export function cliEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of AI.cli.envKeys) if (source[k]) env[k] = String(source[k]);
  return env;
}

async function claudeCli(system: string, prompt: string, label: string): Promise<string> {
  const t0 = performance.now();
  const input = [
    { role: "system", content: system },
    { role: "user", content: prompt },
  ];
  try {
    const { result, envelope } = await claudeCliRun(system, prompt, label);
    const u = envelope.usage ?? {};
    reportGeneration({
      task: label,
      mode: "claude-cli",
      model: Object.keys(envelope.modelUsage ?? {})[0] ?? AI.cli.model,
      input,
      output: result,
      inputTokens: Number(u.input_tokens ?? 0) + Number(u.cache_read_input_tokens ?? 0) + Number(u.cache_creation_input_tokens ?? 0),
      outputTokens: Number(u.output_tokens ?? 0),
      cacheReadTokens: Number(u.cache_read_input_tokens ?? 0),
      costUsd: typeof envelope.total_cost_usd === "number" ? envelope.total_cost_usd : null,
      latencyMs: performance.now() - t0,
    });
    return result;
  } catch (e) {
    reportGeneration({ task: label, mode: "claude-cli", model: AI.cli.model, input, latencyMs: performance.now() - t0, error: e });
    throw e;
  }
}

async function claudeCliRun(system: string, prompt: string, label: string): Promise<{ result: string; envelope: any }> {
  const out = await new Promise<string>((resolve, reject) => {
    const child = spawn(AI.cli.command, ["-p", "--model", AI.cli.model, ...AI.cli.isolationArgs, "--output-format", "json", "--system-prompt", system], {
      cwd: os.tmpdir(),
      env: cliEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      traceCli(label, "délai");
      reject(new AiOutputError("claude -p : délai dépassé"));
    }, AI.cli.timeoutMs);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => {
      clearTimeout(timer);
      traceCli(label, code === 0 ? "ok" : `code ${code}`);
      if (code !== 0) reject(new AiOutputError(`claude -p : code ${code} ${stderr.slice(0, TRUNCATE.shortErrorChars)}`));
      else resolve(stdout);
    });
    child.stdin.end(prompt);
  });
  const envelope = JSON.parse(out);
  if (envelope.is_error) throw new AiOutputError(`claude -p : ${String(envelope.result).slice(0, TRUNCATE.shortErrorChars)}`);
  return { result: String(envelope.result), envelope };
}

const CliEnvelope = z.object({
  reply: z.string(),
  actions: z.array(z.object({ tool: z.string(), input: z.unknown() })),
});

export class ClaudeCliProvider implements AiProvider {
  mode: AiMode = "claude-cli";

  async generate<T>(req: AiRequest<T>): Promise<T> {
    const prompt = `${req.user}\n\nRéponds UNIQUEMENT par un objet JSON valide conforme à ce schéma JSON, sans texte autour :\n${JSON.stringify(z.toJSONSchema(req.schema))}`;
    return extractJson(await claudeCli(req.system, prompt, req.task)) as T;
  }

  // Without native tools: the model returns { reply, actions: [{ tool, input }] }, each action is
  // validated by its tool's schema then run in order.
  async chat(req: ChatRequest): Promise<ChatResult> {
    const toolList = req.tools.map((t) => `- ${t.name} : ${t.description}\n  schéma de input : ${JSON.stringify(z.toJSONSchema(t.schema))}`).join("\n");
    const history = req.messages.map((m) => `${m.role === "user" ? "UTILISATEUR" : "ASSISTANT"} : ${m.text}`).join("\n\n");
    const prompt = `${history}\n\nActions disponibles :\n${toolList}\n\nRéponds UNIQUEMENT par un objet JSON { "reply": "...", "actions": [{ "tool": "<nom>", "input": { ... } }] }, sans texte autour. Les actions s'exécutent dans l'ordre.`;
    const envelope = CliEnvelope.parse(extractJson(await claudeCli(req.system, prompt, "chat")));
    const actions: ChatResult["actions"] = [];
    for (const a of envelope.actions) actions.push({ tool: a.tool, input: a.input, outcome: await runAction(req, a.tool, a.input) });
    return { reply: envelope.reply, actions };
  }
}

// ---------- (c) Recorded answers (automated tests and end-to-end journey) ----------

export class DemoProvider implements AiProvider {
  mode: AiMode = "demo";
  // Without an argument: the repository's recorded answers. The tests pass their own answers.
  constructor(private fixtures?: Fixtures) {}
  async generate<T>(req: AiRequest<T>): Promise<T> {
    const t0 = performance.now();
    const input = [
      { role: "system", content: req.system },
      { role: "user", content: req.user },
    ];
    try {
      const out = demoAnswer(req.task, req.demoKey ?? "", this.fixtures, req.language) as T;
      reportGeneration({
        task: req.task,
        mode: this.mode,
        model: "demo",
        input,
        output: out,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        latencyMs: performance.now() - t0,
      });
      return out;
    } catch (e) {
      reportGeneration({ task: req.task, mode: this.mode, model: "demo", input, latencyMs: performance.now() - t0, error: e });
      throw e;
    }
  }
  async chat(req: ChatRequest): Promise<ChatResult> {
    const t0 = performance.now();
    const input = [{ role: "system", content: req.system }, ...req.messages.map((m) => ({ role: m.role, content: m.text }))];
    let raw: unknown;
    try {
      raw = demoAnswer("chat", req.demoKey ?? "", this.fixtures, req.language);
      reportGeneration({
        task: "chat",
        mode: this.mode,
        model: "demo",
        input,
        output: raw,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        latencyMs: performance.now() - t0,
        tools: req.tools.map((t) => ({ name: t.name, description: t.description })),
      });
    } catch (e) {
      reportGeneration({ task: "chat", mode: this.mode, model: "demo", input, latencyMs: performance.now() - t0, error: e });
      throw e;
    }
    const env = CliEnvelope.parse(raw);
    const actions: ChatResult["actions"] = [];
    for (const a of env.actions) actions.push({ tool: a.tool, input: a.input, outcome: await runAction(req, a.tool, a.input) });
    return { reply: env.reply, actions };
  }
}

// Self edition in production without any AI set up: every call says so (Settings > AI), the rest of the product works.
export class NoAiProvider implements AiProvider {
  readonly mode = "none" as const;
  generate<T>(_req: AiRequest<T>): Promise<T> {
    return Promise.reject(new UserError(EDITION_TEXT.aiNone, 503, "aiNotConfigured"));
  }
  chat(_req: ChatRequest): Promise<ChatResult> {
    return Promise.reject(new UserError(EDITION_TEXT.aiNone, 503, "aiNotConfigured"));
  }
}

// Records the answers of a real model to replay them later (AI_RECORD=1).
export class RecordingProvider implements AiProvider {
  constructor(private inner: AiProvider) {}
  get mode() {
    return this.inner.mode;
  }
  get model() {
    return this.inner.model;
  }
  async generate<T>(req: AiRequest<T>): Promise<T> {
    const out = await this.inner.generate(req);
    recordAnswer(req.task, req.demoKey ?? "", out);
    return out;
  }
  async chat(req: ChatRequest): Promise<ChatResult> {
    const out = await this.inner.chat(req);
    recordAnswer("chat", req.demoKey ?? "", { reply: out.reply, actions: out.actions.map((a) => ({ tool: a.tool, input: a.input })) });
    return out;
  }
}

// Provider choice:
// - AI_MODE=demo: recorded answers; AI_MODE=claude-cli: `claude -p` (local development only);
// - AI_MODE=anthropic or openrouter: the matching key is required;
// - AI_MODE=openai-compatible: any OpenAI-compatible service, AI_BASE_URL and AI_MODEL required (AI_API_KEY may be
//   empty for a local server such as Ollama);
// - AI_MODE empty: the Anthropic key, else the OpenRouter key, else AI_BASE_URL and AI_MODEL, else the recorded
//   answers. `claude -p` is NEVER chosen on its own.
// In production (hosted edition): one of the two keys is required, only the API modes are allowed (otherwise the server
// does not start). anyAi (self edition in production): any of the modes above except `claude -p`, or none at all (NoAiProvider,
// said on screen). Self edition: the choice saved in Settings > AI comes first (server/ai/settings.ts).
const AI_MODES = ["anthropic", "openrouter", "openai-compatible", "claude-cli", "demo"];
export function resolveProvider(env: {
  anthropicApiKey: string;
  openrouterApiKey?: string;
  aiMode: string;
  compatible?: { baseUrl: string; apiKey: string; model: string; fastModel?: string };
  production?: boolean;
  anyAi?: boolean;
  record?: boolean;
}): AiProvider {
  const mode = env.aiMode.trim();
  const openrouterKey = env.openrouterApiKey ?? "";
  const compatible = env.compatible?.baseUrl && env.compatible.model ? env.compatible : null;
  if (mode && !AI_MODES.includes(mode)) throw new Error(`Unknown AI_MODE: ${mode} (anthropic, openrouter, openai-compatible, claude-cli or demo).`);
  if (env.production && env.anyAi) {
    if (mode === "claude-cli") throw new Error("Production: AI_MODE=claude-cli is refused (local development only).");
  } else if (env.production) {
    if (!env.anthropicApiKey && !openrouterKey) throw new Error("Production: ANTHROPIC_API_KEY or OPENROUTER_API_KEY is required.");
    if (mode && !(AI.apiModes as readonly string[]).includes(mode))
      throw new Error(`Production: AI_MODE=${mode} is refused, only anthropic and openrouter are allowed.`);
  }
  if (mode === "anthropic" && !env.anthropicApiKey) throw new Error("AI_MODE=anthropic needs ANTHROPIC_API_KEY.");
  if (mode === "openrouter" && !openrouterKey) throw new Error("AI_MODE=openrouter needs OPENROUTER_API_KEY.");
  if (mode === "openai-compatible" && !compatible) throw new Error("AI_MODE=openai-compatible needs AI_BASE_URL and AI_MODEL.");
  let p: AiProvider;
  if (mode === "demo") p = new DemoProvider();
  else if (mode === "claude-cli") p = new ClaudeCliProvider();
  else if (mode === "openrouter") p = new OpenRouterProvider(openrouterKey);
  else if (mode === "openai-compatible") p = new OpenAiCompatibleProvider(compatible!);
  else if (env.anthropicApiKey) p = new AnthropicProvider(env.anthropicApiKey);
  else if (openrouterKey) p = new OpenRouterProvider(openrouterKey);
  else if (compatible) p = new OpenAiCompatibleProvider(compatible);
  // Self edition on a server: never recorded answers presented as a real AI.
  else if (env.production && env.anyAi) p = new NoAiProvider();
  else p = new DemoProvider();
  return env.record ? new RecordingProvider(p) : p;
}
