import { rebaseMedia } from "../media/service.js";
import { trackVersions } from "../analytics/events.js";
import { FIELD_NAMES } from "../../shared/messages.js";
import { EXTRA_ERR } from "../../shared/messages.js";
import { languageOf, resolveLocale } from "../../shared/locales.js";
import { and, asc, desc, eq } from "drizzle-orm";
import { COHORTS, type VersionAuthor } from "../../shared/config.js";
import { ERR, pauseMessage } from "../../shared/messages.js";
import type { Brief, Cohort, CohortQuestion, CohortWithCount, VersionContent } from "../../shared/types.js";
import { schema } from "../db/index.js";
import { T } from "../db/scope.js";
import { assign, mergeCohorts, moveCohort, removeCohort, ruleText, withFallbackLast } from "../cohorts/engine.js";
import { cohortLanguage, factSources, retouchVersion, writeVersion, type VersionContext } from "../ai/tasks.js";
import { hasUnsubscribeLink, renderEmailHtml, renderEmailText } from "../render/email.js";
import { linksNotInSources, linkHost, numbersNotInSources } from "../render/guards.js";
import { progressOf } from "../sending/engine.js";
import { UserError, type Ctx } from "../context.js";
import { cleanName, requirePermission } from "../accounts/service.js";
import { sendableAudience } from "../audience/service.js";
import { getBrand, renderBrand } from "../brand/service.js";
import { brandForLanguage, finalizeVersion, sendSetup } from "../sending/prepare.js";
import { findTags, personalize, varsFor } from "../render/merge.js";
import { aiLogger } from "../ai/log.js";
import { versionMemory } from "../intelligence/context.js";
import { HOLDOUT } from "../../shared/config.js";
import { holdoutCohort, holdoutState, holdoutRuleText } from "../holdout/state.js";
import { closestCohort } from "../versions/choice.js";
// Dated and unique default name.
import { defaultNewsletterName, uniqueNewsletterName } from "./list.js";
import { ACCOUNT_ERR } from "../../shared/messages.js";
import { withImages } from "./images.js";
import { getRule, subscribedEmails } from "../subscribers/service.js";
import { categoryOf } from "../categories/service.js";
import { uuidId } from "../lib/ids.js";
import { nowIso } from "../lib/time.js";
import { EMAIL_ADDRESS } from "../lib/email.js";

function sentCount(ctx: Ctx, newsletterId: string, cohortId: string): number {
  return (
    ctx.scope
      .prepare("SELECT COUNT(*) AS n FROM sends WHERE workspace_id = @ws AND newsletter_id = @nl AND cohort_id = @c")
      .get<{ n: number }>({ nl: newsletterId, c: cohortId })?.n ?? 0
  );
}

export type NlRow = typeof schema.newsletters.$inferSelect;

export function getNlRow(ctx: Ctx, id: string): NlRow {
  const row = ctx.scope.one(T.newsletters, eq(T.newsletters.id, id));
  if (!row) throw new UserError(ERR.newsletterNotFound, 404);
  return row;
}

export function parsed(row: NlRow) {
  return {
    brief: JSON.parse(row.brief) as Brief,
    cohorts: JSON.parse(row.cohorts) as Cohort[],
    questions: JSON.parse(row.questions) as CohortQuestion[],
  };
}

export function saveNl(ctx: Ctx, id: string, patch: Partial<{ brief: Brief; cohorts: Cohort[]; questions: CohortQuestion[] }>) {
  const set: Partial<NlRow> = { updatedAt: nowIso() };
  if (patch.brief) set.brief = JSON.stringify(patch.brief);
  if (patch.cohorts) set.cohorts = JSON.stringify(withFallbackLast(patch.cohorts));
  if (patch.questions) set.questions = JSON.stringify(patch.questions);
  ctx.scope.update(T.newsletters, set, eq(T.newsletters.id, id));
}

export function assertEditable(row: NlRow) {
  if (row.status !== "draft") throw new UserError(ERR.notEditable, 409);
}

// A question is open as long as it has no answer and one of its cohorts still receives the send.
export function openQuestions(cohorts: Cohort[], questions: CohortQuestion[]): CohortQuestion[] {
  const active = new Set(cohorts.filter((c) => !c.skip).map((c) => c.id));
  return questions.filter((q) => !q.answer?.trim() && q.cohortIds.some((id) => active.has(id)));
}

