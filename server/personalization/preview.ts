import { eq } from "drizzle-orm";
import { PERSONALIZATION } from "../../shared/config.js";
import type { Cohort, RenderBlock } from "../../shared/types.js";
import type { Ctx } from "../context.js";
import { T } from "../db/scope.js";
import { loadAudience } from "../audience/service.js";
import { normalizeEmail } from "../cohorts/profiles.js";
import { cohortOf } from "../cohorts/engine.js";
import { chooseModelVersion, getModel } from "../api/models.js";
import { sendSetup } from "../sending/prepare.js";
import { companyFields, openable, readSettings, validateSettings } from "./settings.js";
import { enoughData, knownValues, personalizePreview, previewOrder } from "./service.js";

// The template screen: what can be opened to the AI (blocks of each version, fields found in the data), and the
// preview on a few real contacts (group's version next to the adapted one, or the reason). Never a credit.

export function personalizationEditor(ctx: Ctx, id: string) {
  const m = getModel(ctx, id);
  const versions = ctx.scope.all(T.apiModelVersions, eq(T.apiModelVersions.modelId, m.id)).map((v) => {
    const content = JSON.parse(v.content) as { subject: string; blocks: RenderBlock[] };
    return {
      cohortId: v.cohortId,
      name: v.cohortName,
      subject: content.subject,
      blocks: content.blocks.map((b, i) => ({ index: i, type: b.type, text: "text" in b ? b.text : "", open: openable(b) })),
    };
  });
  const seen = new Set<string>(companyFields);
  for (const p of loadAudience(ctx).profiles) for (const k of Object.keys(p.attrs ?? {})) seen.add(k);
  const fields = [...seen].filter((f) => !PERSONALIZATION.neverSent.includes(f)).sort();
  const defaults = PERSONALIZATION.defaultFields.filter((f) => seen.has(f));
  return { settings: m.personalization, versions, fields, defaults };
}

// personalization: the settings being chosen on screen (not saved yet); otherwise the template's.
// cohortId: the group shown on screen ("See as"); the people are taken from it only.
export async function previewTemplate(ctx: Ctx, id: string, input: { emails?: unknown; personalization?: unknown; cohortId?: unknown }) {
  const m = getModel(ctx, id);
  const row = ctx.scope.one(T.apiModels, eq(T.apiModels.id, m.id))!;
  const versions = ctx.scope.all(T.apiModelVersions, eq(T.apiModelVersions.modelId, m.id));
  const settings = input.personalization ? validateSettings(input.personalization, versions) : readSettings(row.personalization);
  const given = (Array.isArray(input.emails) ? input.emails : [])
    .map((e) => normalizeEmail(String(e ?? "")))
    .filter((e): e is string => !!e)
    .slice(0, PERSONALIZATION.previewContacts);
  let emails = given;
  if (!emails.length) {
    // A few real contacts: one the AI could write for, then the fallback, then the others.
    let profiles = loadAudience(ctx).profiles;
    const cid = String(input.cohortId ?? "");
    if (versions.some((v) => v.cohortId === cid)) {
      const cohorts = JSON.parse(row.cohorts) as Cohort[];
      const fallback = cohorts.find((c) => c.isFallback)?.id ?? "";
      const has = new Set(versions.map((v) => v.cohortId));
      const now = ctx.deps.now();
      profiles = profiles.filter((p) => {
        const c = cohortOf(cohorts, (p.attrs ?? {}) as never, now, p.email);
        return (has.has(c) ? c : fallback) === cid;
      });
    }
    const ranked = profiles.map((p) => ({ email: p.email, enough: settings.enabled && enoughData(knownValues(ctx, settings, p.email, p.attrs ?? {})) }));
    emails = previewOrder(ranked)
      .slice(0, PERSONALIZATION.previewContacts)
      .map((p) => p.email);
  }
  const setup = sendSetup(ctx);
  const out = [];
  for (const email of emails) {
    const { version, attrs, choice } = chooseModelVersion(ctx, m.id, { email });
    const d = await personalizePreview(ctx, { modelId: m.id, settings: JSON.stringify(settings), version, email, attrs, brand: setup.brand });
    // What the AI could read about the person (the allowed fields that are known).
    const known = Object.entries(knownValues(ctx, settings, email, attrs).values).map(([field, value]) => ({ field, value }));
    out.push({ email, version: choice.name, personalized: d.personalized, reason: d.reason, group: d.group, adapted: d.adapted, known });
  }
  return { contacts: out };
}
