import { desc, eq, isNotNull } from "drizzle-orm";
import { z } from "zod";
import { API, HOLDOUT, VERSION_AUTHORS } from "../../shared/config.js";
import { API_ERR } from "../../shared/messages.js";
import { languageOf } from "../../shared/locales.js";
import type { Brief, VersionContent } from "../../shared/types.js";
import { T } from "../db/scope.js";
import type { Ctx } from "../context.js";
import { requirePermission } from "../accounts/service.js";
import { cohortLanguage, tidyLinks } from "../ai/tasks.js";
import { stripForbiddenChars } from "../render/email.js";
import { stripGreeting } from "../render/guards.js";
import { getBrand } from "../brand/service.js";
import { loadAudience } from "../audience/service.js";
import { versionMemory } from "../intelligence/context.js";
import { sendSetup } from "../sending/prepare.js";
import { axesView, chooseAxis } from "../versions/choice.js";
import * as newsletters from "../newsletters/service.js";
import { ApiError } from "./http.js";

// "Votre IA" ("Your AI"): the client's assistant (Claude, ChatGPT, Cursor… through MCP, or its code through the API) writes
// the versions itself; Mailfit serves as the database (contacts, groups, brand, versions, sends, results) and keeps
// all its send safeguards. No call to Mailfit's AI in this module.
// - Content written by an outside AI is untrusted input: bounded schema (API.clientVersion), blocks only
//   (never HTML: the template escapes everything), same cleanups as our AI's versions (long dashes, links,
//   opening phrase), figures and link domains to validate before the send, as always.
// - A version written here is marked author = "client": it does not use the quota
//   (server/newsletters/service.ts, billableCohorts). Edited afterwards by our AI, it becomes "mailfit" again.

