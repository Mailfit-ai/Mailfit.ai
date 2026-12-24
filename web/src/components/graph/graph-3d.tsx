import * as React from "react";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { Locate, Minus, Pause, Play, Plus } from "lucide-react";
import { GRAPH } from "../../../../shared/config";
import { t } from "../../i18n";
import { columnHalfHeight, DUST, UNKNOWN, type Cluster, type LayoutOutput } from "./layout";
import { type Fly, bestAzimuth, clamp01, deg, easeInOut, easeOutBack, elevationOf, fitDistance, isRow, sweepOf } from "./graph-3d-framing";
import { FLOW_FRAGMENT, FLOW_POINT_FRAGMENT, FLOW_POINT_VERTEX, FLOW_VERTEX, FRAGMENT, MAX_CLUSTERS, MAX_FLOWS, VERTEX } from "./graph-3d-shaders";
import { glowTexture, ringTexture, webglAvailable } from "./graph-3d-textures";

// The 3D graph (three.js, MIT license), loaded on demand. A single Points object for all
// contacts: each point carries its start and end position and color and a small delay; the trip
// from one grouping to another happens in the shader (uT from 0 to 1, along an arc). Size depends on distance, glow
// fades in the back (fog), additive blending scaled to the number of points. One glowing core per cluster, a
// ring on the clusters of a notable crossing, curved flows for the movements of the last snapshot.
// Labels are HTML buttons placed on their cluster and repositioned every frame; the camera adjusts itself
// so the clusters fill `fill` of the height. Settings: GRAPH.scene; colors: --graph-* tokens.

const S = GRAPH.scene;

const G = t.graph;

export interface Graph3DHandle {
  focus(cluster: Cluster | null): void;
}

export interface SceneLabel {
  title: string;
  count: string;
  share: string;
  // Class of the color dot (null: no dot, when the color follows the second axis).
  dot: string | null;
  badge: { text: string; title: string; dot: string | null; onClick: () => void } | null;
}

export interface SceneFlow {
  from: number;
  to: number;
  count: number;
  // Label placed at the top of the curve ("42 En essai → Actif", i.e. "42 Trial → Active").
  label: string;
}

interface Graph3DProps {
  layout: LayoutOutput;
  // Colors of the values (rank 0, 1, 2...), of the unknowns, of the flows and of the cores, read from the tokens.
  palette: string[];
  unknownColor: string;
  linkColor: string;
  coreColor: string;
  crossed: boolean;
  selected: string | null;
  // Highlighted color rank (second-axis value chosen in the legend), otherwise null.
  highlight: number | null;
  // Clusters marked with a ring (notable crossing): cluster index and color rank of the ring.
  marked: { cluster: number; color: number }[];
  flows: SceneFlow[];
  reducedMotion: boolean;
  lite: boolean;
  ariaLabel: string;
  labelFor: (c: Cluster) => SceneLabel | null;
  onHover: (c: Cluster | null, at: { x: number; y: number } | null) => void;
  onCluster: (c: Cluster | null) => void;
  onPoint: (index: number) => void;
  onUnsupported: () => void;
}

