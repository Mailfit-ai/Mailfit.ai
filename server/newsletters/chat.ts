import { FIELD_NAMES } from "../../shared/messages.js";
import { trackChatAction } from "../analytics/events.js";
import { activeCategories, categoryOf, findActiveCategory, setNewsletterCategory } from "../categories/service.js";
import { CATEGORY_TEXT } from "../../shared/messages.js";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import { AI, COHORTS, HOLDOUT, isApiMode, LIMITS, PRODUCT, VERSIONS, TRUNCATE } from "../../shared/config.js";
import { ERR } from "../../shared/messages.js";
import { type ActionCard, type Brief, type Cohort, type CohortQuestion } from "../../shared/types.js";
import { T } from "../db/scope.js";
import { loadPrompt, type ChatTool, type ToolOutcome } from "../ai/provider.js";
import { CohortProposalSchema } from "../ai/schemas.js";
import { dictionaryForAi, sameEmailCohorts, sizeProblems, toCohorts, toQuestions, validateProposal } from "../ai/tasks.js";
import { getOptions, setOptions } from "../sending/options.js";
import { holdoutState } from "../holdout/state.js";
import { setVersionCount } from "../versions/choice.js";
import { rankAxes, resolveAxisIds } from "../versions/axes.js";
import { rankBranches } from "../graph/branches.js";
import { absorbSmallCohorts } from "../cohorts/engine.js";
import { extractNumbers } from "../render/guards.js";
import { UserError, type Ctx } from "../context.js";
import { requirePermission } from "../accounts/service.js";
import { loadAudience, sendableAudience } from "../audience/service.js";
import {
  applyCohortEdits,
  assertEditable,
  cohortsWithCounts,
  getNlRow,
  listVersions,
  openQuestions,
  parsed,
  replaceCohorts,
  retouchVersions,
  saveNl,
  validateFigures,
  writeVersions,
  type CohortEdit,
} from "./service.js";
import { aiLogger } from "../ai/log.js";
import { assertAiBudget } from "../ai/budget.js";
import { MemoryProposalSchema } from "../ai/schemas.js";
import { blockedFields } from "../intelligence/levers.js";
import { proposeMemory } from "../intelligence/memory.js";
import { boundedMemoryContext } from "../intelligence/context.js";
import { uiLanguageVars } from "../intelligence/lang.js";
import { makeFallback, normalizeIds } from "../cohorts/engine.js";
import { DATA_RULE, dataBlock } from "../ai/untrusted.js";
import { uuidId } from "../lib/ids.js";
import { nowIso, isoDate } from "../lib/time.js";

// The thread of a newsletter: each user message triggers ONE assistant turn, which acts
// through schema-validated actions. Each action becomes a readable card; the state before the turn
// is kept for "Annuler" (Undo).

const newId = () => uuidId("cm");

// ---------- Actions ----------

const EditSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("rename"), id: z.string(), name: z.string() }),
  z.object({ op: z.literal("angle"), id: z.string(), angle: z.string() }),
  z.object({ op: z.literal("move"), id: z.string(), delta: z.union([z.literal(-1), z.literal(1)]) }),
  z.object({ op: z.literal("delete"), id: z.string() }),
  z.object({ op: z.literal("merge"), id: z.string(), into: z.string() }),
  z.object({ op: z.literal("skip"), id: z.string(), skip: z.boolean() }),
  // Accept, refuse (where its readers go), restore.
  z.object({ op: z.literal("accept"), id: z.string() }),
  z.object({ op: z.literal("refuse"), id: z.string(), to: z.enum(["closest", "fallback", "none"]), target: z.string().optional() }),
  z.object({ op: z.literal("restore"), id: z.string() }),
]);

