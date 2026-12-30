import { slugAttr } from "../../shared/attributes.js";
import { ENRICH, PERSONALIZATION } from "../../shared/config.js";
import { AUTOMATION_ERR } from "../../shared/messages.js";
import type { RenderBlock } from "../../shared/types.js";
import { ApiError } from "../api/http.js";

// What a template opens to the AI at send time: on or off, the subject, the text blocks of each version, and the
// contact fields the client allows to be sent (whitelist). Off by default (every existing template).

export interface PersonalizationSettings {
  enabled: boolean;
  subject: boolean;
  // Per group version (cohort id): indexes of the blocks open to the AI.
  blocks: Record<string, number[]>;
  fields: string[];
}

export interface Zone {
  id: string;
  text: string;
}

const OFF: PersonalizationSettings = { enabled: false, subject: false, blocks: {}, fields: [] };

// Stored settings (lenient: an old or damaged value means off).
export function readSettings(raw: unknown): PersonalizationSettings {
  let v: any = raw;
  if (typeof raw === "string") {
    try {
      v = JSON.parse(raw);
    } catch {
      return OFF;
    }
  }
  if (!v || typeof v !== "object") return OFF;
  const blocks: Record<string, number[]> = {};
  for (const [k, list] of Object.entries(v.blocks ?? {})) if (Array.isArray(list)) blocks[k] = list.filter((n) => Number.isInteger(n) && n >= 0);
  return {
    enabled: v.enabled === true,
    subject: v.subject === true,
    blocks,
    fields: Array.isArray(v.fields) ? v.fields.filter((f: unknown) => typeof f === "string") : [],
  };
}

export function openable(block: RenderBlock | undefined): boolean {
  return !!block && PERSONALIZATION.blockTypes.includes(block.type) && "text" in block && !!block.text.trim();
}

// Settings sent by the author: indexes checked against each version's blocks, fields cleaned (never an identity field).
export function validateSettings(raw: unknown, versions: { cohortId: string; content: string }[]): PersonalizationSettings {
  const v = (raw ?? {}) as Record<string, unknown>;
  const bad = (detail: string) => new ApiError(400, "personalizationInvalid", AUTOMATION_ERR.personalizationInvalid.replace("{detail}", detail));
  const blocks: Record<string, number[]> = {};
  for (const [cohortId, list] of Object.entries((v.blocks ?? {}) as Record<string, unknown>)) {
    const version = versions.find((x) => x.cohortId === cohortId);
    if (!version) throw bad(cohortId.slice(0, 40));
    const content = JSON.parse(version.content) as { blocks: RenderBlock[] };
    const ids = [...new Set((Array.isArray(list) ? list : []).map(Number))].sort((a, b) => a - b);
    for (const i of ids) if (!Number.isInteger(i) || !openable(content.blocks[i])) throw bad(`${cohortId.slice(0, 40)}:${i}`);
    if (ids.length) blocks[cohortId] = ids;
  }
  const fields = [
    ...new Set(
      (Array.isArray(v.fields) ? v.fields : [])
        .map((f) => slugAttr(String(f ?? "")))
        .filter(Boolean)
        .filter((f) => !PERSONALIZATION.neverSent.includes(f)),
    ),
  ];
  if (fields.length > PERSONALIZATION.fieldsMax) throw bad(`fields > ${PERSONALIZATION.fieldsMax}`);
  return { enabled: v.enabled === true, subject: v.subject === true, blocks, fields };
}

// Zones of one version for these settings: the subject, then the open blocks.
export function zonesOf(settings: PersonalizationSettings, cohortId: string, content: { subject: string; blocks: RenderBlock[] }): Zone[] {
  const zones: Zone[] = settings.subject ? [{ id: "subject", text: content.subject }] : [];
  for (const i of settings.blocks[cohortId] ?? []) {
    const b = content.blocks[i];
    if (openable(b)) zones.push({ id: `b${i}`, text: (b as { text: string }).text });
  }
  return zones;
}

// Adapted zones written into a version's content (subject, block texts); everything else stays as is.
export function applyZones<T extends { subject: string; blocks: RenderBlock[] }>(content: T, adapted: Zone[]): T {
  const out = structuredClone(content);
  for (const z of adapted) {
    if (z.id === "subject") out.subject = z.text;
    else {
      const b = out.blocks[Number(z.id.slice(1))];
      if (openable(b)) (b as { text: string }).text = z.text;
    }
  }
  return out;
}

export const companyFields = new Set(Object.values(ENRICH.attrs) as string[]);