export default React.forwardRef<Graph3DHandle, Graph3DProps>(function Graph3D(props, ref) {
  const host = React.useRef<HTMLDivElement>(null);
  const labels = React.useRef<HTMLDivElement>(null);
  const propsRef = React.useRef(props);
  propsRef.current = props;
  const [paused, setPaused] = React.useState(false);
  const pausedRef = React.useRef(false);
  pausedRef.current = paused;
  const actions = React.useRef<{ zoomBy: (f: number) => void; recenter: () => void } | null>(null);
  const idleMotion = React.useRef<(() => void) | null>(null);
  const world = React.useRef<{
    renderer: THREE.WebGLRenderer;
    camera: THREE.PerspectiveCamera;
    controls: OrbitControls;
    geometry: THREE.BufferGeometry;
    material: THREE.ShaderMaterial;
    points: THREE.Points;
    cores: THREE.Group;
    rings: THREE.Group;
    flows: THREE.LineSegments;
    flowMaterial: THREE.ShaderMaterial;
    flowPoints: THREE.Points;
    flowApex: THREE.Vector3[];
    glow: THREE.Texture;
    ring: THREE.Texture;
    start: number;
    anim: { t0: number; ms: number; mode: 0 | 1 };
    layout: LayoutOutput | null;
    hover: Cluster | null;
    focusKey: string | null;
    fly: Fly | null;
    fit: number;
    sway: { on: boolean; prev: number };
    idleTimer: number | undefined;
  } | null>(null);

  const flyTo = React.useCallback((target: THREE.Vector3, distance: number, ms: number = S.flyMs, dir?: THREE.Vector3) => {
    const W = world.current;
    if (!W) return;
    const offset = W.camera.position.clone().sub(W.controls.target);
    const to = (dir ?? offset.clone()).normalize().multiplyScalar(distance);
    W.fly = {
      tFrom: W.controls.target.clone(),
      tTo: target.clone(),
      oFrom: offset,
      oTo: to,
      t0: performance.now(),
      ms: propsRef.current.reducedMotion ? 0 : ms,
    };
  }, []);

  // Scene creation, once.
  React.useEffect(() => {
    const el = host.current!;
    if (!webglAvailable()) {
      propsRef.current.onUnsupported();
      return;
    }
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: !propsRef.current.lite, alpha: true, powerPreference: "high-performance" });
    } catch {
      propsRef.current.onUnsupported();
      return;
    }
    const pixelRatio = Math.min(window.devicePixelRatio || 1, propsRef.current.lite ? 1.5 : 2);
    renderer.setPixelRatio(pixelRatio);
    renderer.setClearColor(0x000000, 0);
    el.appendChild(renderer.domElement);
    const dom = renderer.domElement;
    dom.style.display = "block";
    dom.style.touchAction = "none";
    dom.style.cursor = "grab";
    dom.tabIndex = 0;
    dom.setAttribute("role", "img");
    dom.setAttribute("aria-label", propsRef.current.ariaLabel);
    dom.className = "rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(S.fov, 1, 0.1, 2000);
    camera.position.set(0, 10, 30);
    const controls = new OrbitControls(camera, dom);
    controls.enableDamping = true;
    controls.dampingFactor = 0.07;
    controls.rotateSpeed = 0.6;
    controls.zoomSpeed = 0.8;
    controls.autoRotate = !propsRef.current.reducedMotion;
    controls.autoRotateSpeed = S.autoRotateSpeed;
    controls.enablePan = false;
    controls.minPolarAngle = deg(12);
    controls.maxPolarAngle = deg(150);
    let idle: number | undefined;
    // Idle motion: slow rotation around the ring, or swaying in front of a row of columns.
    const startIdleMotion = () => {
      const W = world.current;
      if (!W) return;
      if (isRow(W.layout)) {
        W.sway = { on: true, prev: Math.sin(((performance.now() - W.start) / 1000) * S.swaySpeed) * deg(S.swayDeg) };
        controls.autoRotate = false;
      } else controls.autoRotate = true;
    };
    idleMotion.current = startIdleMotion;
    const resumeLater = () => {
      window.clearTimeout(idle);
      if (!propsRef.current.reducedMotion && !pausedRef.current) idle = window.setTimeout(() => startIdleMotion(), S.idleResumeMs);
    };
    controls.addEventListener("start", () => {
      controls.autoRotate = false;
      if (world.current) world.current.sway.on = false;
      window.clearTimeout(idle);
      if (world.current) world.current.fly = null;
    });
    controls.addEventListener("end", resumeLater);

    const geometry = new THREE.BufferGeometry();
    const material = new THREE.ShaderMaterial({
      vertexShader: VERTEX,
      fragmentShader: FRAGMENT,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uT: { value: 1 },
        uMode: { value: 0 },
        uStagger: { value: S.stagger },
        uOvershoot: { value: S.overshoot },
        uArc: { value: S.arc },
        uSize: { value: S.pointSize },
        uScale: { value: 300 },
        uMinPx: { value: S.minPointPx * pixelRatio },
        uAlpha: { value: S.pointAlpha },
        uUnknownAlpha: { value: S.unknownAlpha },
        uUnknownSize: { value: S.unknownSize },
        uTime: { value: 0 },
        uBreathe: { value: propsRef.current.reducedMotion ? 0 : S.breathe },
        uSelected: { value: -1 },
        uHover: { value: -1 },
        uHighlight: { value: -1 },
        uHoverDim: { value: S.hoverDim },
        uSelectDim: { value: S.selectDim },
        uFog: { value: S.fog },
        uFogNear: { value: 10 },
        uFogFar: { value: 40 },
        uCenters: { value: Array.from({ length: MAX_CLUSTERS }, () => new THREE.Vector4()) },
        uBoost: { value: Array.from({ length: MAX_CLUSTERS }, () => 1) },
      },
    });
    const points = new THREE.Points(geometry, material);
    points.frustumCulled = false;
    scene.add(points);
    const cores = new THREE.Group();
    const rings = new THREE.Group();
    scene.add(cores, rings);
    const flowMaterial = new THREE.ShaderMaterial({
      vertexShader: FLOW_VERTEX,
      fragmentShader: FLOW_FRAGMENT,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: { uColor: { value: new THREE.Color(propsRef.current.linkColor) }, uTime: { value: 0 }, uOpacity: { value: 0 } },
    });
    const flows = new THREE.LineSegments(new THREE.BufferGeometry(), flowMaterial);
    flows.frustumCulled = false;
    scene.add(flows);
    const flowPoints = new THREE.Points(
      new THREE.BufferGeometry(),
      new THREE.ShaderMaterial({
        vertexShader: FLOW_POINT_VERTEX,
        fragmentShader: FLOW_POINT_FRAGMENT,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        uniforms: {
          uA: { value: Array.from({ length: MAX_FLOWS }, () => new THREE.Vector3()) },
          uC: { value: Array.from({ length: MAX_FLOWS }, () => new THREE.Vector3()) },
          uB: { value: Array.from({ length: MAX_FLOWS }, () => new THREE.Vector3()) },
          uTime: { value: 0 },
          uSpeed: { value: S.flowSpeed },
          uSize: { value: S.flowParticleSize },
          uScale: { value: 300 },
          uOpacity: { value: 0 },
          uColor: { value: new THREE.Color(propsRef.current.linkColor) },
        },
      }),
    );
    flowPoints.frustumCulled = false;
    scene.add(flowPoints);

    world.current = {
      renderer,
      camera,
      controls,
      geometry,
      material,
      points,
      cores,
      rings,
      flows,
      flowMaterial,
      flowPoints,
      flowApex: [],
      glow: glowTexture(),
      ring: ringTexture(),
      start: performance.now(),
      anim: { t0: 0, ms: 1, mode: 0 },
      layout: null,
      hover: null,
      focusKey: null,
      fly: null,
      fit: 30,
      sway: { on: false, prev: 0 },
      idleTimer: undefined,
    };

    const resize = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      renderer.setSize(w, h, false);
      dom.style.width = `${w}px`;
      dom.style.height = `${h}px`;
      camera.aspect = w / Math.max(1, h);
      camera.updateProjectionMatrix();
      material.uniforms.uScale.value = (h * pixelRatio * 0.5) / Math.tan(deg(S.fov) / 2);
      (flowPoints.material as THREE.ShaderMaterial).uniforms.uScale.value = material.uniforms.uScale.value;
      const W = world.current;
      if (W?.layout) W.fit = fitDistance(W.layout.clusters, camera.aspect, elevationOf(W.layout), S.fill, sweepOf(W.layout));
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(el);

    // Frames per second, readable by QA (data-fps attribute).
    let frames = 0;
    let fpsAt = performance.now();
    let last = performance.now();
    let longest = 0;
    let raf = 0;
    const v = new THREE.Vector3();
    const up = new THREE.Vector3();
    const loop = () => {
      raf = requestAnimationFrame(loop);
      const W = world.current!;
      const P = propsRef.current;
      const now = performance.now();
      const time = P.reducedMotion ? 0 : (now - W.start) / 1000;
      const k = P.reducedMotion ? 1 : clamp01((now - W.anim.t0) / W.anim.ms);
      material.uniforms.uT.value = k;
      material.uniforms.uTime.value = time;
      flowMaterial.uniforms.uTime.value = time;
      flowMaterial.uniforms.uOpacity.value = clamp01((k - 0.7) / 0.3);
      const fp = (flowPoints.material as THREE.ShaderMaterial).uniforms;
      fp.uTime.value = P.reducedMotion ? 0.5 / S.flowSpeed : time;
      fp.uOpacity.value = clamp01((k - 0.7) / 0.3) * (P.selected ? S.selectDim * 3 : 1);
      if (W.fly) {
        const f = W.fly.ms <= 0 ? 1 : clamp01((now - W.fly.t0) / W.fly.ms);
        const e = easeInOut(f);
        controls.target.lerpVectors(W.fly.tFrom, W.fly.tTo, e);
        // Direction and distance interpolated separately: the camera turns around the target without passing through it.
        const len = W.fly.oFrom.length() + (W.fly.oTo.length() - W.fly.oFrom.length()) * e;
        v.copy(W.fly.oFrom).normalize().lerp(W.fly.oTo.clone().normalize(), e).normalize().multiplyScalar(len);
        camera.position.copy(controls.target).add(v);
        if (f >= 1) W.fly = null;
      }
      if (W.sway.on && !W.fly && !P.reducedMotion) {
        const target = Math.sin(time * S.swaySpeed) * deg(S.swayDeg);
        controls.rotateLeft(target - W.sway.prev);
        W.sway.prev = target;
      }
      controls.update();
      // Fog: from the front to the back of the whole set, seen from where the camera is.
      const dist = camera.position.distanceTo(controls.target);
      const R = W.layout ? Math.max(W.layout.bounds.rx, W.layout.bounds.ry) : 10;
      material.uniforms.uFogNear.value = Math.max(0.1, dist - R * 0.6);
      material.uniforms.uFogFar.value = dist + R * 1.1;
      // Cores and rings: slow breathing.
      const L = W.layout;
      if (L) {
        W.cores.children.forEach((s, i) => {
          const c = L.clusters[i];
          if (!c) return;
          const sprite = s as THREE.Sprite;
          const breathe = 1 + (P.reducedMotion ? 0 : S.breathe * 2 * Math.sin(time * 0.8 + i * 1.7));
          const lit = W.hover === c || P.selected === c.key;
          sprite.scale.setScalar(c.radius * S.coreScale * 2 * breathe * (lit ? 1.15 : 1));
          (sprite.material as THREE.SpriteMaterial).opacity =
            S.coreOpacity * clamp01((k - 0.4) / 0.6) * (lit ? 1.6 : 1) * (P.selected && P.selected !== c.key ? S.selectDim * 2 : 1);
        });
        W.rings.children.forEach((s) => {
          const sprite = s as THREE.Sprite;
          const c = L.clusters[sprite.userData.cluster as number];
          if (!c) return;
          const pulse = P.reducedMotion ? 1 : 0.85 + 0.15 * Math.sin(time * 1.6);
          sprite.scale.setScalar(c.radius * S.ringScale * (0.96 + 0.04 * pulse));
          (sprite.material as THREE.SpriteMaterial).opacity = S.ringOpacity * pulse * clamp01((k - 0.7) / 0.3);
        });
      }
      renderer.render(scene, camera);

      // Labels placed on their cluster: above the top edge, otherwise below the bottom edge; priority to the label
      // that has focus, to the chosen cluster, to the hovered one, then to the biggest. A small cluster only gets its label when
      // large enough on screen. A label that would overlap another one stays hidden.
      const box = labels.current;
      if (L && box) {
        const w = el.clientWidth;
        const h = el.clientHeight;
        up.setFromMatrixColumn(camera.matrixWorld, 1);
        const kids = Array.from(box.children) as HTMLElement[];
        const prio = (c: Cluster) => (c.key === W.focusKey ? 4e9 : c.key === P.selected ? 3e9 : c === W.hover ? 2e9 : c.count);
        const items = kids
          .map((node) => ({ node, c: L.clusters[Number(node.dataset.k)] }))
          .filter((it) => it.c)
          .sort((x, y) => prio(y.c) - prio(x.c));
        const placed: [number, number, number, number][] = [];
        const max = P.lite ? S.labelMaxLite : S.labelMax;
        for (const { node, c } of items) {
          v.set(...c.center).project(camera);
          const cx = ((v.x + 1) / 2) * w;
          const cy = ((1 - v.y) / 2) * h;
          v.set(...c.center)
            .addScaledVector(up, c.compo ? columnHalfHeight(c.radius) : c.radius * 0.8)
            .project(camera);
          const topY = ((1 - v.y) / 2) * h;
          const rpx = Math.abs(cy - topY);
          const bw = node.offsetWidth;
          const bh = node.offsetHeight;
          const must = prio(c) >= 2e9;
          const fits = (r: [number, number, number, number]) =>
            r[0] >= 6 &&
            r[2] <= w - 6 &&
            r[1] >= 6 &&
            r[3] <= h - 52 &&
            placed.every((p) => r[2] + 4 <= p[0] || r[0] >= p[2] + 4 || r[3] + 3 <= p[1] || r[1] >= p[3] + 3);
          const above: [number, number, number, number] = [cx - bw / 2, topY - bh - 6, cx + bw / 2, topY - 6];
          const below: [number, number, number, number] = [cx - bw / 2, cy + rpx + 6, cx + bw / 2, cy + rpx + 6 + bh];
          const centred: [number, number, number, number] = [cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2];
          let spot: [number, number, number, number] | null = null;
          if (v.z < 1 && k > 0.55 && (must || (placed.length < max && rpx >= S.labelMinPx))) spot = [above, below, centred].find(fits) ?? null;
          if (spot) placed.push(spot);
          node.style.opacity = spot ? "1" : "0";
          node.style.setProperty("--pe", spot ? "auto" : "none");
          if (spot) node.style.transform = `translate(${Math.round(spot[0])}px, ${Math.round(spot[1])}px)`;
        }
        // Flow labels, at the top of their curve, if there is room left.
        for (const node of kids) {
          if (node.dataset.f === undefined) continue;
          const apex = W.flowApex[Number(node.dataset.f)];
          let ok = false;
          if (apex && k > 0.85 && !P.selected) {
            v.copy(apex).project(camera);
            const x = ((v.x + 1) / 2) * w;
            const y = ((1 - v.y) / 2) * h;
            const r: [number, number, number, number] = [x - node.offsetWidth / 2, y - node.offsetHeight - 4, x + node.offsetWidth / 2, y - 4];
            ok =
              v.z < 1 &&
              r[0] >= 6 &&
              r[2] <= w - 6 &&
              r[1] >= 6 &&
              r[3] <= h - 52 &&
              placed.every((p) => r[2] + 4 <= p[0] || r[0] >= p[2] + 4 || r[3] + 3 <= p[1] || r[1] >= p[3] + 3);
            if (ok) {
              placed.push(r);
              node.style.transform = `translate(${Math.round(r[0])}px, ${Math.round(r[1])}px)`;
            }
          }
          node.style.opacity = ok ? "1" : "0";
        }
      }
      frames++;
      longest = Math.max(longest, now - last);
      last = now;
      if (now - fpsAt >= 1000) {
        el.dataset.fps = String(Math.round((frames * 1000) / (now - fpsAt)));
        // Longest frame of the last second (stutter), readable by QA.
        el.dataset.maxFrame = String(Math.round(longest));
        longest = 0;
        frames = 0;
        fpsAt = now;
      }
    };
    loop();

    // Hover and click: cluster under the pointer (projected center and projected radius), then the exact point.
    const pointer = new THREE.Vector2();
    const raycaster = new THREE.Raycaster();
    const clusterAt = (x: number, y: number): Cluster | null => {
      const W = world.current;
      if (!W?.layout) return null;
      const w = el.clientWidth;
      const h = el.clientHeight;
      let best: Cluster | null = null;
      let bestD = Infinity;
      const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0);
      for (const c of W.layout.clusters) {
        v.set(...c.center).project(camera);
        if (v.z >= 1) continue;
        const sx = ((v.x + 1) / 2) * w;
        const sy = ((1 - v.y) / 2) * h;
        const edge = new THREE.Vector3(...c.center).addScaledVector(right, c.radius).project(camera);
        const rpx = Math.max(14, Math.abs(((edge.x + 1) / 2) * w - sx));
        const d = Math.hypot(sx - x, sy - y);
        if (d <= rpx * 1.05 && d / rpx < bestD) {
          bestD = d / rpx;
          best = c;
        }
      }
      return best;
    };
    const setHover = (c: Cluster | null) => {
      const W = world.current;
      if (!W || c === W.hover) return;
      W.hover = c;
      material.uniforms.uHover.value = c && W.layout ? W.layout.clusters.indexOf(c) : -1;
      dom.style.cursor = c ? "pointer" : "grab";
    };
    const local = (e: PointerEvent | MouseEvent) => {
      const r = el.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    const onMove = (e: PointerEvent) => {
      if (e.buttons) return;
      const at = local(e);
      const c = clusterAt(at.x, at.y);
      setHover(c);
      propsRef.current.onHover(c, c ? at : null);
    };
    const onLeave = () => {
      setHover(null);
      propsRef.current.onHover(null, null);
    };
    let down: { x: number; y: number } | null = null;
    const onDown = (e: PointerEvent) => {
      down = local(e);
      dom.style.cursor = "grabbing";
    };
    const onUp = (e: PointerEvent) => {
      dom.style.cursor = world.current?.hover ? "pointer" : "grab";
      const at = local(e);
      if (!down || Math.hypot(at.x - down.x, at.y - down.y) > 6) return;
      down = null;
      const W = world.current;
      if (!W?.layout) return;
      const c = clusterAt(at.x, at.y);
      if (c && c.key === propsRef.current.selected) {
        // Second click in the chosen cluster: the closest contact.
        pointer.set((at.x / el.clientWidth) * 2 - 1, -(at.y / el.clientHeight) * 2 + 1);
        raycaster.setFromCamera(pointer, camera);
        raycaster.params.Points = { threshold: Math.max(0.08, c.radius / 25) };
        const ci = W.layout.clusters.indexOf(c);
        const hit = raycaster.intersectObject(points).find((x) => x.index !== undefined && W.layout!.cluster[x.index!] === ci);
        if (hit?.index !== undefined) propsRef.current.onPoint(hit.index);
        return;
      }
      propsRef.current.onCluster(c);
    };
    // Keyboard on the scene: arrows to rotate, + and − to zoom in, 0 to recenter.
    const onKey = (e: KeyboardEvent) => {
      const W = world.current;
      if (!W) return;
      const step = deg(8);
      const keys: Record<string, () => void> = {
        ArrowLeft: () => controls.rotateLeft(step),
        ArrowRight: () => controls.rotateLeft(-step),
        ArrowUp: () => controls.rotateUp(step),
        ArrowDown: () => controls.rotateUp(-step),
        "+": () => zoomBy(1 / S.zoomStep),
        "=": () => zoomBy(1 / S.zoomStep),
        "-": () => zoomBy(S.zoomStep),
        "0": () => recenter(),
      };
      const run = keys[e.key];
      if (!run) return;
      e.preventDefault();
      controls.autoRotate = false;
      run();
      resumeLater();
    };
    const zoomBy = (f: number) => {
      const W = world.current;
      if (!W) return;
      const d = camera.position.distanceTo(controls.target) * f;
      flyTo(controls.target.clone(), Math.min(Math.max(d, W.fit * 0.12), W.fit * 3), S.flyMs * 0.6);
    };
    const recenter = () => {
      const W = world.current;
      if (!W) return;
      const off = camera.position.clone().sub(controls.target);
      const e = elevationOf(W.layout);
      const az = isRow(W.layout) ? 0 : W.layout ? bestAzimuth(W.layout.clusters, e, Math.atan2(off.x, off.z)) : Math.atan2(off.x, off.z);
      flyTo(new THREE.Vector3(), W.fit, S.flyMs, new THREE.Vector3(Math.sin(az) * Math.cos(e), Math.sin(e), Math.cos(az) * Math.cos(e)));
    };
    actions.current = { zoomBy, recenter };
    dom.addEventListener("pointermove", onMove);
    dom.addEventListener("pointerleave", onLeave);
    dom.addEventListener("pointerdown", onDown);
    dom.addEventListener("pointerup", onUp);
    dom.addEventListener("keydown", onKey);

    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(idle);
      window.clearTimeout(world.current?.idleTimer);
      ro.disconnect();
      dom.removeEventListener("pointermove", onMove);
      dom.removeEventListener("pointerleave", onLeave);
      dom.removeEventListener("pointerdown", onDown);
      dom.removeEventListener("pointerup", onUp);
      dom.removeEventListener("keydown", onKey);
      controls.dispose();
      geometry.dispose();
      material.dispose();
      flows.geometry.dispose();
      flowMaterial.dispose();
      flowPoints.geometry.dispose();
      (flowPoints.material as THREE.Material).dispose();
      const W = world.current;
      if (W) {
        for (const g of [W.cores, W.rings]) for (const s of g.children) ((s as THREE.Sprite).material as THREE.Material).dispose();
        W.glow.dispose();
        W.ring.dispose();
      }
      renderer.dispose();
      dom.remove();
      world.current = null;
      actions.current = null;
    };
  }, [flyTo]);

  // New grouping: start = positions shown right now, end = new positions.
  React.useEffect(() => {
    const W = world.current;
    if (!W) return;
    const tStart = performance.now();
    const L = props.layout;
    const n = L.positions.length / 3;
    const palette = props.palette.map((c) => new THREE.Color(c));
    const unknown = new THREE.Color(props.unknownColor);
    const colors = new Float32Array(n * 3);
    const rank = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const r = L.colors[i];
      const c = r === UNKNOWN ? unknown : palette[r % palette.length];
      colors[i * 3] = c.r;
      colors[i * 3 + 1] = c.g;
      colors[i * 3 + 2] = c.b;
      rank[i] = r === UNKNOWN ? 255 : r;
    }
    const g = W.geometry;
    const prev = g.getAttribute("position") as THREE.BufferAttribute | undefined;
    const sameCount = !!prev && prev.count === n;
    const from = new Float32Array(n * 3);
    const colorFrom = new Float32Array(n * 3);
    let delay = g.getAttribute("aDelay") as THREE.BufferAttribute | undefined;
    if (!delay || delay.count !== n) {
      const d = new Float32Array(n);
      for (let i = 0; i < n; i++) d[i] = ((Math.imul(i + 1, 2654435761) >>> 0) / 4294967296) * S.stagger;
      delay = new THREE.BufferAttribute(d, 1);
      g.setAttribute("aDelay", delay);
    }
    if (sameCount) {
      // Displayed positions and colors (running animation included), computed as in the shader.
      const P = prev!.array as Float32Array;
      const F = (g.getAttribute("aFrom") as THREE.BufferAttribute).array as Float32Array;
      const C = (g.getAttribute("aColor") as THREE.BufferAttribute).array as Float32Array;
      const CF = (g.getAttribute("aColorFrom") as THREE.BufferAttribute).array as Float32Array;
      const D = delay.array as Float32Array;
      const T = props.reducedMotion ? 1 : clamp01((performance.now() - W.anim.t0) / W.anim.ms);
      const mode = W.anim.mode;
      for (let i = 0; i < n; i++) {
        const k = clamp01((T - D[i]) / (1 - S.stagger));
        const e = mode === 0 ? easeOutBack(k) : easeInOut(k);
        const o = i * 3;
        if (mode === 0 || e >= 1) {
          for (let x = 0; x < 3; x++) from[o + x] = F[o + x] + (P[o + x] - F[o + x]) * e;
        } else {
          const len = Math.hypot(P[o] - F[o], P[o + 1] - F[o + 1], P[o + 2] - F[o + 2]);
          const lift = len * S.arc * (0.4 + 2 * D[i]);
          for (let x = 0; x < 3; x++) {
            const ctrl = (F[o + x] + P[o + x]) / 2 + (x === 1 ? lift : 0);
            const a = F[o + x] + (ctrl - F[o + x]) * e;
            const b = ctrl + (P[o + x] - ctrl) * e;
            from[o + x] = a + (b - a) * e;
          }
        }
        const ce = clamp01(e);
        for (let x = 0; x < 3; x++) colorFrom[o + x] = CF[o + x] + (C[o + x] - CF[o + x]) * ce;
      }
    } else {
      // Opening: the points are born from a small sphere at the center, then join their clusters.
      const r0 = Math.max(L.bounds.rx, L.bounds.ry) * S.birthRadius;
      for (let i = 0; i < n; i++) {
        const u = ((Math.imul(i + 7, 2246822519) >>> 0) / 4294967296) * Math.PI * 2;
        const cz = ((Math.imul(i + 3, 3266489917) >>> 0) / 4294967296) * 2 - 1;
        const rr = r0 * Math.cbrt((Math.imul(i + 11, 668265263) >>> 0) / 4294967296);
        const s = Math.sqrt(1 - cz * cz);
        from[i * 3] = rr * s * Math.cos(u);
        from[i * 3 + 1] = rr * cz;
        from[i * 3 + 2] = rr * s * Math.sin(u);
      }
      colorFrom.set(colors);
    }
    g.setAttribute("position", new THREE.BufferAttribute(L.positions.slice(), 3));
    g.setAttribute("aFrom", new THREE.BufferAttribute(from, 3));
    g.setAttribute("aColor", new THREE.BufferAttribute(colors, 3));
    g.setAttribute("aColorFrom", new THREE.BufferAttribute(colorFrom, 3));
    g.setAttribute("aRank", new THREE.BufferAttribute(rank, 1));
    const clusterAttr = new Float32Array(n);
    for (let i = 0; i < n; i++) clusterAttr[i] = L.cluster[i] === DUST ? -1 : Math.min(L.cluster[i], MAX_CLUSTERS - 1);
    g.setAttribute("aCluster", new THREE.BufferAttribute(clusterAttr, 1));
    g.computeBoundingSphere();
    const centers = W.material.uniforms.uCenters.value as THREE.Vector4[];
    L.clusters.slice(0, MAX_CLUSTERS).forEach((c, i) => centers[i].set(c.center[0], c.center[1], c.center[2], i * 1.7));
    const boosts = W.material.uniforms.uBoost.value as number[];
    L.clusters
      .slice(0, MAX_CLUSTERS)
      .forEach((c, i) => (boosts[i] = Math.min(S.smallBoostMax, Math.max(1, Math.pow(S.smallBoostRef / Math.max(1, c.count), 0.4)))));

    // Density: size and opacity of the points depend on their count (a crowd must not turn white).
    const ratio = S.densityRef / Math.max(1, n);
    W.material.uniforms.uSize.value = (props.lite ? S.pointSizeLite : S.pointSize) * Math.min(1.3, Math.max(0.6, Math.pow(ratio, 0.2)));
    W.material.uniforms.uAlpha.value = S.pointAlpha * Math.min(1, Math.max(S.minAlpha, Math.pow(ratio, 0.35)));

    // Glowing cores: one per cluster, in its color (white when the color follows the second axis).
    for (const s of W.cores.children) ((s as THREE.Sprite).material as THREE.Material).dispose();
    W.cores.clear();
    const core = new THREE.Color(props.coreColor);
    L.clusters.forEach((c) => {
      const m = new THREE.SpriteMaterial({
        map: W.glow,
        color: props.crossed || c.a === null ? core : palette[c.color % palette.length],
        blending: THREE.AdditiveBlending,
        transparent: true,
        depthWrite: false,
        opacity: 0,
      });
      const s = new THREE.Sprite(m);
      s.position.set(...c.center);
      W.cores.add(s);
    });

    const t0 = performance.now();
    W.anim = { t0, ms: sameCount ? S.regroupMs : S.openMs, mode: sameCount ? 1 : 0 };
    W.layout = L;
    W.hover = null;
    W.material.uniforms.uHover.value = -1;
    W.material.uniforms.uMode.value = W.anim.mode;
    // Framing: the camera adjusts itself; on opening it starts a bit further away and moves closer.
    const e = elevationOf(L);
    W.fit = fitDistance(L.clusters, W.camera.aspect, e, S.fill, sweepOf(L));
    const azOf = (az: number) => new THREE.Vector3(Math.sin(az) * Math.cos(e), Math.sin(e), Math.cos(az) * Math.cos(e));
    // Idle motion resumes once the camera has arrived (rotation for the ring, swaying for the row).
    W.controls.autoRotate = false;
    W.sway.on = false;
    window.clearTimeout(W.idleTimer);
    if (!props.reducedMotion && !pausedRef.current) W.idleTimer = window.setTimeout(() => idleMotion.current?.(), sameCount ? S.regroupMs : S.openMs);
    if (!sameCount) {
      const dir = azOf(isRow(L) ? 0 : bestAzimuth(L.clusters, e, 0));
      W.controls.target.set(0, 0, 0);
      W.camera.position.copy(dir).multiplyScalar(W.fit * (props.reducedMotion ? 1 : 1.35));
      flyTo(new THREE.Vector3(), W.fit, S.openMs * 1.1, dir);
    } else {
      const off = W.camera.position.clone().sub(W.controls.target);
      flyTo(new THREE.Vector3(), W.fit, S.regroupMs, azOf(isRow(L) ? 0 : bestAzimuth(L.clusters, e, Math.atan2(off.x, off.z))));
    }
    host.current!.dataset.regroupMs = String(Math.round(performance.now() - tStart));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.layout, props.palette, props.unknownColor]);

  React.useEffect(() => {
    world.current?.renderer.domElement.setAttribute("aria-label", props.ariaLabel);
  }, [props.ariaLabel]);

  // Rings of the notable crossings.
  React.useEffect(() => {
    const W = world.current;
    if (!W?.layout) return;
    for (const s of W.rings.children) ((s as THREE.Sprite).material as THREE.Material).dispose();
    W.rings.clear();
    const L = W.layout;
    for (const m of props.marked) {
      const c = L.clusters[m.cluster];
      if (!c) continue;
      const mat = new THREE.SpriteMaterial({
        map: W.ring,
        color: new THREE.Color(props.palette[m.color % props.palette.length]),
        blending: THREE.AdditiveBlending,
        transparent: true,
        depthWrite: false,
        opacity: 0,
      });
      const s = new THREE.Sprite(mat);
      s.position.set(...c.center);
      s.userData.cluster = m.cluster;
      W.rings.add(s);
    }
  }, [props.marked, props.layout, props.palette]);

  // Flows: one curve per movement, from the edge of the start cluster to the edge of the end cluster, along an arc.
  React.useEffect(() => {
    const W = world.current;
    if (!W?.layout) return;
    const L = W.layout;
    const flows = props.flows.filter((f) => L.clusters[f.from] && L.clusters[f.to] && f.from !== f.to).slice(0, MAX_FLOWS);
    const segs = S.flowSegments;
    const pos = new Float32Array(flows.length * segs * 6);
    const ts = new Float32Array(flows.length * segs * 2);
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    const ctrl = new THREE.Vector3();
    const p = new THREE.Vector3();
    const q = new THREE.Vector3();
    const curve = (u: number, out: THREE.Vector3) =>
      out
        .copy(a)
        .multiplyScalar((1 - u) * (1 - u))
        .addScaledVector(ctrl, 2 * u * (1 - u))
        .addScaledVector(b, u * u);
    flows.forEach((f, k) => {
      const A = L.clusters[f.from];
      const B = L.clusters[f.to];
      const ca = new THREE.Vector3(...A.center);
      const cb = new THREE.Vector3(...B.center);
      const dir = cb.clone().sub(ca).normalize();
      a.copy(ca).addScaledVector(dir, A.radius * 0.9);
      b.copy(cb).addScaledVector(dir, -B.radius * 0.9);
      ctrl
        .copy(a)
        .add(b)
        .multiplyScalar(0.5)
        .add(new THREE.Vector3(0, a.distanceTo(b) * S.flowLift, 0));
      for (let s = 0; s < segs; s++) {
        curve(s / segs, p);
        curve((s + 1) / segs, q);
        pos.set([p.x, p.y, p.z, q.x, q.y, q.z], (k * segs + s) * 6);
        ts.set([s / segs, (s + 1) / segs], (k * segs + s) * 2);
      }
    });
    // Particles: as many as people who moved (within bounds), spread along the curve.
    const fu = W.flowPoints.material as THREE.ShaderMaterial;
    const per = flows.map((f) => Math.min(S.flowParticlesMax, Math.max(S.flowParticlesMin, f.count)));
    const total = per.reduce((s, x) => s + x, 0);
    const aU = new Float32Array(total);
    const aFlow = new Float32Array(total);
    const aSeed = new Float32Array(total);
    let at = 0;
    W.flowApex = [];
    flows.slice(0, MAX_FLOWS).forEach((f, k) => {
      const A = L.clusters[f.from];
      const B = L.clusters[f.to];
      const ca = new THREE.Vector3(...A.center);
      const cb = new THREE.Vector3(...B.center);
      const dir = cb.clone().sub(ca).normalize();
      const pa = ca.clone().addScaledVector(dir, A.radius * 0.9);
      const pb = cb.clone().addScaledVector(dir, -B.radius * 0.9);
      const pc = pa
        .clone()
        .add(pb)
        .multiplyScalar(0.5)
        .add(new THREE.Vector3(0, pa.distanceTo(pb) * S.flowLift, 0));
      (fu.uniforms.uA.value as THREE.Vector3[])[k].copy(pa);
      (fu.uniforms.uB.value as THREE.Vector3[])[k].copy(pb);
      (fu.uniforms.uC.value as THREE.Vector3[])[k].copy(pc);
      W.flowApex.push(pa.clone().multiplyScalar(0.25).addScaledVector(pc, 0.5).addScaledVector(pb, 0.25));
      for (let q = 0; q < per[k]; q++, at++) {
        aU[at] = (q + ((Math.imul(at + 5, 2654435761) >>> 0) / 4294967296) * 0.6) / per[k];
        aFlow[at] = k;
        aSeed[at] = (Math.imul(at + 9, 1597334677) >>> 0) / 4294967296;
      }
    });
    W.flowPoints.geometry.dispose();
    W.flowPoints.geometry = new THREE.BufferGeometry();
    // Dummy positions (the shader computes the real one): three.js counts the points from the position attribute.
    W.flowPoints.geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(total * 3), 3));
    W.flowPoints.geometry.setAttribute("aU", new THREE.BufferAttribute(aU, 1));
    W.flowPoints.geometry.setAttribute("aFlow", new THREE.BufferAttribute(aFlow, 1));
    W.flowPoints.geometry.setAttribute("aSeed", new THREE.BufferAttribute(aSeed, 1));
    W.flowPoints.visible = total > 0;
    W.flows.geometry.dispose();
    W.flows.geometry = new THREE.BufferGeometry();
    W.flows.geometry.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    W.flows.geometry.setAttribute("aT", new THREE.BufferAttribute(ts, 1));
    W.flows.visible = flows.length > 0;
  }, [props.flows, props.layout]);

  // Chosen cluster: the others fade; second-axis value highlighted.
  React.useEffect(() => {
    const W = world.current;
    if (!W?.layout) return;
    W.material.uniforms.uSelected.value = props.selected ? W.layout.clusters.findIndex((c) => c.key === props.selected) : -1;
    W.material.uniforms.uHighlight.value = props.highlight ?? -1;
  }, [props.selected, props.highlight, props.layout]);

  React.useEffect(() => {
    const W = world.current;
    if (!W) return;
    W.controls.autoRotate = false;
    W.sway.on = false;
    if (!props.reducedMotion && !paused) idleMotion.current?.();
    W.material.uniforms.uBreathe.value = props.reducedMotion ? 0 : S.breathe;
  }, [props.reducedMotion, paused]);

  React.useImperativeHandle(ref, () => ({
    focus(c) {
      const W = world.current;
      if (!W) return;
      if (!c) {
        flyTo(new THREE.Vector3(), W.fit);
        return;
      }
      // Zoomed in: the cluster fills about half of the height.
      const d = fitDistance([{ ...c, center: [0, 0, 0] }], W.camera.aspect, elevationOf(W.layout), 0.5);
      flyTo(new THREE.Vector3(...c.center), Math.min(d, W.fit));
    },
  }));

  const call = (name: "zoomIn" | "zoomOut" | "recenter") => {
    if (name === "recenter") actions.current?.recenter();
    else actions.current?.zoomBy(name === "zoomIn" ? 1 / S.zoomStep : S.zoomStep);
  };

  const L = props.layout;
  const btn =
    "grid size-8 place-items-center rounded-md text-night-body transition-colors hover:bg-night-3/60 hover:text-night-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
  return (
    <div ref={host} className="absolute inset-0 overflow-hidden" data-testid="graph-canvas">
      <div ref={labels} className="pointer-events-none absolute inset-0 z-10">
        {props.flows.slice(0, MAX_FLOWS).map((f, k) => (
          <div
            key={`f-${k}`}
            data-f={k}
            className="absolute left-0 top-0 inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-graph-link/40 bg-night/85 px-2.5 py-1 text-xs font-medium text-night-foreground opacity-0 shadow-sm backdrop-blur-sm transition-opacity duration-300"
            aria-hidden
          >
            {f.label}
          </div>
        ))}
        {L.clusters.map((c, k) => {
          const l = props.labelFor(c);
          if (!l) return null;
          const chosen = props.selected === c.key;
          return (
            <div
              key={`${c.key}-${k}`}
              data-k={k}
              className="absolute left-0 top-0 grid justify-items-center gap-1 opacity-0 transition-opacity duration-300"
              style={{ ["--pe" as string]: "none" }}
            >
              <button
                type="button"
                style={{ pointerEvents: "var(--pe)" as React.CSSProperties["pointerEvents"] }}
                onClick={() => props.onCluster(chosen ? null : c)}
                onFocus={() => world.current && (world.current.focusKey = c.key)}
                onBlur={() => world.current && (world.current.focusKey = null)}
                onMouseEnter={(e) => {
                  const W = world.current;
                  if (!W?.layout) return;
                  W.hover = c;
                  W.material.uniforms.uHover.value = W.layout.clusters.indexOf(c);
                  const r = host.current!.getBoundingClientRect();
                  props.onHover(c, { x: e.clientX - r.left, y: e.clientY - r.top });
                }}
                onMouseLeave={() => {
                  const W = world.current;
                  if (W) {
                    W.hover = null;
                    W.material.uniforms.uHover.value = -1;
                  }
                  props.onHover(null, null);
                }}
                aria-pressed={chosen}
                className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-1 text-xs leading-tight text-night-foreground shadow-[0_4px_16px_rgb(0_0_0/0.35)] backdrop-blur-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${chosen ? "border-night-foreground/70 bg-night-3/80" : "border-white/10 bg-night/65 hover:bg-night-2/85"}`}
              >
                {l.dot && <span className={`size-2 shrink-0 rounded-full ${l.dot}`} />}
                <span className="font-semibold">{l.title}</span>
                <span className="tabular-nums text-night-foreground/90">{l.count}</span>
                <span className="tabular-nums text-night-body">{l.share}</span>
              </button>
              {l.badge && (
                <button
                  type="button"
                  style={{ pointerEvents: "var(--pe)" as React.CSSProperties["pointerEvents"] }}
                  onClick={l.badge.onClick}
                  title={l.badge.title}
                  className="inline-flex max-w-60 items-center gap-1 rounded-xl border border-white/10 bg-night/70 px-2 py-0.5 text-[11px] leading-tight text-night-foreground/90 backdrop-blur-md transition-colors hover:bg-night-2/85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className={`size-1.5 shrink-0 rounded-full ${l.badge.dot ?? "bg-graph-link"}`} aria-hidden />
                  <span className="text-balance text-center">{l.badge.text}</span>
                </button>
              )}
            </div>
          );
        })}
      </div>
      <div
        className="absolute bottom-3 right-3 z-20 flex items-center gap-0.5 rounded-lg border border-white/10 bg-night/60 p-0.5 backdrop-blur-md"
        role="group"
        aria-label={G.controls}
      >
        <button type="button" className={btn} onClick={() => call("zoomIn")} aria-label={G.zoomIn} title={G.zoomIn}>
          <Plus className="size-4" />
        </button>
        <button type="button" className={btn} onClick={() => call("zoomOut")} aria-label={G.zoomOut} title={G.zoomOut}>
          <Minus className="size-4" />
        </button>
        <button type="button" className={btn} onClick={() => call("recenter")} aria-label={G.recenter} title={G.recenter}>
          <Locate className="size-4" />
        </button>
        {!props.reducedMotion && (
          <button
            type="button"
            className={btn}
            onClick={() => setPaused((p) => !p)}
            aria-label={paused ? G.play : G.pause}
            title={paused ? G.play : G.pause}
            aria-pressed={paused}
          >
            {paused ? <Play className="size-4" /> : <Pause className="size-4" />}
          </button>
        )}
      </div>
    </div>
  );
});