export function listNewsletters(ctx: Ctx) {
  return ctx.scope.all(T.newsletters, undefined, [desc(T.newsletters.updatedAt)]).map((r) => {
    const p = parsed(r);
    return {
      id: r.id,
      name: r.name,
      status: r.status,
      updatedAt: r.updatedAt,
      sentAt: r.sentAt,
      cohortCount: p.cohorts.length,
      versionCount: ctx.scope.all(T.versions, eq(T.versions.newsletterId, r.id)).length,
    };
  });
}

export function createNewsletter(ctx: Ctx, input: { name?: string }) {
  requirePermission(ctx.role, "editNewsletters");
  const id = uuidId("nl");
  ctx.scope.insert(T.newsletters, {
    id,
    name: cleanName(input.name) ? uniqueNewsletterName(ctx, cleanName(input.name)) : defaultNewsletterName(ctx),
    brief: JSON.stringify({ text: "", mainLink: "", languages: [languageOf(ctx.workspace.language)] } satisfies Brief),
    cohorts: "[]",
    questions: "[]",
    status: "draft",
    platformConnectionId: null,
    // The sender follows the workspace settings as long as it is not customized (effectiveSender).
    fromEmail: null,
    fromName: null,
    replyTo: null,
    senderCustom: 0,
    sentAt: null,
    createdBy: ctx.userId,
    createdAt: nowIso(),
    updatedAt: nowIso(),
  });
  return { id };
}

export function deleteNewsletter(ctx: Ctx, id: string) {
  requirePermission(ctx.role, "editNewsletters");
  const row = getNlRow(ctx, id);
  assertEditable(row);
  ctx.scope.transaction(() => {
    ctx.scope.delete(T.versions, eq(T.versions.newsletterId, id));
    ctx.scope.delete(T.chatMessages, eq(T.chatMessages.newsletterId, id));
    ctx.scope.delete(T.newsletters, eq(T.newsletters.id, id));
  });
}

export function renameNewsletter(ctx: Ctx, id: string, name: string) {
  requirePermission(ctx.role, "editNewsletters");
  getNlRow(ctx, id);
  // An empty name is refused (the old name stays).
  const clean = cleanName(name);
  if (!clean) throw new UserError(ACCOUNT_ERR.nameRequired, 400, "nameRequired");
  ctx.scope.update(T.newsletters, { name: clean, updatedAt: nowIso() }, eq(T.newsletters.id, id));
}

// Languages: main language of the newsletter (that of its versions, except for a group split by language or by
// country). By default the workspace's language.
export function setNewsletterLanguage(ctx: Ctx, id: string, raw: unknown) {
  requirePermission(ctx.role, "editNewsletters");
  const row = getNlRow(ctx, id);
  if (row.status !== "draft") throw new UserError(ERR.notEditable, 409, "notEditable");
  const code = resolveLocale(raw);
  if (!code) throw new UserError(EXTRA_ERR.workspaceLanguage, 400, "localeUnknown");
  const lang = languageOf(code);
  const brief = parsed(row).brief;
  const languages = [lang, ...brief.languages.filter((l) => l.slice(0, 2) !== lang)].slice(0, 5);
  ctx.scope.update(T.newsletters, { brief: JSON.stringify({ ...brief, languages } satisfies Brief), updatedAt: nowIso() }, eq(T.newsletters.id, id));
}

// categoryId: category of the newsletter (the people unsubscribed from it are left out). Required: every call states it.
export function cohortsWithCounts(
  ctx: Ctx,
  cohorts: Cohort[],
  categoryId: string | null,
): { list: CohortWithCount[]; audience: number; excluded: number; total: number } {
  const aud = sendableAudience(ctx, categoryId);
  const ordered = withFallbackLast(cohorts);
  const groups = assign(ordered, aud.profiles, ctx.deps.now());
  return {
    list: ordered.map((c) => ({ ...c, count: groups.get(c.id)?.length ?? 0, ruleText: ruleText(c) })),
    audience: aud.profiles.length,
    excluded: aud.excluded,
    total: aud.total,
  };
}

