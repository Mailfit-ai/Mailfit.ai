import { AUTOMATION } from "../../shared/config.js";
import { AUTOMATION_ERR } from "../../shared/messages.js";
import { CONDITIONS } from "../../shared/workflow.js";
import { requirePermission } from "../accounts/service.js";
import { UserError, type Ctx } from "../context.js";
import { loadPrompt } from "../ai/provider.js";
import { run } from "../ai/tasks.js";
import { WorkflowDraftSchema, type WorkflowDraft } from "../ai/schemas.js";
import { aiLogger } from "../ai/log.js";
import { uiLanguageVars } from "../intelligence/lang.js";
import { cleanGraph, cleanSettings, createWorkflow } from "./workflows.js";

// "Describe your workflow": the AI proposes a draft (flat shape, server/ai/schemas.ts), the code turns it into a
// graph and validates it like editor input. Nothing is activated: the draft goes through the checklist and a
// simulation, like a hand-written workflow.

function params(json: string): Record<string, unknown> {
  try {
    const v = JSON.parse(json || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

function draftToGraph(d: WorkflowDraft, templateIds: Set<string>, templateByName: Map<string, string>) {
  const ref = (v: string) => (v ? v : null);
  const steps = d.steps.map((s) => {
    const base = { id: s.id, type: s.type, label: s.label || undefined };
    switch (s.type) {
      case "send": {
        const templateId = templateIds.has(s.templateId) ? s.templateId : (templateByName.get(s.templateId.trim().toLowerCase()) ?? "");
        return { ...base, templateId, brief: s.brief, variables: {}, next: ref(s.next) };
      }
      case "wait":
        if (s.waitMode === "event")
          return { ...base, wait: { mode: "event", event: s.event, amount: s.amount || 1, unit: s.unit }, next: ref(s.next), timeoutNext: ref(s.timeoutNext) };
        if (s.waitMode === "date") return { ...base, wait: { mode: "date", trait: s.trait, offsetDays: s.amount, hour: 9 }, next: ref(s.next) };
        return { ...base, wait: { mode: "duration", amount: s.amount, unit: s.unit }, next: ref(s.next) };
      case "condition":
        return {
          ...base,
          // A condition outside the catalog is dropped rather than rejecting the whole draft.
          branches: s.branches.map((b) => ({
            label: b.label,
            conditions: b.conditions.filter((c) => CONDITIONS[c.id]).map((c) => ({ id: c.id, params: params(c.paramsJson) })),
            next: ref(b.next),
          })),
          defaultNext: ref(s.defaultNext),
        };
      case "update":
        return { ...base, trait: s.trait, value: s.value, next: ref(s.next) };
      default:
        return { id: s.id, type: "exit", label: s.label || undefined };
    }
  });
  return cleanGraph({ start: steps[0]?.id ?? null, steps });
}

// Problems the AI must fix (a second request): references to missing steps.
function draftProblems(d: WorkflowDraft): string[] {
  if (!d.possible) return [];
  const ids = new Set(d.steps.map((s) => s.id));
  const out: string[] = [];
  if (!d.steps.length) out.push("steps vide");
  for (const s of d.steps)
    for (const n of [s.next, s.timeoutNext, s.defaultNext, ...s.branches.map((b) => b.next)]) if (n && !ids.has(n)) out.push(`${s.id} -> ${n} absent`);
  try {
    draftToGraph(d, new Set(), new Map());
  } catch (e) {
    out.push((e as Error).message);
  }
  return out;
}

export interface DraftInput {
  templates: { id: string; name: string; kind: string; variables: { name: string; required?: boolean }[] }[];
  eventNames: string[];
}

export async function draftWorkflow(ctx: Ctx, text: unknown, data: DraftInput) {
  requirePermission(ctx.role, "editNewsletters");
  const demande = String(text ?? "")
    .trim()
    .slice(0, AUTOMATION.workflow.describeChars);
  if (!demande) throw new UserError(AUTOMATION_ERR.describeRequired);
  const out = await run(
    ctx.ai,
    {
      task: "workflow-from-text",
      system: loadPrompt("workflow-from-text", uiLanguageVars(ctx)),
      user: JSON.stringify({
        demande,
        modeles: data.templates.map((m) => ({ id: m.id, nom: m.name, type: m.kind, variables: m.variables.filter((v) => v.required).map((v) => v.name) })),
        evenements: data.eventNames,
        conditions: Object.entries(CONDITIONS).map(([id, c]) => ({ id, parametres: c.params.map((p) => `${p.key}:${p.kind}`) })),
      }),
      schema: WorkflowDraftSchema,
      demoKey: "*",
    },
    aiLogger(ctx),
    draftProblems,
  );
  if (!out.possible) throw new UserError(`${AUTOMATION_ERR.describeImpossible}${out.reason.slice(0, 300)}`, 422, "describeImpossible");
  const graph = draftToGraph(out, new Set(data.templates.map((m) => m.id)), new Map(data.templates.map((m) => [m.name.trim().toLowerCase(), m.id])));
  const settings = cleanSettings({
    trigger: { event: out.trigger, conditions: [] },
    goal: out.goal ? { event: out.goal } : null,
    entry: { mode: out.entryMode },
  });
  const wf = createWorkflow(ctx, { name: out.name || demande.slice(0, 60), description: demande, settings, graph });
  return { workflow: wf, reason: out.reason, missingTemplates: out.missingTemplates.slice(0, 10) };
}
