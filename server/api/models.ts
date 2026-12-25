import { slugAttr } from "../../shared/attributes.js";
import { and, desc, eq } from "drizzle-orm";
import { API, AUTOMATION, HOLDOUT, OUR_UNSUBSCRIBE_TAG, TEMPLATE_KINDS, type TemplateKind, TIME, TRUNCATE } from "../../shared/config.js";
import { API_ERR, API_TEXT, AUTOMATION_ERR, EDITION_TEXT, ERR } from "../../shared/messages.js";
import { prepareLocalEmail } from "../sending/local-email.js";
import type { Cohort } from "../../shared/types.js";
import { T } from "../db/scope.js";
import { UserError, type Ctx } from "../context.js";
import { requirePermission } from "../accounts/service.js";
import { recordAudit } from "../accounts/audit.js";
import { billableCohorts, effectiveSender, getNlRow, listVersions, parsed } from "../newsletters/service.js";
import { finalizeVersion, requiredMarkers, sendSetup, type SendSetup, freeKeys } from "../sending/prepare.js";
import { cohortLanguage } from "../ai/tasks.js";
import { quotaFor, recordVersions, versionsToConsume } from "../billing/quota.js";
import { cohortOf, ruleText } from "../cohorts/engine.js";
import { loadAudience } from "../audience/service.js";
import { loadExclusions } from "../sending/engine.js";
import { ExclusionSet } from "../exclusions/filter.js";
import { automationPausedReason, checkBreaker } from "../automation/breaker.js";
import {
  assertNoNonLinkVariableInLinks,
  inlineLinkVariables,
  parseVariables,
  resolveVariables,
  unknownTagsOf,
  validateDomains,
} from "../automation/variables.js";
import { ConnectorError } from "../connectors/types.js";
import { findTags, personalize, varsFor } from "../render/merge.js";
import { normalizeEmail } from "../cohorts/profiles.js";
import { tokenFor, unsubscribeUrl } from "../unsubscribe/service.js";
import type { RenderContent } from "../render/email.js";
import { ApiError, paginate } from "./http.js";
import { tokenId } from "../lib/ids.js";
import { nowIso } from "../lib/time.js";
import { sha256Hex } from "../lib/hash.js";
import { EMAIL_ADDRESS, fromHeader } from "../lib/email.js";
import { applyZones, readSettings, validateSettings, type Zone } from "../personalization/settings.js";
import { outcomesOf, personalizeSend, templatePersonalization, type Outcome } from "../personalization/service.js";
import { editionAllows } from "../env.js";

// Varied transactional email (the founder's idea):
// 1. a TEMPLATE is created from a newsletter whose versions were written by the AI (one per group); groups,
//    rules and contents are frozen in the template; writing the template consumes one version per group
//    (API.modelWriteConsumesVersions), with the interface's rules (quota, free plan and its mention);
// 2. POST /v1/modeles/:id/envoyer with a person (email, traits): the code picks the version
//    through the group rules, WITHOUT calling the AI again, fills in the personal fields and sends through the
//    client's direct sending software (Amazon SES, Resend). A send consumes nothing (API.modelSendConsumesVersions).
// An excluded person (unsubscribe, bounce, complaint, exclusion) never receives anything.

type ModelRow = typeof T.apiModels.$inferSelect;

export function directSetup(ctx: Ctx) {
  const setup = sendSetup(ctx);
  if (!setup.row || !setup.connector?.direct || !setup.direct) throw new ApiError(409, "templateNotDirect", API_ERR.modelNotDirect);
  return setup;
}

function modelRow(ctx: Ctx, id: string): ModelRow {
  const row = ctx.scope.one(T.apiModels, eq(T.apiModels.id, String(id)));
  if (!row) throw new ApiError(404, "notFound", API_ERR.notFound);
  return row;
}

function modelView(ctx: Ctx, row: ModelRow) {
  const versions = ctx.scope.all(T.apiModelVersions, eq(T.apiModelVersions.modelId, row.id));
  const cohorts = JSON.parse(row.cohorts) as Cohort[];
  const variables = parseVariables(row.variables);
  return {
    id: row.id,
    name: row.name,
    newsletterId: row.newsletterId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt ?? row.createdAt,
    archived: !!row.archivedAt,
    from: row.fromEmail,
    kind: row.kind as TemplateKind,
    categoryId: row.categoryId ?? null,
    revision: row.revision,
    variables,
    allowedDomains: JSON.parse(row.allowedDomains) as string[],
    // Zones open to the AI at send time (docs/personalization.md); off by default.
    personalization: readSettings(row.personalization),
    // Tags in the text without a declared variable: the template does not go out while any remain.
    unknownTags: unknownTagsOf(versions, variables),
    versions: cohorts
      .filter((c) => versions.some((v) => v.cohortId === c.id))
      .map((c) => {
        const v = versions.find((x) => x.cohortId === c.id)!;
        return { cohortId: c.id, name: c.name, rule: ruleText(c), lang: v.lang, subject: v.subject };
      }),
  };
}

