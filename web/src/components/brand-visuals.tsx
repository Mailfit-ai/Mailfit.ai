import * as React from "react";
import { cn } from "../lib/utils";

// Brand visuals taken from the landing (HeroBeacon and SendField), for the brand panels
// of pages outside the application. Decorative: hidden from screen readers, frozen with "reduced motion".
// Colors come from the tokens (theme/tokens.css), read at render time.

const TONE_VARS = ["--tone-violet", "--tone-blue", "--tone-teal", "--tone-amber"] as const;

function readTones(): string[] {
  const s = getComputedStyle(document.documentElement);
  return TONE_VARS.map((v) => s.getPropertyValue(v).trim()).filter(Boolean);
}

function useReducedMotion() {
  const query = "(prefers-reduced-motion: reduce)";
  return React.useSyncExternalStore(
    (l) => {
      const m = window.matchMedia(query);
      m.addEventListener("change", l);
      return () => m.removeEventListener("change", l);
    },
    () => window.matchMedia(query).matches,
  );
}

// The envelope in its tile: every 2.6 s it opens and four versions come out.
export function BrandBeacon({ className }: { className?: string }) {
  const [tones, setTones] = React.useState<string[]>([]);
  React.useEffect(() => setTones(readTones()), []);
  return (
    <div className={cn("relative flex size-[88px] items-center justify-center", className)} aria-hidden="true">
      <span className="absolute inset-0 animate-beacon-halo rounded-[24px] bg-brand-bright/40 motion-reduce:hidden" />
      {tones.map((c, i) => {
        const dir = i % 2 === 0 ? -1 : 1;
        const lift = i < 2 ? -14 : 10;
        return (
          <span
            key={c}
            className="beacon-out absolute left-1/2 top-1/2 -ml-[9px] -mt-[6.5px] block h-[13px] w-[18px] rounded-[3px] border border-white/80 motion-reduce:hidden"
            style={{ background: c, "--dx": `${dir * (110 + i * 30)}px`, "--dy": `${lift}px`, animationDelay: `${0.5 + i * 0.08}s` } as React.CSSProperties}
          >
            <svg viewBox="0 0 18 13" className="absolute inset-0">
              <path d="m1.5 1.5 7.5 5.2 7.5-5.2" fill="none" stroke="white" strokeWidth="1.3" strokeLinecap="round" />
            </svg>
          </span>
        );
      })}
      <div className="relative flex size-[88px] items-center justify-center rounded-[24px] bg-[image:var(--gradient-tile)] shadow-[0_0_0_6px_rgb(255_255_255/0.18),0_20px_40px_-12px_rgb(4_10_34/0.8)]">
        <svg width="46" height="36" viewBox="0 0 46 36" fill="none">
          <defs>
            <linearGradient id="beacon-env" x1="0" y1="0" x2="46" y2="36">
              <stop offset="0" stopColor="#ffffff" />
              <stop offset="1" stopColor="#9cc7ff" />
            </linearGradient>
          </defs>
          <rect x="3" y="6" width="40" height="27" rx="5" stroke="url(#beacon-env)" strokeWidth="2.6" />
          <path
            className="beacon-flap"
            d="M5 9.5 L21 20.5 L25 20.5 L41 9.5"
            stroke="url(#beacon-env)"
            strokeWidth="2.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </div>
    </div>
  );
}

// Field of small envelopes: sends start from a point and race towards the edges,
// lighting up the envelopes they cross, each in the color of a version.
const CELL_W = 22;
const CELL_H = 20;
const ENV_W = 9;
const ENV_H = 6.5;
const TRAIL_MS = 900;
const FRAME_MS = 1000 / 30 - 2;

type Packet = { x: number; y: number; vx: number; vy: number; color: string; trail: { c: number; r: number; t: number }[]; lastCell: number };