const C = API.clientVersion;
const W = API.writingContext;
const HTTP_URL = /^https?:\/\/[^\s<>"'`]+$/i;

// ---------- Schema of a version written by the client's AI ----------

const BLOCK_TYPES = ["paragraph", "heading", "list", "button", "callout", "divider"] as const;

const ClientBlockSchema = z
  .object({
    type: z.enum(BLOCK_TYPES).describe("paragraph, heading, list, button, callout or divider"),
    text: z
      .string()
      .max(C.blockChars)
      .optional()
      .describe("paragraph, heading, callout: the text. button: the label. Inline: **bold**, [label](https://…), merge tags {{prenom}} or {{field|fallback}}."),
    title: z.string().max(C.blockChars).optional().describe("callout: optional title"),
    url: z.string().max(C.urlChars).optional().describe("button: https:// or http:// address"),
    items: z.array(z.string().max(C.blockChars)).max(C.itemsPerList).optional().describe("list: one string per item, without bullets"),
  })
  .superRefine((b, cx) => {
    const text = (b.text ?? "").trim();
    if ((b.type === "paragraph" || b.type === "heading" || b.type === "callout" || b.type === "button") && !text)
      cx.addIssue({ code: "custom", path: ["text"], message: `${b.type}: text required` });
    if (b.type === "button" && !HTTP_URL.test((b.url ?? "").trim()))
      cx.addIssue({ code: "custom", path: ["url"], message: "button: an http(s) url is required" });
    if (b.type === "list" && !(b.items ?? []).some((i) => i.trim())) cx.addIssue({ code: "custom", path: ["items"], message: "list: at least one item" });
  });

export const ClientVersionSchema = z
  .object({
    subject: z.string().max(C.subjectChars).describe("Subject line"),
    preheader: z.string().max(C.preheaderChars).optional().describe("Preview text shown after the subject in the inbox"),
    blocks: z.array(ClientBlockSchema).min(1).max(C.blocksMax).describe("Body, as blocks (never HTML): rendered in the brand's layout"),
    greeting: z
      .string()
      .max(C.formulaChars)
      .optional()
      .describe("Opening line, only when this version is not in the brand's language (otherwise the brand's greeting is used)"),
    signOff: z.string().max(C.formulaChars).optional().describe("Closing line, same rule as greeting"),
  })
  .superRefine((v, cx) => {
    if (!v.subject.trim()) cx.addIssue({ code: "custom", path: ["subject"], message: "subject required" });
    const chars = v.blocks.reduce(
      (n, b) => n + (b.text ?? "").length + (b.title ?? "").length + (b.url ?? "").length + (b.items ?? []).reduce((m, i) => m + i.length, 0),
      0,
    );
    if (chars > C.bodyChars) cx.addIssue({ code: "custom", path: ["blocks"], message: `body longer than ${C.bodyChars} characters` });
  });
export type ClientVersionInput = z.infer<typeof ClientVersionSchema>;

// Control characters removed (except line feed and tab): nothing invisible goes out in an email.
const clean = (s: string | undefined) => String(s ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "");

function toVersionContent(input: ClientVersionInput): VersionContent {
  const content: VersionContent = {
    subject: clean(input.subject).replace(/\s+/g, " ").trim(),
    preheader: clean(input.preheader).replace(/\s+/g, " ").trim(),
    blocks: input.blocks.map((b) => ({
      type: b.type,
      text: clean(b.text).trim(),
      title: clean(b.title).trim(),
      url: clean(b.url).trim(),
      items: (b.items ?? []).map((i) => clean(i).trim()).filter(Boolean),
    })),
    ...(input.greeting?.trim() ? { greeting: clean(input.greeting).trim() } : {}),
    ...(input.signOff?.trim() ? { signOff: clean(input.signOff).trim() } : {}),
  };
  return content;
}

// ---------- Writing context ----------

// Past newsletters sent by this workspace: subject, preview text, start of the text of a few versions.
function examples(ctx: Ctx) {
  const sent = ctx.scope.all(T.newsletters, isNotNull(T.newsletters.sentAt), [desc(T.newsletters.sentAt)]).slice(0, W.exampleNewsletters);
  return sent.map((n) => {
    const cohorts = newsletters.parsed(n).cohorts;
    const versions = ctx.scope.all(T.versions, eq(T.versions.newsletterId, n.id)).slice(0, W.examplesPerNewsletter);
    return {
      newsletter: n.name,
      sentAt: n.sentAt,
      versions: versions.map((v) => {
        const c = JSON.parse(v.content) as VersionContent;
        return {
          group: cohorts.find((x) => x.id === v.cohortId)?.name ?? (v.cohortId === HOLDOUT.cohortId ? null : v.cohortId),
          subject: c.subject,
          preheader: c.preheader,
          text: String(v.textBody ?? "").slice(0, W.exampleChars),
        };
      }),
    };
  });
}

export function writingContext(ctx: Ctx) {
  const brand = getBrand(ctx).profile;
  const setup = sendSetup(ctx);
  const memory = versionMemory(ctx, "");
  // Possible personal fields: those of the audience, without the personal data (address, phone…).
  const fields = loadAudience(ctx)
    .dictionary.entries.filter((e) => !e.pii && e.fillRate > 0)
    .sort((a, b) => b.fillRate - a.fillRate)
    .slice(0, W.mergeFields)
    .map((e) => ({ field: e.name, fillRate: Math.round(e.fillRate * 100) / 100 }));
  return {
    workspace: { id: ctx.workspace.id, name: ctx.workspace.name, language: languageOf(ctx.workspace.language) },
    brand: {
      name: brand.brandName,
      tone: brand.tone,
      writingRules: brand.writingRules,
      greeting: brand.greeting,
      signOff: brand.signOff,
      // Phrasings found in past newsletters: they show the style, never facts to reuse.
      styleExamples: brand.formulas,
      footerText: brand.footerText,
      language: setup.brandLanguage,
    },
    sender: { fromName: ctx.workspace.fromName ?? "", fromEmail: ctx.workspace.fromEmail ?? "", replyTo: ctx.workspace.replyTo ?? "" },
    memory: { rules: memory.rules, facts: memory.facts },
    pastNewsletters: examples(ctx),
    format: {
      blocks: {
        paragraph: "text",
        heading: "text (short)",
        list: "items: string[] (no bullets)",
        button: "text (label) and url (http or https)",
        callout: "title (optional) and text",
        divider: "nothing",
      },
      inline: "**bold** and [label](https://…) inside text, title and items. Never HTML: it is shown as text.",
      mergeTags: { syntax: "{{prenom}} for the first name, {{field}} or {{field|fallback}} for any contact field", fields },
      limits: {
        subjectChars: C.subjectChars,
        preheaderChars: C.preheaderChars,
        blocks: C.blocksMax,
        blockChars: C.blockChars,
        listItems: C.itemsPerList,
        bodyChars: C.bodyChars,
      },
    },
    // Added by Mailfit at render time: not to be written in the blocks.
    addedByMailfit: {
      greeting: !!brand.greeting.trim(),
      signOff: !!brand.signOff.trim(),
      logo: !!brand.logoUrl,
      footer: true,
      unsubscribeLink: true,
      productMention: setup.badge,
    },
    checks: {
      figures:
        "A number (price, date, percentage, quantity) that is not in the brand, the validated memory or the person's own messages blocks sending until the person confirms it (mailfit_fix_version validateFigures).",
      links:
        "A link to a domain that is not in the brand or the person's messages blocks sending until the person confirms it (mailfit_fix_version validateDomains).",
      language: "Each group has its language (mailfit_draft_groups): write its version in that language.",
    },
  };
}

// ---------- Draft without writing by our AI ----------

function candidates(ctx: Ctx, nlId: string) {
  return axesView(ctx, nlId).candidates.map((c) => ({
    id: c.id,
    name: c.name,
    kind: c.kind,
    reason: c.reason,
    versions: c.versions,
    coverage: c.coverage,
    discarded: c.discarded,
    discardReason: c.discardReason,
    chosen: c.chosen,
    groups: c.groups.map((g) => ({ name: g.name, rule: g.ruleText, count: g.count })),
  }));
}

export function createDraft(ctx: Ctx, input: { name?: string; brief: string; mainLink?: string; language?: string; axes?: string[] }) {
  requirePermission(ctx.role, "editNewsletters");
  const { id } = newsletters.createNewsletter(ctx, { name: input.name });
  try {
    const row = newsletters.getNlRow(ctx, id);
    const brief: Brief = { ...newsletters.parsed(row).brief, text: clean(input.brief).trim(), mainLink: clean(input.mainLink).trim() };
    // A single group ("Tous les autres", "Everyone else") as long as no branch is chosen.
    newsletters.saveNl(ctx, id, { brief, cohorts: [] });
    if (input.language) newsletters.setNewsletterLanguage(ctx, id, input.language);
    if (input.axes?.length) chooseAxis(ctx, id, input.axes);
  } catch (e) {
    // Nothing half-built remains: the half-created newsletter is removed (unknown axis, unknown language).
    newsletters.deleteNewsletter(ctx, id);
    throw e;
  }
  return { id, name: newsletters.getNlRow(ctx, id).name, groups: draftGroups(ctx, id).groups, branches: candidates(ctx, id) };
}

// ---------- Groups of a newsletter and their version ----------

export function draftGroups(ctx: Ctx, nlId: string) {
  const row = newsletters.getNlRow(ctx, nlId);
  const brief = newsletters.parsed(row).brief;
  const items = newsletters.listVersions(ctx, nlId);
  const groups = items.map(({ cohort: c, version: v }) => {
    const holdout = c.id === HOLDOUT.cohortId;
    const receives = !c.skip && !c.refused && c.count > 0;
    return {
      cohortId: c.id,
      name: c.name,
      rule: c.ruleText ?? "",
      angle: c.angle,
      differences: (c.differences ?? []).map((d) => ({ aspect: d.aspect, text: d.text })),
      count: c.count,
      receives,
      everyoneElse: !!c.isFallback,
      // Single version: the same version for a share of readers drawn at random, without personalization.
      singleVersion: holdout,
      language: holdout ? (brief.languages[0] ?? languageOf(ctx.workspace.language)) : cohortLanguage(c, brief),
      version: v
        ? {
            author: v.author,
            subject: v.content.subject,
            ready: v.blockingFigures.length === 0 && v.blockingLinks.length === 0,
            blockingFigures: v.blockingFigures,
            blockingLinks: v.blockingLinks,
            updatedAt: v.updatedAt,
          }
        : null,
    };
  });
  const missing = groups.filter((g) => g.receives && !g.version).map((g) => g.cohortId);
  return { newsletterId: row.id, status: row.status, brief: { text: brief.text, mainLink: brief.mainLink, languages: brief.languages }, groups, missing };
}

// ---------- Write or replace a group's version ----------

export function writeClientVersion(ctx: Ctx, nlId: string, cohortId: string, input: ClientVersionInput) {
  requirePermission(ctx.role, "editNewsletters");
  const row = newsletters.getNlRow(ctx, nlId);
  newsletters.assertEditable(row);
  // One version per existing group (single version included when it goes out): never more than there are groups.
  const item = newsletters.listVersions(ctx, nlId).find((x) => x.cohort.id === cohortId);
  if (!item) throw new ApiError(404, "groupNotFound", API_ERR.groupNotFound, { cohortId: cohortId.slice(0, 120) });
  const brand = getBrand(ctx).profile;
  // Same cleanups as our AI's versions (ai/tasks.ts): long dashes, doubled links, opening phrase.
  const content = stripGreeting(tidyLinks(stripForbiddenChars(toVersionContent(input))), brand);
  if (content.blocks.length === 0) throw new ApiError(400, "invalidInput", `${API_ERR.invalidInput}blocks`);
  // New content: validated figures and link domains start again from zero.
  newsletters.saveVersion(ctx, nlId, cohortId, content, [], VERSION_AUTHORS[1]);
  const x = newsletters.listVersions(ctx, nlId).find((v) => v.cohort.id === cohortId)!;
  const v = x.version!;
  const left = draftGroups(ctx, nlId).missing;
  return {
    cohortId,
    replaced: !!item.version,
    version: {
      id: v.id,
      author: v.author,
      subject: v.content.subject,
      preheader: v.content.preheader,
      text: v.text,
      blockingFigures: v.blockingFigures,
      blockingLinks: v.blockingLinks,
      ready: v.blockingFigures.length === 0 && v.blockingLinks.length === 0,
      updatedAt: v.updatedAt,
    },
    holdout: cohortId === HOLDOUT.cohortId,
    blocks: content.blocks.length,
    missing: left,
  };
}
