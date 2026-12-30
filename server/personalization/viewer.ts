import { eq } from "drizzle-orm";
import { PERSONALIZATION } from "../../shared/config.js";
import type { Cohort, RenderBlock } from "../../shared/types.js";
import type { Ctx } from "../context.js";
import { T } from "../db/scope.js";
import { escapeHtml } from "../lib/html.js";
import { loadAudience } from "../audience/service.js";
import { cohortOf, ruleText } from "../cohorts/engine.js";
import { normalizeEmail } from "../cohorts/profiles.js";
import { chooseModelVersion, getModel, renderModelVersion } from "../api/models.js";
import { parseVariables } from "../automation/variables.js";
import { sendSetup } from "../sending/prepare.js";
import { applyZones, openable, readSettings, validateSettings, type PersonalizationSettings, type Zone } from "./settings.js";
import { enoughData, knownValues, personalizePreview, previewOrder } from "./service.js";

// The email viewer (transactional email page, workflow step): the email as it leaves, for a group or for one person of the
// contact book. For a person: the version of their group, their fields filled in, and the passages adapted to them
// (the preview path: no credit, nothing sent, nothing written in the showcase). Text blocks carry marks in the
// rendered HTML so that the screen can show what was adapted and let the author choose the passages open to the AI.
// Nothing here is sent anywhere.

type Row = typeof T.apiModels.$inferSelect;

// Marks written around a block's text before rendering, then turned into a span. Characters the renderer keeps as
// they are (no markdown, no space, no HTML).
const OPEN = (i: number) => `\u27e6mf${i}\u27e7`;
const CLOSE = "\u27e6/mf\u27e7";
const MARK = /\u27e6mf(\d+)\u27e7|\u27e6\/mf\u27e7/g;

const plain = (s: string) => s.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1");

function marked(content: { blocks: RenderBlock[] }) {
  const out = structuredClone(content);
  out.blocks.forEach((b, i) => {
    if (openable(b)) (b as { text: string }).text = `${OPEN(i)}${(b as { text: string }).text}${CLOSE}`;
  });
  return out;
}

// Marks become spans; the frame gets the styles of the marks (adapted passages always, the rest while choosing).
function withMarks(html: string, info: { on: Set<number>; adapted: Map<number, string>; choosing: boolean }): string {
  const M = PERSONALIZATION.viewer.marks;
  const out = html.replace(MARK, (m, i) => {
    if (!i) return "</span>";
    const n = Number(i);
    const attrs = [`data-mf-block="${n}"`];
    if (info.on.has(n)) attrs.push("data-mf-on");
    const group = info.adapted.get(n);
    if (group !== undefined) attrs.push("data-mf-adapted", `title="${escapeHtml(plain(group))}"`);
    return `<span ${attrs.join(" ")}>`;
  });
  const box = "display:block;margin:-4px -6px;padding:4px 6px;border-radius:6px;";
  const css = [
    `[data-mf-adapted]{${box}background:${M.adapted.background};box-shadow:inset 0 0 0 1px ${M.adapted.outline};}`,
    ...(info.choosing
      ? [
          `[data-mf-block]{${box}cursor:pointer;}`,
          `[data-mf-block]:hover{background:${M.hover.background};box-shadow:inset 0 0 0 1px ${M.hover.outline};}`,
          `[data-mf-on]{background:${M.open.background};box-shadow:inset 0 0 0 2px ${M.open.outline};}`,
        ]
      : []),
  ].join("");
  return out.includes("</head>") ? out.replace("</head>", `<style>${css}</style></head>`) : `<style>${css}</style>${out}`;
}

const stripMarks = (s: string) => s.replace(MARK, "");

// Example values of the declared variables, as the email would show them; when they do not pass the checks, the tags
// stay visible as they are.
function render(ctx: Ctx, row: Row, version: { lang: string; content: string }, person: { attrs: Record<string, unknown>; email: string | null }) {
  const setup = sendSetup(ctx);
  const examples = Object.fromEntries(parseVariables(row.variables).flatMap((v) => (v.example ? [[v.name, v.example]] : [])));
  try {
    return renderModelVersion(ctx, row, version, { ...person, variables: examples }, setup, false);
  } catch {
    return renderModelVersion(ctx, { ...row, variables: "[]" }, version, { ...person, variables: {} }, setup, false);
  }
}

function personName(attrs: Record<string, unknown>): string | null {
  const first = String(attrs.prenom ?? attrs.first_name ?? attrs.firstname ?? "").trim();
  const last = String(attrs.nom ?? attrs.last_name ?? attrs.lastname ?? "").trim();
  return [first, last].filter(Boolean).join(" ") || null;
}

export interface ViewInput {
  cohortId?: unknown;
  email?: unknown;
  // Settings being chosen on screen (not saved yet); otherwise the template's.
  personalization?: unknown;
  // Marks for choosing the passages open to the AI.
  choosing?: unknown;
  // The HTML as it leaves, without any mark (the HTML code shown on screen).
  plain?: unknown;
}

