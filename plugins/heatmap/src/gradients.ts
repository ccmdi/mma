import type { Gradient, GradientStop, RGB } from "mma-plugin-types";

const { evenStops } = MMA;

export const DEFAULT_GRADIENT_ID = "classic";

/** A gradient a map carries, as stored: 1.1 kept bare colours at implicit even spacing. */
export function normalizeGradient(g: Gradient): Gradient {
  const raw: unknown[] = Array.isArray(g.stops) ? g.stops : [];
  if (raw.length > 0 && Array.isArray(raw[0])) return { ...g, stops: evenStops(raw as RGB[]) };
  const stops = (raw as GradientStop[])
    .filter((s) => s && Array.isArray(s.color))
    .map((s) => ({
      color: [...s.color] as RGB,
      pos: Math.min(1, Math.max(0, Number(s.pos) || 0)),
    }))
    .sort((a, b) => a.pos - b.pos);
  return { ...g, stops };
}