export function cohortMembers(ctx: Ctx, cohorts: Cohort[], categoryId: string | null) {
  return assign(withFallbackLast(cohorts), sendableAudience(ctx, categoryId).profiles, ctx.deps.now());
}

// ---------- Cohorts ----------

export type CohortEdit =
  | { op: "rename"; id: string; name: string }
  | { op: "angle"; id: string; angle: string }
  | { op: "move"; id: string; delta: -1 | 1 }
  | { op: "delete"; id: string }
  | { op: "merge"; id: string; into: string }
  | { op: "skip"; id: string; skip: boolean }
  // Accept, refuse (where its readers go), restore.
  | { op: "accept"; id: string }
  | { op: "refuse"; id: string; to: "closest" | "fallback" | "none"; target?: string }
  | { op: "restore"; id: string };

export function applyCohortEdits(ctx: Ctx, id: string, edits: CohortEdit[]) {
  const row = getNlRow(ctx, id);
  assertEditable(row);
  const p = parsed(row);
  let cohorts = p.cohorts;
  let questions = p.questions;
  const stale = new Set<string>();
  const known = (cid: string) => {
    if (!cohorts.some((c) => c.id === cid)) throw new UserError(EXTRA_ERR.unknownCohort.replace("{id}", cid));
  };
  for (const edit of edits) {
    known(edit.id);
    switch (edit.op) {
      case "rename":
        cohorts = cohorts.map((c) => (c.id === edit.id ? { ...c, name: edit.name.trim() || c.name, edited: true } : c));
        break;
      case "angle":
        cohorts = cohorts.map((c) => (c.id === edit.id ? { ...c, angle: edit.angle, edited: true } : c));
        stale.add(edit.id);
        break;
      case "move":
        cohorts = moveCohort(cohorts, edit.id, edit.delta);
        break;
      case "delete":
        cohorts = removeCohort(cohorts, edit.id);
        questions = questions.map((q) => ({ ...q, cohortIds: q.cohortIds.filter((x) => x !== edit.id) })).filter((q) => q.cohortIds.length);
        break;
      case "merge":
        known(edit.into);
        cohorts = mergeCohorts(cohorts, edit.into, edit.id);
        questions = questions.map((q) => ({ ...q, cohortIds: [...new Set(q.cohortIds.map((x) => (x === edit.id ? edit.into : x)))] }));
        stale.add(edit.into);
        break;
      case "skip":
        cohorts = cohorts.map((c) => (c.id === edit.id ? { ...c, skip: edit.skip } : c));
        break;
      case "accept":
        cohorts = cohorts.map((c) => (c.id === edit.id ? { ...c, status: "accepted" as const, refused: null } : c));
        break;
      case "refuse": {
        const self = cohorts.find((c) => c.id === edit.id)!;
        if (self.isFallback && edit.to !== "none") throw new UserError(ERR.refuseTarget);
        let target: string | undefined;
        if (edit.to === "closest") {
          target = edit.target ?? closestCohort(cohorts, edit.id);
          if (!cohorts.some((c) => c.id === target) || target === edit.id) throw new UserError(ERR.refuseTarget);
        }
        // "Rien" (nothing): its readers stay in the group, which receives no email.
        cohorts = cohorts.map((c) =>
          c.id === edit.id ? { ...c, status: "proposed" as const, refused: { to: edit.to, ...(target ? { target } : {}) }, skip: edit.to === "none" } : c,
        );
        stale.add(edit.id);
        break;
      }
      case "restore":
        cohorts = cohorts.map((c) => (c.id === edit.id ? { ...c, refused: null, skip: false } : c));
        break;
    }
  }
  saveNl(ctx, row.id, { cohorts, questions });
  // A version is no longer valid if its angle or its members change; the version of a cohort that is gone is removed.
  // The engine puts each person in the first matching cohort: a move changes the members.
  const keep = new Set(cohorts.filter((c) => !stale.has(c.id)).map((c) => c.id));
  keep.add(HOLDOUT.cohortId);
  clearVersions(ctx, row.id, keep);
  return cohorts;
}

export function replaceCohorts(ctx: Ctx, id: string, cohorts: Cohort[], questions: CohortQuestion[]) {
  saveNl(ctx, id, { cohorts, questions });
  clearVersions(ctx, id, new Set());
}

