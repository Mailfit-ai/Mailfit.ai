import { currentLocale } from "../i18n.js";
import { OUTPUT_LANGUAGE_MARK, outputLanguageInstruction } from "../intelligence/lang.js";
import { and, count, eq } from "drizzle-orm";
import { aiCallsPerMonth } from "../../shared/config.js";
import { ERR } from "../../shared/messages.js";
import { schema, type Db } from "../db/index.js";
import { monthOf, orgPlan } from "../billing/quota.js";
import { UserError } from "../context.js";
import type { AiProvider, AiRequest, ChatRequest, ChatResult } from "./provider.js";
import { withAiCaller } from "../analytics/llm.js";
import type { Who } from "../analytics/index.js";

// Monthly cap on AI calls per organization, proportional to the plan (AI_LIMITS). Each call is reserved
// BEFORE it is made, in a single synchronous block: two simultaneous requests never exceed the cap.

export class AiBudgetError extends UserError {
  constructor() {
    super(ERR.aiMonthlyCap, 429, "aiMonthlyCap");
  }
}

export function aiUsage(db: Db, orgId: string, now: Date) {
  const row = db
    .select({ n: count() })
    .from(schema.aiUsage)
    .where(and(eq(schema.aiUsage.orgId, orgId), eq(schema.aiUsage.month, monthOf(now))))
    .get();
  return { used: row?.n ?? 0, limit: aiCallsPerMonth(orgPlan(db, orgId, now)) };
}

export function assertAiBudget(db: Db, orgId: string, now: Date) {
  const u = aiUsage(db, orgId, now);
  if (u.used >= u.limit) throw new AiBudgetError();
}

export function reserveAiCall(db: Db, input: { orgId: string; workspaceId: string; task: string; now: Date }) {
  db.$client.transaction(() => {
    assertAiBudget(db, input.orgId, input.now);
    db.insert(schema.aiUsage)
      .values({ orgId: input.orgId, month: monthOf(input.now), workspaceId: input.workspaceId, task: input.task, createdAt: input.now.toISOString() })
      .run();
  })();
}

// The AI provider as seen by a request: every call first goes through the organization's cap.
export class BudgetedProvider implements AiProvider {
  constructor(
    private inner: AiProvider,
    private reserve: (task: string) => void,
    // Audience analytics: person and groups of each call (scheduled tasks included).
    private who?: Who,
  ) {}
  get mode() {
    return this.inner.mode;
  }
  get model() {
    return this.inner.model;
  }
  // Same cap, different provider (demo account: recorded answers only).
  withInner(inner: AiProvider): BudgetedProvider {
    return new BudgetedProvider(inner, this.reserve, this.who);
  }
  // Same provider and analytics, outside the monthly cap of AI calls: personalization at send time has its own
  // counting (credits) and its own daily safety cap (server/personalization/service.ts).
  outsideMonthlyCap(): AiProvider {
    return {
      mode: this.mode,
      model: this.model,
      generate: (req) => withAiCaller(this.who, () => this.inner.generate(withOutputLanguage(req))),
      chat: (req) => withAiCaller(this.who, () => this.inner.chat(withOutputLanguage(req))),
    };
  }
  generate<T>(req: AiRequest<T>): Promise<T> {
    this.reserve(req.task);
    return withAiCaller(this.who, () => this.inner.generate(withOutputLanguage(req)));
  }
  chat(req: ChatRequest): Promise<ChatResult> {
    this.reserve("chat");
    return withAiCaller(this.who, () => this.inner.chat(withOutputLanguage(req)));
  }
}

// Languages: every AI call gets a clear output-language instruction, appended to its system prompt.
// Without a given language: the user's interface language (current request).
export function withOutputLanguage<R extends { system: string; language?: string; content?: boolean }>(req: R): R {
  const language = req.language ?? currentLocale();
  if (req.system.includes(OUTPUT_LANGUAGE_MARK)) return { ...req, language };
  return { ...req, language, system: `${req.system}${outputLanguageInstruction(req.content ? "content" : "ui", language)}` };
}