// only: templates allowed for the reading key (null: all).
export function listModels(ctx: Ctx, input: { cursor?: string; limit?: number }, only: readonly string[] | null = null) {
  const rows = ctx.scope
    .all(T.apiModels, undefined, [desc(T.apiModels.createdAt)])
    .filter((r) => !only || only.includes(r.id))
    .map((r) => modelView(ctx, r));
  return paginate(rows, (r) => r.id, input.cursor, input.limit);
}

export function getModel(ctx: Ctx, id: string) {
  return modelView(ctx, modelRow(ctx, id));
}

// Versions that will enter the template: groups that receive (not the single version), with a version.
function modelItems(ctx: Ctx, newsletterId: string) {
  const listed = listVersions(ctx, newsletterId).filter((x) => x.cohort.id !== HOLDOUT.cohortId);
  const all = listed.filter((x) => !x.cohort.skip);
  const missing = all.filter((x) => x.cohort.count > 0 && !x.version).map((x) => x.cohort.id);
  const blocking = all
    .filter((x) => x.version && (x.version.blockingFigures.length || x.version.blockingLinks.length))
    .map((x) => ({ cohortId: x.cohort.id, figures: x.version!.blockingFigures, links: x.version!.blockingLinks }));
  // Groups frozen in the template: all of them, in rule order, as the newsletter sees them (the
  // "Tous les autres" ("Everyone else") group added by the computation included), without the current numbers.
  const cohorts: Cohort[] = listed.map(({ cohort: { count: _n, ruleText: _r, ...c } }) => c);
  return { items: all.filter((x) => x.version), missing, blocking, cohorts };
}

// How many versions the creation would consume (for the cost announced before acting).
export function modelCost(ctx: Ctx, newsletterId: string) {
  const { items, missing, blocking } = modelItems(ctx, newsletterId);
  const ids = items.map((x) => x.cohort.id);
  // A new template: nothing is counted yet under its identifier, each group counts (except the single version),
  // unless it is a version written by the client's AI.
  // No personalization quota (self edition): nothing to consume.
  const consume = API.modelWriteConsumesVersions && editionAllows("personalizationLimits") ? billableCohorts(ctx, newsletterId, ids).length : 0;
  return { versions: ids.length, consume, ready: ids.length > 0 && missing.length === 0 && blocking.length === 0, missing, blocking };
}

export interface ModelSettings {
  name?: string;
  kind?: TemplateKind;
  variables?: unknown;
  allowedDomains?: unknown;
  categoryId?: string | null;
  personalization?: unknown;
}

function settingsOf(ctx: Ctx, input: ModelSettings, current?: ModelRow) {
  const kind = (input.kind ?? current?.kind ?? "marketing") as TemplateKind;
  if (!(TEMPLATE_KINDS as readonly string[]).includes(kind)) throw new ApiError(400, "kindRequired", AUTOMATION_ERR.kindRequired);
  const variables = input.variables === undefined ? (current ? parseVariables(current.variables) : []) : parseVariables(input.variables, true);
  const allowedDomains =
    input.allowedDomains === undefined ? (current ? (JSON.parse(current.allowedDomains) as string[]) : []) : validateDomains(input.allowedDomains);
  let categoryId = input.categoryId === undefined ? (current?.categoryId ?? null) : input.categoryId;
  if (categoryId && !ctx.scope.one(T.categories, eq(T.categories.id, String(categoryId))))
    throw new ApiError(404, "categoryNotFound", AUTOMATION_ERR.categoryNotFound);
  if (kind === "transactional") categoryId = null;
  if (variables.some((v) => v.type === "link") && !allowedDomains.length)
    throw new ApiError(400, "domainInvalid", AUTOMATION_ERR.domainInvalid.replace("{domain}", "-"));
  return { kind, variables, allowedDomains, categoryId: categoryId ? String(categoryId) : null };
}

function snapshotOf(ctx: Ctx, id: string) {
  const row = modelRow(ctx, id);
  const versions = ctx.scope.all(T.apiModelVersions, eq(T.apiModelVersions.modelId, id));
  return {
    name: row.name,
    kind: row.kind,
    variables: parseVariables(row.variables),
    allowedDomains: JSON.parse(row.allowedDomains),
    categoryId: row.categoryId,
    personalization: readSettings(row.personalization),
    cohorts: JSON.parse(row.cohorts),
    versions: versions.map((v) => ({ cohortId: v.cohortId, cohortName: v.cohortName, lang: v.lang, subject: v.subject })),
  };
}

function writeRevision(ctx: Ctx, id: string, revision: number, note: string) {
  ctx.scope.insert(
    T.apiModelRevisions,
    { modelId: id, revision, snapshot: JSON.stringify(snapshotOf(ctx, id)), note, createdBy: ctx.userId, createdAt: nowIso() },
    { ignoreConflict: true },
  );
}

