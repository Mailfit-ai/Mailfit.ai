import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AI } from "../shared/config.js";
import { AiOutputError, cliEnv, OpenRouterError, OpenRouterProvider, resolveProvider, type ChatRequest } from "../server/ai/provider.js";

// No network call: fetch is simulated, each request is kept so it can be read back.
const KEY = "cle-de-test";

function fakeFetch(responses: { status?: number; body: unknown }[]) {
  const calls: { url: string; init: RequestInit; body: any }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, init, body: JSON.parse(String(init.body)) });
    const next = responses.shift();
    if (!next) throw new Error("plus de réponse simulée");
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200 });
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}

const noWait = async () => {};
const completion = (message: Record<string, unknown>, finish = "stop", native?: string) => ({
  body: {
    id: "gen-1",
    model: AI.openrouter.models.default,
    provider: "Google",
    choices: [{ finish_reason: finish, native_finish_reason: native ?? finish, message: { role: "assistant", ...message } }],
  },
});

const Answer = z.object({ title: z.string(), count: z.number().int() });
const req = { task: "retouch" as const, system: "Consigne", user: "Demande", schema: Answer };

describe("AI provider choice", () => {
  it("follows AI_MODE, then the keys, and refuses in production what is not an API", () => {
    const none = { anthropicApiKey: "", openrouterApiKey: "" };
    expect(resolveProvider({ ...none, aiMode: "" }).mode).toBe("demo");
    expect(resolveProvider({ anthropicApiKey: "a", openrouterApiKey: "", aiMode: "" }).mode).toBe("anthropic");
    expect(resolveProvider({ anthropicApiKey: "", openrouterApiKey: "o", aiMode: "" }).mode).toBe("openrouter");
    // Both keys, empty mode: Anthropic first.
    expect(resolveProvider({ anthropicApiKey: "a", openrouterApiKey: "o", aiMode: "" }).mode).toBe("anthropic");
    expect(resolveProvider({ anthropicApiKey: "a", openrouterApiKey: "o", aiMode: "openrouter" }).mode).toBe("openrouter");
    expect(resolveProvider({ anthropicApiKey: "a", openrouterApiKey: "o", aiMode: "anthropic" }).mode).toBe("anthropic");
    expect(() => resolveProvider({ anthropicApiKey: "a", openrouterApiKey: "", aiMode: "openrouter" })).toThrow(/AI_MODE=openrouter needs OPENROUTER_API_KEY/);
    expect(() => resolveProvider({ anthropicApiKey: "", openrouterApiKey: "o", aiMode: "anthropic" })).toThrow(/AI_MODE=anthropic needs ANTHROPIC_API_KEY/);
    expect(() => resolveProvider({ ...none, aiMode: "gpt" })).toThrow(/Unknown AI_MODE/);
    // claude -p: never chosen on its own, even without a key.
    expect(resolveProvider({ ...none, aiMode: "claude-cli" }).mode).toBe("claude-cli");
    expect(resolveProvider({ ...none, aiMode: "demo" }).mode).toBe("demo");
  });

  it("production: one of the two keys, anthropic and openrouter modes only", () => {
    const prod = { production: true };
    expect(() => resolveProvider({ anthropicApiKey: "", openrouterApiKey: "", aiMode: "", ...prod })).toThrow(/ANTHROPIC_API_KEY or OPENROUTER_API_KEY/);
    expect(resolveProvider({ anthropicApiKey: "", openrouterApiKey: "o", aiMode: "", ...prod }).mode).toBe("openrouter");
    expect(resolveProvider({ anthropicApiKey: "", openrouterApiKey: "o", aiMode: "openrouter", ...prod }).mode).toBe("openrouter");
    expect(resolveProvider({ anthropicApiKey: "a", openrouterApiKey: "", aiMode: "", ...prod }).mode).toBe("anthropic");
    for (const aiMode of ["claude-cli", "demo"]) {
      expect(() => resolveProvider({ anthropicApiKey: "a", openrouterApiKey: "o", aiMode, ...prod })).toThrow(/refused, only anthropic and openrouter/);
    }
    expect(() => resolveProvider({ anthropicApiKey: "a", openrouterApiKey: "", aiMode: "openrouter", ...prod })).toThrow(/OPENROUTER_API_KEY/);
  });

  it("the OpenRouter key never goes to the claude -p child process", () => {
    expect(cliEnv({ PATH: "/usr/bin", OPENROUTER_API_KEY: "o", ANTHROPIC_API_KEY: "a" })).toEqual({ PATH: "/usr/bin" });
    expect(AI.cli.envKeys).not.toContain("OPENROUTER_API_KEY");
  });
});

