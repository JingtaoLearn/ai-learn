import type { WallSegment } from "../../../src/shared/types";
import { intersectRaySegment } from "../../../src/engine/geometry";

interface Point {
  x: number;
  y: number;
}

interface Shell extends Point {
  id: number;
  vx: number;
  vy: number;
}

interface Bounce extends Point {
  type: "bounce";
  shellId: number;
}

type StepEvent = { type: string } | Bounce;

/** A shell drawn between frames, with the wall bounces of this step it already passed (for its tracer). */
export type ShellBetween<S> = S & { via: Point[] };

const bouncesOf = (events: readonly StepEvent[], id: number): Point[] =>
  events.flatMap((e) => (e.type === "bounce" && (e as Bounce).shellId === id ? [{ x: (e as Bounce).x, y: (e as Bounce).y }] : []));

/**
 * Shells between two frames, moving at constant speed through the step's wall bounces (`events`: the next frame's)
 * so a ricochet touches its wall. One gone by the next frame stops where it ended, at the first wall or tank hit.
 */
export function shellsBetween<S extends Shell>(
  now: readonly S[], next: readonly Shell[], alpha: number, dt: number,
  walls: readonly WallSegment[], tanks: readonly Point[], reach: number, events: readonly StepEvent[] = []
): Array<ShellBetween<S>> {
  const ahead = new Map(next.map((s) => [s.id, s]));
  return now.map((s) => {
    const hits = bouncesOf(events, s.id);
    const path: Point[] = [{ x: s.x, y: s.y }, ...hits];
    const n = ahead.get(s.id);
    let travelled: number;
    if (n) {
      path.push({ x: n.x, y: n.y });
      travelled = alpha * lengthOf(path);
    } else {
      const step = Math.hypot(s.vx, s.vy) * dt;
      path.push(endOf(path, s, step - lengthOf(path), walls, tanks, reach));
      travelled = Math.min(alpha * step, lengthOf(path));
    }
    const at = pointAlong(path, travelled);
    return { ...s, x: at.x, y: at.y, via: hits.slice(0, at.passed) };
  });
}

/**
 * A shell's tracer, oldest first: its positions in frames `from`..`to` with the bounces between them, then the
 * bounces it passed in the current step and where it is drawn. `seen` drops frames a team's view did not see it in,
 * and a bounce is kept only when the shell was seen on both sides of it.
 */
export function shellTrail<F extends { shells: readonly Shell[]; events: readonly StepEvent[] }>(
  frames: readonly F[], from: number, to: number, head: ShellBetween<Shell>,
  seen?: (f: F, s: F["shells"][number]) => boolean
): Point[] {
  const pts: Point[] = [];
  let seenBefore = false;
  for (let fi = Math.max(0, from); fi <= to; fi++) {
    const f = frames[fi];
    const s = f?.shells.find((x) => x.id === head.id);
    const ok = s !== undefined && (!seen || seen(f, s));
    if (ok && seenBefore) pts.push(...bouncesOf(f.events, head.id));
    if (ok) pts.push({ x: s.x, y: s.y });
    seenBefore = ok;
  }
  return [...pts, ...head.via, { x: head.x, y: head.y }];
}

/** Where a shell gone by the next frame ended: `left` px on from its last bounce (or start), up to a wall or tank. */
function endOf(
  path: readonly Point[], s: Shell, left: number, walls: readonly WallSegment[], tanks: readonly Point[], reach: number
): Point {
  const from = path[path.length - 1];
  let x = from.x;
  let y = from.y;
  let dx = s.vx;
  let dy = s.vy;
  if (path.length > 1) {
    // Leave the wall as the engine does: reflected, 0.25 px off its face.
    const prev = path[path.length - 2];
    const wall = wallAt(from, walls);
    if (!wall || left <= 0) return from;
    const wl = Math.hypot(wall.x2 - wall.x1, wall.y2 - wall.y1);
    let nx = -(wall.y2 - wall.y1) / wl;
    let ny = (wall.x2 - wall.x1) / wl;
    if ((prev.x - from.x) * nx + (prev.y - from.y) * ny < 0) {
      nx = -nx;
      ny = -ny;
    }
    const ux = from.x - prev.x;
    const uy = from.y - prev.y;
    const dot = ux * nx + uy * ny;
    dx = ux - 2 * dot * nx;
    dy = uy - 2 * dot * ny;
    x += nx * 0.25;
    y += ny * 0.25;
  }
  const speed = Math.hypot(dx, dy);
  if (speed === 0 || left <= 0) return from;
  dx *= left / speed;
  dy *= left / speed;
  const t = stopAt(x, y, dx, dy, walls, tanks, reach);
  return { x: x + dx * t, y: y + dy * t };
}

/** The wall a bounce point lies on (within 1 px, as events are rounded), if any. */
function wallAt(p: Point, walls: readonly WallSegment[]): WallSegment | null {
  let best: WallSegment | null = null;
  let bestD = 1;
  for (const w of walls) {
    const wx = w.x2 - w.x1;
    const wy = w.y2 - w.y1;
    const l2 = wx * wx + wy * wy;
    const u = l2 > 0 ? Math.max(0, Math.min(1, ((p.x - w.x1) * wx + (p.y - w.y1) * wy) / l2)) : 0;
    const d = Math.hypot(p.x - (w.x1 + wx * u), p.y - (w.y1 + wy * u));
    if (d <= bestD) {
      best = w;
      bestD = d;
    }
  }
  return best;
}

function lengthOf(path: readonly Point[]): number {
  let sum = 0;
  for (let i = 1; i < path.length; i++) sum += Math.hypot(path[i].x - path[i - 1].x, path[i].y - path[i - 1].y);
  return sum;
}

/** The point `d` along the path, and how many of its inner points lie behind it. */
function pointAlong(path: readonly Point[], d: number): Point & { passed: number } {
  for (let i = 0; i + 1 < path.length; i++) {
    const a = path[i];
    const b = path[i + 1];
    const seg = Math.hypot(b.x - a.x, b.y - a.y);
    if (d <= seg || i + 2 === path.length) {
      const t = seg > 0 ? Math.max(0, Math.min(1, d / seg)) : 0;
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, passed: i };
    }
    d -= seg;
  }
  return { x: path[0].x, y: path[0].y, passed: 0 };
}

function stopAt(
  x: number, y: number, dx: number, dy: number, walls: readonly WallSegment[], tanks: readonly Point[], reach: number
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