const CHAT_TOOLS: ChatTool[] = [
  {
    name: "set_brief",
    description: "Enregistre le brief reformulé : ce que la marque annonce, son lien principal, ses langues (codes ISO, ex. fr).",
    schema: z.object({
      text: z.string().min(1).max(LIMITS.briefChars),
      mainLink: z.string().max(LIMITS.briefChars),
      languages: z.array(z.string().max(10)).min(1).max(5),
    }),
  },
  {
    name: "propose_cohorts",
    description:
      "Remplace le découpage en cohortes (liste ordonnée, sans « Tous les autres ») et les questions à trancher. Les versions existantes sont effacées.",
    schema: CohortProposalSchema,
  },
  {
    name: "answer_questions",
    description: "Enregistre les réponses que l'utilisateur vient de donner aux questions ouvertes (id de la question, réponse fidèle).",
    schema: z.object({ answers: z.array(z.object({ questionId: z.string(), answer: z.string().min(1) })).min(1) }),
  },
  {
    name: "edit_cohorts",
    description:
      "Modifie des cohortes existantes : renommer, changer l'angle, déplacer, supprimer, fusionner, exclure de l'envoi (skip), accepter, refuser (to : closest = ses lecteurs vont au groupe le plus proche, fallback = ils suivent les autres règles, none = ils ne reçoivent rien), rétablir un groupe refusé.",
    schema: z.object({ edits: z.array(EditSchema).min(1) }),
  },
  {
    name: "write_versions",
    description: "Écrit (ou réécrit) les versions des cohortes données, toutes si la liste est vide. Exige qu'aucune question ne reste ouverte.",
    schema: z.object({ cohortIds: z.array(z.string()) }),
  },
  {
    name: "retouch_versions",
    description: "Retouche les versions existantes des cohortes données (toutes si la liste est vide) selon la consigne.",
    schema: z.object({ cohortIds: z.array(z.string()), instruction: z.string().min(1) }),
  },
  {
    name: "propose_memory",
    description:
      "Propose au client de retenir, pour ses prochaines newsletters, un fait durable qu'il vient de donner (produit, offre, vocabulaire, réponse valable au-delà de cette newsletter, consigne permanente). Le client valide d'un clic ; rien n'est retenu sans lui.",
    schema: MemoryProposalSchema,
  },
  {
    name: "reuse_cohorts",
    description:
      "Reprend les cohortes (mêmes règles, mêmes noms, mêmes angles) d'une newsletter précédente de la mémoire, par son id. Les questions repartent de zéro et les versions existantes sont effacées.",
    schema: z.object({ newsletterId: z.string().min(1) }),
  },
  {
    name: "set_version_count",
    description:
      "Fixe le nombre de versions voulu par l'utilisateur (« fais-en quatre »). Le code regroupe ou redécoupe les groupes en gardant ceux que l'utilisateur a acceptés ou modifiés. Sans cohortes encore, le nombre est retenu pour la proposition.",
    schema: z.object({ count: z.number().int().min(VERSIONS.min).max(VERSIONS.max) }),
  },
  {
    name: "set_holdout",
    description:
      "Active ou coupe la version unique (groupe témoin : une part des lecteurs, tirée au hasard, reçoit la même version pour tous, pour mesurer ce que rapporte la personnalisation).",
    schema: z.object({ enabled: z.boolean() }),
  },
  {
    name: "set_category",
    description:
      "Range la newsletter dans une catégorie de désinscription de l'espace (categories dans l'état), d'après le brief : son nom exact ou son id. Les lecteurs peuvent se désinscrire d'une seule catégorie.",
    schema: z.object({ category: z.string().min(1).max(120) }),
  },
  {
    name: "validate_figures",
    description: "Valide des chiffres d'une version que l'utilisateur confirme lui-même dans son dernier message.",
    schema: z.object({ cohortId: z.string(), figures: z.array(z.string()).min(1) }),
  },
];

interface Snapshot {
  brief: Brief;
  cohorts: Cohort[];
  questions: CohortQuestion[];
  // Unsubscribe category (absent from snapshots taken before categories existed).
  categoryId?: string | null;
  versions: {
    cohortId: string;
    content: string;
    html: string;
    textBody: string;
    validatedFigures: string;
    validatedLinks?: string;
    id: string;
    updatedAt: string;
  }[];
}

