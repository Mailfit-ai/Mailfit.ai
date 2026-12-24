import { GRAPH } from "../../../../shared/config";

// 3D positions of the graph points, computed off the main thread (layout.worker.ts).
// One DISTINCT cluster per value of the chosen axis, whose volume shows the count (cube-root radius, with a
// readable minimum). Clusters sit on a ring, each pair of neighbors at least `gap` apart.
// With a second axis, the color switches to the second axis and each cluster shows its composition as horizontal
// layers (one slice per value, with a volume proportional to its share). Unknowns form
// faint dust on a disk under the whole set. Each contact keeps a stable pseudo-random draw (its rank), so the
// points travel from one grouping to another instead of reappearing.

export const UNKNOWN = 255;
export const DUST = 65535;
const S = GRAPH.scene;

export interface LayoutInput {
  n: number;
  a: Uint8Array | null;
  b: Uint8Array | null;
  // Display order of the values (value indexes, from the largest group to the smallest).
  orderA: number[];
  orderB: number[];
}

export interface Cluster {
  key: string;
  a: number | null;
  count: number;
  center: [number, number, number];
  radius: number;
  // Color rank (0 = first color of the palette).
  color: number;
  // With a second axis: count of each second-axis value in the cluster (in orderB order),
  // then the unknowns in the last slot.
  compo: number[] | null;
}

export interface LayoutOutput {
  positions: Float32Array;
  // Color rank of each point (255 = unknown).
  colors: Uint8Array;
  // Cluster of each point (index in clusters, 65535 = dust of the unknowns).
  cluster: Uint16Array;
  clusters: Cluster[];
  // Half-width (horizontal plane) and half-height taken by the clusters, dust excluded.
  bounds: { rx: number; ry: number };
  // Dust disk of the unknowns (height and outer radius), if there are any.
  floor: { y: number; r: number } | null;
  extent: number;
}

// Stable draw per point: a number in [0, 1).
function hash(i: number, salt: number): number {
  let x = Math.imul(i + 1, 374761393) + Math.imul(salt, 668265263);
  x = Math.imul(x ^ (x >>> 13), 1274126177);
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}

export const radiusOf = (count: number) => S.minRadius + S.radiusPerCbrt * Math.cbrt(count);

// Point in a cluster: Gaussian cloud (dense core, soft edge), cut a little beyond the radius.
function inBall(i: number, r: number, out: Float32Array, o: number, c: readonly number[]) {
  const g = (sa: number, sb: number) => Math.sqrt(-2 * Math.log(1 - hash(i, sa) * 0.999999)) * Math.cos(2 * Math.PI * hash(i, sb));
  const sigma = r / S.sigma;
  let x = g(1, 2) * sigma;
  let y = g(3, 4) * sigma;
  let z = g(5, 6) * sigma;
  const d = Math.hypot(x, y, z);
  const max = r * (1 + S.fringe);
  if (d > max) {
    const k = (r * (1 + S.fringe * hash(i, 7))) / d;
    x *= k;
    y *= k;
    z *= k;
  }
  out[o] = c[0] + x;
  out[o + 1] = c[1] + y;
  out[o + 2] = c[2] + z;
}

// Point of a layer: the crossed cluster becomes a column with the same volume as its sphere (radius columnRadius × r),
// stacked by second-axis value; a layer's height is proportional to its share, and a column
// reads the same from every rotation angle.
export const columnHalfHeight = (r: number) => ((2 / 3) * r) / (S.columnRadius * S.columnRadius);
function inStratum(i: number, f: number, r: number, out: Float32Array, o: number, c: readonly number[]) {
  const half = columnHalfHeight(r);
  const theta = 2 * Math.PI * hash(i, 1);
  // Points mostly near the wall: a glass column whose bands read clearly.
  const rr = r * S.columnRadius * (1 - S.columnWall * Math.sqrt(hash(i, 2)));
  out[o] = c[0] + rr * Math.cos(theta);
  out[o + 1] = c[1] - half + 2 * half * Math.min(1, Math.max(0, f));
  out[o + 2] = c[2] + rr * Math.sin(theta);
}

