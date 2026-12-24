import crypto from "node:crypto";
import { GRAPH } from "../../shared/config.js";
import { GRAPH_TEXT } from "../../shared/messages.js";
import type { Rule } from "../../shared/types.js";
import { UNKNOWN, type TraitColumn } from "./traits.js";
import { percentPoints } from "../../shared/format.js";
import { fillPlaceholders } from "../lib/text.js";

// The graph: contacts, axes (an active trait = an axis = a branch), the values of each axis
// and the contact -> value links (the codes of each column). Here: what is computed on these links, always as
// aggregates (counts, shares, quality of an axis, notable crossings, movements from one snapshot to the next).

interface AxisValue {
  index: number;
  label: string;
  count: number;
  share: number;
  rule: Rule | null;
}

interface AxisQuality {
  coverage: number;
  values: number;
  // Normalized entropy of the groups (1 = groups of the same size).
  balance: number;
  topShare: number;
  reliability: number;
  score: number;
  flags: ("sparse" | "unbalanced" | "single")[];
}

export interface AxisSummary {
  id: string;
  key: string;
  traitId: string;
  name: string;
  description: string;
  kind: string;
  origin: string;
  method: string;
  fields: string[];
  confidence: string;
  values: AxisValue[];
  unknown: number;
  unknownLabel: string;
  quality: AxisQuality;
  // Fingerprint of the definition: movements only compare two snapshots of the same definition.
  defHash: string;
}

export interface Crossing {
  id: string;
  axisA: string;
  valueA: number;
  axisB: string;
  valueB: number;
  labelA: string;
  labelB: string;
  countA: number;
  countBoth: number;
  shareInA: number;
  shareAll: number;
  lift: number;
  z: number;
  text: string;
}

export interface Movement {
  axis: string;
  axisName: string;
  from: string;
  to: string;
  count: number;
  text: string;
}

const axisId = (key: string) => `t:${key}`;

function defHash(col: TraitColumn): string {
  return crypto.createHash("sha1").update(JSON.stringify(col.def.spec)).digest("hex").slice(0, 12);
}

const RELIABILITY = { high: 1, medium: 0.8, low: 0.55 } as Record<string, number>;

export function axisSummary(col: TraitColumn): AxisSummary {
  const n = col.codes.length;
  const counts = new Array(col.labels.length).fill(0);
  let unknown = 0;
  for (let i = 0; i < n; i++) {
    const c = col.codes[i];
    if (c === UNKNOWN) unknown++;
    else counts[c]++;
  }
  const known = n - unknown;
  const values = col.labels
    .map((label, index) => ({ index, label, count: counts[index], share: n ? counts[index] / n : 0, rule: col.rules[index] ?? null }))
    .filter((v) => v.count > 0);
  const coverage = n ? known / n : 0;
  let entropy = 0;
  for (const v of values) {
    const p = known ? v.count / known : 0;
    if (p > 0) entropy -= p * Math.log(p);
  }
  const balance = values.length > 1 ? entropy / Math.log(values.length) : 0;
  const topShare = known ? Math.max(0, ...values.map((v) => v.count)) / known : 0;
  const reliability = RELIABILITY[col.def.confidence] ?? 0.7;
  const flags: AxisQuality["flags"] = [];
  if (coverage < GRAPH.quality.minCoverage) flags.push("sparse");
  if (values.length < 2) flags.push("single");
  else if (topShare > GRAPH.quality.maxTopShare || balance < GRAPH.quality.minBalance) flags.push("unbalanced");
  // Value of an axis as a basis for personalization: coverage, balance, reliability, and a little the number of groups.
  const groupsFactor = Math.min(1, (values.length - 1) / 3);
  const score = flags.length ? 0.1 * coverage * balance : coverage * (0.4 + 0.6 * balance) * reliability * (0.6 + 0.4 * groupsFactor);
  return {
    id: axisId(col.def.key),
    key: col.def.key,
    traitId: col.def.id,
    name: col.def.name,
    description: col.def.description,
    kind: col.def.kind,
    origin: col.def.origin,
    method: col.def.spec.method,
    fields: col.fields,
    confidence: col.def.confidence,
    values,
    unknown,
    unknownLabel: col.unknownLabel,
    quality: { coverage, values: values.length, balance, topShare, reliability, score, flags },
    defHash: defHash(col),
  };
}

