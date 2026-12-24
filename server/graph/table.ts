import { GRAPH, LIMITS } from "../../shared/config.js";
import { GRAPH_TEXT } from "../../shared/messages.js";
import { attrLabel } from "../../shared/attributes.js";
import type { AttrValue } from "../../shared/types.js";
import { UserError, type Ctx } from "../context.js";
import { UNKNOWN, provenanceText } from "./traits.js";
import { ensureGraph, type Computed } from "./service.js";
import { activeCategories, categoryUnsubscribesByEmail } from "../categories/service.js";

// Table view of the graph (equivalent to the graph): each contact with all its traits as columns,
// filters by value, search, sorting and pagination on the server, export. And the graph points in 3D.

export interface TableQuery {
  offset?: unknown;
  limit?: unknown;
  q?: unknown;
  sort?: unknown;
  dir?: unknown;
  // JSON { "<trait key>": [value indices; -1 = not specified] }
  f?: unknown;
}

function parseFilters(raw: unknown): Record<string, number[]> {
  if (typeof raw !== "string" || !raw) return {};
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== "object") return {};
    const out: Record<string, number[]> = {};
    for (const [k, xs] of Object.entries(v)) if (Array.isArray(xs)) out[k] = xs.map(Number).filter((x) => Number.isInteger(x));
    return out;
  } catch {
    return {};
  }
}

// One column per notion: a trait read from a single field that stepped aside for an AI or client trait on that
// field (the same name twice, "Facturation" and "Facturation") is not offered; the field itself stays in the fields.
function columnsOf(g: Computed) {
  const traits = g.allCols
    .filter((c) => !g.superseded.has(c.def.key))
    .map((c) => ({
      id: c.def.key,
      kind: "trait" as const,
      name: c.def.name,
      origin: c.def.origin,
      inGraph: !g.superseded.has(c.def.key),
      values: c.labels.map((label, index) => ({ index, label, provenance: provenanceText(c.def, c.rules[index] ?? null) })),
      unknownLabel: c.unknownLabel,
      sources: [...new Set(c.fields.flatMap((f) => g.dict.entries.find((e) => e.name === f)?.sources ?? []))],
    }));
  const raw = g.dict.entries.map((e) => ({ id: e.name, kind: "field" as const, name: attrLabel(e.name), pii: e.pii, type: e.type, sources: e.sources }));
  return { traits, raw };
}

// Indices of the contacts that pass the search and the filters.
function filteredIndices(g: Computed, query: TableQuery): number[] {
  const q = String(query.q ?? "")
    .trim()
    .toLowerCase()
    .slice(0, LIMITS.contactsQueryChars);
  const filters = Object.entries(parseFilters(query.f))
    .map(([key, values]) => ({ col: g.allCols.find((c) => c.def.key === key), values: new Set(values.map((v) => (v < 0 ? UNKNOWN : v))) }))
    .filter((x) => x.col && x.values.size > 0);
  const out: number[] = [];
  for (let i = 0; i < g.emails.length; i++) {
    if (q && !g.emails[i].includes(q)) continue;
    if (filters.some((f) => !f.values.has(f.col!.codes[i]))) continue;
    out.push(i);
  }
  return out;
}

function sortIndices(g: Computed, idx: number[], sort: string, dir: string) {
  const sign = dir === "desc" ? -1 : 1;
  const col = g.allCols.find((c) => c.def.key === sort);
  if (col) {
    // Order of the trait's values; not specified always last.
    idx.sort((a, b) => {
      const x = col.codes[a];
      const y = col.codes[b];
      if (x === y) return 0;
      if (x === UNKNOWN) return 1;
      if (y === UNKNOWN) return -1;
      return (x - y) * sign;
    });
    return;
  }
  if (sort && sort !== "email" && g.dict.entries.some((e) => e.name === sort)) {
    const val = (i: number): AttrValue | undefined => g.profiles[i].attrs[sort];
    idx.sort((a, b) => {
      const x = val(a);
      const y = val(b);
      const mx = x === undefined || x === null || x === "";
      const my = y === undefined || y === null || y === "";
      if (mx || my) return mx === my ? 0 : mx ? 1 : -1;
      if (typeof x === "number" && typeof y === "number") return (x - y) * sign;
      return String(x).localeCompare(String(y)) * sign;
    });
    return;
  }
  if (dir === "desc") idx.reverse();
}

function rowOf(g: Computed, i: number) {
  const traits: Record<string, number> = {};
  for (const c of g.allCols) traits[c.def.key] = c.codes[i] === UNKNOWN ? -1 : c.codes[i];
  return { i, email: g.emails[i], traits, attrs: g.profiles[i].attrs };
}