// Cluster centers: on a ring (a carousel you spin), big and small alternating, each
// pair of neighbors at least the sum of their radii plus `gap` apart. A single cluster: at the center; two: face
// to face. Small height offsets for depth.
export function placeClusters(radii: number[]): [number, number, number][] {
  const k = radii.length;
  if (k === 0) return [];
  if (k === 1) return [[0, 0, 0]];
  // Order around the ring: 1st, last, 2nd, second to last... (radii come from the biggest to the smallest).
  const order: number[] = [];
  for (let lo = 0, hi = k - 1; lo <= hi; lo++, hi--) {
    order.push(lo);
    if (hi !== lo) order.push(hi);
  }
  const chord = order.map((i, s) => radii[i] + radii[order[(s + 1) % k]] + S.gap);
  const turn = (R: number) => chord.reduce((sum, c) => sum + 2 * Math.asin(Math.min(1, c / (2 * R))), 0);
  let lo = Math.max(...chord) / 2;
  let hi = chord.reduce((a, b) => a + b, 0);
  for (let it = 0; it < 60; it++) {
    const mid = (lo + hi) / 2;
    if (turn(mid) > 2 * Math.PI) lo = mid;
    else hi = mid;
  }
  const R = hi;
  const out: [number, number, number][] = new Array(k);
  // The biggest on the right side at the start (the camera looks towards −z): it does not hide the others.
  let angle = S.firstAngleDeg * (Math.PI / 180);
  order.forEach((i, s) => {
    const y = k >= 4 ? Math.sin(s * 2.1 + 0.6) * R * S.lift : 0;
    out[i] = [R * Math.sin(angle), y, R * Math.cos(angle)];
    angle += 2 * Math.asin(Math.min(1, chord[s] / (2 * R)));
  });
  return out;
}

// Columns of a crossing: left to right in axis order, `gap` apart, on a slight arc
// (the edges a little set back); all standing on the same floor.
function placeColumns(radii: number[]): [number, number, number][] {
  const widths = radii.map((r) => 2 * r * S.columnRadius);
  const total = widths.reduce((a, w) => a + w, 0) + S.gap * Math.max(0, radii.length - 1);
  const half = total / 2;
  const floorY = -Math.max(...radii.map(columnHalfHeight));
  let x = -half;
  const out = radii.map((r, i): [number, number, number] => {
    const cx = x + widths[i] / 2;
    x += widths[i] + S.gap;
    const u = half > 0 ? cx / half : 0;
    return [cx, floorY + columnHalfHeight(r), -u * u * half * S.rowCurve];
  });
  // Recentered depth: the middle of the row at the origin.
  const zs = out.map((c) => c[2]);
  const mid = (Math.min(...zs) + Math.max(...zs)) / 2;
  for (const c of out) c[2] -= mid;
  return out;
}

