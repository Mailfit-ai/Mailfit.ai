import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { AI } from "../../shared/config.js";
import { EDITION_TEXT } from "../../shared/messages.js";
import type { AiMode } from "../../shared/types.js";
import { AiOutputError, extractJson, runAction, type AiProvider, type AiRequest, type ChatRequest, type ChatResult } from "./provider.js";
import { textOf, parseArguments } from "./chat-format.js";

// Any service that speaks the OpenAI "chat completions" API: OpenAI, OpenRouter, Mistral, Kimi, Ollama, LM Studio...
// Contract and degradation rules: docs/ai-providers.md.
// - Structured output: JSON schema first, then plain JSON mode, then the schema written in the prompt. A mode the
//   service refuses is not asked again for this model.
// - Tools (assistant): native function calls; a service that refuses them gets the JSON envelope instead.
// - Every answer is validated by its schema; the caller asks again once (server/ai/tasks.ts, run).
// - Errors name the cause (address unreachable, key refused, unknown model) and never contain the key.

export interface CompatibleConfig {
  // Base address, e.g. https://api.openai.com/v1 or http://127.0.0.1:11434/v1 (".../chat/completions" is accepted).
  baseUrl: string;
  apiKey: string;
  model: string;
  // Model for quick tasks; empty: the same model.
  fastModel?: string;
  // A named service reached through this API (OpenRouter in Settings > AI): its mode, its extra headers and the fields
  // added to every request (OpenRouter's provider preferences).
  mode?: AiMode;
  headers?: Record<string, string>;
  extraBody?: Record<string, unknown>;
}

export type FailureKind = "unreachable" | "timeout" | "keyRefused" | "modelUnknown" | "rateLimited" | "contextTooLong" | "badAddress" | "serviceError";