// Notable crossings: a value of one axis is over-represented among the contacts of a value of another axis.
// Safeguards: minimum counts, minimum gap in points, minimum ratio, and a proportion test (z); axes that
// share a field are not crossed (that would be obvious, not a discovery).
export function findCrossings(cols: TraitColumn[], summaries: AxisSummary[]): Crossing[] {
  const C = GRAPH.crossings;
  const out: Crossing[] = [];
  const usable = cols.map((c, i) => ({ c, s: summaries[i] })).filter((x) => !x.s.quality.flags.includes("single") && x.s.values.length >= 2);
  for (let a = 0; a < usable.length; a++) {
    for (let b = 0; b < usable.length; b++) {
      if (a === b) continue;
      const A = usable[a];
      const B = usable[b];
      if (A.c.fields.some((f) => B.c.fields.includes(f))) continue;
      const la = A.c.labels.length;
      const lb = B.c.labels.length;
      const both = new Array(la * lb).fill(0);
      const rowA = new Array(la).fill(0);
      const colB = new Array(lb).fill(0);
      let total = 0;
      const ca = A.c.codes;
      const cb = B.c.codes;
      for (let i = 0; i < ca.length; i++) {
        const x = ca[i];
        const y = cb[i];
        if (x === UNKNOWN || y === UNKNOWN) continue;
        both[x * lb + y]++;
        rowA[x]++;
        colB[y]++;
        total++;
      }
      if (total === 0) continue;
      const found: Crossing[] = [];
      for (let x = 0; x < la; x++) {
        // "Others" (rare values grouped together) says nothing: on neither side.
        if (rowA[x] < C.minGroup || rowA[x] === total || catchAll(A.c, x)) continue;
        for (let y = 0; y < lb; y++) {
          if (catchAll(B.c, y)) continue;
          const nab = both[x * lb + y];
          if (nab < C.minBoth) continue;
          const pAll = colB[y] / total;
          const pIn = nab / rowA[x];
          if (pAll <= 0 || pAll >= 1) continue;
          const delta = pIn - pAll;
          const lift = pIn / pAll;
          const z = delta / Math.sqrt((pAll * (1 - pAll)) / rowA[x]);
          if (delta < C.minDelta || lift < C.minLift || z < C.minZ) continue;
          found.push({
            id: `${A.s.key}:${x}>${B.s.key}:${y}`,
            axisA: A.s.id,
            valueA: x,
            axisB: B.s.id,
            valueB: y,
            labelA: A.c.labels[x],
            labelB: B.c.labels[y],
            countA: rowA[x],
            countBoth: nab,
            shareInA: pIn,
            shareAll: pAll,
            lift,
            z,
            text: fillPlaceholders(GRAPH_TEXT.crossing, {
              pct: percentPoints(pIn),
              a: A.c.labels[x],
              axisA: A.s.name,
              b: B.c.labels[y],
              axisB: B.s.name.toLowerCase(),
              base: percentPoints(pAll),
            }),
          });
        }
      }
      found.sort((p, q) => strength(q) - strength(p));
      out.push(...found.slice(0, C.maxPerPair));
    }
  }
  // The same link seen in both directions (A -> B and B -> A): we keep the stronger one.
  const kindOf = new Map(summaries.map((s) => [s.id, s.kind]));
  const weight = (c: Crossing) => strength(c) * (kindOf.get(c.axisA) === kindOf.get(c.axisB) ? C.sameKindWeight : 1);
  const seen = new Set<string>();
  const perAxis = new Map<string, number>();
  const kept: Crossing[] = [];
  for (const c of out.sort((p, q) => weight(q) - weight(p))) {
    const pair = [`${c.axisA}:${c.valueA}`, `${c.axisB}:${c.valueB}`].sort().join("|");
    if (seen.has(pair)) continue;
    if ((perAxis.get(c.axisA) ?? 0) >= C.maxPerAxis || (perAxis.get(c.axisB) ?? 0) >= C.maxPerAxis) continue;
    seen.add(pair);
    perAxis.set(c.axisA, (perAxis.get(c.axisA) ?? 0) + 1);
    perAxis.set(c.axisB, (perAxis.get(c.axisB) ?? 0) + 1);
    kept.push(c);
    if (kept.length >= C.maxStored) break;
  }
  return kept;
}

