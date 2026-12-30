import { API } from "../../shared/config.js";
import { GRAPH_TEXT } from "../../shared/messages.js";
import { requirePermission } from "../accounts/service.js";
import type { Ctx } from "../context.js";
import { ApiError } from "../api/http.js";
import { newsletterView } from "../api/operations/common.js";
import { createModel, directSetup, modelCost, type ModelSettings } from "../api/models.js";
import * as newsletters from "../newsletters/service.js";
import * as chat from "../newsletters/chat.js";

// Transactional emails screen, "New email": the user says what the email must say, Mailfit's AI writes one version per group
// (the API's brief path), and the template is frozen. If the AI asks questions or a figure or link must be confirmed,
// they come back to the screen, which answers and tries again: the newsletter behind it is never a step the user sees.

// confirm: the figures and links the AI wrote, shown on screen, are confirmed by the user (as in the newsletter).
export type WriteInput = ModelSettings & { brief?: unknown; answer?: unknown; draftId?: unknown; confirm?: unknown };

export async function writeTemplate(ctx: Ctx, input: WriteInput) {
  requirePermission(ctx.role, "editNewsletters");
  // Refused before the AI writes anything: the versions are finalized for the direct sending tool.
  directSetup(ctx);
  const name = String(input.name ?? "")
    .trim()
    .slice(0, API.modelNameChars);
  let draftId = input.draftId ? String(input.draftId) : "";
  if (!draftId) {
    const brief = String(input.brief ?? "").trim();
    if (!brief) throw new ApiError(400, "briefRequired", GRAPH_TEXT.errors.briefRequired);
    draftId = newsletters.createNewsletter(ctx, { name: name || undefined }).id;
    await chat.sendMessage(ctx, draftId, brief);
  } else if (String(input.answer ?? "").trim()) await chat.sendMessage(ctx, draftId, String(input.answer));
  if (input.confirm === true)
    for (const b of modelCost(ctx, draftId).blocking) {
      if (b.figures.length) newsletters.validateFigures(ctx, draftId, b.cohortId, b.figures);
      if (b.links.length) newsletters.validateLinks(ctx, draftId, b.cohortId, b.links);
    }
  try {
    const template = createModel(ctx, { newsletterId: draftId, name, kind: input.kind, variables: input.variables, allowedDomains: input.allowedDomains });
    return { status: "created" as const, template };
  } catch (e) {
    if (!(e instanceof ApiError) || e.code !== "templateNotReady") throw e;
    const v = newsletterView(ctx, draftId);
    const details = (e.details ?? {}) as { blocking?: { cohortId: string; figures: string[]; links: string[] }[] };
    return {
      status: "questions" as const,
      draftId,
      questions: v.openQuestions.map((q) => q.question),
      message: v.lastAssistantMessage,
      blocking: (details.blocking ?? []).map((b) => ({ ...b, name: v.versions.find((x) => x.cohortId === b.cohortId)?.name ?? b.cohortId })),
    };
  }
}
