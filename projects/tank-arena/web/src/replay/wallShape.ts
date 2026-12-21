import type { WallSegment } from "../../../src/shared/types";

interface Point {
  x: number;
  y: number;
}

type PathSink = Pick<CanvasPath, "moveTo" | "lineTo" | "arc" | "closePath">;

/** Wall ends shared by two or more walls. Every other end is free: shells pass right past it. */
export function wallJoints(walls: readonly WallSegment[]): Point[] {
  const ends = new Map<string, Point & { n: number }>();
  for (const w of walls) {
    for (const [x, y] of [[w.x1, w.y1], [w.x2, w.y2]]) {
      const key = `${x},${y}`;
      const end = ends.get(key);
      if (end) end.n++;
      else ends.set(key, { x, y, n: 1 });
    }
  }
  return [...ends.values()].filter((e) => e.n > 1).map(({ x, y }) => ({ x, y }));
}

/**
 * Adds the walls at half-width `h` to the path: flat at free ends, where the engine's wall (a bare segment for
 * shells) stops, and round where walls meet. All pieces wind the same way, so one nonzero fill paints their union
 * once, even in a translucent colour.
 */
export function traceWalls(
  path: PathSink, walls: readonly WallSegment[], joints: readonly Point[], h: number, ox = 0, oy = 0
): void {
  for (const w of walls) {
    const len = Math.hypot(w.x2 - w.x1, w.y2 - w.y1);
    if (len === 0) continue;
    const nx = (-(w.y2 - w.y1) / len) * h;
    const ny = ((w.x2 - w.x1) / len) * h;
    path.moveTo(w.x1 - nx + ox, w.y1 - ny + oy);
    path.lineTo(w.x2 - nx + ox, w.y2 - ny + oy);
    path.lineTo(w.x2 + nx + ox, w.y2 + ny + oy);
    path.lineTo(w.x1 + nx + ox, w.y1 + ny + oy);
    path.closePath();
  }
  for (const p of joints) {
    path.moveTo(p.x + h + ox, p.y + oy);
    path.arc(p.x + ox, p.y + oy, h, 0, Math.PI * 2);
    path.closePath();
  }
}

/** Beveled steel walls (shadow, steel, highlight kept on the steel) of the engine's `wallThickness`. */
export function drawWalls(ctx: CanvasRenderingContext2D, walls: readonly WallSegment[], thickness: number): void {
  const joints = wallJoints(walls);
  ctx.fillStyle = "rgba(0, 0, 0, 0.55)";
  ctx.beginPath();
  traceWalls(ctx, walls, joints, (thickness + 4) / 2, 2.5, 3);
  ctx.fill();
  ctx.save();
  ctx.fillStyle = "#5b646f";
  ctx.beginPath();
  traceWalls(ctx, walls, joints, (thickness + 1.5) / 2);
  ctx.fill();
  ctx.clip();
  ctx.fillStyle = "#cfd7df";
  ctx.beginPath();
  traceWalls(ctx, walls, joints, Math.max(2, thickness - 2.4) / 2, -0.6, -0.6);
  ctx.fill();
  ctx.restore();
}