export function createModel(ctx: Ctx, input: { newsletterId: string } & ModelSettings) {
  requirePermission(ctx.role, "editNewsletters");
  const setup = directSetup(ctx);
  const nl = getNlRow(ctx, input.newsletterId);
  const p = parsed(nl);
  const sender = effectiveSender(ctx, nl);
  if (!sender.fromEmail || !EMAIL_ADDRESS.test(sender.fromEmail)) throw new ApiError(409, "templateNoSender", API_ERR.modelNoSender);
  const { items, missing, blocking, cohorts } = modelItems(ctx, nl.id);
  if (items.length === 0 || missing.length || blocking.length)
    throw new ApiError(409, "templateNotReady", API_ERR.modelNotReady, { newsletterId: nl.id, missing, blocking });
  const cohortIds = items.map((x) => x.cohort.id);
  // Versions written by the client's AI: frozen in the template like the others, without consuming the quota.
  const billed = billableCohorts(ctx, nl.id, cohortIds);
  const keys = freeKeys(setup, sender.fromEmail);
  const id = tokenId("mdl");
  const name =
    String(input.name ?? "")
      .trim()
      .slice(0, API.modelNameChars) || nl.name;
  const settings = settingsOf(ctx, input);
  assertNoNonLinkVariableInLinks(
    items.map((x) => x.version!.render),
    settings.variables,
  );
  // Category of a marketing template: its own, else that of the source newsletter.
  if (settings.kind === "marketing" && input.categoryId === undefined) settings.categoryId = nl.categoryId ?? null;
  // Quota checked and versions counted in the same synchronous block as the creation (like a launch).
  ctx.scope.transaction(() => {
    if (API.modelWriteConsumesVersions) {
      const quota = quotaFor(ctx, keys);
      if (versionsToConsume(ctx.db, id, billed) > quota.remaining) {
        if (quota.shared) throw new UserError(ERR.freeQuotaShared, 409, "freeQuotaShared");
        throw new UserError(ERR.quotaExceeded, 409, "quotaExceeded");
      }
      // Counted under the template's identifier, never under the newsletter's: cancelling a scheduled send
      // of the newsletter gives back its own versions (releaseLaunch) and must not give back the template's.
      recordVersions(ctx.db, { orgId: ctx.orgId, workspaceId: ctx.workspace.id, newsletterId: id, cohortIds: billed, now: ctx.deps.now(), keys });
    }
    ctx.scope.insert(T.apiModels, {
      id,
      newsletterId: nl.id,
      name,
      cohorts: JSON.stringify(cohorts),
      fromEmail: sender.fromEmail,
      fromName: sender.fromName,
      replyTo: sender.replyTo,
      createdBy: ctx.userId,
      createdAt: nowIso(),
      archivedAt: null,
      kind: settings.kind,
      variables: JSON.stringify(settings.variables),
      allowedDomains: JSON.stringify(settings.allowedDomains),
      categoryId: settings.categoryId,
      revision: 1,
      updatedAt: nowIso(),
    });
    for (const x of items) {
      const lang = cohortLanguage(x.cohort, p.brief);
      const fin = finalizeVersion(setup, x.version!.render, lang);
      ctx.scope.insert(T.apiModelVersions, {
        modelId: id,
        cohortId: x.cohort.id,
        cohortName: x.cohort.name,
        lang,
        subject: fin.subject,
        // Frozen content (rendered at send time with the brand and the product mention).
        content: JSON.stringify(x.version!.render),
        textBody: fin.text,
        replyTo: x.version!.replyTo || null,
      });
    }
  });
  writeRevision(ctx, id, 1, "created");
  recordAudit(ctx, "api.model.create", `${name} (${cohortIds.length} versions, ${settings.kind})`);
  return getModel(ctx, id);
}

// Editing a template (name, kind, variables, link domains, category) creates a revision; the history stays.
// A change of kind is logged separately.
export function updateModel(ctx: Ctx, id: string, input: ModelSettings) {
  requirePermission(ctx.role, "editNewsletters");
  const row = modelRow(ctx, id);
  const settings = settingsOf(ctx, input, row);
  assertNoNonLinkVariableInLinks(
    ctx.scope.all(T.apiModelVersions, eq(T.apiModelVersions.modelId, row.id)).map((v) => v.content),
    settings.variables,
  );
  const name = input.name === undefined ? row.name : String(input.name).trim().slice(0, API.modelNameChars) || row.name;
  const personalization =
    input.personalization === undefined
      ? row.personalization
      : JSON.stringify(validateSettings(input.personalization, ctx.scope.all(T.apiModelVersions, eq(T.apiModelVersions.modelId, row.id))));
  const revision = row.revision + 1;
  ctx.scope.transaction(() => {
    ctx.scope.update(
      T.apiModels,
      {
        name,
        kind: settings.kind,
        variables: JSON.stringify(settings.variables),
        allowedDomains: JSON.stringify(settings.allowedDomains),
        categoryId: settings.categoryId,
        personalization,
        revision,
        updatedAt: nowIso(),
      },
      eq(T.apiModels.id, row.id),
    );
    writeRevision(ctx, row.id, revision, "updated");
  });
  if (settings.kind !== row.kind) recordAudit(ctx, "api.model.kind", `${name} : ${row.kind} -> ${settings.kind}`);
  if (personalization !== row.personalization) {
    const p = readSettings(personalization);
    recordAudit(ctx, "api.model.personalization", `${name} : ${p.enabled ? "on" : "off"} (${p.fields.join(", ")})`);
  }
  recordAudit(ctx, "api.model.update", `${name} (r${revision})`);
  return getModel(ctx, row.id);
}