// A failure of the service itself (not of the answer). message is shown to the user as is.
export class AiServiceError extends Error {
  constructor(
    public kind: FailureKind,
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

type StructuredMode = (typeof AI.compatible.structuredModes)[number];

export function normalizeBaseUrl(raw: string): string {
  let v = String(raw ?? "")
    .trim()
    .replace(/\/+$/, "");
  if (v.endsWith(AI.compatible.path)) v = v.slice(0, -AI.compatible.path.length);
  return v.replace(/\/+$/, "");
}

export function baseUrlProblem(raw: string): string | null {
  const v = normalizeBaseUrl(raw);
  try {
    const u = new URL(v);
    if (u.protocol !== "http:" && u.protocol !== "https:") return EDITION_TEXT.aiBadAddress;
    if (u.username || u.password || u.search || u.hash) return EDITION_TEXT.aiBadAddress;
    return null;
  } catch {
    return EDITION_TEXT.aiBadAddress;
  }
}

const fill = (s: string, vars: Record<string, string | number>) => Object.entries(vars).reduce((acc, [k, v]) => acc.split(`{${k}}`).join(String(v)), s);

function errorText(data: any, text: string): string {
  const m = data?.error?.message ?? data?.message ?? data?.detail ?? (typeof data?.error === "string" ? data.error : "");
  return String(m || text || "").slice(0, 300);
}

// Which part of the request the service refused, read from its error message (each service words it its own way).
const MENTIONS = {
  structured: /response_format|json_schema|json schema|structured|schema/i,
  tools: /tool|function/i,
  maxTokens: /max_tokens|max_completion_tokens|maximum.*tokens/i,
  images: /image|vision|multimodal|image_url/i,
  context: /context length|context window|maximum context|too many tokens|prompt is too long|reduce the length/i,
  model: /model/i,
};

function classifyFailure(status: number, message: string, model: string): AiServiceError {
  const T = EDITION_TEXT;
  if (status === 401 || status === 403) return new AiServiceError("keyRefused", status, T.aiKeyRefused);
  if (MENTIONS.context.test(message)) return new AiServiceError("contextTooLong", status, fill(T.aiContextTooLong, { model }));
  if (
    (status === 404 || status === 400 || status === 422) &&
    MENTIONS.model.test(message) &&
    /not.?found|does not exist|unknown|invalid|no such|not supported|unavailable/i.test(message)
  )
    return new AiServiceError("modelUnknown", status, fill(T.aiModelUnknown, { model }));
  if (status === 404) return new AiServiceError("badAddress", status, T.aiNotFound);
  if (status === 429) return new AiServiceError("rateLimited", status, T.aiRateLimited);
  return new AiServiceError("serviceError", status, fill(T.aiServiceError, { status, detail: message || "-" }));
}

interface CallOptions {
  // The request carries images: a refusal of them is reported as such.
  images?: boolean;
}

export class OpenAiCompatibleProvider implements AiProvider {
  mode: AiMode = "openai-compatible";
  private structured: StructuredMode = AI.compatible.structuredModes[0];
  private tools = true;
  private tokensField: "max_tokens" | "max_completion_tokens" | null = "max_tokens";
  private url: string;

  constructor(
    private cfg: CompatibleConfig,
    private fetcher: typeof fetch = fetch,
    private sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {
    this.url = `${normalizeBaseUrl(cfg.baseUrl)}${AI.compatible.path}`;
    if (cfg.mode) this.mode = cfg.mode;
  }

  get model(): string {
    return this.cfg.model;
  }

  private headers(): Record<string, string> {
    return { "Content-Type": "application/json", ...this.cfg.headers, ...(this.cfg.apiKey ? { Authorization: `Bearer ${this.cfg.apiKey}` } : {}) };
  }

  // One request, with new attempts on passing failures. Network failures and refusals become AiServiceError.
  private async post(body: Record<string, unknown>, timeoutMs: number = AI.compatible.timeoutMs): Promise<{ status: number; data: any; text: string }> {
    const cfg = AI.compatible;
    for (let attempt = 0; ; attempt++) {
      const retry = attempt < cfg.retries;
      let res: Response;
      try {
        res = await this.fetcher(this.url, {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify({ ...body, ...this.cfg.extraBody }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        const timeout = (e as Error).name === "TimeoutError";
        if (retry && !timeout) {
          await this.sleep(cfg.retryDelayMs * (attempt + 1));
          continue;
        }
        throw timeout
          ? new AiServiceError("timeout", 0, fill(EDITION_TEXT.aiTimeout, { model: this.cfg.model }))
          : new AiServiceError("unreachable", 0, fill(EDITION_TEXT.aiUnreachable, { url: normalizeBaseUrl(this.cfg.baseUrl) }));
      }
      const text = await res.text();
      let data: any = null;
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
      if (res.ok && data && !(data.error && !data.choices)) return { status: res.status, data, text };
      const status = res.ok ? Number(data?.error?.code) || 502 : res.status;
      if (retry && (cfg.retryStatus as readonly number[]).includes(status)) {
        await this.sleep(cfg.retryDelayMs * (attempt + 1));
        continue;
      }
      if (res.ok && !data) throw new AiOutputError(fill(EDITION_TEXT.aiUnusableAnswer, { model: this.cfg.model, detail: EDITION_TEXT.aiNotJson }));
      return { status, data, text };
    }
  }

  // Sends the request, dropping what the service refuses (token field, JSON mode, tools) and asking again.
  private async call(build: () => Record<string, unknown>, opts: CallOptions = {}, timeoutMs?: number): Promise<any> {
    for (let i = 0; i < 6; i++) {
      const body = build();
      if (this.tokensField) body[this.tokensField] = (body.__maxTokens as number) ?? AI.maxTokens;
      delete body.__maxTokens;
      const r = await this.post(body, timeoutMs);
      if (r.status >= 200 && r.status < 300) return r.data;
      const message = errorText(r.data, r.text);
      const refusal = r.status === 400 || r.status === 422;
      if (refusal && this.tokensField && MENTIONS.maxTokens.test(message)) {
        this.tokensField = this.tokensField === "max_tokens" ? "max_completion_tokens" : null;
        continue;
      }
      if (refusal && "response_format" in body && MENTIONS.structured.test(message)) {
        this.downgradeStructured();
        continue;
      }
      if (refusal && "tools" in body && MENTIONS.tools.test(message)) {
        this.tools = false;
        continue;
      }
      if (refusal && opts.images && MENTIONS.images.test(message)) throw new AiOutputError(fill(EDITION_TEXT.aiNoImages, { model: this.cfg.model }));
      throw classifyFailure(r.status, message, this.cfg.model);
    }
    throw new AiServiceError("serviceError", 400, fill(EDITION_TEXT.aiServiceError, { status: 400, detail: "-" }));
  }

  private downgradeStructured() {
    const modes = AI.compatible.structuredModes;
    const i = modes.indexOf(this.structured);
    this.structured = modes[Math.min(i + 1, modes.length - 1)];
  }

  // The message of the model, or the reason it is unusable (refusal, cut answer).
  private choiceOf(data: any): any {
    const choice = data?.choices?.[0];
    const unusable = (detail: string) => new AiOutputError(fill(EDITION_TEXT.aiUnusableAnswer, { model: this.cfg.model, detail }));
    if (!choice?.message) throw unusable(EDITION_TEXT.aiEmptyAnswer);
    if (choice.finish_reason === "content_filter" || choice.message.refusal) throw unusable(EDITION_TEXT.aiRefused);
    if (choice.finish_reason === "length") throw unusable(EDITION_TEXT.aiCutAnswer);
    return choice;
  }

  async generate<T>(req: AiRequest<T>): Promise<T> {
    const model = req.fast && this.cfg.fastModel ? this.cfg.fastModel : this.cfg.model;
    const schema = betaZodOutputFormat(req.schema).schema;
    const data = await this.call(
      () => {
        const user = this.structured === "prompt" ? `${req.user}\n\n${schemaInstruction(schema)}` : req.user;
        const content = req.images?.length
          ? [{ type: "text", text: user }, ...req.images.map((i) => ({ type: "image_url", image_url: { url: `data:${i.mime};base64,${i.base64}` } }))]
          : user;
        const body: Record<string, unknown> = {
          model,
          messages: [
            { role: "system", content: this.structured === "json_object" ? `${req.system}\n\n${schemaInstruction(schema)}` : req.system },
            { role: "user", content },
          ],
        };
        // Not strict: OpenAI's strict mode wants every field required, and the schemas have optional ones.
        if (this.structured === "json_schema")
          body.response_format = { type: "json_schema", json_schema: { name: req.task.replace(/[^a-zA-Z0-9_-]/g, "_"), strict: false, schema } };
        else if (this.structured === "json_object") body.response_format = { type: "json_object" };
        return body;
      },
      { images: !!req.images?.length },
    );
    const text = textOf(this.choiceOf(data).message.content);
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      try {
        raw = extractJson(text);
      } catch {
        throw new AiOutputError(fill(EDITION_TEXT.aiUnusableAnswer, { model, detail: EDITION_TEXT.aiNotJson }));
      }
    }
    const parsed = req.schema.safeParse(raw);
    if (!parsed.success) {
      const fields = parsed.error.issues
        .slice(0, 3)
        .map((i) => i.path.join(".") || "-")
        .join(", ");
      throw new AiOutputError(fill(EDITION_TEXT.aiUnusableAnswer, { model, detail: fill(EDITION_TEXT.aiMissingFields, { fields }) }));
    }
    return parsed.data;
  }

  // An unusable answer is asked for once more, as long as no action has run yet (an action changes the newsletter).
  async chat(req: ChatRequest): Promise<ChatResult> {
    let ran = false;
    const tracked: ChatRequest = { ...req, execute: (tool, input) => ((ran = true), req.execute(tool, input)) };
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.chatOnce(tracked);
      } catch (e) {
        if (!(e instanceof AiOutputError) || ran || attempt >= AI.maxAttempts) throw e;
      }
    }
  }

  private async chatOnce(req: ChatRequest): Promise<ChatResult> {
    if (!this.tools) return this.chatWithEnvelope(req);
    const tools = req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: z.toJSONSchema(t.schema) } }));
    const messages: any[] = [{ role: "system", content: req.system }, ...req.messages.map((m) => ({ role: m.role, content: m.text }))];
    const actions: ChatResult["actions"] = [];
    const texts: string[] = [];
    for (let round = 0; round < AI.maxToolRounds; round++) {
      const data = await this.call(() => (this.tools ? { model: this.cfg.model, messages, tools, tool_choice: "auto" } : { model: this.cfg.model, messages }));
      // The service refused tools during this call: the envelope takes over for the whole exchange.
      if (!this.tools && round === 0) return this.chatWithEnvelope(req);
      const choice = this.choiceOf(data);
      const message = choice.message;
      const text = textOf(message.content).trim();
      messages.push({ role: "assistant", content: message.content ?? "", ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}) });
      const calls: any[] = message.tool_calls ?? [];
      // A reply that is only JSON is never shown as is: the envelope's reply and actions when it is one, else nothing
      // (an empty exchange is asked for again, then named as unusable).
      const json = bareJson(text);
      if (json === undefined) {
        if (text) texts.push(text);
      } else {
        const envelope = Envelope.safeParse(json);
        if (envelope.success) {
          if (envelope.data.reply.trim()) texts.push(envelope.data.reply.trim());
          for (const a of envelope.data.actions) actions.push({ tool: a.tool, input: a.input, outcome: await runAction(req, a.tool, a.input) });
        }
      }
      for (const call of calls) {
        const name = String(call.function?.name ?? "");
        const input = parseArguments(call.function?.arguments);
        const outcome = await runAction(req, name, input);
        actions.push({ tool: name, input, outcome });
        messages.push({ role: "tool", tool_call_id: call.id, content: outcome.ok ? outcome.result : `Error: ${outcome.error}` });
      }
      if (calls.length === 0) break;
    }
    if (!texts.length && !actions.length)
      throw new AiOutputError(fill(EDITION_TEXT.aiUnusableAnswer, { model: this.cfg.model, detail: EDITION_TEXT.aiEmptyAnswer }));
    return { reply: texts.join("\n\n"), actions };
  }

  // Without native tools: the model answers { reply, actions: [{ tool, input }] }; each action is validated by the
  // schema of its tool, then run in order (same contract as the recorded replies).
  private async chatWithEnvelope(req: ChatRequest): Promise<ChatResult> {
    const toolList = req.tools.map((t) => `- ${t.name}: ${t.description}\n  input schema: ${JSON.stringify(z.toJSONSchema(t.schema))}`).join("\n");
    const history = req.messages.map((m) => `${m.role === "user" ? "USER" : "ASSISTANT"}: ${m.text}`).join("\n\n");
    const prompt = `${history}\n\nAvailable actions:\n${toolList}\n\nAnswer ONLY with a JSON object { "reply": "...", "actions": [{ "tool": "<name>", "input": { ... } }] }, no text around it. Actions run in order.`;
    const data = await this.call(() => ({
      model: this.cfg.model,
      messages: [
        { role: "system", content: req.system },
        { role: "user", content: prompt },
      ],
    }));
    const text = textOf(this.choiceOf(data).message.content);
    let envelope: { reply: string; actions: { tool: string; input: unknown }[] };
    try {
      envelope = Envelope.parse(extractJson(text));
    } catch {
      throw new AiOutputError(fill(EDITION_TEXT.aiUnusableAnswer, { model: this.cfg.model, detail: EDITION_TEXT.aiNotJson }));
    }
    const actions: ChatResult["actions"] = [];
    for (const a of envelope.actions) actions.push({ tool: a.tool, input: a.input, outcome: await runAction(req, a.tool, a.input) });
    return { reply: envelope.reply, actions };
  }

  // The "Test" button: a tiny real call. Resolves with the model the service says it used.
  async ping(): Promise<{ model: string }> {
    const data = await this.call(
      () => ({ model: this.cfg.model, messages: [{ role: "user", content: "Reply with the single word OK." }], __maxTokens: AI.compatible.testMaxTokens }),
      {},
      AI.compatible.testTimeoutMs,
    );
    if (!data?.choices?.[0]?.message)
      throw new AiOutputError(fill(EDITION_TEXT.aiUnusableAnswer, { model: this.cfg.model, detail: EDITION_TEXT.aiEmptyAnswer }));
    return { model: String(data.model ?? this.cfg.model) };
  }
}

// The parsed value of a text that is only a JSON object or array (in a ```json block or not); undefined otherwise.
function bareJson(text: string): unknown {
  const t = text
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  if (!/^[[{]/.test(t)) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

const Envelope = z.object({ reply: z.string(), actions: z.array(z.object({ tool: z.string(), input: z.unknown() })).default([]) });

function schemaInstruction(schema: unknown): string {
  return `Answer ONLY with one valid JSON object that follows this JSON schema, with no text around it:\n${JSON.stringify(schema)}`;
}
