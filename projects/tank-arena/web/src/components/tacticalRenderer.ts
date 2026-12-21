import type { MatchReplay, TacticalEvent, TacticalReplayFrame, TacticalSmoke, WallSegment } from "../../../src/shared/types";
import { intersectRaySegment } from "../../../src/engine/physics";
import { smokeClearOfSight, wallsClearOfSight } from "../../../src/engine/tacticalFog";
import { fitCanvasText } from "../format";

export type ViewMode = "god" | "team0" | "team1";

export interface TacticalRenderOptions {
  viewMode: ViewMode;
  showGodVisionOverlay?: boolean;
  compact?: boolean;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpAngle(a: number, b: number, t: number): number {
  let diff = b - a;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  return a + diff * t;
}

/** Evenly spread rays per tank; wall ends and smoke edges get rays of their own, so corners stay sharp. */
const VISION_RAYS = 180;

type SmokeDisk = Pick<TacticalSmoke, "x" | "y" | "radius">;

function distanceToSegment(px: number, py: number, w: WallSegment): number {
  const dx = w.x2 - w.x1;
  const dy = w.y2 - w.y1;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq > 0 ? Math.max(0, Math.min(1, ((px - w.x1) * dx + (py - w.y1) * dy) / lenSq)) : 0;
  return Math.hypot(px - (w.x1 + t * dx), py - (w.y1 + t * dy));
}

/** Fraction along (dx, dy) where the ray first comes within the disk, or null if it never does. */
function rayDiskEntry(x: number, y: number, dx: number, dy: number, s: SmokeDisk): number | null {
  const fx = x - s.x;
  const fy = y - s.y;
  const a = dx * dx + dy * dy;
  const b = 2 * (fx * dx + fy * dy);
  const c = fx * fx + fy * fy - s.radius * s.radius;
  const disc = b * b - 4 * a * c;
  if (disc < 0) return null;
  const t = (-b - Math.sqrt(disc)) / (2 * a);
  return t >= 0 && t <= 1 ? t : c <= 0 ? 0 : null;
}

/**
 * The ground one tank sees, as a flat [x, y, ...] polygon: rays out to `radius`, stopped by walls and by smoke as
 * sight lines are (a disk only blocks from rules revision 2 on, and then from inside too). Polygons of one team
 * share their winding, so filling them in one path with the nonzero rule draws their union.
 */
export function visionPolygon(
  x: number, y: number, radius: number, walls: readonly WallSegment[], smokes: readonly SmokeDisk[], rulesRevision: number
): number[] {
  const disks = rulesRevision >= 2 ? smokes.filter((s) => Math.hypot(s.x - x, s.y - y) - s.radius <= radius) : [];
  if (disks.some((s) => Math.hypot(s.x - x, s.y - y) <= s.radius)) return [];
  const near = walls.filter((w) => distanceToSegment(x, y, w) <= radius);
  const angles: number[] = [];
  for (let k = 0; k < VISION_RAYS; k++) angles.push((k / VISION_RAYS) * Math.PI * 2 - Math.PI);
  for (const w of near) {
    for (const [px, py] of [[w.x1, w.y1], [w.x2, w.y2]]) {
      const a = Math.atan2(py - y, px - x);
      angles.push(a - 1e-4, a, a + 1e-4);
    }
  }
  for (const s of disks) {
    const centre = Math.atan2(s.y - y, s.x - x);
    const half = Math.asin(Math.min(1, s.radius / Math.hypot(s.x - x, s.y - y)));
    angles.push(centre - half - 1e-4, centre - half, centre + half, centre + half + 1e-4);
  }
  const wrap = (a: number) => (a > Math.PI ? a - Math.PI * 2 : a < -Math.PI ? a + Math.PI * 2 : a);
  const points: number[] = [];
  for (const a of angles.map(wrap).sort((p, q) => p - q)) {
    const dx = Math.cos(a) * radius;
    const dy = Math.sin(a) * radius;
    let t = 1;
    for (const w of near) {
      const hit = intersectRaySegment(x, y, dx, dy, w);
      if (hit && hit.t > 0.001 && hit.t < t) t = hit.t;
    }
    for (const s of disks) {
      const entry = rayDiskEntry(x, y, dx, dy, s);
      if (entry !== null && entry < t) t = entry;
    }
    points.push(x + dx * t, y + dy * t);
  }
  return points;
}

function traceVision(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, polygons: number[][]): void {
  ctx.beginPath();
  for (const p of polygons) {
    if (p.length < 6) continue;
    ctx.moveTo(p[0], p[1]);
    for (let i = 2; i < p.length; i += 2) ctx.lineTo(p[i], p[i + 1]);
    ctx.closePath();
  }
}

let fogLayer: HTMLCanvasElement | OffscreenCanvas | null = null;

/** A reusable layer at least w × h device pixels, for fog that vision is cut out of. */
function fogCanvas(w: number, h: number): HTMLCanvasElement | OffscreenCanvas | null {
  if (!fogLayer) {
    if (typeof OffscreenCanvas !== "undefined") fogLayer = new OffscreenCanvas(w, h);
    else if (typeof document !== "undefined") fogLayer = document.createElement("canvas");
    else return null;
  }
  if (fogLayer.width !== w || fogLayer.height !== h) {
    fogLayer.width = w;
    fogLayer.height = h;
  }
  return fogLayer;
}

/**
 * Deterministic pseudo-random helper for stable visual details (bush lobes, sparks, smoke puffs).
 */
function seeded01(n: number): number {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
  return x - Math.floor(x);
}

/**
 * High-craft 60 FPS interpolated Tactical Fog 2v2 canvas renderer.
 * Shared across the main replay stage and all 3 synchronized panes in Fullscreen Multi-View.
 */
export function renderTacticalFrame(
  ctx: CanvasRenderingContext2D,
  replay: MatchReplay,
  floatFrame: number,
  options: TacticalRenderOptions
): void {
  const frames = replay.tacticalFrames || [];
  const arena = replay.tacticalArena;
  const rules = replay.tacticalRules;
  if (!arena || !rules || frames.length === 0) return;

  const clampedFloat = Math.max(0, Math.min(floatFrame, frames.length - 1));
  const idx0 = Math.floor(clampedFloat);
  const idx1 = Math.min(frames.length - 1, idx0 + 1);
  const alpha = clampedFloat - idx0;

  const f0: TacticalReplayFrame = frames[idx0];
  const f1: TacticalReplayFrame = frames[idx1];
  const { width, height, cols, rows, cellSize, walls, bushes, depots } = arena;

  const teamIdx: 0 | 1 | null =
    options.viewMode === "team0" ? 0 : options.viewMode === "team1" ? 1 : null;
  const teamView = teamIdx === null ? -1 : teamIdx;
  const exploredSet = teamIdx !== null ? new Set(f0.exploredCells[teamIdx]) : null;
  const visibleSet = teamIdx !== null ? new Set(f0.visibleCells[teamIdx]) : null;
  const revision = replay.tacticalRulesRevision ?? 1;
  // Where each team's live tanks see right now, from their interpolated positions.
  const visionOf = (team: number): number[][] =>
    f0.tanks.flatMap((t0, ti) => {
      const t1 = f1.tanks[ti] || t0;
      if (t0.team !== team || !t0.alive) return [];
      return [visionPolygon(lerp(t0.x, t1.x, alpha), lerp(t0.y, t1.y, alpha), rules.visionRadius, walls, f0.smokes, revision)];
    });
  // What a team saw in a frame: the engine's record when the frame has one, else its visible cells.
  const seesTank = (f: TacticalReplayFrame, id: number, x: number, y: number) =>
    teamIdx !== null && f.spotted ? f.spotted[teamIdx].includes(id) : isCellVisible(x, y);
  const seesShell = (f: TacticalReplayFrame, id: number, x: number, y: number) =>
    teamIdx !== null && f.spottedShells ? f.spottedShells[teamIdx].includes(id) : isCellVisible(x, y);
  // A point in sight of a live tank of the viewed team, by the engine's own sight rules.
  const seesPoint = (x: number, y: number): boolean =>
    f0.tanks.some((a) => a.team === teamView && a.alive && Math.hypot(x - a.x, y - a.y) <= rules.visionRadius &&
      wallsClearOfSight(walls, a.x, a.y, x, y) && smokeClearOfSight(f0.smokes, revision, a.x, a.y, x, y));

  const isCellExplored = (x: number, y: number): boolean => {
    if (!exploredSet) return true;
    const c = Math.max(0, Math.min(cols - 1, Math.floor(x / cellSize)));
    const r = Math.max(0, Math.min(rows - 1, Math.floor(y / cellSize)));
    return exploredSet.has(r * cols + c);
  };

  const isCellVisible = (x: number, y: number): boolean => {
    if (!visibleSet) return true;
    const c = Math.max(0, Math.min(cols - 1, Math.floor(x / cellSize)));
    const r = Math.max(0, Math.min(rows - 1, Math.floor(y / cellSize)));
    return visibleSet.has(r * cols + c);
  };

  // 1. Tactical terrain base (rich dark military slate with radial vignette)
  const bgGrad = ctx.createRadialGradient(
    width * 0.5,
    height * 0.5,
    width * 0.12,
    width * 0.5,
    height * 0.5,
    width * 0.72
  );
  bgGrad.addColorStop(0, "#232a27");
  bgGrad.addColorStop(1, "#161b1d");
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, width, height);