function snapshot(ctx: Ctx, newsletterId: string): Snapshot {
  const row = getNlRow(ctx, newsletterId);
  const p = parsed(row);
  return {
    ...p,
    categoryId: row.categoryId,
    versions: ctx.scope.all(T.versions, eq(T.versions.newsletterId, newsletterId)).map((v) => ({
      id: v.id,
      cohortId: v.cohortId,
      content: v.content,
      html: v.html,
      textBody: v.textBody,
      validatedFigures: v.validatedFigures,
      validatedLinks: v.validatedLinks,
      updatedAt: v.updatedAt,
    })),
  };
}

function restore(ctx: Ctx, newsletterId: string, s: Snapshot) {
  ctx.scope.transaction(() => {
    saveNl(ctx, newsletterId, { brief: s.brief, cohorts: s.cohorts, questions: s.questions });
    if (s.categoryId !== undefined) ctx.scope.update(T.newsletters, { categoryId: s.categoryId }, eq(T.newsletters.id, newsletterId));
    ctx.scope.delete(T.versions, eq(T.versions.newsletterId, newsletterId));
    for (const v of s.versions) ctx.scope.insert(T.versions, { ...v, newsletterId });
  });
}

// Runs an action already validated by its schema. Returns the text sent back to the model and the card.
async function execute(
  ctx: Ctx,
  newsletterId: string,
  lastUserText: string,
  tool: string,
  input: any,
): Promise<{ outcome: ToolOutcome; card: ActionCard | null }> {
  const card = (params: ActionCard["params"]): ActionCard => ({ tool, ok: true, params });
  switch (tool) {
    case "set_brief": {
      const brief: Brief = { text: input.text.trim(), mainLink: input.mainLink.trim(), languages: input.languages.filter(Boolean) };
      saveNl(ctx, newsletterId, { brief });
      // The graph ranks its branches for this brief (AI, saved); the editor and the following turns
      // of the thread read this ranking without a new call. A failure keeps the rule-based ranking.
      await rankBranches(ctx, brief.text).catch(() => null);
      return { outcome: { ok: true, result: "Brief enregistré." }, card: card({}) };
    }
    case "propose_cohorts": {
      const audience = loadAudience(ctx);
      const problems = validateProposal(input, audience.dictionary);
      // A lever turned off by the client is never proposed: its fields are refused.
      const blocked = new Set(blockedFields(ctx));
      for (const c of input.cohorts)
        for (const p of c.groups.flat())
          if (blocked.has(p.attr)) problems.push(`Cohorte ${c.id} : le champ ${p.attr} appartient à un levier coupé par le client`);
      if (problems.length) throw new Error(problems.join(" ; "));
      const people = sendableAudience(ctx, getNlRow(ctx, newsletterId).categoryId).profiles;
      const now = ctx.deps.now();
      // Groups too small: sent back to the model if it can correct them (API), otherwise merged by the code.
      const small = isApiMode(ctx.ai.mode) ? sizeProblems(input, people, now) : [];
      if (small.length) throw new Error(small.join(" ; "));
      const { cohorts, absorbed } = absorbSmallCohorts(toCohorts(input), people, now, COHORTS.minSize);
      const questions = toQuestions(input, cohorts);
      replaceCohorts(ctx, newsletterId, cohorts, questions);
      // The sentence that justifies the number of versions, shown above the groups.
      setOptions(ctx, newsletterId, {
        countReason: input.countReason ?? null,
        axis: input.axis
          ? {
              ids: resolveAxisIds(ctx, input.axis.ids, parsed(getNlRow(ctx, newsletterId)).brief),
              reason: input.axis.reason,
              by: "ai",
              alternatives: (input.otherAxes ?? []).map((o: { id: string; reason: string; discarded: boolean }) => ({
                ...o,
                id: resolveAxisIds(ctx, [o.id], parsed(getNlRow(ctx, newsletterId)).brief)[0],
              })),
            }
          : null,
      });
      const counted = cohortsWithCounts(ctx, cohorts, getNlRow(ctx, newsletterId).categoryId).list;
      const same = sameEmailCohorts(input);
      return {
        outcome: {
          ok: true,
          result: `Cohortes enregistrées, effectifs calculés : ${counted.map((c) => `${c.id} = ${c.count}`).join(", ")}.${absorbed.length ? ` Fusionnées dans Tous les autres (trop petites) : ${absorbed.join(", ")}.` : ""}${same.length ? ` Écartées (email identique) : ${same.join(", ")}.` : ""}`,
        },
        card: card({ count: cohorts.length, questions: questions.length, absorbed: absorbed.length }),
      };
    }
    case "propose_memory": {
      const row = getNlRow(ctx, newsletterId);
      const res = proposeMemory(ctx, input.items, { newsletterId, newsletterName: row.name });
      if (res.created.length === 0) throw new Error(res.skipped[0] ?? ERR.memoryTextRequired);
      return {
        outcome: {
          ok: true,
          result: `${res.created.length} élément(s) proposé(s) au client, en attente de sa validation.${res.skipped.length ? ` Écartés : ${res.skipped.join(" ; ")}` : ""}`,
        },
        card: card({ count: res.created.length }),
      };
    }
    case "reuse_cohorts": {
      const source = ctx.scope.one(T.newsletters, eq(T.newsletters.id, input.newsletterId));
      if (!source || source.id === newsletterId) throw new Error(ERR.newsletterNotFound);
      const previous = (JSON.parse(source.cohorts) as Cohort[]).filter((c) => !c.isFallback);
      const blocked = new Set(blockedFields(ctx));
      const kept = previous.filter((c) => !c.rule.groups.flat().some((p) => blocked.has(p.attr)));
      const { cohorts, absorbed } = absorbSmallCohorts(
        normalizeIds([...kept.map((c) => ({ ...c, skip: false })), makeFallback()]),
        sendableAudience(ctx, getNlRow(ctx, newsletterId).categoryId).profiles,
        ctx.deps.now(),
        COHORTS.minSize,
      );
      replaceCohorts(ctx, newsletterId, cohorts, []);
      const counted = cohortsWithCounts(ctx, cohorts, getNlRow(ctx, newsletterId).categoryId).list;
      return {
        outcome: {
          ok: true,
          result: `Cohortes reprises de « ${source.name} », effectifs recalculés aujourd'hui : ${counted.map((c) => `${c.id} = ${c.count}`).join(", ")}.${absorbed.length ? ` Fusionnées dans Tous les autres (trop petites) : ${absorbed.join(", ")}.` : ""}${kept.length < previous.length ? " Cohortes écartées car elles utilisent un levier coupé." : ""}`,
        },
        card: card({ count: cohorts.length, name: source.name }),
      };
    }
    case "answer_questions": {
      const row = getNlRow(ctx, newsletterId);
      const p = parsed(row);
      const byId = new Map<string, string>(input.answers.map((a: any) => [a.questionId, a.answer.trim()]));
      const unknown = [...byId.keys()].filter((id) => !p.questions.some((q) => q.id === id));
      if (unknown.length) throw new Error(`Questions inconnues : ${unknown.join(", ")}`);
      const questions = p.questions.map((q) => (byId.has(q.id) ? { ...q, answer: byId.get(q.id)! } : q));
      saveNl(ctx, newsletterId, { questions });
      return {
        outcome: { ok: true, result: `Réponses enregistrées. Questions encore ouvertes : ${openQuestions(p.cohorts, questions).length}.` },
        card: card({ count: byId.size }),
      };
    }
    case "edit_cohorts": {
      const cohorts = applyCohortEdits(ctx, newsletterId, input.edits as CohortEdit[]);
      return { outcome: { ok: true, result: `Cohortes modifiées : ${cohorts.map((c) => c.id).join(", ")}.` }, card: card({ count: input.edits.length }) };
    }
    case "write_versions": {
      const res = await writeVersions(ctx, newsletterId, input.cohortIds);
      if (res.written === 0 && res.errors.length) throw new Error(res.errors[0]);
      return {
        outcome: { ok: true, result: `${res.written} versions écrites.${res.errors.length ? ` Échecs : ${res.errors.join(" ; ")}` : ""}` },
        card: { tool, ok: res.errors.length === 0, params: { count: res.written }, error: res.errors[0] },
      };
    }
    case "retouch_versions": {
      const res = await retouchVersions(ctx, newsletterId, input.cohortIds, input.instruction);
      if (res.retouched === 0 && res.errors.length) throw new Error(res.errors[0]);
      return {
        outcome: { ok: true, result: `${res.retouched} versions retouchées.` },
        card: { tool, ok: res.errors.length === 0, params: { count: res.retouched }, error: res.errors[0] },
      };
    }
    case "set_version_count": {
      const res = await setVersionCount(ctx, newsletterId, input.count);
      return {
        outcome: {
          ok: true,
          result:
            res.by === "none" && !parsed(getNlRow(ctx, newsletterId)).cohorts.length ? `Nombre de versions retenu : ${res.count}.` : `Versions : ${res.count}.`,
        },
        card: card({ count: res.count }),
      };
    }
    case "set_holdout": {
      const h = holdoutState(ctx, newsletterId);
      if (input.enabled && !h.available) throw new Error(ERR.holdoutUnavailable.replace("{n}", String(HOLDOUT.minAudience)));
      setOptions(ctx, newsletterId, { holdout: { enabled: input.enabled } });
      return {
        outcome: { ok: true, result: input.enabled ? "Version unique activée." : "Version unique coupée." },
        card: card({ enabled: input.enabled ? 1 : 0 }),
      };
    }
    case "set_category": {
      // Workspace without categories: nothing to do, and nothing to show in the thread.
      const active = activeCategories(ctx.scope);
      if (!active.length) return { outcome: { ok: true, result: CATEGORY_TEXT.noneInWorkspace }, card: null };
      const cat = findActiveCategory(ctx.scope, input.category);
      if (!cat)
        throw new Error(CATEGORY_TEXT.unknown.replace("{name}", String(input.category).slice(0, 80)).replace("{list}", active.map((c) => c.name).join(", ")));
      setNewsletterCategory(ctx, newsletterId, cat.id);
      return { outcome: { ok: true, result: CATEGORY_TEXT.chosen.replace("{name}", cat.name) }, card: card({ name: cat.name }) };
    }
    case "validate_figures": {
      // Safeguard: only a figure written by the user in their last message gets validated.
      const said = new Set(extractNumbers(lastUserText));
      const figures: string[] = input.figures.map((f: string) => extractNumbers(f)[0]).filter(Boolean);
      if (figures.length === 0 || figures.some((f) => !said.has(f))) throw new Error(ERR.figureNotInMessage);
      validateFigures(ctx, newsletterId, input.cohortId, figures);
      return { outcome: { ok: true, result: "Chiffres validés." }, card: card({ count: figures.length }) };
    }
  }
  throw new Error(`Outil inconnu : ${tool}`);
}

