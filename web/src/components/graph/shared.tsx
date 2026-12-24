import * as React from "react";
import type { GraphAxis, GraphState } from "../../lib/graph-api";
import { locale } from "../../i18n";

// Small pieces shared by the graph, the table and the detail card.

// Color of a value rank (static classes for Tailwind).
const DOT = [
  "bg-graph-1",
  "bg-graph-2",
  "bg-graph-3",
  "bg-graph-4",
  "bg-graph-5",
  "bg-graph-6",
  "bg-graph-7",
  "bg-graph-8",
  "bg-graph-9",
  "bg-graph-10",
  "bg-graph-11",
  "bg-graph-12",
];
export const dotClass = (rank: number) => (rank < 0 ? "bg-graph-unknown" : DOT[rank % DOT.length]);

export function readPalette(): { palette: string[]; unknown: string; link: string; core: string } {
  const css = getComputedStyle(document.documentElement);
  const get = (name: string) => css.getPropertyValue(name).trim();
  return { palette: DOT.map((_, k) => get(`--graph-${k + 1}`)), unknown: get("--graph-unknown"), link: get("--graph-link"), core: get("--graph-core") };
}

export function usePrefersReducedMotion(): boolean {
  const [v, setV] = React.useState(() => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  React.useEffect(() => {
    const m = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!m) return;
    const on = () => setV(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return v;
}

export function useNarrow(px = 768): boolean {
  const [v, setV] = React.useState(() => typeof window !== "undefined" && window.innerWidth < px);
  React.useEffect(() => {
    const on = () => setV(window.innerWidth < px);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, [px]);
  return v;
}

export function decodeBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export const axisById = (state: GraphState, id: string | null | undefined): GraphAxis | undefined => (id ? state.axes.find((a) => a.id === id) : undefined);

// Display rank of a value in its axis (server order: frequency or bucket order).
export const rankOf = (axis: GraphAxis, index: number) => axis.values.findIndex((v) => v.index === index);

// Typography of AI texts: non-breaking spaces inside quotes and before colons, semicolons,
// exclamation and question marks, and between a number and "%" (no lone "«" or "»" at the start of a line).
// Languages: French only (other languages have no space before punctuation).
export function typo(text: string): string {
  if (!locale.startsWith("fr")) return text;
  return text
    .replace(/«\s+/g, "«\u00a0") // i18n-ignore
    .replace(/\s+»/g, "\u00a0»") // i18n-ignore
    .replace(/\s+([:;!?%])/g, "\u00a0$1");
}