export function modelRevisions(ctx: Ctx, id: string) {
  const row = modelRow(ctx, id);
  return ctx.scope
    .all(T.apiModelRevisions, eq(T.apiModelRevisions.modelId, row.id), [desc(T.apiModelRevisions.revision)])
    .slice(0, AUTOMATION.revisionsShown)
    .map((r) => ({ revision: r.revision, note: r.note, createdAt: r.createdAt, createdBy: r.createdBy, snapshot: JSON.parse(r.snapshot) }));
}

export function archiveModel(ctx: Ctx, id: string) {
  requirePermission(ctx.role, "editNewsletters");
  const row = modelRow(ctx, id);
  // A template sent by a running workflow (active or paused, its live revision) stays: archiving it would stop
  // those journeys at that step.
  const users = ctx.scope
    .prepare(
      "SELECT w.name, r.graph FROM workflows w JOIN workflow_revisions r ON r.workspace_id = w.workspace_id AND r.workflow_id = w.id AND r.revision = w.active_revision WHERE w.workspace_id = @ws AND w.archived_at IS NULL AND w.status IN ('active', 'paused')",
    )
    .all<{ name: string; graph: string }>({})
    .filter((w) =>
      (JSON.parse(w.graph) as { steps?: { type: string; templateId?: string }[] }).steps?.some((st) => st.type === "send" && st.templateId === row.id),
    )
    .map((w) => w.name);
  if (users.length && !row.archivedAt)
    throw new ApiError(409, "templateInUse", AUTOMATION_ERR.templateInUse.replace("{workflows}", users.join(", ")), { workflows: users });
  if (!row.archivedAt) ctx.scope.update(T.apiModels, { archivedAt: nowIso() }, eq(T.apiModels.id, row.id));
  return getModel(ctx, row.id);
}

type Person = { email?: string; traits?: Record<string, unknown> };

// Version of a template for a person: the template's group rules, without AI. Traits given
// by the call, else (or in addition) those known for the person in the audience.
export function chooseModelVersion(ctx: Ctx, id: string, person: Person) {
  const row = modelRow(ctx, id);
  const cohorts = JSON.parse(row.cohorts) as Cohort[];
  const versions = ctx.scope.all(T.apiModelVersions, eq(T.apiModelVersions.modelId, row.id));
  const email = person.email ? normalizeEmail(person.email) : null;
  if (person.email && !email) throw new ApiError(400, "invalidEmail", API_ERR.modelEmail);
  const known = email ? (loadAudience(ctx).profiles.find((p) => p.email === email)?.attrs ?? {}) : {};
  // Fields of the call under their canonical name, as at contact import ("métier" becomes "metier").
  const traits = Object.fromEntries(Object.entries(person.traits ?? {}).map(([k, v]) => [slugAttr(k) || k, v]));
  const attrs = { ...known, ...traits } as Record<string, any>;
  const cid = cohortOf(cohorts, attrs, ctx.deps.now(), email ?? undefined);
  const cohort = cohorts.find((c) => c.id === cid);
  let version = versions.find((v) => v.cohortId === cid);
  let reason = cohort ? API_TEXT.modelReason.replace("{name}", cohort.name).replace("{rule}", ruleText(cohort)) : "";
  if (!version) {
    // Group without a version (refused or empty at creation): the "Tous les autres" version if it exists.
    const fb = cohorts.find((c) => c.isFallback);
    version = fb ? versions.find((v) => v.cohortId === fb.id) : undefined;
    if (!version || !fb) throw new ApiError(422, "templateNoVersion", API_ERR.modelNoVersion);
    reason = API_TEXT.modelFallback.replace("{name}", fb.name);
  }
  return { row, version, attrs, email, choice: { cohortId: version.cohortId, name: version.cohortName, subject: version.subject, reason } };
}

// Exclusions of a send according to the template's kind. Transactional: hard bounces, complaints and manual
// exclusions ALWAYS; neither the marketing unsubscribe nor a category's. Marketing: everything, category included.
function exclusionsFor(ctx: Ctx, row: ModelRow): ExclusionSet {
  if (row.kind === "transactional") {
    const rows = ctx.scope.all(T.exclusions).filter((r) => r.kind !== "unsubscribed");
    return new ExclusionSet(rows.map((r) => ({ kind: r.kind as never, value: r.value })));
  }
  const categoryId = row.categoryId ?? ctx.scope.one(T.newsletters, eq(T.newsletters.id, row.newsletterId))?.categoryId ?? null;
  return loadExclusions(ctx.scope, categoryId);
}