// ---------- Context given to the model ----------

function stateForAi(ctx: Ctx, newsletterId: string) {
  const row = getNlRow(ctx, newsletterId);
  const p = parsed(row);
  const audience = loadAudience(ctx);
  const counted = cohortsWithCounts(ctx, p.cohorts, row.categoryId);
  const versions = listVersions(ctx, newsletterId);
  return {
    dateDuJour: isoDate(ctx.deps.now()),
    seuilMinimum: COHORTS.minSize,
    audience: { personnes: counted.audience, exclues: counted.excluded },
    dictionnaire: dictionaryForAi(audience.dictionary),
    axes: audience.axes.map((a) => ({
      attribut: a.attr,
      type: a.kind,
      couverture: `${Math.round(a.coverage * 100)} %`,
      tranches: a.buckets.map((b) => ({ condition: b.predicate, effectif: b.count })),
    })),
    brief: p.brief,
    // Unsubscribe categories of the workspace (empty: none) and the one of this newsletter.
    categories: activeCategories(ctx.scope).map((c) => ({ id: c.id, nom: c.name, description: c.description })),
    categorie: categoryOf(ctx.scope, row.categoryId)?.name ?? null,
    cohortes: p.cohorts.length
      ? counted.list.map((c) => ({
          id: c.id,
          nom: c.name,
          regle: c.ruleText,
          effectif: c.count,
          angle: c.angle,
          pasEnvoi: c.skip,
          accepte: c.status === "accepted",
          modifie: !!c.edited,
          refuse: c.refused ?? null,
        }))
      : [],
    // Possible variant axes (the account's levers), chosen axis, number of versions wanted
    // by the user (null: up to you to propose) and holdout version.
    axesDeDeclinaison: rankAxes(ctx, p.brief).candidates.map((a) => ({
      id: a.id,
      nom: a.name,
      type: a.kind,
      description: a.reason,
      versions: a.versions,
      ecarte: a.discardReason,
      groupes: a.groups.map((g) => ({ nom: g.name, regle: g.ruleText, effectif: g.count })),
    })),
    axeChoisi: getOptions(ctx, newsletterId).axis,
    versionsVoulues: getOptions(ctx, newsletterId).versionTarget,
    versionUnique: (() => {
      const h = holdoutState(ctx, newsletterId);
      return { possible: h.available, active: h.active, part: h.share };
    })(),
    questions: p.questions.map((q) => ({ id: q.id, cohortes: q.cohortIds, question: q.question, reponse: q.answer })),
    versions: versions
      .filter((v) => v.version)
      .map((v) => ({
        cohorte: v.cohort.id,
        objet: v.version!.content.subject,
        chiffresAValider: v.version!.blockingFigures,
        liensAValider: v.version!.blockingLinks,
      })),
  };
}

