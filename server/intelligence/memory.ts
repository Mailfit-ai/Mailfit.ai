import { FIELD_NAMES } from "../../shared/messages.js";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import { MEMORY } from "../../shared/config.js";
import { ERR } from "../../shared/messages.js";
import type { Cohort } from "../../shared/types.js";
import { T } from "../db/scope.js";
import { ruleText } from "../cohorts/engine.js";
import { requirePermission } from "../accounts/service.js";
import { uiLanguage } from "./lang.js";
import { UserError, type Ctx } from "../context.js";
import { uuidId } from "../lib/ids.js";
import { nowIso } from "../lib/time.js";

// Account memory: what the client has validated, per workspace (for an agency, per client). The AI proposes,
// the client validates with one click: nothing is kept silently. Each item keeps its origin.

export type MemoryKind = (typeof MEMORY.kinds)[number];
type Row = typeof T.memoryItems.$inferSelect;

const newId = () => uuidId("mm");

const EMAIL = /[^\s@<>()]+@[^\s@<>()]+\.[a-z]{2,}/i;
const PHONE = /(?:\+\d{1,3}[\s.-]?)?(?:\d[\s.-]?){9,}\d/;

function cleanText(v: unknown): string {
  const s = String(v ?? "")
    .trim()
    .replace(/\s*[\u2014\u2013]\s*/g, ", ");
  if (!s) throw new UserError(ERR.memoryTextRequired);
  if (s.length > MEMORY.itemChars) throw new UserError(`${ERR.tooLong}${FIELD_NAMES.memory}`);
  if (EMAIL.test(s) || PHONE.test(s)) throw new UserError(ERR.memoryPersonalData);
  return s;
}