type SendSource = "api" | "mcp" | "workflow" | "test" | "interface";

export interface SendOptions {
  // Idempotency key of the request (API key included): the one passed to the provider derives from it, identical
  // from one attempt to the next (the provider deduplicates too).
  idempotencyKey?: string;
  // Unique internal key (workflows: journey, step, pass): a send already made is returned as is, never redone.
  internalKey?: string;
  source?: SendSource;
  keyId?: string | null;
  ip?: string | null;
  runId?: string | null;
  stepKey?: string | null;
  // Test address: the person's version, sent to this address, outside caps and exclusions.
  testTo?: string;
}

const sortedRecord = (r?: Record<string, unknown>) => (r ? Object.fromEntries(Object.entries(r).sort(([a], [b]) => (a < b ? -1 : 1))) : {});

function sendView(r: typeof T.apiModelSends.$inferSelect, cohortName: string, subject: string) {
  return {
    id: r.id,
    status: r.status,
    to: r.email,
    messageId: r.providerMessageId,
    version: { cohortId: r.cohortId, name: cohortName, subject, reason: r.reason ?? "" },
  };
}

// Guards of automated sends (API, MCP, workflows): circuit breaker, duplicate, per-recipient cap, daily cap
// of the workspace. Values in AUTOMATION.
function guardSend(ctx: Ctx, row: ModelRow, to: string, dedupHash: string, allowDuplicate: boolean) {
  const paused = automationPausedReason(ctx) ?? checkBreaker(ctx);
  if (paused) throw new ApiError(409, "automationPaused", AUTOMATION_ERR.automationPaused, { reason: paused });
  const now = ctx.deps.now().getTime();
  const since = (ms: number) => new Date(now - ms).toISOString();
  if (!allowDuplicate) {
    const dup = ctx.scope
      .prepare(
        "SELECT id FROM api_model_sends WHERE workspace_id = @ws AND dedup_hash = @h AND created_at >= @since AND status IN ('sent', 'sending', 'uncertain') LIMIT 1",
      )
      .get<{ id: string }>({ h: dedupHash, since: since(AUTOMATION.duplicateWindowSeconds * 1000) });
    if (dup)
      throw new ApiError(409, "duplicateSend", AUTOMATION_ERR.duplicateSend.replace("{minutes}", String(Math.round(AUTOMATION.duplicateWindowSeconds / 60))), {
        previous: dup.id,
      });
  }
  const perRecipient = ctx.scope
    .prepare(
      "SELECT COUNT(*) AS n FROM api_model_sends WHERE workspace_id = @ws AND model_id = @m AND email = @e AND source != 'test' AND created_at >= @since AND status IN ('sent', 'sending', 'uncertain')",
    )
    .get<{ n: number }>({ m: row.id, e: to, since: since(TIME.dayMs) })!.n;
  if (perRecipient >= AUTOMATION.perRecipientPerTemplateDay)
    throw new ApiError(429, "recipientCap", AUTOMATION_ERR.recipientCap.replace("{n}", String(perRecipient)));
  const today = ctx.scope
    .prepare(
      "SELECT COUNT(*) AS n FROM api_model_sends WHERE workspace_id = @ws AND created_at >= @since AND source != 'test' AND status IN ('sent', 'sending', 'uncertain')",
    )
    .get<{ n: number }>({ since: since(TIME.dayMs) })!.n;
  if (today >= AUTOMATION.workspaceDailyCap) throw new ApiError(429, "dailyCap", AUTOMATION_ERR.dailyCap.replace("{n}", String(AUTOMATION.workspaceDailyCap)));
}

// Rendering of a version for a person: version picked by the rules, variables checked and filled in,
// unsubscribe link. Used by the send, by "Essayer" ("Try") and by a workflow simulation (nothing is sent here).
// adapted: zones written for this person (personalization at send time); the rest of the version never moves.
export function renderModelFor(
  ctx: Ctx,
  id: string,
  input: Person & { variables?: Record<string, unknown> },
  setup: SendSetup = directSetup(ctx),
  adapted: Zone[] | null = null,
) {
  const { row, version, attrs, email, choice } = chooseModelVersion(ctx, id, input);
  const variables = parseVariables(row.variables);
  const versions = ctx.scope.all(T.apiModelVersions, eq(T.apiModelVersions.modelId, row.id));
  const unknown = unknownTagsOf(versions, variables);
  if (unknown.length) throw new ApiError(409, "templateInvalid", AUTOMATION_ERR.templateInvalid.replace("{tags}", unknown.join(", ")), { tags: unknown });
  const content = adapted?.length ? JSON.stringify(applyZones(JSON.parse(version.content) as RenderContent, adapted)) : version.content;
  const out = renderModelVersion(ctx, row, { lang: version.lang, content }, { attrs, email, variables: input.variables ?? {} }, setup);
  return { row, version, email, choice, ...out, setup, attrs };
}