export function clearVersions(ctx: Ctx, newsletterId: string, keepCohortIds?: Set<string>) {
  for (const r of ctx.scope.all(T.versions, eq(T.versions.newsletterId, newsletterId))) {
    if (!keepCohortIds || !keepCohortIds.has(r.cohortId)) ctx.scope.delete(T.versions, eq(T.versions.id, r.id));
  }
}

// ---------- Versions ----------

function versionContext(ctx: Ctx, brief: Brief, cohort: Cohort, questions: CohortQuestion[], newsletterId?: string): VersionContext {
  return {
    brief,
    brand: getBrand(ctx).profile,
    cohort,
    ruleText: ruleText(cohort),
    // All answers: a fact given for one cohort also holds for the others ("Tous les autres" included).
    answers: questions.filter((q) => q.answer).map((q) => ({ question: q.question, answer: q.answer!, forThisCohort: q.cohortIds.includes(cohort.id) })),
    userMessages: newsletterId ? activeUserMessages(ctx, newsletterId) : [],
    memory: versionMemory(ctx, brief.text),
  };
}

// The user's messages in the thread, without those of undone turns.
function activeUserMessages(ctx: Ctx, newsletterId: string): string[] {
  const rows = ctx.scope.all(T.chatMessages, eq(T.chatMessages.newsletterId, newsletterId), [asc(T.chatMessages.createdAt)]);
  const out: string[] = [];
  rows.forEach((r, i) => {
    if (r.role !== "user") return;
    const reply = rows[i + 1];
    if (reply && reply.role === "assistant" && reply.undone) return;
    out.push(r.text);
  });
  return out;
}

// validatedFigures provided (new writing): validated figures and links start again from zero.
// author: who wrote this content (our AI by default; "client" for the client's AI, server/api/client-writing.ts).
export function saveVersion(
  ctx: Ctx,
  newsletterId: string,
  cohortId: string,
  content: VersionContent,
  validatedFigures?: string[],
  author: VersionAuthor = "mailfit",
) {
  const row = getNlRow(ctx, newsletterId);
  const p = parsed(row);
  const cohort = p.cohorts.find((c) => c.id === cohortId);
  const lang = cohort ? cohortLanguage(cohort, p.brief) : (p.brief.languages[0] ?? languageOf(ctx.workspace.language));
  const brand = renderBrand(ctx);
  const localized = brandForLanguage(brand, content, lang, languageOf(ctx.workspace.language));
  const html = renderEmailHtml(content, localized, lang);
  const textBody = renderEmailText(content, localized, lang);
  const existing = ctx.scope.one(T.versions, and(eq(T.versions.newsletterId, newsletterId), eq(T.versions.cohortId, cohortId))!);
  // A rewrite keeps the figures already validated only if they are still there.
  const figures = validatedFigures ?? (existing ? (JSON.parse(existing.validatedFigures) as string[]) : []);
  const links = validatedFigures ? [] : existing ? (JSON.parse(existing.validatedLinks) as string[]) : [];
  const values = {
    content: JSON.stringify(content),
    html,
    textBody,
    validatedFigures: JSON.stringify(figures),
    validatedLinks: JSON.stringify(links),
    updatedAt: nowIso(),
    author,
  };
  if (existing) ctx.scope.update(T.versions, values, eq(T.versions.id, existing.id));
  else ctx.scope.insert(T.versions, { id: uuidId("vr"), newsletterId, cohortId, ...values });
}

async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<void>) {
  const queue = [...items];
  const errors: string[] = [];
  await Promise.all(
    Array.from({ length: Math.min(size, queue.length) }, async () => {
      for (let it = queue.shift(); it !== undefined; it = queue.shift()) {
        try {
          await fn(it);
        } catch (e) {
          errors.push((e as Error).message);
        }
      }
    }),
  );
  return errors;
}