export function layout(input: LayoutInput): LayoutOutput {
  const { n, a, b } = input;
  const positions = new Float32Array(n * 3);
  const colors = new Uint8Array(n).fill(UNKNOWN);
  const cluster = new Uint16Array(n).fill(DUST);
  const clusters: Cluster[] = [];

  // No axis: a single galaxy.
  if (!a) {
    const r = radiusOf(n);
    for (let i = 0; i < n; i++) {
      inBall(i, r, positions, i * 3, [0, 0, 0]);
      colors[i] = 0;
      cluster[i] = 0;
    }
    clusters.push({ key: "all", a: null, count: n, center: [0, 0, 0], radius: r, color: 0, compo: null });
    return { positions, colors, cluster, clusters, bounds: { rx: r, ry: r }, floor: null, extent: r };
  }

  const rankA = new Map(input.orderA.map((v, k) => [v, k]));
  const rankB = new Map(input.orderB.map((v, k) => [v, k]));
  const ka = input.orderA.length;
  const kb = b ? input.orderB.length : 0;

  // Rank of each point on each axis (−1 = unknown), counts per cluster and per layer.
  const ra = new Int16Array(n);
  const rb = new Int16Array(n);
  const counts = new Array(ka).fill(0);
  const strata = b ? Array.from({ length: ka }, () => new Array(kb + 1).fill(0)) : null;
  for (let i = 0; i < n; i++) {
    const x = a[i];
    ra[i] = x === UNKNOWN ? -1 : (rankA.get(x) ?? -1);
    if (ra[i] < 0) continue;
    counts[ra[i]]++;
    if (b) {
      const y = b[i];
      rb[i] = y === UNKNOWN ? -1 : (rankB.get(y) ?? -1);
      strata![ra[i]][rb[i] < 0 ? kb : rb[i]]++;
    }
  }

  // Non-empty clusters, from the biggest to the smallest (axis order), then their centers.
  const present = [...Array(ka).keys()].filter((k) => counts[k] > 0);
  const bySize = [...present].sort((p, q) => counts[q] - counts[p]);
  // Without crossing: a ring of spheres. Crossed: a row of columns in axis order, on a slight arc
  // turned towards the camera, standing on the same floor (the tallest is the most numerous).
  const centers = b ? placeColumns(present.map((k) => radiusOf(counts[k]))) : placeClusters(bySize.map((k) => radiusOf(counts[k])));
  const slot = new Int32Array(ka).fill(-1);
  for (const k of present) {
    slot[k] = clusters.length;
    const c = b ? centers[present.indexOf(k)] : centers[bySize.indexOf(k)];
    clusters.push({
      key: `${input.orderA[k]}`,
      a: input.orderA[k],
      count: counts[k],
      center: c,
      radius: radiusOf(counts[k]),
      color: k,
      compo: strata ? strata[k] : null,
    });
  }

  // Layers: cumulative start of each second-axis value in its cluster (the biggest at the bottom, the
  // unknowns at the top), and a running counter per layer.
  const start = strata ? strata.map((row) => row.reduce<number[]>((acc, v, y) => (acc.push(y ? acc[y - 1] + row[y - 1] : 0), acc), [])) : null;
  const seen = strata ? strata.map((row) => new Array(row.length).fill(0)) : null;

  let rx = 0;
  let ry = 0;
  for (const c of clusters) {
    rx = Math.max(rx, Math.hypot(c.center[0], c.center[2]) + c.radius);
    ry = Math.max(ry, Math.abs(c.center[1]) + (b ? columnHalfHeight(c.radius) : c.radius));
  }
  const R = Math.max(rx, ry);
  const floor = b ? Math.min(...clusters.map((c) => c.center[1] - columnHalfHeight(c.radius))) - S.gap * 0.3 : -ry * S.dustDrop;
  let dust = 0;

  for (let i = 0; i < n; i++) {
    const o = i * 3;
    const k = ra[i];
    if (k >= 0) {
      const ci = slot[k];
      const c = clusters[ci];
      cluster[i] = ci;
      if (b) {
        const y = rb[i] < 0 ? kb : rb[i];
        // Cumulative share in the cluster, squeezed into its layer to leave a thin gap between two layers.
        const n0 = strata![k][y];
        const f0 = start![k][y] / c.count;
        const f1 = (start![k][y] + n0) / c.count;
        const m = f1 - f0 > 4 * S.strataGap ? S.strataGap : 0;
        const f = f0 + m + ((seen![k][y]++ + hash(i, 9)) / n0) * (f1 - f0 - 2 * m);
        inStratum(i, f, c.radius, positions, o, c.center);
        colors[i] = rb[i] < 0 ? UNKNOWN : rb[i];
      } else {
        inBall(i, c.radius, positions, o, c.center);
        colors[i] = k;
      }
    } else {
      // Unknown: faint dust on a disk under the whole set (a floor that gives perspective).
      const theta = 2 * Math.PI * hash(i, 4);
      const rr = R * Math.sqrt(S.dustInner * S.dustInner + (S.dustOuter * S.dustOuter - S.dustInner * S.dustInner) * hash(i, 5));
      positions[o] = rr * Math.cos(theta);
      positions[o + 1] = floor + (hash(i, 6) - 0.5) * S.dustThickness;
      positions[o + 2] = rr * Math.sin(theta);
      dust++;
    }
  }
  return { positions, colors, cluster, clusters, bounds: { rx, ry }, floor: dust ? { y: floor, r: R * S.dustOuter } : null, extent: R * S.dustOuter };
}