// Rendering of one version's content for a person (or for nobody: the email of a group, as the viewer shows it).
// Variables are checked and filled in, the unsubscribe link written. Shared by the send and the viewer.
export function renderModelVersion(
  ctx: Ctx,
  row: ModelRow,
  version: { lang: string; content: string },
  person: { attrs: Record<string, unknown>; email: string | null; variables: Record<string, unknown> },
  setup: SendSetup,
  // false: no unsubscribe link written for the person (the viewer writes nothing).
  unsubscribeLink = true,
) {
  const { attrs, email } = person;
  const variables = parseVariables(row.variables);
  const content = version.content;
  const to = email ?? "";
  const filled = resolveVariables(variables, person.variables, JSON.parse(row.allowedDomains) as string[], version.lang, attrs);
  const fin = finalizeVersion(setup, JSON.parse(inlineLinkVariables(content, variables, filled)) as RenderContent, version.lang);
  const vars: Record<string, string> = {
    ...varsFor(
      findTags(`${fin.subject}\n${fin.html}\n${fin.text}`).map((t) => t.name),
      attrs as Parameters<typeof varsFor>[1],
      to,
    ),
    ...filled,
  };
  const categoryId =
    row.kind === "transactional" ? null : (row.categoryId ?? ctx.scope.one(T.newsletters, eq(T.newsletters.id, row.newsletterId))?.categoryId ?? null);
  const ours = setup.delivery?.unsubscribe === "ours";
  const unsub = ours && to && unsubscribeLink ? unsubscribeUrl(setup.linksBase, tokenFor(ctx.scope, to), version.lang, categoryId) : undefined;
  const link = (t: string) => (unsub ? t.split(OUR_UNSUBSCRIBE_TAG).join(unsub) : t);
  const html = link(personalize(fin.html, vars, true));
  const text = link(personalize(fin.text, vars, false));
  const subject = personalize(fin.subject, vars, false);
  return { html, text, subject, preheader: personalize(fin.preheader, vars, false), unsub };
}

