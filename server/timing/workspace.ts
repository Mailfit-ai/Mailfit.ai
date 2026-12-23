import { eq } from "drizzle-orm";
import { DEFAULT_TIMEZONE } from "../../shared/config.js";
import { schema } from "../db/index.js";
import type { Ctx } from "../context.js";

// Time zone of the workspace (the workspace setting, otherwise the one from the configuration).
export function workspaceTimezoneOf(ctx: Ctx): string {
  const w = ctx.db.select({ tz: schema.workspaces.timezone }).from(schema.workspaces).where(eq(schema.workspaces.id, ctx.workspace.id)).get();
  return w?.tz || DEFAULT_TIMEZONE;
}