export async function writeVersions(ctx: Ctx, id: string, cohortIds: string[]) {
  const row = getNlRow(ctx, id);
  assertEditable(row);
  const p = parsed(row);
  if (!p.brief.text.trim()) throw new UserError(ERR.briefFirst);
  if (openQuestions(p.cohorts, p.questions).length) throw new UserError(ERR.questionsOpen);
  const counts = cohortsWithCounts(ctx, p.cohorts, row.categoryId).list;
  const targets = counts.filter((c) => !c.skip && c.count > 0 && (cohortIds.length === 0 || cohortIds.includes(c.id)));
  const done: string[] = [];
  const t0 = Date.now();
  // The holdout version is written with the others, from the same brief, if it is sent.
  const holdout = holdoutState(ctx, row.id);
  const items: Cohort[] = targets.filter((c) => !c.refused);
  if (holdout.active && (cohortIds.length === 0 || cohortIds.includes(HOLDOUT.cohortId))) items.push(holdoutCohort());
  const errors = await pool(items, 3, async (c) => {
    const vctx = versionContext(ctx, p.brief, c, p.questions, row.id);
    const content = await writeVersion(ctx.ai, c.id === HOLDOUT.cohortId ? { ...vctx, ruleText: holdoutRuleText() } : vctx, aiLogger(ctx));
    saveVersion(ctx, row.id, c.id, content, []);
    done.push(c.id);
  });
  trackVersions(ctx, "generate", done.length, errors.length, t0);
  return { written: done.length, errors };
}

export async function retouchVersions(ctx: Ctx, id: string, cohortIds: string[], instruction: string) {
  const row = getNlRow(ctx, id);
  assertEditable(row);
  const p = parsed(row);
  const versions = listVersions(ctx, id).filter((x) => x.version && (cohortIds.length === 0 || cohortIds.includes(x.cohort.id)));
  if (versions.length === 0) throw new UserError(ERR.noVersion);
  const done: string[] = [];
  const t0 = Date.now();
  const errors = await pool(versions, 3, async (x) => {
    const updated = await retouchVersion(
      ctx.ai,
      versionContext(ctx, p.brief, x.cohort, p.questions, row.id),
      x.version!.content,
      instruction,
      aiLogger(ctx),
      x.cohort.id,
    );
    saveVersion(ctx, row.id, x.cohort.id, updated);
    done.push(x.cohort.id);
  });
  trackVersions(ctx, "rewrite", done.length, errors.length, t0, cohortIds.length ? "selected" : "all");
  return { retouched: done.length, errors };
}

// Figures in the version that are absent from the brief and the answers: they block the send until validated.
function unknownFigures(ctx: Ctx, brief: Brief, cohort: Cohort, questions: CohortQuestion[], content: VersionContent, newsletterId?: string): string[] {
  return numbersNotInSources(content, factSources(versionContext(ctx, brief, cohort, questions, newsletterId)));
}

// Texts where a link domain is "known": ONLY what the client wrote or validated themselves (their
// messages in the thread, their validated brand profile). The brief and the answers to the questions are written by the AI
// (set_brief and answer_questions tools): a domain introduced only by the model is never "known".
// A link to another domain blocks its version until the client validates it.
function linkSources(ctx: Ctx, row: NlRow): string[] {
  const b = getBrand(ctx).profile;
  const userMessages = ctx.scope.all(T.chatMessages, and(eq(T.chatMessages.newsletterId, row.id), eq(T.chatMessages.role, "user"))!).map((m) => m.text);
  return [...userMessages, b.logoUrl, b.unsubscribeUrl, b.footerText, b.signOff, ...b.formulas];
}