function smoothstep(a: number, b: number, x: number) {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

function drawEnvelope(ctx: CanvasRenderingContext2D, x: number, y: number, scale = 1) {
  const w = ENV_W * scale;
  const h = ENV_H * scale;
  ctx.strokeRect(x - w / 2, y - h / 2, w, h);
  ctx.beginPath();
  ctx.moveTo(x - w / 2, y - h / 2);
  ctx.lineTo(x, y + h * 0.08);
  ctx.lineTo(x + w / 2, y - h / 2);
  ctx.stroke();
}

export function SendField({
  originX = 0.5,
  originY = 0.5,
  clearRadius = 0.22,
  className,
}: {
  originX?: number;
  originY?: number;
  clearRadius?: number;
  className?: string;
}) {
  const ref = React.useRef<HTMLCanvasElement>(null);
  const reduce = useReducedMotion();

  React.useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const colors = readTones();
    let width = 0;
    let height = 0;
    let cols = 0;
    let rows = 0;
    let dpr = 1;
    let base: HTMLCanvasElement | null = null;
    let raf = 0;
    let last = performance.now();
    let spawnAcc = 0;
    const packets: Packet[] = [];

    const cellX = (c: number) => c * CELL_W + CELL_W / 2 + (width % CELL_W) / 2;
    const cellY = (r: number) => r * CELL_H + CELL_H / 2;
    const hash = (a: number, b: number) => {
      const x = Math.sin(a * 127.1 + b * 311.7) * 43758.5453;
      return x - Math.floor(x);
    };
    // Denser towards the bottom and on the sides, clear around the symbol and the text.
    const baseAlpha = (c: number, r: number) => {
      if (hash(c, r) < 0.24) return 0;
      const fx = cellX(c) / width;
      const fy = cellY(r) / height;
      const d = Math.hypot((fx - originX) * (width / Math.max(height, 1)), fy - originY);
      const away = smoothstep(clearRadius, clearRadius + 0.25, d);
      const column = 0.45 + 0.9 * Math.pow(hash(c, 7), 2.2);
      return Math.min(0.5, (0.04 + 0.36 * away * (0.4 + 0.6 * fy)) * column);
    };
    const buildBase = () => {
      base = null;
      // Hidden panel (small screens): nothing to draw.
      if (width < 1 || height < 1) return;
      base = document.createElement("canvas");
      base.width = Math.ceil(width * dpr);
      base.height = Math.ceil(height * dpr);
      const b = base.getContext("2d");
      if (!b) return;
      b.scale(dpr, dpr);
      b.lineWidth = 1;
      for (let r = 0; r < rows; r++)
        for (let c = 0; c < cols; c++) {
          const a = baseAlpha(c, r);
          if (a < 0.05) continue;
          b.strokeStyle = `rgba(160,192,255,${a})`;
          drawEnvelope(b, cellX(c), cellY(r));
        }
    };
    const spawn = () => {
      const angle = Math.random() * Math.PI * 2;
      const speed = 0.22 + Math.random() * 0.28;
      packets.push({
        x: originX * width,
        y: originY * height,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        color: colors[Math.floor(Math.random() * colors.length)] ?? "#fff",
        trail: [],
        lastCell: -1,
      });
    };
    const step = (now: number, dt: number) => {
      spawnAcc += dt;
      while (spawnAcc > 220) {
        spawnAcc -= 220;
        if (packets.length < 18) spawn();
      }
      for (let i = packets.length - 1; i >= 0; i--) {
        const p = packets[i];
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        const c = Math.round((p.x - CELL_W / 2 - (width % CELL_W) / 2) / CELL_W);
        const r = Math.round((p.y - CELL_H / 2) / CELL_H);
        const id = r * 10000 + c;
        const d = Math.hypot(p.x / width - originX, p.y / height - originY);
        if (id !== p.lastCell && d > clearRadius * 0.9) {
          p.lastCell = id;
          p.trail.push({ c, r, t: now });
        }
        while (p.trail.length && now - p.trail[0].t > TRAIL_MS) p.trail.shift();
        const out = p.x < -40 || p.x > width + 40 || p.y < -40 || p.y > height + 40;
        if (out && p.trail.length === 0) packets.splice(i, 1);
      }
    };
    const drawFrame = (now: number) => {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      if (base && base.width > 0 && base.height > 0) ctx.drawImage(base, 0, 0, width, height);
      ctx.lineWidth = 1.2;
      for (const p of packets)
        for (const cell of p.trail) {
          if (cell.c < 0 || cell.c >= cols || cell.r < 0 || cell.r >= rows) continue;
          const k = 1 - (now - cell.t) / TRAIL_MS;
          if (k <= 0) continue;
          ctx.globalAlpha = k * k;
          ctx.strokeStyle = k > 0.82 ? "#ffffff" : p.color;
          drawEnvelope(ctx, cellX(cell.c), cellY(cell.r), k > 0.82 ? 1.15 : 1);
        }
      ctx.globalAlpha = 1;
    };
    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      width = rect.width;
      height = rect.height;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.ceil(width * dpr);
      canvas.height = Math.ceil(height * dpr);
      cols = Math.ceil(width / CELL_W);
      rows = Math.ceil(height / CELL_H);
      buildBase();
      drawFrame(performance.now());
    };
    const loop = (now: number) => {
      if (now - last >= FRAME_MS && width > 0 && height > 0) {
        const dt = Math.min(48, now - last);
        last = now;
        step(now, dt);
        drawFrame(now);
      }
      raf = requestAnimationFrame(loop);
    };

    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);
    if (reduce) {
      const now = performance.now();
      for (let i = 0; i < 12; i++) spawn();
      for (let k = 0; k < 40; k++) step(now + k * 30, 30);
      drawFrame(now + 40 * 30);
    } else {
      // Hidden tab: the browser suspends requestAnimationFrame on its own.
      raf = requestAnimationFrame(loop);
    }
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [reduce, originX, originY, clearRadius]);

  return <canvas ref={ref} className={className} aria-hidden="true" />;
}
