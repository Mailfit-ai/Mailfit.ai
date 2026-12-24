import { describe, expect, it } from "vitest";
import { GRAPH } from "../shared/config";
import { columnHalfHeight, DUST, layout, placeClusters, radiusOf, UNKNOWN } from "../web/src/components/graph/layout";

// Layout of the clusters in the 3D graph (computed in the worker).

const S = GRAPH.scene;

function sample(n: number, groups: number[], unknownEvery = 0): Uint8Array {
  const a = new Uint8Array(n);
  const total = groups.reduce((s, x) => s + x, 0);
  for (let i = 0; i < n; i++) {
    if (unknownEvery && i % unknownEvery === 0) {
      a[i] = UNKNOWN;
      continue;
    }
    let r = (i * 7919) % total;
    let k = 0;
    while (r >= groups[k]) r -= groups[k++];
    a[i] = k;
  }
  return a;
}

describe("3D graph layout", () => {
  it("the volume of a cluster follows its headcount, with a readable minimum", () => {
    expect(radiusOf(1)).toBeGreaterThanOrEqual(S.minRadius);
    expect(radiusOf(1000)).toBeGreaterThan(radiusOf(100));
    // Cube root: eight times more contacts, radius (above the minimum) twice as large.
    expect((radiusOf(8000) - S.minRadius) / (radiusOf(1000) - S.minRadius)).toBeCloseTo(2, 5);
  });

  it("clusters are distinct: two clusters never touch", () => {
    for (const radii of [[5], [5, 2], [5.3, 4.2, 2.4], [5.3, 4.1, 3.8, 2.7, 2.3], [6, 5, 4, 3, 3, 2, 2, 1.5]]) {
      const c = placeClusters(radii);
      for (let i = 0; i < radii.length; i++)
        for (let j = i + 1; j < radii.length; j++) {
          const d = Math.hypot(c[i][0] - c[j][0], c[i][1] - c[j][1], c[i][2] - c[j][2]);
          expect(d).toBeGreaterThanOrEqual(radii[i] + radii[j] + S.gap - 1e-6);
        }
    }
  });

  it("one cluster per value, unfilled values as dust, stable positions", () => {
    const n = 3000;
    const a = sample(n, [1200, 500, 150, 100], 4);
    const input = { n, a, b: null, orderA: [0, 1, 2, 3], orderB: [] };
    const out = layout(input);
    expect(out.clusters.map((c) => c.a)).toEqual([0, 1, 2, 3]);
    expect(out.clusters.reduce((s, c) => s + c.count, 0) + [...out.cluster].filter((k) => k === DUST).length).toBe(n);
    for (let i = 0; i < n; i++) {
      if (a[i] === UNKNOWN) {
        expect(out.cluster[i]).toBe(DUST);
        expect(out.colors[i]).toBe(UNKNOWN);
        // The dust is below the clusters.
        expect(out.positions[i * 3 + 1]).toBeLessThan(0);
      } else expect(out.clusters[out.cluster[i]].a).toBe(a[i]);
    }
    expect(out.floor).not.toBeNull();
    expect(layout(input).positions).toEqual(out.positions);
  });

  it("crossed: columns on the same floor, one layer per value of the second axis, from bottom to top", () => {
    const n = 4000;
    const a = sample(n, [2000, 1200, 800]);
    const b = sample(n, [300, 500, 700], 9);
    const out = layout({ n, a, b, orderA: [0, 1, 2], orderB: [0, 1, 2] });
    const bottoms = out.clusters.map((c) => c.center[1] - columnHalfHeight(c.radius));
    for (const y of bottoms) expect(y).toBeCloseTo(bottoms[0], 5);
    // From left to right in the order of the axis.
    expect(out.clusters[0].center[0]).toBeLessThan(out.clusters[1].center[0]);
    expect(out.clusters[1].center[0]).toBeLessThan(out.clusters[2].center[0]);
    for (const [ci, c] of out.clusters.entries()) {
      expect(c.compo!.reduce((s, x) => s + x, 0)).toBe(c.count);
      // Maximum height of each layer is lower than the minimum height of the next one.
      const top = new Map<number, number>();
      const bottom = new Map<number, number>();
      for (let i = 0; i < n; i++) {
        if (out.cluster[i] !== ci) continue;
        const k = out.colors[i];
        const y = out.positions[i * 3 + 1];
        top.set(k, Math.max(top.get(k) ?? -Infinity, y));
        bottom.set(k, Math.min(bottom.get(k) ?? Infinity, y));
      }
      expect(top.get(0)!).toBeLessThan(bottom.get(1)!);
      expect(top.get(1)!).toBeLessThan(bottom.get(2)!);
      expect(top.get(2)!).toBeLessThan(bottom.get(UNKNOWN)!);
    }
  });
});