export async function viewTemplate(ctx: Ctx, id: string, input: ViewInput) {
  const m = getModel(ctx, id);
  const row = ctx.scope.one(T.apiModels, eq(T.apiModels.id, m.id))!;
  const versions = ctx.scope.all(T.apiModelVersions, eq(T.apiModelVersions.modelId, m.id));
  const settings: PersonalizationSettings = input.personalization ? validateSettings(input.personalization, versions) : readSettings(row.personalization);
  const choosing = input.choosing === true;
  const email = input.email ? normalizeEmail(String(input.email)) : null;

  let version = versions.find((v) => v.cohortId === String(input.cohortId ?? "")) ?? versions[0];
  let attrs: Record<string, unknown> = {};
  let reason: string | null = null;
  if (email) {
    const chosen = chooseModelVersion(ctx, m.id, { email });
    version = versions.find((v) => v.cohortId === chosen.version.cohortId) ?? chosen.version;
    attrs = chosen.attrs;
    reason = chosen.choice.reason;
  }
  const content = JSON.parse(version.content) as { subject: string; preheader: string; blocks: RenderBlock[] };
  const on = new Set(settings.blocks[version.cohortId] ?? []);

  // For a person: the preview decision (same rules as a send, no credit).
  let decision: { personalized: boolean; reason: string | null; group: Zone[]; adapted: Zone[] | null } | null = null;
  let person: { email: string; name: string | null; known: { field: string; value: string }[]; missing: string[]; enough: boolean } | null = null;
  if (email) {
    const known = knownValues(ctx, settings, email, attrs);
    person = {
      email,
      name: personName(attrs),
      known: Object.entries(known.values).map(([field, value]) => ({ field, value })),
      missing: settings.fields.filter((f) => !(f in known.values)),
      enough: enoughData(known),
    };
    decision = await personalizePreview(ctx, {
      modelId: m.id,
      settings: JSON.stringify(settings),
      version,
      email,
      attrs,
      brand: sendSetup(ctx).brand,
    });
  }

  const adaptedZones = decision?.adapted ?? [];
  const groupText = new Map((decision?.group ?? []).map((z) => [z.id, z.text]));
  const adaptedBlocks = new Map(
    adaptedZones.filter((z) => z.id !== "subject" && z.text !== groupText.get(z.id)).map((z) => [Number(z.id.slice(1)), groupText.get(z.id) ?? ""]),
  );
  const who = { attrs, email };
  const show = (c: typeof content, adapted: Map<number, string>) => {
    if (input.plain === true) {
      const r = render(ctx, row, { lang: version.lang, content: JSON.stringify(c) }, who);
      return { subject: r.subject, preheader: r.preheader, html: r.html };
    }
    const r = render(ctx, row, { lang: version.lang, content: JSON.stringify(marked(c)) }, who);
    return { subject: stripMarks(r.subject), preheader: stripMarks(r.preheader), html: withMarks(r.html, { on, adapted, choosing }) };
  };
  const email$ = show(adaptedZones.length ? applyZones(content, adaptedZones) : content, adaptedBlocks);
  const group$ = adaptedZones.length ? show(content, new Map()) : null;
  const cohorts = JSON.parse(row.cohorts) as Cohort[];
  const cohort = cohorts.find((c) => c.id === version.cohortId);
  return {
    version: { cohortId: version.cohortId, name: version.cohortName, rule: cohort ? ruleText(cohort) : "", lang: version.lang, reason },
    ...email$,
    group: group$,
    person,
    adaptation: decision
      ? {
          personalized: decision.personalized,
          reason: decision.reason,
          subject: adaptedZones.some((z) => z.id === "subject" && z.text !== groupText.get("subject")),
          zones: decision.group.map((z) => ({ id: z.id, group: z.text, adapted: adaptedZones.find((a) => a.id === z.id)?.text ?? null })),
        }
      : null,
    blocks: content.blocks.map((b, index) => ({ index, openable: openable(b), on: on.has(index) })),
  };
}

// Contacts offered in "See as": a search on the address or the name, with their group. Without a search, one the AI
// could write for, then the fallback, then the others (previewOrder).
export function viewPeople(ctx: Ctx, id: string, q: string) {
  const m = getModel(ctx, id);
  const row = ctx.scope.one(T.apiModels, eq(T.apiModels.id, m.id))!;
  const settings = readSettings(row.personalization);
  const cohorts = JSON.parse(row.cohorts) as Cohort[];
  const names = new Map(m.versions.map((v) => [v.cohortId, v.name]));
  const needle = q.trim().toLowerCase();
  const profiles = loadAudience(ctx).profiles.filter((p) => {
    if (!needle) return true;
    const name = personName(p.attrs ?? {}) ?? "";
    return p.email.includes(needle) || name.toLowerCase().includes(needle);
  });
  const now = ctx.deps.now();
  const rows = profiles.slice(0, PERSONALIZATION.viewer.peopleShown * 10).map((p) => {
    const attrs = (p.attrs ?? {}) as Record<string, unknown>;
    const cid = cohortOf(cohorts, attrs as never, now, p.email);
    return {
      email: p.email,
      name: personName(attrs),
      group: names.get(cid) ?? names.get(cohorts.find((c) => c.isFallback)?.id ?? "") ?? null,
      enough: settings.enabled && enoughData(knownValues(ctx, settings, p.email, attrs)),
    };
  });
  const ranked = needle ? rows : previewOrder(rows);
  return { data: ranked.slice(0, PERSONALIZATION.viewer.peopleShown) };
}