function cleanKind(v: unknown): MemoryKind {
  const k = String(v ?? "fact");
  if (!(MEMORY.kinds as readonly string[]).includes(k)) throw new UserError(`${ERR.invalidOption}${FIELD_NAMES.type}`);
  return k as MemoryKind;
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

function memoryView(r: Row) {
  return {
    id: r.id,
    kind: r.kind as MemoryKind,
    text: r.text,
    status: r.status as "proposed" | "active",
    newsletterId: r.newsletterId,
    newsletterName: r.newsletterName,
    lang: r.lang,
    proposedBy: r.proposedBy as "ai" | "client",
    createdAt: r.createdAt,
    validatedByName: r.validatedByName,
    validatedAt: r.validatedAt,
    updatedAt: r.updatedAt,
  };
}
export function memoryRows(ctx: Ctx, status?: "proposed" | "active"): Row[] {
  return ctx.scope.all(T.memoryItems, status ? eq(T.memoryItems.status, status) : undefined, [desc(T.memoryItems.updatedAt)]);
}

function getRow(ctx: Ctx, id: string): Row {
  const row = ctx.scope.one(T.memoryItems, eq(T.memoryItems.id, id));
  if (!row) throw new UserError(ERR.memoryNotFound, 404);
  return row;
}

function assertRoom(ctx: Ctx, adding = 1) {
  if (memoryRows(ctx).length + adding > MEMORY.maxItems) throw new UserError(ERR.memoryFull, 409);
}

function isDuplicate(ctx: Ctx, text: string, exceptId?: string) {
  const n = norm(text);
  return memoryRows(ctx).some((r) => r.id !== exceptId && norm(r.text) === n);
}

// The client writes it themselves: kept right away, in their name.
export function addMemory(ctx: Ctx, input: { kind?: string; text?: string }) {
  requirePermission(ctx.role, "editNewsletters");
  const text = cleanText(input.text);
  const kind = cleanKind(input.kind);
  if (isDuplicate(ctx, text)) throw new UserError(ERR.memoryDuplicate, 409);
  assertRoom(ctx);
  const id = newId();
  const now = nowIso();
  ctx.scope.insert(T.memoryItems, {
    id,
    kind,
    text,
    lang: uiLanguage(ctx),
    status: "active",
    newsletterId: null,
    newsletterName: null,
    proposedBy: "client",
    createdAt: now,
    validatedBy: ctx.userId,
    validatedByName: ctx.userName,
    validatedAt: now,
    updatedAt: now,
  });
  return memoryView(getRow(ctx, id));
}

// The AI proposes at the end of an exchange: pending until the client clicks.
export function proposeMemory(ctx: Ctx, items: { kind: string; text: string }[], origin: { newsletterId: string; newsletterName: string }) {
  const created: string[] = [];
  const skipped: string[] = [];
  for (const it of items.slice(0, MEMORY.maxProposalsPerTurn)) {
    let text: string;
    try {
      text = cleanText(it.text);
    } catch (e) {
      skipped.push((e as Error).message);
      continue;
    }
    if (isDuplicate(ctx, text)) {
      skipped.push(ERR.memoryDuplicate);
      continue;
    }
    assertRoom(ctx);
    const id = newId();
    const now = nowIso();
    ctx.scope.insert(T.memoryItems, {
      id,
      kind: cleanKind(it.kind),
      text,
      lang: uiLanguage(ctx),
      status: "proposed",
      newsletterId: origin.newsletterId,
      newsletterName: origin.newsletterName,
      proposedBy: "ai",
      createdAt: now,
      validatedBy: null,
      validatedByName: null,
      validatedAt: null,
      updatedAt: now,
    });
    created.push(id);
  }
  return { created, skipped };
}

// Validate (possibly after a correction), edit, delete.
export function validateMemory(ctx: Ctx, id: string, input: { text?: string; kind?: string } = {}) {
  requirePermission(ctx.role, "editNewsletters");
  const row = getRow(ctx, id);
  const text = input.text !== undefined ? cleanText(input.text) : row.text;
  const now = nowIso();
  ctx.scope.update(
    T.memoryItems,
    {
      text,
      kind: input.kind !== undefined ? cleanKind(input.kind) : row.kind,
      status: "active",
      validatedBy: ctx.userId,
      validatedByName: ctx.userName,
      validatedAt: now,
      updatedAt: now,
    },
    eq(T.memoryItems.id, row.id),
  );
  return memoryView(getRow(ctx, id));
}

export function updateMemory(ctx: Ctx, id: string, input: { text?: string; kind?: string }) {
  requirePermission(ctx.role, "editNewsletters");
  const row = getRow(ctx, id);
  const text = input.text !== undefined ? cleanText(input.text) : row.text;
  if (isDuplicate(ctx, text, row.id)) throw new UserError(ERR.memoryDuplicate, 409);
  // A correction by the client counts as a validation in their name.
  const now = nowIso();
  ctx.scope.update(
    T.memoryItems,
    {
      text,
      kind: input.kind !== undefined ? cleanKind(input.kind) : row.kind,
      validatedBy: ctx.userId,
      validatedByName: ctx.userName,
      validatedAt: row.status === "active" ? now : row.validatedAt,
      updatedAt: now,
    },
    eq(T.memoryItems.id, row.id),
  );
  return memoryView(getRow(ctx, id));
}

export function deleteMemory(ctx: Ctx, id: string) {
  requirePermission(ctx.role, "editNewsletters");
  getRow(ctx, id);
  ctx.scope.delete(T.memoryItems, eq(T.memoryItems.id, id));
}

// ---------- Groups already used ----------

// Read from the launched newsletters (never copied): name, rule, recipients and results when there are any.
export function pastGroups(ctx: Ctx, limit = 20) {
  const rows = ctx.scope.all(T.newsletters, isNotNull(T.newsletters.sentAt), [desc(T.newsletters.sentAt)]).slice(0, limit);
  return rows.map((r) => {
    const cohorts = JSON.parse(r.cohorts) as Cohort[];
    const stats = ctx.scope.all(T.campaignStats, eq(T.campaignStats.newsletterId, r.id));
    const campaigns = ctx.scope.all(T.campaignSends, eq(T.campaignSends.newsletterId, r.id));
    const direct = ctx.scope
      .prepare("SELECT cohort_id AS cohortId, COUNT(*) AS n FROM sends WHERE workspace_id = @ws AND newsletter_id = @nl AND status = 'sent' GROUP BY cohort_id")
      .all<{ cohortId: string; n: number }>({ nl: r.id });
    return {
      newsletterId: r.id,
      newsletterName: r.name,
      sentAt: r.sentAt!,
      groups: cohorts.map((c) => {
        const s = stats.find((x) => x.cohortId === c.id);
        const recipients = campaigns.find((x) => x.cohortId === c.id)?.recipients ?? direct.find((x) => x.cohortId === c.id)?.n ?? 0;
        return {
          id: c.id,
          name: c.name,
          ruleText: ruleText(c),
          skipped: c.skip,
          recipients,
          results: s ? (JSON.parse(s.data) as Record<string, number>) : null,
        };
      }),
    };
  });
}

export function listMemory(ctx: Ctx) {
  return {
    proposed: memoryRows(ctx, "proposed").map(memoryView),
    active: memoryRows(ctx, "active").map(memoryView),
    pastGroups: pastGroups(ctx),
    limit: MEMORY.maxItems,
  };
}

export function proposedFor(ctx: Ctx, newsletterId: string) {
  return ctx.scope
    .all(T.memoryItems, and(eq(T.memoryItems.status, "proposed"), eq(T.memoryItems.newsletterId, newsletterId))!, [desc(T.memoryItems.createdAt)])
    .map(memoryView);
}
