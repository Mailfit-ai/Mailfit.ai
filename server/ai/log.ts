import { T } from "../db/scope.js";
import type { AiLogger } from "./tasks.js";
import type { Ctx } from "../context.js";
import { TRUNCATE } from "../../shared/config.js";

export function aiLogger(ctx: Ctx): AiLogger {
  return (task, mode, ok, error) => {
    ctx.scope.insert(T.aiCalls, { task, mode, ok: ok ? 1 : 0, error: error?.slice(0, TRUNCATE.errorChars) ?? null, createdAt: new Date().toISOString() });
  };
}