export async function sendModel(
  ctx: Ctx,
  id: string,
  input: Person & { variables?: Record<string, unknown>; allowDuplicate?: boolean; personalize?: boolean },
  opts: SendOptions = {},
) {
  requirePermission(ctx.role, "sendNewsletters");
  if (!input.email) throw new ApiError(400, "invalidEmail", API_ERR.modelEmail);
  const source = opts.source ?? "api";
  // Send already made under the same internal key (workflow resumed after a restart): returned as is.
  const replay = () => {
    const done = opts.internalKey ? ctx.scope.one(T.apiModelSends, eq(T.apiModelSends.idemKey, opts.internalKey)) : undefined;
    if (!done) return null;
    // Clear provider failure (refusal, 429): nothing went out. The key is released for the new attempt (the row
    // stays in the log); otherwise the next attempt would be counted "sent" without anything going out.
    if (done.status === "failed") {
      ctx.scope.update(T.apiModelSends, { idemKey: `${opts.internalKey}#failed:${done.id}` }, eq(T.apiModelSends.id, done.id));
      return null;
    }
    const v = ctx.scope.one(T.apiModelVersions, and(eq(T.apiModelVersions.modelId, done.modelId), eq(T.apiModelVersions.cohortId, done.cohortId))!);
    const pz = outcomesOf(ctx, [done.id]).get(done.id);
    return {
      ...sendView(done, v?.cohortName ?? "", v?.subject ?? ""),
      personalization: pz ? { personalized: pz.personalized, reason: pz.reason, credits: pz.credits } : OFF_OUTCOME,
      replayed: true,
    };
  };
  const already = replay();
  if (already) return already;
  const setup = directSetup(ctx);
  let r = renderModelFor(ctx, id, input, setup);
  const { row, version, choice } = r;
  if (row.archivedAt) throw new ApiError(409, "templateArchived", API_ERR.modelArchived);
  const to = r.email!;
  const test = !!opts.testTo;
  // Local edition without a public address: never a real email with a dead unsubscribe link, broken images or
  // bounces that never come back; the sending tool's own mechanisms when it covers each point.
  let local = test ? null : await prepareLocalEmail(ctx, setup, { html: r.html, text: r.text, unsub: r.unsub, fromEmail: row.fromEmail, label: row.name });
  if (local?.problems.length) throw new ApiError(409, "localAddress", EDITION_TEXT.localAddressBlocked, { problems: local.problems });
  if (!test) {
    const excluded = exclusionsFor(ctx, row).reason(to);
    if (excluded) throw new ApiError(409, "excluded", API_ERR.modelExcluded, { reason: excluded });
  }
  const dedupHash = sha256Hex(JSON.stringify({ m: row.id, to, v: sortedRecord(input.variables) }));
  if (!test) guardSend(ctx, row, to, dedupHash, !!input.allowDuplicate || !!opts.internalKey);
  const sendId = tokenId("msd");
  // Personalization per person, right before the send (all checks passed): written once under the send's key, reused
  // as is when the same send is replayed (docs/personalization.md). Otherwise, the group's version.
  const pzKey = test ? `test:${sendId}` : `pz:${opts.internalKey ?? (opts.idempotencyKey ? sha256Hex(opts.idempotencyKey) : sendId)}`;
  const pz = await personalizeSend(
    ctx,
    { modelId: row.id, settings: row.personalization, version, email: to, attrs: r.attrs, brand: setup.brand },
    { key: pzKey, source: test ? "test" : source, sendId, runId: opts.runId, stepKey: opts.stepKey, off: input.personalize === false },
  );
  if (pz.adapted) {
    r = renderModelFor(ctx, id, input, setup, pz.adapted);
    if (local) local = await prepareLocalEmail(ctx, setup, { html: r.html, text: r.text, unsub: r.unsub, fromEmail: row.fromEmail, label: row.name });
    if (local?.problems.length) throw new ApiError(409, "localAddress", EDITION_TEXT.localAddressBlocked, { problems: local.problems });
  }
  const personalization: Outcome = { personalized: pz.personalized, reason: pz.reason, credits: pz.credits };
  const out = local ? { html: local.html, text: local.text } : { html: r.html, text: r.text };
  // Decision pending approval: a template send does not consume a version (API.modelSendConsumesVersions).
  if (API.modelSendConsumesVersions && !test) {
    ctx.scope.transaction(() => {
      const keys = freeKeys(setup, row.fromEmail);
      const quota = quotaFor(ctx, keys);
      if (quota.remaining < 1)
        throw new UserError(quota.shared ? ERR.freeQuotaShared : ERR.quotaExceeded, 409, quota.shared ? "freeQuotaShared" : "quotaExceeded");
      recordVersions(ctx.db, {
        orgId: ctx.orgId,
        workspaceId: ctx.workspace.id,
        newsletterId: `model-send:${sendId}`,
        cohortIds: [version.cohortId],
        now: ctx.deps.now(),
        keys,
      });
    });
  }
  if (requiredMarkers(setup, version.lang).some((m) => !r.html.includes(m))) throw new ApiError(409, "badgeMissing", API_ERR.modelNotReady);
  const recipient = test ? opts.testTo! : to;
  const inserted = ctx.scope.insert(
    T.apiModelSends,
    {
      id: sendId,
      modelId: row.id,
      cohortId: version.cohortId,
      email: recipient,
      status: "sending",
      providerMessageId: null,
      error: null,
      createdAt: ctx.deps.now().toISOString(),
      source: test ? "test" : source,
      keyId: opts.keyId ?? null,
      ip: opts.ip ?? null,
      revision: row.revision,
      reason: choice.reason,
      dedupHash: test ? null : dedupHash,
      idemKey: opts.internalKey ?? null,
      runId: opts.runId ?? null,
      stepKey: opts.stepKey ?? null,
      kind: row.kind,
    },
    { ignoreConflict: true },
  );
  if (inserted === 0) {
    // Another pass took the same internal key at the same instant: its send is authoritative.
    const done = replay();
    if (done) return done;
  }
  if (!test) recordAudit(ctx, "api.model.send", `${row.name} ${sendId} (${source}${opts.keyId ? ` ${opts.keyId}` : ""}${opts.ip ? ` ${opts.ip}` : ""})`);
  const providerKey =
    opts.internalKey ?? (opts.idempotencyKey ? `model:${row.id}:${sha256Hex(opts.idempotencyKey).slice(0, 40)}` : `model:${row.id}:${sendId}`);
  try {
    const res = await setup.connector!.direct!.send(
      setup.config,
      {
        to: recipient,
        from: fromHeader(row.fromName, row.fromEmail),
        replyTo: version.replyTo || row.replyTo || undefined,
        subject: test ? `[Test] ${r.subject}` : r.subject,
        html: out.html,
        text: out.text,
        idempotencyKey: providerKey.slice(0, 250),
        // Transactional: no one-click unsubscribe header (it would not stop these emails).
        listUnsubscribe: row.kind === "marketing" && !local?.hosted ? r.unsub : undefined,
        contactListName: setup.config.contactListName || undefined,
        ...(local?.hosted ? { hostedUnsubscribe: true } : {}),
        ...(local?.attachments?.length ? { attachments: local.attachments } : {}),
      },
      ctx.deps,
    );
    ctx.scope.update(T.apiModelSends, { status: "sent", providerMessageId: res.messageId }, eq(T.apiModelSends.id, sendId));
    return { id: sendId, status: "sent", to: recipient, messageId: res.messageId, version: choice, personalization };
  } catch (e) {
    // Timeout, cut connection, provider outage without deduplication, or error after the send: the email may have gone out.
    const ce = e instanceof ConnectorError ? e : null;
    const uncertain = !ce || ce.kind === "timeout" || (ce.kind === "transient" && (ce.status ?? 0) >= 500 && !setup.connector!.direct!.idempotent);
    ctx.scope.update(
      T.apiModelSends,
      { status: uncertain ? "uncertain" : "failed", error: String((e as Error).message).slice(0, TRUNCATE.errorChars) },
      eq(T.apiModelSends.id, sendId),
    );
    if (uncertain) throw new ApiError(502, "sendUncertain", API_ERR.sendUncertain, { id: sendId, status: "uncertain" });
    throw e;
  }
}

