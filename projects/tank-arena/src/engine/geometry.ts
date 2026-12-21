import type { WallSegment } from "../shared/types.js";

export const EPS = 1e-6;

export function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function normalizeAngle(a: number): number {
  let r = a % (Math.PI * 2);
  if (r > Math.PI) r -= Math.PI * 2;
  if (r < -Math.PI) r += Math.PI * 2;
  return r;
}

export function closestPointOnSegment(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): { x: number; y: number; distSq: number } {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < EPS) {
    const ex = px - x1;
    const ey = py - y1;
    return { x: x1, y: y1, distSq: ex * ex + ey * ey };
  }
  const t = clamp(((px - x1) * dx + (py - y1) * dy) / lenSq, 0, 1);
  const cx = x1 + t * dx;
  const cy = y1 + t * dy;
  const ex = px - cx;
  const ey = py - cy;
  return { x: cx, y: cy, distSq: ex * ex + ey * ey };
}

/**
 * Exact 2D ray-segment intersection for segment P -> P + D against wall segment AB.
 * Returns normalized parameter t in [0, 1] along D and unit normal pointing toward P.
 */
export function intersectRaySegment(
  px: number,
  py: number,
  dx: number,
  dy: number,
  wall: WallSegment
): { t: number; nx: number; ny: number; hx: number; hy: number } | null {
  const wx = wall.x2 - wall.x1;
  const wy = wall.y2 - wall.y1;
  const denom = dx * wy - dy * wx;
  if (Math.abs(denom) < EPS) return null;

  const qpx = wall.x1 - px;
  const qpy = wall.y1 - py;
  const t = (qpx * wy - qpy * wx) / denom;
  const u = (qpx * dy - qpy * dx) / denom;

  if (t < 0 || t > 1 || u < -EPS || u > 1 + EPS) return null;

  const wLen = Math.hypot(wx, wy);
  if (wLen < EPS) return null;
  let nx = -wy / wLen;
  let ny = wx / wLen;
  if (nx * dx + ny * dy > 0) {
    nx = -nx;
    ny = -ny;
  }
  return { t, nx, ny, hx: px + dx * t, hy: py + dy * t };
}

/** First t in [0, 1] at which segment P -> P + D touches the circle (0 when P is inside it), or null. */
export function intersectSegmentCircle(
  px: number,
  py: number,
  dx: number,
  dy: number,
  cx: number,
  cy: number,
  r: number
): number | null {
  const fx = px - cx;
  const fy = py - cy;
  const a = dx * dx + dy * dy;
  if (a < EPS) return fx * fx + fy * fy <= r * r ? 0 : null;
  const b = 2 * (fx * dx + fy * dy);
  const c = fx * fx + fy * fy - r * r;
  if (c <= 0) return 0;
  const disc = b * b - 4 * a * c;
  if (disc < 0) return null;
  const s = Math.sqrt(disc);
  const t1 = (-b - s) / (2 * a);
  if (t1 >= 0 && t1 <= 1) return t1;
  const t2 = (-b + s) / (2 * a);
  if (t2 >= 0 && t2 <= 1) return t2;
  return null;
}