describe("OpenRouter provider: generate", () => {
  it("asks for a structured output and returns the answer validated by the schema", async () => {
    const { fetcher, calls } = fakeFetch([completion({ content: JSON.stringify({ title: "Bonjour", count: 3 }) })]);
    const out = await new OpenRouterProvider(KEY, fetcher, noWait).generate(req);
    expect(out).toEqual({ title: "Bonjour", count: 3 });
    const { url, init, body } = calls[0];
    expect(url).toBe(AI.openrouter.url);
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
    expect(body.model).toBe(AI.openrouter.models.default);
    expect(body.provider).toEqual(AI.openrouter.provider);
    expect(body.response_format.type).toBe("json_schema");
    expect(body.response_format.json_schema.strict).toBe(true);
    expect(body.response_format.json_schema.schema.required).toEqual(["title", "count"]);
    expect(body.messages[0]).toEqual({ role: "system", content: "Consigne" });
    // The key only travels in the header, never in the body.
    expect(String(init.body)).not.toContain(KEY);
  });

  it("fast model when the request says so", async () => {
    const { fetcher, calls } = fakeFetch([completion({ content: JSON.stringify({ title: "x", count: 1 }) })]);
    await new OpenRouterProvider(KEY, fetcher, noWait).generate({ ...req, fast: true });
    expect(calls[0].body.model).toBe(AI.openrouter.models.fast);
    expect(calls[0].body.reasoning).toEqual({ effort: AI.effort.fast });
  });

  it("an answer that does not match the schema is an AiOutputError", async () => {
    const { fetcher } = fakeFetch([completion({ content: JSON.stringify({ title: "Bonjour", count: "trois" }) })]);
    await expect(new OpenRouterProvider(KEY, fetcher, noWait).generate(req)).rejects.toThrow(AiOutputError);
  });

  it("an answer that is not JSON is unreadable", async () => {
    const { fetcher } = fakeFetch([completion({ content: "Je ne sais pas." })]);
    await expect(new OpenRouterProvider(KEY, fetcher, noWait).generate(req)).rejects.toThrow(/illisible/);
  });

  it("model refusal", async () => {
    const { fetcher } = fakeFetch([completion({ content: "" }, "content_filter", "refusal")]);
    await expect(new OpenRouterProvider(KEY, fetcher, noWait).generate(req)).rejects.toThrow(/refusé/);
  });

  it("truncated answer", async () => {
    const { fetcher } = fakeFetch([completion({ content: '{"title": "Bon' }, "length", "max_tokens")]);
    const err = await new OpenRouterProvider(KEY, fetcher, noWait).generate(req).catch((e) => e);
    expect(err).toBeInstanceOf(AiOutputError);
    expect(err.message).toMatch(/tronquée/);
  });

  it("attaches the images as data URLs, after the text", async () => {
    const { fetcher, calls } = fakeFetch([completion({ content: JSON.stringify({ title: "Logo", count: 1 }) })]);
    await new OpenRouterProvider(KEY, fetcher, noWait).generate({ ...req, images: [{ mime: "image/png", base64: "iVBORw0KGgo=" }] });
    const content = calls[0].body.messages[1].content;
    expect(content[0]).toEqual({ type: "text", text: "Demande" });
    expect(content[1]).toEqual({ type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } });
  });

  it("retries on 429 then succeeds; a 401 goes up without a retry and without the key", async () => {
    const ok = fakeFetch([
      { status: 429, body: { error: { code: 429, message: "Rate limited" } } },
      completion({ content: JSON.stringify({ title: "x", count: 1 }) }),
    ]);
    await expect(new OpenRouterProvider(KEY, ok.fetcher, noWait).generate(req)).resolves.toEqual({ title: "x", count: 1 });
    expect(ok.calls).toHaveLength(2);
    const ko = fakeFetch([{ status: 401, body: { error: { code: 401, message: "No auth credentials found" } } }]);
    const err = await new OpenRouterProvider(KEY, ko.fetcher, noWait).generate(req).catch((e) => e);
    expect(err).toBeInstanceOf(OpenRouterError);
    expect(err.status).toBe(401);
    expect(err.message).not.toContain(KEY);
    expect(ko.calls).toHaveLength(1);
  });

  it("503: no provider meets the preferences, after the retries", async () => {
    const body = { error: { code: 503, message: "No endpoints found matching your data policy" } };
    const { fetcher, calls } = fakeFetch(Array.from({ length: AI.openrouter.retries + 1 }, () => ({ status: 503, body })));
    await expect(new OpenRouterProvider(KEY, fetcher, noWait).generate(req)).rejects.toThrow(/OpenRouter 503/);
    expect(calls).toHaveLength(AI.openrouter.retries + 1);
  });
});