const OFF_OUTCOME: Outcome = { personalized: false, reason: "off", credits: 0 };

// Log of a template's latest sends (search by address): version and reason, origin, key and IP address.
export function modelSendLog(ctx: Ctx, id: string, q?: string) {
  const row = modelRow(ctx, id);
  const like = q ? `%${String(q).toLowerCase().replace(/[%_]/g, "")}%` : null;
  const rows = ctx.scope
    .prepare(
      `SELECT s.id, s.email, s.status, s.cohort_id AS cohortId, v.cohort_name AS cohortName, s.reason, s.source, s.key_id AS keyId, k.name AS keyName, s.ip, s.revision, s.error, s.created_at AS createdAt, s.run_id AS runId
       FROM api_model_sends s LEFT JOIN api_model_versions v ON v.workspace_id = s.workspace_id AND v.model_id = s.model_id AND v.cohort_id = s.cohort_id
       LEFT JOIN api_keys k ON k.id = s.key_id
       WHERE s.workspace_id = @ws AND s.model_id = @m ${like ? "AND s.email LIKE @q" : ""} ORDER BY s.created_at DESC LIMIT ${AUTOMATION.logSize}`,
    )
    .all<Record<string, unknown>>({ m: row.id, ...(like ? { q: like } : {}) });
  const pz = outcomesOf(
    ctx,
    rows.map((x) => String(x.id)),
  );
  return { data: rows.map((x) => ({ ...x, personalization: pz.get(String(x.id)) ?? null })) };
}

// Results of a template: sends per version and events received from the provider (opens, clicks, bounces).
export function modelResults(ctx: Ctx, id: string) {
  const row = modelRow(ctx, id);
  // Test sends ("Essayer" > send to me) excluded from the results.
  const sends = ctx.scope
    .prepare(
      "SELECT cohort_id AS c, status, COUNT(*) AS n FROM api_model_sends WHERE workspace_id = @ws AND model_id = @m AND source != 'test' GROUP BY cohort_id, status",
    )
    .all<{ c: string; status: string; n: number }>({ m: row.id });
  const events = ctx.scope
    .prepare(
      "SELECT cohort_id AS c, type, COUNT(DISTINCT email) AS n FROM send_events WHERE workspace_id = @ws AND newsletter_id = @m AND email IN (SELECT email FROM api_model_sends WHERE workspace_id = @ws AND model_id = @m AND source != 'test') GROUP BY cohort_id, type",
    )
    .all<{ c: string; type: string; n: number }>({ m: row.id });
  const versions = ctx.scope.all(T.apiModelVersions, eq(T.apiModelVersions.modelId, row.id));
  const byVersion = versions.map((v) => ({
    cohortId: v.cohortId,
    name: v.cohortName,
    sends: Object.fromEntries(sends.filter((s) => s.c === v.cohortId).map((s) => [s.status, s.n])),
    events: Object.fromEntries(events.filter((s) => s.c === v.cohortId).map((s) => [s.type, s.n])),
  }));
  const total = (k: "sends" | "events", key: string) => byVersion.reduce((a, v) => a + ((v[k] as Record<string, number>)[key] ?? 0), 0);
  return {
    id: row.id,
    name: row.name,
    totals: {
      sent: total("sends", "sent"),
      failed: total("sends", "failed"),
      opened: total("events", "opened"),
      clicked: total("events", "clicked"),
      bounced: total("events", "bounced"),
    },
    versions: byVersion,
    personalization: templatePersonalization(ctx, row.id),
  };
}

// Emails sent by automated sends, per month and per origin (single: api, mcp; workflows): the basis
// of a future price, separate from versions.
export function automationCounts(ctx: Ctx, months = 6) {
  const since = new Date(Date.UTC(ctx.deps.now().getUTCFullYear(), ctx.deps.now().getUTCMonth() - (months - 1), 1)).toISOString();
  return ctx.scope
    .prepare(
      "SELECT substr(created_at, 1, 7) AS month, source, COUNT(*) AS n FROM api_model_sends WHERE workspace_id = @ws AND created_at >= @since AND status IN ('sent', 'uncertain') GROUP BY month, source ORDER BY month",
    )
    .all<{ month: string; source: string; n: number }>({ since });
}
