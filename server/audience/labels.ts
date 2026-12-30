import { LIMITS } from "../../shared/config.js";
import { ERR } from "../../shared/messages.js";
import { type Ctx, UserError } from "../context.js";

// Names a workspace gives its own fields (Contacts tab): shown everywhere instead of the technical name, in the
// interface (lib/session.tsx) and in what the server writes (server/i18n.ts, shared/attributes.ts).

const NAME = /^[A-Za-z0-9_.-]{1,80}$/;

export function fieldLabels(ctx: Pick<Ctx, "scope">): Record<string, string> {
  const rows = ctx.scope.prepare("SELECT name, label FROM attribute_labels WHERE workspace_id = @ws").all<{ name: string; label: string }>();
  return Object.fromEntries(rows.map((r) => [r.name, r.label]));
}

// An empty label gives the field back its default name.
export function setFieldLabel(ctx: Pick<Ctx, "scope" | "deps">, name: unknown, label: unknown) {
  const n = String(name ?? "").trim();
  if (!NAME.test(n)) throw new UserError(ERR.notFound, 404);
  const l = String(label ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, LIMITS.fieldLabelChars);
  if (!l) ctx.scope.prepare("DELETE FROM attribute_labels WHERE workspace_id = @ws AND name = @name").run({ name: n });
  else
    ctx.scope
      .prepare(
        "INSERT INTO attribute_labels (workspace_id, name, label, updated_at) VALUES (@ws, @name, @label, @now) ON CONFLICT (workspace_id, name) DO UPDATE SET label = excluded.label, updated_at = excluded.updated_at",
      )
      .run({ name: n, label: l, now: ctx.deps.now().toISOString() });
  return fieldLabels(ctx);
}