// Catch-all value: "Others" of a trait, or the name given to those who fit no group.
function catchAll(col: TraitColumn, index: number): boolean {
  const label = col.labels[index];
  return label === GRAPH_TEXT.other || (col.def.spec.method === "rules" && !col.def.spec.multi && col.def.spec.otherLabel === label);
}

function strength(c: Crossing): number {
  return (c.shareInA - c.shareAll) * Math.sqrt(c.countA);
}

// Movements: how many contacts changed value on the same axis (same definition) since the previous snapshot.
export function findMovements(
  emails: string[],
  cols: TraitColumn[],
  summaries: AxisSummary[],
  previous: Map<string, Record<string, string>>,
  previousHashes: Record<string, string>,
): Movement[] {
  if (previous.size === 0) return [];
  const out: Movement[] = [];
  cols.forEach((col, k) => {
    const s = summaries[k];
    if (previousHashes[s.key] !== s.defHash) return;
    const moves = new Map<string, number>();
    for (let i = 0; i < emails.length; i++) {
      const before = previous.get(emails[i])?.[s.key];
      if (before === undefined) continue;
      const code = col.codes[i];
      const now = code === UNKNOWN ? col.unknownLabel : col.labels[code];
      if (before === now) continue;
      const key = `${before}\u0000${now}`;
      moves.set(key, (moves.get(key) ?? 0) + 1);
    }
    [...moves.entries()]
      .filter(([, n]) => n >= GRAPH.minTransition)
      .sort((a, b) => b[1] - a[1])
      .slice(0, GRAPH.maxTransitionsPerAxis)
      .forEach(([key, count]) => {
        const [from, to] = key.split("\u0000");
        out.push({ axis: s.id, axisName: s.name, from, to, count, text: fillPlaceholders(GRAPH_TEXT.movement, { n: count, from, to, axis: s.name }) });
      });
  });
  return out.sort((a, b) => b.count - a.count);
}

// Graph signature: changes when the graph "really" changes (axis, value or crossing that appears or
// disappears, share of a value that moves by more than one step). Used to regenerate the AI findings.
export function graphSignature(summaries: AxisSummary[], crossings: Crossing[]): string {
  const step = GRAPH.insights.signatureStep;
  const axes = summaries.map((s) => [s.key, s.values.map((v) => `${v.label}:${Math.round(v.share / step)}`)]);
  const cross = crossings
    .slice(0, GRAPH.insights.maxCrossingsSent)
    .map((c) => c.id)
    .sort();
  return crypto.createHash("sha1").update(JSON.stringify({ axes, cross })).digest("hex").slice(0, 16);
}

// "Since the previous snapshot" first shows the movements that mean something
// (lifecycle, plan, usage level...), then those of data that arrives ("Not specified" to a value),
// and last the mechanical shifts (date brackets that move forward with time, sources).
const DATE_OPS = new Set(["before", "after", "within_days", "older_than_days"]);
export function mechanicalAxis(spec: TraitColumn["def"]["spec"] | undefined): boolean {
  if (!spec) return false;
  if (spec.method === "dateBuckets") return true;
  if (spec.method === "builtin") return spec.name === "sources";
  if (spec.method === "rules") return spec.rules.some((r) => r.groups.flat().some((p) => DATE_OPS.has(p.op)));
  return false;
}

export function rankMovements(movements: Movement[], cols: TraitColumn[], summaries: AxisSummary[]): Movement[] {
  const byAxis = new Map(summaries.map((s, k) => [s.id, { s, col: cols[k] }]));
  const weight = (m: Movement) => {
    const a = byAxis.get(m.axis);
    if (!a || mechanicalAxis(a.col?.def.spec)) return 0;
    if (m.from === a.s.unknownLabel || m.to === a.s.unknownLabel) return 1;
    return GRAPH.meaningfulKinds.includes(a.s.kind) ? 3 : 2;
  };
  return [...movements].sort((x, y) => weight(y) - weight(x) || y.count - x.count);
}
