# AI providers

Mailfit asks an AI to sort contacts, write the versions of a newsletter and answer in the editor's conversation.
Which AI answers is a setting of the installation. In the local edition (`MAILFIT_EDITION=self`, the default) it is
set in **Settings > AI and enrichment** or by environment variables; the hosted edition (`cloud`) only reads its
environment variables.

## The four settings

| Setting | What you give | Notes |
|---|---|---|
| OpenRouter | API key, model (optional), fast model (optional) | the address (`https://openrouter.ai/api/v1`) is filled in; any model of [openrouter.ai/models](https://openrouter.ai/models), written as OpenRouter writes it (`anthropic/claude-opus-5.5`, `mistralai/...`); empty model: the product's default models. Every request asks OpenRouter for providers that neither keep nor reuse the data (`data_collection: "deny"`, `zdr: true`): a model without such a provider is refused by OpenRouter, with its message |
| OpenAI-compatible service | base address, model, key (optional for a local server), fast model (optional) | OpenAI, Mistral, Kimi, Ollama, LM Studio and any server that speaks the `chat/completions` API |
| Anthropic | API key, model (optional) | empty model: the product's default models |
| Demo | nothing | recorded answers from `server/ai/demo/fixtures.json`; nothing leaves the computer |

A fresh installation on your own computer runs in demo mode.

### In the interface

**Settings > AI and enrichment** (the account owner):

1. Choose the type of service and fill in the fields.
2. **Test** makes one real, tiny call (16 tokens at most) with what is typed, saved or not, and says what is wrong:
   address unreachable, key refused, unknown model, rate limited, or the service's own error.
3. **Save** stores the setting. The key is encrypted with `MASTER_KEY` in the database, is never sent back to the
   browser and is never written to the logs. Leaving the key field empty keeps the saved key.
4. **Back to environment variables** deletes the saved setting; the variables below apply again.

A saved setting wins over the environment variables.

### By environment variables

| Variable | Use |
|---|---|
| `AI_MODE` | `anthropic`, `openrouter`, `openai-compatible`, `claude-cli` or `demo`. Empty: Anthropic when `ANTHROPIC_API_KEY` is set, else OpenRouter when `OPENROUTER_API_KEY` is set, else the compatible service when `AI_BASE_URL` and `AI_MODEL` are set, else demo |
| `AI_BASE_URL` | base address of the compatible service, e.g. `https://api.openai.com/v1` or `http://127.0.0.1:11434/v1` |
| `AI_API_KEY` | its key; may stay empty for a local server |
| `AI_MODEL` | model name, as the service writes it |
| `AI_FAST_MODEL` | model for short tasks; empty: `AI_MODEL` |
| `ANTHROPIC_API_KEY` | Anthropic key |
| `OPENROUTER_API_KEY` | OpenRouter key (OpenRouter is also reachable as a compatible service) |

`claude-cli` runs `claude -p` with the Claude subscription of the machine. It is meant for development, is never
chosen on its own and is not offered in the interface.

`AI_MODE=openrouter` uses the product's own models. To pick another model by variables, use the compatible service:
`AI_MODE=openai-compatible`, `AI_BASE_URL=https://openrouter.ai/api/v1`, `AI_API_KEY` and `AI_MODEL`; or set it in
Settings > AI and enrichment, which also sends the privacy preferences above.

## In production

With `NODE_ENV=production` (docs/self-hosting.md):

- **Self edition**: any of the settings above, by the interface or by the variables, except `claude-cli`. Without any,
  the server starts anyway: a banner says that no AI is set up, and every task that needs one says so instead of
  answering. Recorded answers are used only when `AI_MODE=demo` asks for them.
- **Hosted edition**: `ANTHROPIC_API_KEY` or `OPENROUTER_API_KEY` is required, and only `anthropic` and `openrouter`
  are accepted as `AI_MODE`; otherwise the server does not start.

## How answers are checked

Every task describes the answer it expects with a schema (`zod`). The provider asks for that shape, and the answer
is validated before anything is stored.

- **Structured output.** A compatible service is first asked for `response_format: json_schema`. If it refuses,
  Mailfit asks for `json_object`, then writes the schema in the prompt and reads the JSON out of the text. A mode
  the service refused is not asked again for that model.
- **Token limit.** `max_tokens` is sent first; a service that refuses it gets `max_completion_tokens`, then no limit.
- **Tools.** The editor's conversation uses native function calls. A service that refuses them gets a JSON envelope
  instead (`{ "reply": "...", "actions": [{ "tool": "...", "input": {...} }] }`); each action is validated by the
  tool's schema, exactly like a native call.
- **Unusable answer.** An answer that is empty, cut by the length limit or does not match the schema is asked for
  once more. If the second answer is unusable too, the task stops with a message that names the model and suggests
  trying another one. Nothing half-written is stored.
- **Service errors** (unreachable, key refused, unknown model) are not retried as unusable answers: they stop the
  task at once with their own message. Network failures and HTTP 408, 429, 502 and 503 are retried twice with a
  growing wait.

## Missing capabilities

| Capability | Used for | Without it |
|---|---|---|
| Images in the prompt | suggesting alternative text for images | the suggestion stops with a message naming the model; the rest works |
| Native tools | actions in the editor's conversation | JSON envelope, see above |
| JSON schema mode | every structured task | JSON mode, then schema in the prompt |

Small local models may follow the schema poorly. The error message then says which model failed; a larger model,
or a service with JSON schema support, usually solves it.

## Adding a provider

A provider implements `AiProvider` in `server/ai/provider.ts`:

```ts
interface AiProvider {
  mode: AiMode;
  model?: string; // named in error messages
  generate<T>(req: AiRequest<T>): Promise<T>; // one structured answer, validated by req.schema
  chat(req: ChatRequest): Promise<ChatResult>; // the editor's conversation, with tools
}
```

- Throw `AiOutputError` when the answer is unusable: the caller asks once more (`server/ai/tasks.ts`).
- Throw `AiServiceError` (`server/ai/openai-compatible.ts`) when the service itself fails; its message is shown to
  the user as is and must never contain the key.
- Register the mode in `AI.apiModes` (`shared/config/ai.ts`) if it calls a remote API, and in `resolveProvider`.

`server/ai/openai-compatible.ts` is the reference implementation; `tests/edition-ai.test.ts` runs it against a fake
service.