// ---------- Thread ----------

export function listMessages(ctx: Ctx, newsletterId: string) {
  getNlRow(ctx, newsletterId);
  const rows = ctx.scope.all(T.chatMessages, eq(T.chatMessages.newsletterId, newsletterId), [asc(T.chatMessages.createdAt)]);
  const lastUndoable = [...rows].reverse().find((r) => r.role === "assistant" && r.snapshot && !r.undone);
  return rows.map((r) => ({
    id: r.id,
    role: r.role,
    text: r.text,
    actions: JSON.parse(r.actions) as ActionCard[],
    undone: !!r.undone,
    aiMode: r.aiMode,
    createdAt: r.createdAt,
    canUndo: r.id === lastUndoable?.id && (JSON.parse(r.actions) as ActionCard[]).some((a) => a.ok),
  }));
}

export async function sendMessage(ctx: Ctx, newsletterId: string, text: string) {
  requirePermission(ctx.role, "editNewsletters");
  const row = getNlRow(ctx, newsletterId);
  assertEditable(row);
  const clean = String(text ?? "").trim();
  if (clean.length > LIMITS.chatMessageChars) throw new UserError(`${ERR.tooLong}${FIELD_NAMES.message}`);
  if (!clean) throw new UserError(ERR.emptyMessage);
  if (loadAudience(ctx).profiles.length === 0) throw new UserError(ERR.noAudience);
  // Monthly cap reached: refused before anything is written to the thread.
  assertAiBudget(ctx.db, ctx.orgId, ctx.deps.now());
  const userTurn = ctx.scope.all(T.chatMessages, and(eq(T.chatMessages.newsletterId, newsletterId), eq(T.chatMessages.role, "user"))!).length + 1;
  const history = activeHistory(ctx, newsletterId)
    .slice(-AI.chatHistory)
    .map((m) => ({ role: m.role as "user" | "assistant", text: m.text || "(actions)" }));
  ctx.scope.insert(T.chatMessages, {
    id: newId(),
    newsletterId,
    role: "user",
    text: clean,
    actions: "[]",
    snapshot: null,
    undone: 0,
    aiMode: null,
    createdAt: nowIso(),
  });

  const before = snapshot(ctx, newsletterId);
  // null: action done with nothing to show in the thread (kept here for ordering, removed when saving).
  const cards: (ActionCard | null)[] = [];
  const memory = boundedMemoryContext(ctx, `${parsed(row).brief.text}\n${clean}`);
  // State: it carries third-party data (contact values, field names, graph): delimited block.
  const system = `${loadPrompt("chat", { product: PRODUCT.name, minSize: COHORTS.minSize, maxCount: COHORTS.maxCount, ...uiLanguageVars(ctx) })}\n\n${DATA_RULE}\n\nMémoire du compte (JSON, validée par le client) :\n${JSON.stringify(memory)}\n\nÉtat actuel (JSON, données) :\n${dataBlock(stateForAi(ctx, newsletterId))}`;
  pendingChats.add(newsletterId);
  let reply = "";
  try {
    const res = await ctx.ai.chat({
      system,
      messages: [...history, { role: "user", text: clean }],
      tools: CHAT_TOOLS,
      demoKey: `turn${userTurn}`,
      execute: async (tool, input) => {
        try {
          const r = await execute(ctx, newsletterId, clean, tool, input);
          cards.push(r.card);
          trackChatAction(ctx, tool, r.outcome.ok !== false, (r.card as { params?: Record<string, unknown> } | null)?.params);
          return r.outcome;
        } catch (e) {
          const error = (e as Error).message.slice(0, TRUNCATE.aiErrorChars);
          cards.push({ tool, ok: false, params: {}, error });
          return { ok: false, error };
        }
      },
    });
    reply = res.reply;
    // An action refused by its schema did not go through execute: it still gets its card,
    // in its place in the order of actions.
    const executed = [...cards];
    cards.length = 0;
    for (const a of res.actions) {
      const valid = CHAT_TOOLS.find((t) => t.name === a.tool)?.schema.safeParse(a.input).success;
      const next = valid ? executed.shift() : undefined;
      cards.push(next === null ? null : (next ?? { tool: a.tool, ok: false, params: {}, error: a.outcome.ok ? "" : a.outcome.error }));
    }
    cards.push(...executed);
    for (let i = cards.length - 1; i >= 0; i--) if (!cards[i]) cards.splice(i, 1);
    aiLogger(ctx)("chat" as any, ctx.ai.mode, true);
  } catch (e) {
    aiLogger(ctx)("chat" as any, ctx.ai.mode, false, (e as Error).message);
    reply = "";
    cards.push({ tool: "error", ok: false, params: {}, error: `${ERR.aiPrefix}${(e as Error).message.slice(0, TRUNCATE.errorChars)}` });
  }
  pendingChats.delete(newsletterId);
  const changed = cards.some((c) => c?.ok);
  ctx.scope.insert(T.chatMessages, {
    id: newId(),
    newsletterId,
    role: "assistant",
    text: reply,
    actions: JSON.stringify(cards),
    snapshot: changed ? JSON.stringify(before) : null,
    undone: 0,
    aiMode: ctx.ai.mode,
    createdAt: nowIso(),
  });
  return listMessages(ctx, newsletterId);
}