export function listVersions(ctx: Ctx, id: string) {
  const row = getNlRow(ctx, id);
  const p = parsed(row);
  const setup = sendSetup(ctx);
  const sources = linkSources(ctx, row);
  const counted = cohortsWithCounts(ctx, p.cohorts, row.categoryId);
  const rows = ctx.scope.all(T.versions, eq(T.versions.newsletterId, row.id));
  const members = counted.list.some((c) => rows.some((v) => v.cohortId === c.id)) ? cohortMembers(ctx, p.cohorts, row.categoryId) : new Map();
  // Versions frozen only once the send has gone out (a scheduled newsletter freezes at the set time).
  // Per version: a cohort left out of the send (no recipients) has no frozen copy.
  const sentCohorts =
    row.status === "draft" || row.status === "scheduled"
      ? new Set<string>()
      : new Set(
          (
            ctx.scope.prepare("SELECT DISTINCT cohort_id AS c FROM sends WHERE workspace_id = @ws AND newsletter_id = @nl").all({ nl: row.id }) as {
              c: string;
            }[]
          ).map((r) => r.c),
        );
  // The holdout version follows the groups, with its randomly drawn readers.
  const holdout = holdoutState(ctx, row.id, members.size ? members : undefined);
  const hasHoldoutRow = rows.some((v) => v.cohortId === HOLDOUT.cohortId);
  const withHoldout: CohortWithCount[] =
    holdout.active || hasHoldoutRow || sentCohorts.has(HOLDOUT.cohortId)
      ? [
          ...counted.list,
          {
            ...holdoutCohort(),
            count: sentCohorts.size ? sentCount(ctx, row.id, HOLDOUT.cohortId) : holdout.count,
            ruleText: holdoutRuleText(),
            skip: !holdout.active && !sentCohorts.has(HOLDOUT.cohortId),
          },
        ]
      : counted.list;
  // After the send, each group shows the people who received its version (like the holdout version),
  // not today's members (otherwise a group would show more "members" than sends).
  const receiving = sentCohorts.size ? withHoldout : receivingCounts(ctx, row.id, withHoldout, members);
  return receiving.map((c0) => {
    const c = sentCohorts.size ? { ...c0, count: sentCount(ctx, row.id, c0.id) } : c0;
    const v = rows.find((x) => x.cohortId === c.id);
    // Frozen: the HTML kept at launch. A send without kept HTML (imported history, demo) is shown
    // rendered from its content, rather than as an empty frame.
    const frozen = sentCohorts.has(c.id) && !!v?.html;
    if (!v) return { cohort: c, version: null };
    const content = JSON.parse(v.content) as VersionContent;
    // Language of the version: that of its cohort (phrases and labels translated in finalizeVersion).
    const lang = cohortLanguage(c, p.brief);
    // Personalized preview for the first person of the cohort (neutral tags replaced).
    const first = (members.get(c.id) ?? [])[0];
    const sample = first
      ? varsFor(
          findTags(JSON.stringify(content)).map((t) => t.name),
          first.attrs,
          first.email,
        )
      : {};
    // Before launch: the up-to-date final render (brand, unsubscribe, product mention);
    // after: the HTML frozen at launch, as it went out.
    // Newsletter images placed at render time: preview, test and send show them.
    const render = withImages(ctx, row.id, c.id, content);
    const fin = finalizeVersion(setup, render, lang, sample);
    const html = frozen ? v.html : fin.html;
    const validated = JSON.parse(v.validatedFigures) as string[];
    const unknown = unknownFigures(ctx, p.brief, c, p.questions, content, row.id);
    const foreignLinks = linksNotInSources(content, sources);
    const validatedLinks = JSON.parse(v.validatedLinks) as string[];
    return {
      cohort: c,
      version: {
        id: v.id,
        content,
        render,
        html,
        previewHtml: rebaseMedia(frozen ? personalize(v.html, sample, true) : fin.previewHtml, ctx.runtime.publicUrl),
        text: frozen ? v.textBody : fin.text,
        replyTo: v.replyTo ?? "",
        updatedAt: v.updatedAt,
        author: (v.author === "client" ? "client" : "mailfit") as VersionAuthor,
        hasUnsubscribe: hasUnsubscribeLink(html, fin.unsubscribeTag),
        badge: setup.badge,
        badgeLocked: setup.free,
        unknownFigures: unknown,
        validatedFigures: validated,
        blockingFigures: unknown.filter((f) => !validated.includes(f)),
        unknownLinks: foreignLinks,
        validatedLinks,
        blockingLinks: foreignLinks.filter((h) => !validatedLinks.includes(h)),
      },
    };
  });
}
export type VersionItem = ReturnType<typeof listVersions>[number];

