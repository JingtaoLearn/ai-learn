import type { WallSegment } from "../../../src/shared/types";
import { intersectRaySegment } from "../../../src/engine/geometry";

interface Shell {
  id: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
}

/**
 * Shells between two frames. One still flying in the next frame moves straight there (a bounce keeps both ends on
 * the same side of the wall); one gone by then stops where it ended, at the first wall or tank on its path.
 */
export function shellsBetween<S extends Shell>(
  now: readonly S[], next: readonly Shell[], alpha: number, dt: number,
  walls: readonly WallSegment[], tanks: ReadonlyArray<{ x: number; y: number }>, reach: number
): S[] {
  const ahead = new Map(next.map((s) => [s.id, s]));
  return now.map((s) => {
    const n = ahead.get(s.id);
    if (n) return { ...s, x: s.x + (n.x - s.x) * alpha, y: s.y + (n.y - s.y) * alpha };
    const dx = s.vx * dt;
    const dy = s.vy * dt;
    const t = Math.min(alpha, stopAt(s.x, s.y, dx, dy, walls, tanks, reach));
    return { ...s, x: s.x + dx * t, y: s.y + dy * t };
  });
}

function stopAt(
  x: number, y: number, dx: number, dy: number, walls: readonly WallSegment[], tanks: ReadonlyArray<{ x: number; y: number }>, reach: number
): number {
  let t = 1;
  for (const w of walls) {
    const hit = intersectRaySegment(x, y, dx, dy, w);
    if (hit && hit.t < t) t = hit.t;
  }
  const a = dx * dx + dy * dy;
  if (a === 0) return t;
  for (const k of tanks) {
    const fx = x - k.x;
    const fy = y - k.y;
    const c = fx * fx + fy * fy - reach * reach;
    if (c <= 0) continue;
    const b = 2 * (fx * dx + fy * dy);
    const disc = b * b - 4 * a * c;
    if (disc < 0) continue;
    const hitT = (-b - Math.sqrt(disc)) / (2 * a);
    if (hitT >= 0 && hitT < t) t = hitT;
  }
  return t;
}