// Thread as seen by the AI: an undone turn (the user's message and the reply) no longer appears in it.
function activeHistory(ctx: Ctx, newsletterId: string) {
  const rows = ctx.scope.all(T.chatMessages, eq(T.chatMessages.newsletterId, newsletterId), [asc(T.chatMessages.createdAt)]);
  return rows.filter((r, i) => {
    if (r.role === "assistant") return !r.undone;
    const reply = rows[i + 1];
    return !(reply && reply.role === "assistant" && reply.undone);
  });
}

// Newsletters with an assistant turn in progress (the screen resumes waiting after a reload).
const pendingChats = new Set<string>();
export function chatPending(ctx: Ctx, newsletterId: string) {
  getNlRow(ctx, newsletterId);
  return { pending: pendingChats.has(newsletterId) };
}

// Undoes the actions of the assistant's last turn (and only the last one).
export function undoLast(ctx: Ctx, newsletterId: string) {
  requirePermission(ctx.role, "editNewsletters");
  const row = getNlRow(ctx, newsletterId);
  assertEditable(row);
  const last = listMessages(ctx, newsletterId).find((m) => m.canUndo);
  if (!last) throw new UserError(ERR.nothingToUndo, 409);
  const msg = ctx.scope.one(T.chatMessages, eq(T.chatMessages.id, last.id))!;
  restore(ctx, newsletterId, JSON.parse(msg.snapshot!) as Snapshot);
  ctx.scope.update(T.chatMessages, { undone: 1 }, eq(T.chatMessages.id, msg.id));
  return listMessages(ctx, newsletterId);
}