export function validateFigures(ctx: Ctx, id: string, cohortId: string, figures: string[]) {
  const row = getNlRow(ctx, id);
  assertEditable(row);
  const v = ctx.scope.one(T.versions, and(eq(T.versions.newsletterId, id), eq(T.versions.cohortId, cohortId))!);
  if (!v) throw new UserError(ERR.noVersion);
  const current = new Set(JSON.parse(v.validatedFigures) as string[]);
  for (const f of figures)
    current.add(
      String(
        Number(
          String(f)
            .replace(/[ \u00a0\u202f]/g, "")
            .replace(",", "."),
        ),
      ),
    );
  ctx.scope.update(T.versions, { validatedFigures: JSON.stringify([...current]) }, eq(T.versions.id, v.id));
}

// The user confirms a link domain absent from their sources (the link stays as is in the version).
export function validateLinks(ctx: Ctx, id: string, cohortId: string, domains: string[]) {
  requirePermission(ctx.role, "editNewsletters");
  const row = getNlRow(ctx, id);
  assertEditable(row);
  const item = listVersions(ctx, id).find((x) => x.cohort.id === cohortId);
  if (!item?.version) throw new UserError(ERR.noVersion);
  const wanted = (Array.isArray(domains) ? domains : []).map((d) => linkHost(String(d)));
  if (wanted.length === 0 || wanted.some((d) => !item.version!.unknownLinks.includes(d))) throw new UserError(ERR.linkNotInVersion);
  const current = new Set([...item.version.validatedLinks, ...wanted]);
  ctx.scope.update(T.versions, { validatedLinks: JSON.stringify([...current]) }, eq(T.versions.id, item.version.id));
}

export function sampleRecipients(ctx: Ctx, id: string, cohortId: string) {
  const p = parsed(getNlRow(ctx, id));
  const people = cohortMembers(ctx, p.cohorts, getNlRow(ctx, id).categoryId).get(cohortId) ?? [];
  const step = Math.max(1, Math.floor(people.length / COHORTS.sampleRecipients));
  return people.filter((_, i) => i % step === 0).slice(0, COHORTS.sampleRecipients);
}

// Before the send, each group counts those who will receive its version, like the send plan:
// in direct send, only the subscribers; and without the readers drawn for the holdout version (drawn
// keeps their number). The holdout version counts those who will receive it.
export function receivingCounts(ctx: Ctx, newsletterId: string, list: CohortWithCount[], members?: Map<string, { email: string }[]>): CohortWithCount[] {
  const subscribed = sendSetup(ctx).direct && getRule(ctx) ? subscribedEmails(ctx.scope) : null;
  const groups = members?.size ? members : null;
  const holdout = holdoutState(ctx, newsletterId, groups ?? undefined);
  if (!subscribed && !holdout.active) return list;
  const byGroup = groups ?? cohortMembers(ctx, parsed(getNlRow(ctx, newsletterId)).cohorts, getNlRow(ctx, newsletterId).categoryId);
  let drawnAll = 0;
  const out = list.map((c) => {
    if (c.id === HOLDOUT.cohortId) return c;
    let count = 0;
    let drawn = 0;
    for (const m of byGroup.get(c.id) ?? []) {
      if (subscribed && !subscribed.has(m.email)) continue;
      if (holdout.active && holdout.emails.has(m.email)) drawn++;
      else count++;
    }
    if (!c.skip && !c.refused) drawnAll += drawn;
    return { ...c, count, ...(drawn ? { drawn } : {}) };
  });
  return out.map((c) => (c.id === HOLDOUT.cohortId ? { ...c, count: drawnAll } : c));
}

export function getNewsletter(ctx: Ctx, id: string) {
  const row = getNlRow(ctx, id);
  const p = parsed(row);
  const counted = cohortsWithCounts(ctx, p.cohorts, row.categoryId);
  if (p.cohorts.length && (row.status === "draft" || row.status === "scheduled")) counted.list = receivingCounts(ctx, row.id, counted.list);
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    brief: p.brief,
    cohorts: p.cohorts.length ? counted.list : [],
    audience: counted.audience,
    excluded: counted.excluded,
    total: counted.total,
    questions: p.questions,
    openQuestions: openQuestions(p.cohorts, p.questions).length,
    sender: { ...effectiveSender(ctx, row), custom: !!row.senderCustom },
    // Unsubscribe category (null: none chosen, or the workspace has none).
    category: newsletterCategory(ctx, row),
    scheduledAt: row.scheduledAt,
    pauseReason: row.pauseReason,
    pauseMessage: pauseMessage(row.pauseReason),
    sentAt: row.sentAt,
    progress: progressOf(ctx.scope, row.id),
    campaigns: ctx.scope.all(T.campaignSends, eq(T.campaignSends.newsletterId, row.id), [asc(T.campaignSends.cohortId)]).map((c) => ({
      cohortId: c.cohortId,
      status: c.status,
      recipients: c.recipients,
      missing: c.missing,
      error: c.error,
      campaignId: c.campaignId,
    })),
  };
}