  // Subtle checkerboard ground elevation texture + tactical grid lines
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if ((r + c) % 2 === 0) {
        ctx.fillStyle = "rgba(255, 255, 255, 0.018)";
        ctx.fillRect(c * cellSize, r * cellSize, cellSize, cellSize);
      }
    }
  }

  ctx.strokeStyle = "rgba(180, 200, 190, 0.065)";
  ctx.lineWidth = 1;
  for (let x = cellSize; x < width; x += cellSize) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
    ctx.stroke();
  }
  for (let y = cellSize; y < height; y += cellSize) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.stroke();
  }

  // Subtle sector coordinate labels (A1..L8) along top/left edges
  if (!options.compact) {
    ctx.fillStyle = "rgba(195, 210, 200, 0.22)";
    ctx.font = "600 10px JetBrains Mono, monospace";
    ctx.textAlign = "left";
    for (let c = 0; c < cols; c++) {
      ctx.fillText(String.fromCharCode(65 + c), c * cellSize + 6, 13);
    }
    for (let r = 0; r < rows; r++) {
      ctx.fillText(String(r + 1), 5, r * cellSize + 24);
    }
  }

  // 2. God View optional real-time team vision: the ground each team sees, overlapping where both do
  if (teamView === -1 && options.showGodVisionOverlay !== false) {
    const tints: Array<[string, string]> = [
      ["rgba(228, 108, 72, 0.13)", "rgba(228, 108, 72, 0.32)"],
      ["rgba(64, 168, 224, 0.14)", "rgba(64, 168, 224, 0.34)"]
    ];
    for (const team of [0, 1]) {
      traceVision(ctx, visionOf(team));
      ctx.fillStyle = tints[team][0];
      ctx.fill("nonzero");
      ctx.strokeStyle = tints[team][1];
      ctx.lineWidth = 1;
      ctx.stroke();
    }
  }

  // 3. Industrial Ammo Resupply Depots
  for (const d of depots) {
    if (!isCellExplored(d.x, d.y)) continue;
    const isSomeoneReloading = f0.tanks.some(
      (t) => t.alive && t.reloadingProgress > 0 && Math.hypot(t.x - d.x, t.y - d.y) <= d.radius + 4
    );

    ctx.save();
    ctx.translate(d.x, d.y);

    // Ground concrete pad with clear beacon glow
    const pulse = isSomeoneReloading ? 0.5 + 0.5 * Math.sin(clampedFloat * 0.45) : 0;
    const padGrad = ctx.createRadialGradient(0, 0, 4, 0, 0, d.radius + 4);
    padGrad.addColorStop(0, isSomeoneReloading ? "rgba(255, 218, 92, 0.52)" : "rgba(245, 190, 56, 0.30)");
    padGrad.addColorStop(0.75, "rgba(235, 179, 52, 0.16)");
    padGrad.addColorStop(1, "rgba(235, 179, 52, 0.02)");
    ctx.fillStyle = padGrad;
    ctx.beginPath();
    ctx.arc(0, 0, d.radius + pulse * 4, 0, Math.PI * 2);
    ctx.fill();

    // Dashed industrial hazard ring
    ctx.strokeStyle = isSomeoneReloading ? "#ffe484" : "#f5c445";
    ctx.lineWidth = isSomeoneReloading ? 3.2 : 2.3;
    ctx.setLineDash([7, 4]);
    ctx.beginPath();
    ctx.arc(0, 0, d.radius - 1, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);

    // Stylized ammo crate icon in center
    ctx.fillStyle = "rgba(32, 24, 10, 0.9)";
    ctx.strokeStyle = "#ffd966";
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.roundRect(-15, -11, 30, 20, 4);
    ctx.fill();
    ctx.stroke();

    // 3 miniature brass shells inside crate
    ctx.fillStyle = "#ffe37a";
    for (const sx of [-7, 0, 7]) {
      ctx.fillRect(sx - 1.7, -6, 3.4, 10);
    }

    ctx.fillStyle = "#fff0b3";
    ctx.font = "800 9.5px JetBrains Mono, monospace";
    ctx.textAlign = "center";
    ctx.fillText("AMMO+", 0, 21);
    ctx.restore();
  }

  // 4. Persistent faint tank tread marks (last 22 ticks for grounded physical motion)
  const treadStart = Math.max(0, idx0 - 22);
  for (let fi = treadStart; fi < idx0; fi++) {
    const tf = frames[fi];
    const tfNext = frames[fi + 1];
    if (!tf || !tfNext) continue;
    const fade = ((fi - treadStart) / 22) * 0.24;
    ctx.strokeStyle = `rgba(10, 12, 12, ${fade.toFixed(3)})`;
    ctx.lineWidth = 3.2;
    for (let ti = 0; ti < tf.tanks.length; ti++) {
      const a = tf.tanks[ti];
      const b = tfNext.tanks[ti];
      if (!a || !b || !a.alive || !b.alive) continue;
      if (Math.hypot(b.x - a.x, b.y - a.y) < 0.8) continue;
      if (teamView >= 0 && a.team !== teamView && !seesTank(tf, a.id, a.x, a.y)) continue;
      const nx = -Math.sin(a.hullAngle) * 8.5;
      const ny = Math.cos(a.hullAngle) * 8.5;
      ctx.beginPath();
      ctx.moveTo(a.x + nx, a.y + ny);
      ctx.lineTo(b.x + nx, b.y + ny);
      ctx.moveTo(a.x - nx, a.y - ny);
      ctx.lineTo(b.x - nx, b.y - ny);
      ctx.stroke();
    }
  }

  // 5. Layered organic woodland Concealment Bushes (drawn below tanks or semi-translucent over so tanks stay readable)
  for (const b of bushes) {
    if (!isCellExplored(b.x, b.y)) continue;
    ctx.save();
    ctx.translate(b.x, b.y);

    // Ground shadow
    ctx.fillStyle = "rgba(6, 14, 9, 0.38)";
    ctx.beginPath();
    ctx.arc(3, 4, b.radius + 1, 0, Math.PI * 2);
    ctx.fill();

    // Base canopy disc
    const canopyGrad = ctx.createRadialGradient(-6, -6, 4, 0, 0, b.radius);
    canopyGrad.addColorStop(0, "rgba(74, 168, 92, 0.44)");
    canopyGrad.addColorStop(0.7, "rgba(42, 118, 62, 0.40)");
    canopyGrad.addColorStop(1, "rgba(24, 72, 38, 0.28)");
    ctx.fillStyle = canopyGrad;
    ctx.beginPath();
    ctx.arc(0, 0, b.radius, 0, Math.PI * 2);
    ctx.fill();

    // Deterministic organic foliage puffs
    for (let k = 0; k < 7; k++) {
      const ang = (k / 7) * Math.PI * 2 + seeded01(b.id * 17 + k) * 0.5;
      const dist = b.radius * (0.28 + seeded01(b.id * 31 + k) * 0.32);
      const pr = b.radius * (0.36 + seeded01(b.id * 53 + k) * 0.16);
      ctx.fillStyle = k % 2 === 0 ? "rgba(86, 184, 102, 0.32)" : "rgba(48, 134, 68, 0.34)";
      ctx.beginPath();
      ctx.arc(Math.cos(ang) * dist, Math.sin(ang) * dist, pr, 0, Math.PI * 2);
      ctx.fill();
    }

    // Subtle crisp dashed concealment perimeter
    ctx.strokeStyle = "rgba(128, 224, 144, 0.55)";
    ctx.lineWidth = 1.4;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.arc(0, 0, b.radius, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
  }

  // 6. Shrinking Safe Zone (animated diagonal red hazard stripes outside safe zone)
  const sz = {
    minX: lerp(f0.safeZone.minX, f1.safeZone.minX, alpha),
    minY: lerp(f0.safeZone.minY, f1.safeZone.minY, alpha),
    maxX: lerp(f0.safeZone.maxX, f1.safeZone.maxX, alpha),
    maxY: lerp(f0.safeZone.maxY, f1.safeZone.maxY, alpha)
  };
  if (sz.minX > 0.5 || sz.minY > 0.5) {
    ctx.save();
    ctx.fillStyle = "rgba(218, 42, 42, 0.22)";
    ctx.fillRect(0, 0, width, sz.minY);
    ctx.fillRect(0, sz.maxY, width, height - sz.maxY);
    ctx.fillRect(0, sz.minY, sz.minX, sz.maxY - sz.minY);
    ctx.fillRect(sz.maxX, sz.minY, width - sz.maxX, sz.maxY - sz.minY);

    ctx.strokeStyle = "rgba(255, 86, 74, 0.92)";
    ctx.lineWidth = 2.8;
    ctx.shadowColor = "rgba(255, 64, 52, 0.7)";
    ctx.shadowBlur = 10;
    ctx.setLineDash([10, 6]);
    ctx.lineDashOffset = -(clampedFloat * 1.8);
    ctx.strokeRect(sz.minX, sz.minY, sz.maxX - sz.minX, sz.maxY - sz.minY);
    ctx.setLineDash([]);
    ctx.restore();
  }

  // 7. 3D-Beveled Steel Walls (shadow + steel casing + bright metallic highlight)
  const visibleWalls = walls.filter((w) => {
    if (!exploredSet) return true;
    const mx = (w.x1 + w.x2) * 0.5;
    const my = (w.y1 + w.y2) * 0.5;
    return (
      isCellExplored(mx - 6, my - 6) ||
      isCellExplored(mx + 6, my + 6) ||
      isCellExplored(mx - 6, my + 6) ||
      isCellExplored(mx + 6, my - 6)
    );
  });

  // Drop shadow layer
  ctx.lineCap = "round";
  ctx.strokeStyle = "rgba(0, 0, 0, 0.55)";
  ctx.lineWidth = rules.wallThickness + 4;
  ctx.beginPath();
  for (const w of visibleWalls) {
    ctx.moveTo(w.x1 + 2.5, w.y1 + 3);
    ctx.lineTo(w.x2 + 2.5, w.y2 + 3);
  }
  ctx.stroke();

  // Dark steel core
  ctx.strokeStyle = "#5b646f";
  ctx.lineWidth = rules.wallThickness + 1.5;
  ctx.beginPath();
  for (const w of visibleWalls) {
    ctx.moveTo(w.x1, w.y1);
    ctx.lineTo(w.x2, w.y2);
  }
  ctx.stroke();

  // Metallic highlight bevel
  ctx.strokeStyle = "#cfd7df";
  ctx.lineWidth = Math.max(2, rules.wallThickness - 2.4);
  ctx.beginPath();
  for (const w of visibleWalls) {
    ctx.moveTo(w.x1 - 0.6, w.y1 - 0.6);
    ctx.lineTo(w.x2 - 0.6, w.y2 - 0.6);
  }
  ctx.stroke();

  // 8. Sound Pings (multi-ring tactical radar sonar waves)
  for (const ping of f0.soundPings) {
    if (teamView >= 0 && ping.targetTeam !== teamView) continue;
    const age = Math.max(0, clampedFloat - ping.tick);
    const normAge = Math.min(1, age / 13);
    const pAlpha = Math.max(0.08, 1 - normAge);
    const rgb = ping.kind === "ram" ? "88, 232, 255" : "255, 198, 72";

    ctx.strokeStyle = `rgba(${rgb}, ${pAlpha.toFixed(2)})`;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.arc(ping.x, ping.y, 10 + age * 2.8, 0, Math.PI * 2);
    ctx.stroke();

    if (age > 2.5) {
      ctx.strokeStyle = `rgba(${rgb}, ${(pAlpha * 0.55).toFixed(2)})`;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(ping.x, ping.y, 4 + (age - 2.5) * 2.2, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  // 9. Glowing Tracer Shell Trails (smooth interpolated)
  const lookback = 8;
  const trailStart = Math.max(0, idx0 - lookback);
  const trailMap = new Map<number, Array<{ x: number; y: number; ownerTeam: number }>>();
  for (let fi = trailStart; fi <= idx0; fi++) {
    const f = frames[fi];
    if (!f) continue;
    for (const s of f.shells) {
      if (teamView >= 0 && s.ownerTeam !== teamView && !seesShell(f, s.id, s.x, s.y)) continue;
      if (!trailMap.has(s.id)) trailMap.set(s.id, []);
      trailMap.get(s.id)!.push({ x: s.x, y: s.y, ownerTeam: s.ownerTeam });
    }
  }

  // Interpolated current shell positions
  const f1ShellById = new Map(f1.shells.map((s) => [s.id, s]));
  const interpShells = f0.shells.map((s) => {
    const next = f1ShellById.get(s.id);
    const x = next && Math.hypot(next.x - s.x, next.y - s.y) < 50 ? lerp(s.x, next.x, alpha) : s.x + s.vx * rules.dt * alpha;
    const y = next && Math.hypot(next.x - s.x, next.y - s.y) < 50 ? lerp(s.y, next.y, alpha) : s.y + s.vy * rules.dt * alpha;
    return { ...s, x, y };
  });

  for (const s of interpShells) {
    if (teamView >= 0 && s.ownerTeam !== teamView && !seesShell(f0, s.id, s.x, s.y)) continue;
    const pts = trailMap.get(s.id);
    if (pts && pts.length >= 1) {
      const allPts = [...pts, { x: s.x, y: s.y, ownerTeam: s.ownerTeam }];
      for (let i = 1; i < allPts.length; i++) {
        const frac = i / allPts.length;
        ctx.strokeStyle =
          s.ownerTeam === 0
            ? `rgba(255, 136, 86, ${(frac * 0.72).toFixed(2)})`
            : `rgba(92, 206, 255, ${(frac * 0.72).toFixed(2)})`;
        ctx.lineWidth = 1.2 + frac * 2.6;
        ctx.beginPath();
        ctx.moveTo(allPts[i - 1].x, allPts[i - 1].y);
        ctx.lineTo(allPts[i].x, allPts[i].y);
        ctx.stroke();
      }
    }
  }

  // Track recent firing per tank for barrel recoil & muzzle flash
  const recentFireAge = new Map<number, number>();
  for (let fi = Math.max(0, idx0 - 4); fi <= idx0; fi++) {
    const f = frames[fi];
    if (!f) continue;
    for (const ev of f.events) {
      if (ev.type === "fire") {
        const age = clampedFloat - fi;
        const prev = recentFireAge.get(ev.tankId);
        if (prev === undefined || age < prev) recentFireAge.set(ev.tankId, age);
      }
    }
  }

  // 10. Detailed Armored Tanks (interpolated hull, animated treads, front glacis armor, independent turret, muzzle flash)
  for (let ti = 0; ti < f0.tanks.length; ti++) {
    const t0 = f0.tanks[ti];
    const t1 = f1.tanks[ti] || t0;
    const x = lerp(t0.x, t1.x, alpha);
    const y = lerp(t0.y, t1.y, alpha);
    const hullAngle = lerpAngle(t0.hullAngle, t1.hullAngle, alpha);
    const turretAngle = lerpAngle(t0.turretAngle, t1.turretAngle, alpha);

    if (teamView >= 0 && t0.team !== teamView && t0.alive && !seesTank(f0, t0.id, x, y)) continue;
    if (teamView >= 0 && t0.team !== teamView && !t0.alive && !seesPoint(x, y)) continue;
    const r = rules.tankRadius;

    // Destroyed tank -> charred metal wreck hull
    if (!t0.alive) {
      if (teamView >= 0 && !isCellExplored(x, y)) continue;
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(hullAngle);
      ctx.fillStyle = "#222428";
      ctx.strokeStyle = "#484440";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.roundRect(-r, -r * 0.82, r * 2, r * 1.64, 4);
      ctx.fill();
      ctx.stroke();
      // Scorch cross & broken barrel stub
      ctx.strokeStyle = "rgba(255, 118, 52, 0.45)";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(-7, -7);
      ctx.lineTo(7, 7);
      ctx.moveTo(7, -7);
      ctx.lineTo(-7, 7);
      ctx.stroke();
      ctx.restore();
      continue;
    }

    const bodyLight = t0.team === 0 ? "#e27d5a" : "#4b9ec9";
    const bodyDark = t0.team === 0 ? "#9c4125" : "#1f506e";
    const turretFill = t0.team === 0 ? "#f09978" : "#70bce3";

    // Concealment stealth halo when tank is hidden inside a bush
    if (t0.inBush) {
      ctx.strokeStyle = "rgba(116, 232, 146, 0.65)";
      ctx.lineWidth = 1.8;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.arc(x, y, r + 5, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Stationary depot reload progress arc
    if (t0.reloadingProgress > 0) {
      ctx.strokeStyle = "rgba(255, 214, 92, 0.25)";
      ctx.lineWidth = 3.5;
      ctx.beginPath();
      ctx.arc(x, y, r + 7, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = "#ffd15c";
      ctx.lineWidth = 3.5;
      ctx.beginPath();
      ctx.arc(x, y, r + 7, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * t0.reloadingProgress);
      ctx.stroke();
    }

    // Hull + Caterpillar Treads + Front Glacis Armor Plate + Rear Exhaust Grille
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(hullAngle);

    // Soft ground shadow
    ctx.fillStyle = "rgba(0, 0, 0, 0.45)";
    ctx.beginPath();
    ctx.roundRect(-r - 1, -r * 0.92 + 3, r * 2 + 4, r * 1.84 + 2, 5);
    ctx.fill();

    // Dual armored caterpillar tracks (top & bottom)
    ctx.fillStyle = "#171a1f";
    ctx.fillRect(-r - 1.5, -r * 0.98, r * 2 + 3, 5.2);
    ctx.fillRect(-r - 1.5, r * 0.98 - 5.2, r * 2 + 3, 5.2);

    // Track cleat ribs (animated slightly with frame movement)
    const moveDelta = Math.hypot(t1.x - t0.x, t1.y - t0.y);
    const treadPhase = moveDelta > 0.2 ? (clampedFloat * 2.5) % 5 : 0;
    ctx.fillStyle = "#3a404a";
    for (let tx = -r + treadPhase; tx < r; tx += 5) {
      ctx.fillRect(tx, -r * 0.98 + 0.6, 2, 4);
      ctx.fillRect(tx, r * 0.98 - 4.6, 2, 4);
    }

    // Metallic gradient armored hull
    const hullGrad = ctx.createLinearGradient(-r, -r, r, r);
    hullGrad.addColorStop(0, bodyLight);
    hullGrad.addColorStop(1, bodyDark);
    ctx.fillStyle = hullGrad;
    ctx.strokeStyle = "#0e1116";
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.roundRect(-r, -r * 0.72, r * 2, r * 1.44, 4);
    ctx.fill();
    ctx.stroke();

    // Rear engine deck grille (left side = vulnerable 3-HP rear!)
    ctx.fillStyle = "rgba(15, 18, 22, 0.55)";
    ctx.fillRect(-r + 2.5, -r * 0.45, 5.5, r * 0.9);
    ctx.strokeStyle = "rgba(255,255,255,0.16)";
    ctx.lineWidth = 1;
    for (let gy = -r * 0.35; gy <= r * 0.36; gy += 3) {
      ctx.beginPath();
      ctx.moveTo(-r + 3, gy);
      ctx.lineTo(-r + 7.5, gy);
      ctx.stroke();
    }

    // Reinforced bright gold/steel FRONT GLACIS ARMOR plate (+X edge = 1-HP heavy front!)
    ctx.fillStyle = "#ffe596";
    ctx.fillRect(r - 4, -r * 0.62, 4, r * 1.24);
    ctx.fillStyle = "#101216";
    ctx.fillRect(r - 4.8, -r * 0.62, 1, r * 1.24);
    ctx.restore();

    // Independent Turret + Recoil + Muzzle Flash Cone
    const fireAge = recentFireAge.get(t0.id);
    const recoil = fireAge !== undefined && fireAge < 3 ? (1 - fireAge / 3) * 4.5 : 0;

    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(turretAngle);

    // Cannon barrel + muzzle brake
    const barrelLen = r + 10 - recoil;
    ctx.fillStyle = "#d9dee4";
    ctx.strokeStyle = "#101318";
    ctx.lineWidth = 1.4;
    ctx.fillRect(2 - recoil, -2.5, barrelLen, 5);
    ctx.strokeRect(2 - recoil, -2.5, barrelLen, 5);
    // Muzzle brake tip
    ctx.fillStyle = "#2b313b";
    ctx.fillRect(barrelLen, -3.6, 4.5, 7.2);

    // Fiery muzzle flash burst on shot!
    if (fireAge !== undefined && fireAge < 2.2) {
      const mAlpha = 1 - fireAge / 2.2;
      const flashLen = 14 + fireAge * 4;
      const flashGrad = ctx.createRadialGradient(barrelLen + 5, 0, 1, barrelLen + 8, 0, flashLen);
      flashGrad.addColorStop(0, `rgba(255, 252, 220, ${mAlpha.toFixed(2)})`);
      flashGrad.addColorStop(0.5, `rgba(255, 168, 48, ${(mAlpha * 0.85).toFixed(2)})`);
      flashGrad.addColorStop(1, "rgba(255, 72, 24, 0)");
      ctx.fillStyle = flashGrad;
      ctx.beginPath();
      ctx.moveTo(barrelLen + 4, -3);
      ctx.lineTo(barrelLen + 4 + flashLen, -8);
      ctx.lineTo(barrelLen + 4 + flashLen * 1.15, 0);
      ctx.lineTo(barrelLen + 4 + flashLen, 8);
      ctx.lineTo(barrelLen + 4, 3);
      ctx.closePath();
      ctx.fill();
    }

    // Chamfered hexagonal turret housing
    ctx.fillStyle = turretFill;
    ctx.strokeStyle = "#0e1116";
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(8, -4.5);
    ctx.lineTo(3, -7.5);
    ctx.lineTo(-7.5, -6.5);
    ctx.lineTo(-9, 0);
    ctx.lineTo(-7.5, 6.5);
    ctx.lineTo(3, 7.5);
    ctx.lineTo(8, 4.5);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Commander cupola hatch
    ctx.fillStyle = bodyDark;
    ctx.beginPath();
    ctx.arc(-2, 0, 3.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Clean 3-pip HP bar & Ammo badge
    const barW = 30;
    ctx.fillStyle = "rgba(10, 12, 16, 0.75)";
    ctx.beginPath();
    ctx.roundRect(x - barW / 2 - 2, y - r - 15, barW + 4, 8, 3);
    ctx.fill();
    for (let h = 0; h < rules.maxHp; h++) {
      ctx.fillStyle =
        h < t0.hp ? (t0.hp === 1 ? "#ff6859" : t0.hp === 2 ? "#f2c14e" : "#56dc82") : "rgba(255,255,255,0.16)";
      ctx.fillRect(x - barW / 2 + h * 10.5, y - r - 13, 8.5, 4);
    }

    if (!options.compact) {
      ctx.fillStyle = t0.ammo <= 4 ? "#ff8c6b" : "#f2efe6";
      ctx.font = "700 10px JetBrains Mono, monospace";
      ctx.textAlign = "center";
      ctx.fillText(`T${t0.id} · ${t0.ammo}`, x, y - r - 18);
    }
  }

  // 11. Glowing Shells
  for (const s of interpShells) {
    if (teamView >= 0 && s.ownerTeam !== teamView && !seesShell(f0, s.id, s.x, s.y)) continue;
    ctx.save();
    ctx.shadowColor = s.ownerTeam === 0 ? "#ff7e47" : "#4cc8ff";
    ctx.shadowBlur = 10;
    ctx.fillStyle = "#fff9e6";
    ctx.beginPath();
    ctx.arc(s.x, s.y, rules.shellRadius + 1.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = s.ownerTeam === 0 ? "#e06238" : "#2f95c9";
    ctx.lineWidth = 1.8;
    ctx.stroke();
    ctx.restore();
  }

  // 12. Billowing Multi-Puff 10s Burning Wreck Smoke Clouds (blocks LOS!)
  for (const sm of f0.smokes) {
    if (teamView >= 0 && !isCellExplored(sm.x, sm.y)) continue;
    const lifeFrac = Math.min(1, sm.ttl / rules.wreckSmokeDuration);
    const fadeOut = sm.ttl < 1.5 ? sm.ttl / 1.5 : 1;

    ctx.save();
    ctx.translate(sm.x, sm.y);

    // Outer dark billowing cloud puffs gently drifting
    for (let k = 0; k < 7; k++) {
      const ang = (k / 7) * Math.PI * 2 + clampedFloat * 0.015 * (k % 2 === 0 ? 1 : -1);
      const dist = sm.radius * (0.28 + seeded01(sm.id * 13 + k) * 0.25);
      const pr = sm.radius * (0.46 + seeded01(sm.id * 29 + k) * 0.16);
      const pGrad = ctx.createRadialGradient(
        Math.cos(ang) * dist,
        Math.sin(ang) * dist,
        4,
        Math.cos(ang) * dist,
        Math.sin(ang) * dist,
        pr
      );
      pGrad.addColorStop(0, `rgba(68, 66, 70, ${(0.84 * fadeOut).toFixed(2)})`);
      pGrad.addColorStop(1, "rgba(42, 42, 46, 0)");
      ctx.fillStyle = pGrad;
      ctx.beginPath();
      ctx.arc(Math.cos(ang) * dist, Math.sin(ang) * dist, pr, 0, Math.PI * 2);
      ctx.fill();
    }

    // Glowing burning wreck ember core (strongest right after destruction)
    if (lifeFrac > 0.25) {
      const emberGrad = ctx.createRadialGradient(0, 0, 2, 0, 0, sm.radius * 0.36);
      emberGrad.addColorStop(0, `rgba(255, 138, 42, ${(0.72 * lifeFrac).toFixed(2)})`);
      emberGrad.addColorStop(1, "rgba(255, 72, 24, 0)");
      ctx.fillStyle = emberGrad;
      ctx.beginPath();
      ctx.arc(0, 0, sm.radius * 0.36, 0, Math.PI * 2);
      ctx.fill();
    }

    // Crisp smoke boundary & countdown badge
    ctx.strokeStyle = `rgba(190, 184, 176, ${(0.42 * fadeOut).toFixed(2)})`;
    ctx.lineWidth = 1.4;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.arc(0, 0, sm.radius, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = `rgba(255, 224, 178, ${(0.95 * fadeOut).toFixed(2)})`;
    ctx.font = "700 10px JetBrains Mono, monospace";
    ctx.textAlign = "center";
    ctx.fillText(`SMOKE ${sm.ttl.toFixed(1)}s`, 0, 4);
    ctx.restore();
  }

  // 13. Cinematic Combat VFX & Floating Damage / Reload Popups
  const fxStart = Math.max(0, idx0 - 18);
  for (let fi = fxStart; fi <= idx0; fi++) {
    const f = frames[fi];
    if (!f) continue;
    const age = clampedFloat - fi;
    for (const ev of f.events) {
      drawEventFx(ctx, ev, age, teamView, seesPoint, options.compact);
    }
  }

  // 14. 3-State Fog of War Shroud Overlay (Red/Blue Squad Perspectives)
  if (exploredSet && visibleSet) {
    // Map memory is the engine's explored cells; what the team sees right now is cut out of it at its true shape.
    const scale = Math.max(1, Math.abs(ctx.getTransform().a));
    const layer = fogCanvas(Math.ceil(width * scale), Math.ceil(height * scale));
    const fog = layer ? (layer.getContext("2d") as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null) : null;
    const target = fog ?? ctx;
    if (fog) {
      fog.setTransform(scale, 0, 0, scale, 0, 0);
      fog.clearRect(0, 0, width, height);
    }
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const cellId = r * cols + c;
        if (!fog && visibleSet.has(cellId)) continue;
        const x0 = c * cellSize;
        const y0 = r * cellSize;
        if (exploredSet.has(cellId)) {
          // State 1: Explored permanent memory (cool dimmed veil)
          target.fillStyle = "rgba(10, 15, 22, 0.56)";
          target.fillRect(x0, y0, cellSize, cellSize);
        } else {
          // State 0: Unexplored dark fog shroud
          target.fillStyle = "rgba(6, 9, 14, 0.94)";
          target.fillRect(x0, y0, cellSize, cellSize);
          target.strokeStyle = "rgba(80, 102, 128, 0.08)";
          target.lineWidth = 1;
          target.strokeRect(x0 + 0.5, y0 + 0.5, cellSize - 1, cellSize - 1);
        }
      }
    }
    if (fog && layer) {
      fog.globalCompositeOperation = "destination-out";
      traceVision(fog, visionOf(teamView));
      fog.fillStyle = "#000";
      fog.fill("nonzero");
      fog.globalCompositeOperation = "source-over";
      ctx.drawImage(layer, 0, 0, width, height);
    }
  }

  // 15. Winner overlay banner at match end (dynamically sized to text width so long names never overflow)
  if (idx0 >= frames.length - 1) {
    const winner = replay.winnerSeat !== null ? replay.participants[replay.winnerSeat] : null;
    const rawText = winner
      ? `WINNER: ${winner.name} (${winner.seat === 0 ? "Red" : "Blue"} Squad)`
      : "DRAW — TIME LIMIT REACHED";
    ctx.font = `700 ${options.compact ? 12 : 14}px Inter, sans-serif`;
    ctx.textAlign = "center";
    const maxBannerW = width - 48;
    const fittedText = fitCanvasText(ctx, rawText, maxBannerW - 36);
    const minW = options.compact ? 280 : 360;
    const bw = Math.max(minW, Math.min(maxBannerW, Math.ceil(ctx.measureText(fittedText).width) + 36));
    ctx.fillStyle = "rgba(12, 15, 20, 0.88)";
    ctx.beginPath();
    ctx.roundRect(width / 2 - bw / 2, 14, bw, 36, 8);
    ctx.fill();
    ctx.strokeStyle = winner ? winner.color : "#b7b2a6";
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = "#ffffff";
    ctx.fillText(fittedText, width / 2, 37);
  }
}

function drawEventFx(
  ctx: CanvasRenderingContext2D,
  ev: TacticalEvent,
  age: number,
  teamView: number,
  sees: (x: number, y: number) => boolean,
  compact?: boolean
): void {
  if (ev.type === "bounce" && age <= 7) {
    if (teamView >= 0 && !sees(ev.x, ev.y)) return;
    const a = Math.max(0, 1 - age / 7);
    ctx.strokeStyle = `rgba(255, 224, 112, ${a.toFixed(2)})`;
    ctx.lineWidth = 1.8;
    for (let k = 0; k < 5; k++) {
      const ang = seeded01(ev.shellId * 19 + ev.tick + k) * Math.PI * 2;
      const d1 = 2 + age * 1.4;
      const d2 = 7 + age * 3.1;
      ctx.beginPath();
      ctx.moveTo(ev.x + Math.cos(ang) * d1, ev.y + Math.sin(ang) * d1);
      ctx.lineTo(ev.x + Math.cos(ang) * d2, ev.y + Math.sin(ang) * d2);
      ctx.stroke();
    }
    return;
  }

  if (ev.type === "hit" && age <= 16) {
    if (teamView >= 0 && !sees(ev.x, ev.y)) return;
    const a = Math.max(0, 1 - age / 16);
    if (age <= 7) {
      const flashA = 1 - age / 7;
      ctx.fillStyle = `rgba(255, 196, 86, ${(flashA * 0.65).toFixed(2)})`;
      ctx.beginPath();
      ctx.arc(ev.x, ev.y, 6 + age * 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
    if (!compact) {
      const label = `${ev.arc.toUpperCase()} -${ev.damage}${ev.ricochet ? " RICOCHET!" : ""}`;
      ctx.fillStyle =
        ev.arc === "rear"
          ? `rgba(255, 100, 96, ${a.toFixed(2)})`
          : ev.ricochet
            ? `rgba(255, 224, 102, ${a.toFixed(2)})`
            : `rgba(255, 240, 210, ${a.toFixed(2)})`;
      ctx.font = "800 11px JetBrains Mono, monospace";
      ctx.textAlign = "center";
      ctx.fillText(label, ev.x, ev.y - 10 - age * 1.6);
    }
    return;
  }

  if (ev.type === "ram" && age <= 16) {
    if (teamView >= 0 && !sees(ev.x, ev.y)) return;
    const a = Math.max(0, 1 - age / 16);
    ctx.strokeStyle = `rgba(88, 232, 255, ${a.toFixed(2)})`;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(ev.x, ev.y, 10 + age * 3.2, 0, Math.PI * 2);
    ctx.stroke();
    if (!compact) {
      ctx.fillStyle = `rgba(128, 244, 255, ${a.toFixed(2)})`;
      ctx.font = "800 11px JetBrains Mono, monospace";
      ctx.textAlign = "center";
      ctx.fillText(`RAM -${ev.dmgA}/-${ev.dmgB}`, ev.x, ev.y - 14 - age * 1.5);
    }
    return;
  }

  if (ev.type === "kill" && age <= 15) {
    if (teamView >= 0 && !sees(ev.x, ev.y)) return;
    const a = Math.max(0, 1 - age / 15);
    const expGrad = ctx.createRadialGradient(ev.x, ev.y, 2, ev.x, ev.y, 18 + age * 3.8);
    expGrad.addColorStop(0, `rgba(255, 248, 210, ${(a * 0.9).toFixed(2)})`);
    expGrad.addColorStop(0.45, `rgba(255, 118, 42, ${(a * 0.72).toFixed(2)})`);
    expGrad.addColorStop(1, "rgba(180, 32, 18, 0)");
    ctx.fillStyle = expGrad;
    ctx.beginPath();
    ctx.arc(ev.x, ev.y, 18 + age * 3.8, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = `rgba(255, 206, 130, ${(a * 0.85).toFixed(2)})`;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.arc(ev.x, ev.y, 10 + age * 4.4, 0, Math.PI * 2);
    ctx.stroke();
    return;
  }

  if (ev.type === "reload" && age <= 15 && !compact) {
    if (teamView >= 0 && !sees(ev.x, ev.y)) return;
    const a = Math.max(0, 1 - age / 15);
    ctx.fillStyle = `rgba(255, 218, 102, ${a.toFixed(2)})`;
    ctx.font = "700 10.5px JetBrains Mono, monospace";
    ctx.textAlign = "center";
    ctx.fillText("+1 AMMO", ev.x, ev.y - 16 - age * 1.4);
  }
}
