import * as THREE from "three";
import { GRAPH } from "../../../../shared/config";
import { columnHalfHeight, type Cluster, type LayoutOutput } from "./layout";

// Camera framing and motion of the 3D graph: easing curves, distance that fits the clusters, best viewing angle.

const S = GRAPH.scene;

export const easeInOut = (k: number) => (k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2);

export const easeOutBack = (k: number) => {
  const u = k - 1;
  return 1 + (S.overshoot + 1) * u * u * u + S.overshoot * u * u;
};

export const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

export const deg = (d: number) => (d * Math.PI) / 180;

// Camera distance so the clusters fill `fill` of the height (and no more than 92% of the width),
// whatever the rotation angle: we try twelve angles and keep the worst.
export function fitDistance(clusters: Cluster[], aspect: number, elevation: number, fill: number = S.fill, sweep: number = Math.PI): number {
  if (!clusters.length) return 10;
  const tanY = Math.tan(deg(S.fov) / 2);
  const tanX = tanY * aspect;
  const occupancy = (d: number) => {
    let worst = 0;
    for (let s = 0; s <= 12; s++) {
      const az = -sweep + (s / 12) * 2 * sweep;
      const cam = new THREE.Vector3(Math.sin(az) * Math.cos(elevation), Math.sin(elevation), Math.cos(az) * Math.cos(elevation)).multiplyScalar(d);
      const fwd = cam.clone().negate().normalize();
      const right = new THREE.Vector3().crossVectors(fwd, new THREE.Vector3(0, 1, 0)).normalize();
      const up = new THREE.Vector3().crossVectors(right, fwd);
      let top = -Infinity;
      let bottom = Infinity;
      let side = 0;
      for (const c of clusters) {
        const rel = new THREE.Vector3(...c.center).sub(cam);
        const z = Math.max(0.1, rel.dot(fwd));
        const y = rel.dot(up) / z / tanY;
        const x = Math.abs(rel.dot(right)) / z / tanX;
        // A column (crossed cluster) is taller and narrower than its sphere.
        const ry = (c.compo ? columnHalfHeight(c.radius) : c.radius) / z / tanY;
        top = Math.max(top, y + ry);
        bottom = Math.min(bottom, y - ry);
        side = Math.max(side, x + (c.compo ? c.radius * S.columnRadius : c.radius) / z / tanX);
      }
      worst = Math.max(worst, (top - bottom) / 2 / fill, Math.max(top, -bottom) / 0.97, side / 0.92);
    }
    return worst;
  };
  let lo = 1;
  let hi = 2000;
  for (let k = 0; k < 40; k++) {
    const mid = (lo + hi) / 2;
    if (occupancy(mid) > 1) lo = mid;
    else hi = mid;
  }
  return hi;
}

// View angle (around the vertical axis) where the clusters hide each other the least, as close
// as possible to the current angle: we try 72 angles, simple projection, overlap of the disks.
export function bestAzimuth(clusters: Cluster[], elevation: number, around: number): number {
  if (clusters.length < 2) return around;
  let best = around;
  let bestScore = Infinity;
  for (let s = 0; s < 72; s++) {
    const az = around + (s / 72) * Math.PI * 2;
    const fwd = new THREE.Vector3(-Math.sin(az) * Math.cos(elevation), -Math.sin(elevation), -Math.cos(az) * Math.cos(elevation));
    const right = new THREE.Vector3().crossVectors(fwd, new THREE.Vector3(0, 1, 0)).normalize();
    const up = new THREE.Vector3().crossVectors(right, fwd);
    const p = clusters.map((c) => {
      const v = new THREE.Vector3(...c.center);
      return [v.dot(right), v.dot(up), c.radius] as const;
    });
    let score = 0;
    for (let i = 0; i < p.length; i++)
      for (let j = i + 1; j < p.length; j++) {
        const d = Math.hypot(p[i][0] - p[j][0], p[i][1] - p[j][1]);
        score += Math.max(0, (p[i][2] + p[j][2]) * 1.1 - d) / (p[i][2] + p[j][2]);
      }
    const turn = Math.min(s, 72 - s) / 72;
    score += turn * 0.15;
    if (score < bestScore - 1e-6) {
      bestScore = score;
      best = az;
    }
  }
  return best;
}

// Camera height: lower when the clusters are columns of layers, to read the layers head-on.
export const elevationOf = (L: LayoutOutput | null) => deg(L?.clusters[0]?.compo ? S.crossElevationDeg : S.elevationDeg);

// Row of columns (crossing): the camera sways in front instead of circling all the way around.
export const isRow = (L: LayoutOutput | null) => !!L?.clusters[0]?.compo;

export const sweepOf = (L: LayoutOutput | null) => (isRow(L) ? deg(S.swayDeg) : Math.PI);

export type Fly = { tFrom: THREE.Vector3; tTo: THREE.Vector3; oFrom: THREE.Vector3; oTo: THREE.Vector3; t0: number; ms: number };