describe("OpenRouter provider: chat", () => {
  it("tool loop over two turns, the tool error goes back to the model", async () => {
    const executed: unknown[] = [];
    const chatReq: ChatRequest = {
      system: "Assistant",
      messages: [{ role: "user", text: "Renomme la newsletter en Hiver" }],
      tools: [{ name: "rename", description: "Renomme la newsletter", schema: z.object({ title: z.string().min(1) }) }],
      execute: async (_tool, input) => (executed.push(input), { ok: true, result: "Renommée." }),
    };
    const { fetcher, calls } = fakeFetch([
      // Turn 1: invalid parameters (empty title), refused by the tool's schema.
      completion(
        {
          content: "Je renomme.",
          tool_calls: [{ id: "call_1", type: "function", function: { name: "rename", arguments: '{"title":""}' } }],
          reasoning_details: [{ type: "reasoning.text", text: "…", signature: "sig" }],
        },
        "tool_calls",
      ),
      // Turn 2: the model corrects itself.
      completion(
        { content: null, tool_calls: [{ id: "call_2", type: "function", function: { name: "rename", arguments: '{"title":"Hiver"}' } }] },
        "tool_calls",
      ),
      // Turn 3: final answer.
      completion({ content: "C'est fait." }),
    ]);
    const out = await new OpenRouterProvider(KEY, fetcher, noWait).chat(chatReq);
    expect(out.reply).toBe("Je renomme.\n\nC'est fait.");
    expect(out.actions.map((a) => a.outcome.ok)).toEqual([false, true]);
    expect(executed).toEqual([{ title: "Hiver" }]);
    expect(calls).toHaveLength(3);
    const first = calls[0].body;
    expect(first.tools[0]).toMatchObject({ type: "function", function: { name: "rename", parameters: { type: "object" } } });
    expect(first.tool_choice).toBe("auto");
    // Turn 2: the assistant's message is sent back as is (reasoning included), followed by the error result.
    const second = calls[1].body.messages;
    expect(second.at(-2).reasoning_details).toEqual([{ type: "reasoning.text", text: "…", signature: "sig" }]);
    expect(second.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_1" });
    expect(second.at(-1).content).toMatch(/^Error: Paramètres invalides/);
    expect(calls[2].body.messages.at(-1)).toEqual({ role: "tool", tool_call_id: "call_2", content: "Renommée." });
  });

  it("refusal during the thread", async () => {
    const { fetcher } = fakeFetch([completion({ content: "" }, "content_filter", "refusal")]);
    const chatReq: ChatRequest = { system: "", messages: [{ role: "user", text: "x" }], tools: [], execute: async () => ({ ok: true, result: "" }) };
    await expect(new OpenRouterProvider(KEY, fetcher, noWait).chat(chatReq)).rejects.toThrow(AiOutputError);
  });
});