function newsletterCategory(ctx: Ctx, row: NlRow) {
  const c = categoryOf(ctx.scope, row.categoryId);
  return c ? { id: c.id, name: c.name, archived: !!c.archivedAt } : null;
}

// Sender of a newsletter: the one from the workspace settings as long as it has not been customized here.
export function effectiveSender(ctx: Ctx, row: NlRow) {
  if (row.senderCustom) return { fromEmail: row.fromEmail ?? "", fromName: row.fromName ?? "", replyTo: row.replyTo ?? "" };
  return { fromEmail: ctx.workspace.fromEmail ?? "", fromName: ctx.workspace.fromName ?? "", replyTo: ctx.workspace.replyTo ?? "" };
}

// reset: the newsletter follows the workspace settings again.
export function setSender(ctx: Ctx, id: string, input: { fromEmail?: string; fromName?: string; replyTo?: string; reset?: boolean }) {
  requirePermission(ctx.role, "editNewsletters");
  const row = getNlRow(ctx, id);
  assertEditable(row);
  if (input.reset) {
    ctx.scope.update(T.newsletters, { fromEmail: null, fromName: null, replyTo: null, senderCustom: 0, updatedAt: nowIso() }, eq(T.newsletters.id, row.id));
    return;
  }
  const current = effectiveSender(ctx, row);
  const pick = (v: string | undefined, cur: string, label: string) => (v === undefined ? cur : cleanName(v, label));
  const fromEmail = pick(input.fromEmail, current.fromEmail, "email").toLowerCase();
  const replyTo = pick(input.replyTo, current.replyTo, "réponse").toLowerCase();
  if (fromEmail && !EMAIL_ADDRESS.test(fromEmail)) throw new UserError(ERR.oneEmail);
  if (replyTo && !EMAIL_ADDRESS.test(replyTo)) throw new UserError(ERR.oneEmail);
  ctx.scope.update(
    T.newsletters,
    {
      fromEmail: fromEmail || null,
      fromName: pick(input.fromName, current.fromName, "expéditeur") || null,
      replyTo: replyTo || null,
      senderCustom: 1,
      updatedAt: nowIso(),
    },
    eq(T.newsletters.id, row.id),
  );
}

// "Reply to" specific to one version (empty: the newsletter's).
export function setVersionReplyTo(ctx: Ctx, id: string, cohortId: string, replyTo: string) {
  requirePermission(ctx.role, "editNewsletters");
  const row = getNlRow(ctx, id);
  assertEditable(row);
  const v = ctx.scope.one(T.versions, and(eq(T.versions.newsletterId, id), eq(T.versions.cohortId, cohortId))!);
  if (!v) throw new UserError(ERR.noVersion);
  const value = cleanName(replyTo, FIELD_NAMES.replyTo).toLowerCase();
  if (value && !EMAIL_ADDRESS.test(value)) throw new UserError(ERR.oneEmail);
  ctx.scope.update(T.versions, { replyTo: value || null }, eq(T.versions.id, v.id));
}

// Groups whose version, as it is today, was written by the client's AI: they do not consume the
// personalization quota (VERSION_AUTHORS). Read at counting time (send plan, launch reservation, model).
function clientWrittenCohorts(ctx: Ctx, newsletterId: string): Set<string> {
  return new Set(ctx.scope.all(T.versions, and(eq(T.versions.newsletterId, newsletterId), eq(T.versions.author, "client"))!).map((v) => v.cohortId));
}

// Groups that consume a version: those whose current version comes from our AI.
export function billableCohorts(ctx: Ctx, newsletterId: string, cohortIds: string[]): string[] {
  const client = clientWrittenCohorts(ctx, newsletterId);
  return cohortIds.filter((id) => !client.has(id));
}