export function contactsTable(ctx: Ctx, query: TableQuery) {
  const { g, run } = ensureGraph(ctx);
  if (!g) return { total: 0, contacts: 0, items: [], categories: [], columns: { traits: [], raw: [] }, updatedAt: null };
  const idx = filteredIndices(g, query);
  sortIndices(g, idx, String(query.sort ?? ""), String(query.dir ?? "asc"));
  const offset = Math.max(0, Number(query.offset) || 0);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 50));
  const items = idx.slice(offset, offset + limit).map((i) => rowOf(g, i));
  // Unsubscribes for the page: from everything (exclusions) and per active category.
  const cats = activeCategories(ctx.scope);
  const emails = items.map((r) => r.email);
  const allOff = new Set(
    emails.length
      ? ctx.scope
          .prepare("SELECT value FROM exclusions WHERE workspace_id = @ws AND kind = 'unsubscribed'")
          .all<{ value: string }>()
          .map((r) => r.value)
          .filter((e) => emails.includes(e))
      : [],
  );
  const byEmail = cats.length ? categoryUnsubscribesByEmail(ctx.scope, emails) : new Map<string, string[]>();
  const active = new Set(cats.map((c) => c.id));
  return {
    total: idx.length,
    contacts: g.emails.length,
    items: items.map((r) => ({ ...r, unsubscribed: { all: allOff.has(r.email), categories: (byEmail.get(r.email) ?? []).filter((c) => active.has(c)) } })),
    categories: cats.map((c) => ({ id: c.id, name: c.name })),
    columns: columnsOf(g),
    updatedAt: run?.at ?? g.computedAt,
  };
}

// CSV export of the filtered contacts: email, chosen columns (traits and fields). A cell that
// starts with =, +, - or @ is prefixed with an apostrophe (no formula run by the spreadsheet).
export function contactsCsv(ctx: Ctx, query: TableQuery & { columns?: unknown }) {
  const { g } = ensureGraph(ctx);
  if (!g) throw new UserError(GRAPH_TEXT.errors.noGraph, 409);
  const idx = filteredIndices(g, query);
  sortIndices(g, idx, String(query.sort ?? ""), String(query.dir ?? "asc"));
  const wanted = String(query.columns ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const traitCols = g.allCols.filter((c) => wanted.length === 0 || wanted.includes(c.def.key));
  const rawCols = g.dict.entries.filter((e) => wanted.includes(e.name));
  const cell = (v: unknown) => {
    let s = v === null || v === undefined ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",;\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [["email", ...rawCols.map((e) => attrLabel(e.name)), ...traitCols.map((c) => c.def.name)].map(cell).join(",")];
  for (const i of idx) {
    const p = g.profiles[i];
    lines.push(
      [g.emails[i], ...rawCols.map((e) => p.attrs[e.name]), ...traitCols.map((c) => (c.codes[i] === UNKNOWN ? c.unknownLabel : c.labels[c.codes[i]]))]
        .map(cell)
        .join(","),
    );
  }
  return `\uFEFF${lines.join("\n")}\n`;
}

// Graph points in 3D: for each requested axis, the value index of each contact (one byte, 255 = not
// specified). Beyond max points: a regular sample, and the indices of the contacts kept.
export function graphPoints(ctx: Ctx, query: { axes?: unknown; max?: unknown }) {
  const { g } = ensureGraph(ctx);
  if (!g) return { total: 0, count: 0, sampled: false, index: null, codes: {} };
  const ids = String(query.axes ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 3);
  const max = Math.min(GRAPH.maxPoints, Math.max(100, Number(query.max) || GRAPH.maxPoints));
  const n = g.emails.length;
  const sampled = n > max;
  const count = sampled ? max : n;
  const pick = sampled ? Uint32Array.from({ length: count }, (_, k) => Math.floor((k * n) / count)) : null;
  const codes: Record<string, string> = {};
  for (const id of ids) {
    const col = g.allCols.find((c) => `t:${c.def.key}` === id);
    if (!col) throw new UserError(GRAPH_TEXT.errors.axisNotFound, 404);
    const out = pick ? Uint8Array.from(pick, (i) => col.codes[i]) : col.codes;
    codes[id] = Buffer.from(out.buffer, out.byteOffset, out.byteLength).toString("base64");
  }
  return { total: n, count, sampled, index: pick ? Buffer.from(pick.buffer).toString("base64") : null, codes };
}

// Contact by position in the graph (click on a point).
export function emailAt(ctx: Ctx, index: unknown): string {
  const { g } = ensureGraph(ctx);
  const i = Number(index);
  if (!g || !Number.isInteger(i) || i < 0 || i >= g.emails.length) throw new UserError(GRAPH_TEXT.errors.contactNotFound, 404);
  return g.emails[i];
}
