import type { MatchReplay, TacticalEvent, TacticalReplayFrame, TacticalSmoke, WallSegment } from "../../../src/shared/types";
import { intersectRaySegment } from "../../../src/engine/geometry";
import { applyCamera, drawKillCamOverlay, drawResultBanner, letterbox, type ReplayCamera } from "../replay/overlay";
import { tacticalResult } from "../replay/result";
import { shellsBetween } from "../replay/shellPath";
import { drawTank, drawThinking, drawWreck, type TankLook } from "../replay/tankSprite";
import { sightOf, teamKnowsEvent, teamOfTanks, teamSeesPoint, teamSeesSmoke, wallDiscoveryFrames } from "../replay/tacticalSight";

export type ViewMode = "god" | "team0" | "team1";

export interface TacticalRenderOptions {
  viewMode: ViewMode;
  showGodVisionOverlay?: boolean;
  compact?: boolean;
  camera?: ReplayCamera | null;
  /** Text scale for screen overlays; above 1 on small screens. */
  ui?: number;
  /** Whether a team coasts in the step being drawn, its decision still computing. */
  coasting?: (team: number) => boolean;
  /** Frame index each disqualified tank dropped out in. */
  dqTanks?: ReadonlyMap<number, number>;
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
 * The ground one tank sees, as a flat [x, y, ...] polygon: rays out to `radius`, stopped by walls and where a sight
 * line first touches smoke. From inside a cloud a tank sees nothing under rules revision 2, and under revision 1
 * that cloud does not block it. Polygons of one team share their winding, so one nonzero fill draws their union.
 */
export function visionPolygon(
  x: number, y: number, radius: number, walls: readonly WallSegment[], smokes: readonly SmokeDisk[], rulesRevision: number
): number[] {
  const inside = (s: SmokeDisk) => Math.hypot(s.x - x, s.y - y) <= s.radius;
  if (rulesRevision >= 2 && smokes.some(inside)) return [];
  const disks = smokes.filter((s) => !inside(s) && Math.hypot(s.x - x, s.y - y) - s.radius <= radius);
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

type Layer = HTMLCanvasElement | OffscreenCanvas;
type Layer2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
const layersOf = new WeakMap<CanvasRenderingContext2D, Map<string, Layer>>();

/**
 * A reusable offscreen layer of this canvas covering the world at its current scale, in half steps up to 3x,
 * so an easing kill-cam zoom resizes it a few times instead of every frame.
 */
function offscreen(name: string, ctx: CanvasRenderingContext2D, width: number, height: number): { layer: Layer; g: Layer2D; scale: number } | null {
  const m = ctx.getTransform();
  const scale = Math.min(3, Math.max(1, Math.ceil(Math.hypot(m.a, m.b) * 2) / 2));
  const w = Math.ceil(width * scale);
  const h = Math.ceil(height * scale);
  let layers = layersOf.get(ctx);
  if (!layers) layersOf.set(ctx, (layers = new Map()));
  let layer = layers.get(name);
  if (!layer) {
    if (typeof OffscreenCanvas !== "undefined") layer = new OffscreenCanvas(w, h);
    else if (typeof document !== "undefined") layer = document.createElement("canvas");
    else return null;
    layers.set(name, layer);
  }
  if (layer.width !== w || layer.height !== h) {
    layer.width = w;
    layer.height = h;
  }
  const g = layer.getContext("2d") as Layer2D | null;
  if (!g) return null;
  g.setTransform(scale, 0, 0, scale, 0, 0);
  g.clearRect(0, 0, width, height);
  return { layer, g, scale };
}

/** Deterministic pseudo-random helper for stable visual details (bush lobes, sparks, smoke puffs). */
function seeded01(n: number): number {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
  return x - Math.floor(x);
}

const TEAM_LOOK: TankLook[] = [
  { light: "#e27d5a", dark: "#9c4125", turret: "#f09978" },
  { light: "#4b9ec9", dark: "#1f506e", turret: "#70bce3" }
];
const VISION_RGB = ["228, 108, 72", "64, 168, 224"];
const SHARED_RGB = "196, 148, 255";

/**
 * Interpolated Tactical Fog 2v2 frame at `time` (frame index, may run past the last frame so end effects finish).
 * Shared by the main replay stage and the three synchronized fullscreen panes. In a team's view everything drawn
 * over the fog is what that team knew by the engine's rules.
 */
export function renderTacticalFrame(
  ctx: CanvasRenderingContext2D,
  replay: MatchReplay,
  time: number,
  options: TacticalRenderOptions
): void {
  const frames = replay.tacticalFrames || [];
  const arena = replay.tacticalArena;
  const rules = replay.tacticalRules;
  if (!arena || !rules || frames.length === 0) return;

  const last = frames.length - 1;
  const clamped = Math.max(0, Math.min(time, last));
  const fx = Math.max(0, time);
  const idx0 = Math.floor(clamped);
  const idx1 = Math.min(last, idx0 + 1);
  const alpha = clamped - idx0;
  const f0: TacticalReplayFrame = frames[idx0];
  const f1: TacticalReplayFrame = frames[idx1];
  const { width, height, cols, rows, cellSize, walls, bushes, depots } = arena;
  const ui = options.ui ?? 1;

  const team: 0 | 1 | null = options.viewMode === "team0" ? 0 : options.viewMode === "team1" ? 1 : null;
  const sight = sightOf(replay);
  const teamOf = teamOfTanks(replay);
  const exploredSet = team !== null ? new Set(f0.exploredCells[team]) : null;
  const revealTicks = Math.round(rules.muzzleRevealSeconds / rules.dt);

  const cellOf = (x: number, y: number) =>
    Math.max(0, Math.min(rows - 1, Math.floor(y / cellSize))) * cols + Math.max(0, Math.min(cols - 1, Math.floor(x / cellSize)));
  const isCellExplored = (x: number, y: number) => !exploredSet || exploredSet.has(cellOf(x, y));
  // Older stored frames lack `spotted`; their visible cells are the closest record of what a team saw.
  const seesTank = (f: TacticalReplayFrame, id: number, x: number, y: number) =>
    team === null || teamOf.get(id) === team || (f.spotted ? f.spotted[team].includes(id) : f.visibleCells[team].includes(cellOf(x, y)));
  const seesShell = (f: TacticalReplayFrame, s: { id: number; ownerTeam: number; x: number; y: number }) =>
    team === null || s.ownerTeam === team ||
    (f.spottedShells ? f.spottedShells[team].includes(s.id) : f.visibleCells[team].includes(cellOf(s.x, s.y)));
  // Where each team's live tanks see right now, from their interpolated positions.
  const visionOf = (t: number): number[][] =>
    f0.tanks.flatMap((t0, ti) => {
      const t1 = f1.tanks[ti] || t0;
      if (t0.team !== t || !t0.alive) return [];
      return [visionPolygon(lerp(t0.x, t1.x, alpha), lerp(t0.y, t1.y, alpha), rules.visionRadius, walls, f0.smokes, sight.revision)];
    });

  ctx.save();
  applyCamera(ctx, width, options.camera);

  // 1. Plain ground: walls, bushes and depots are the map; explored cells show as fog in team views.
  const bgGrad = ctx.createRadialGradient(width * 0.5, height * 0.5, width * 0.12, width * 0.5, height * 0.5, width * 0.72);
  bgGrad.addColorStop(0, "#232a27");
  bgGrad.addColorStop(1, "#161b1d");
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, width, height);

  // 2. Full map: the ground each team sees, purple where both do
  if (team === null && options.showGodVisionOverlay !== false) {
    const v0 = visionOf(0);
    const v1 = visionOf(1);
    const tint = offscreen("tint", ctx, width, height);
    if (tint) {
      const { g } = tint;
      traceVision(g, v0);
      g.fillStyle = `rgb(${VISION_RGB[0]})`;
      g.fill("nonzero");
      traceVision(g, v1);
      g.fillStyle = `rgb(${VISION_RGB[1]})`;
      g.fill("nonzero");
      g.save();
      traceVision(g, v0);
      g.clip("nonzero");
      traceVision(g, v1);
      g.fillStyle = `rgb(${SHARED_RGB})`;
      g.fill("nonzero");
      g.restore();
      ctx.save();
      ctx.globalAlpha = 0.16;
      ctx.drawImage(tint.layer, 0, 0, width, height);
      ctx.restore();
    }
  }

  // 3. Ammo depots; a team only sees its own tanks reload
  for (const d of depots) {
    if (!isCellExplored(d.x, d.y)) continue;
    const reloading = f0.tanks.some((t) => t.alive && t.reloadingProgress > 0 && (team === null || t.team === team) &&
      Math.hypot(t.x - d.x, t.y - d.y) <= d.radius + 4);
    ctx.save();
    ctx.translate(d.x, d.y);
    const pulse = reloading ? 0.5 + 0.5 * Math.sin(clamped * 0.45) : 0;
    const padGrad = ctx.createRadialGradient(0, 0, 4, 0, 0, d.radius + 4);
    padGrad.addColorStop(0, reloading ? "rgba(255, 218, 92, 0.52)" : "rgba(245, 190, 56, 0.30)");
    padGrad.addColorStop(0.75, "rgba(235, 179, 52, 0.16)");
    padGrad.addColorStop(1, "rgba(235, 179, 52, 0.02)");
    ctx.fillStyle = padGrad;
    ctx.beginPath();
    ctx.arc(0, 0, d.radius + pulse * 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = reloading ? "#ffe484" : "#f5c445";
    ctx.lineWidth = reloading ? 3.2 : 2.3;
    ctx.setLineDash([7, 4]);
    ctx.beginPath();
    ctx.arc(0, 0, d.radius - 1, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = "rgba(32, 24, 10, 0.9)";
    ctx.strokeStyle = "#ffd966";
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.roundRect(-15, -11, 30, 20, 4);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#ffe37a";
    for (const sx of [-7, 0, 7]) ctx.fillRect(sx - 1.7, -6, 3.4, 10);
    ctx.fillStyle = "#fff0b3";
    ctx.font = "800 9.5px JetBrains Mono, monospace";
    ctx.textAlign = "center";
    ctx.fillText("AMMO+", 0, 21);
    ctx.restore();
  }

  // 4. Concealment bushes
  for (const b of bushes) {
    if (!isCellExplored(b.x, b.y)) continue;
    ctx.save();
    ctx.translate(b.x, b.y);
    ctx.fillStyle = "rgba(6, 14, 9, 0.38)";
    ctx.beginPath();
    ctx.arc(3, 4, b.radius + 1, 0, Math.PI * 2);
    ctx.fill();
    const canopyGrad = ctx.createRadialGradient(-6, -6, 4, 0, 0, b.radius);
    canopyGrad.addColorStop(0, "rgba(74, 168, 92, 0.44)");
    canopyGrad.addColorStop(0.7, "rgba(42, 118, 62, 0.40)");
    canopyGrad.addColorStop(1, "rgba(24, 72, 38, 0.28)");
    ctx.fillStyle = canopyGrad;
    ctx.beginPath();
    ctx.arc(0, 0, b.radius, 0, Math.PI * 2);
    ctx.fill();
    for (let k = 0; k < 7; k++) {
      const ang = (k / 7) * Math.PI * 2 + seeded01(b.id * 17 + k) * 0.5;
      const dist = b.radius * (0.28 + seeded01(b.id * 31 + k) * 0.32);
      const pr = b.radius * (0.36 + seeded01(b.id * 53 + k) * 0.16);
      ctx.fillStyle = k % 2 === 0 ? "rgba(86, 184, 102, 0.32)" : "rgba(48, 134, 68, 0.34)";
      ctx.beginPath();
      ctx.arc(Math.cos(ang) * dist, Math.sin(ang) * dist, pr, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.strokeStyle = "rgba(128, 224, 144, 0.55)";
    ctx.lineWidth = 1.4;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.arc(0, 0, b.radius, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
  }

  const drawZone = () => {
    const sz = {
      minX: lerp(f0.safeZone.minX, f1.safeZone.minX, alpha),
      minY: lerp(f0.safeZone.minY, f1.safeZone.minY, alpha),
      maxX: lerp(f0.safeZone.maxX, f1.safeZone.maxX, alpha),
      maxY: lerp(f0.safeZone.maxY, f1.safeZone.maxY, alpha)
    };
    if (sz.minX <= 0.5 && sz.minY <= 0.5) return;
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
    ctx.lineDashOffset = -(clamped * 1.8);
    ctx.strokeRect(sz.minX, sz.minY, sz.maxX - sz.minX, sz.maxY - sz.minY);
    ctx.setLineDash([]);
    ctx.restore();
  };
  if (team === null) drawZone();

  // 5. Beveled steel walls; a team's view has the walls it discovered
  const found = team !== null ? wallDiscoveryFrames(replay)[team] : null;
  const shownWalls = found ? walls.filter((_, wi) => found[wi] <= idx0) : walls;
  ctx.lineCap = "round";
  ctx.strokeStyle = "rgba(0, 0, 0, 0.55)";
  ctx.lineWidth = rules.wallThickness + 4;
  ctx.beginPath();
  for (const w of shownWalls) {
    ctx.moveTo(w.x1 + 2.5, w.y1 + 3);
    ctx.lineTo(w.x2 + 2.5, w.y2 + 3);
  }
  ctx.stroke();
  ctx.strokeStyle = "#5b646f";
  ctx.lineWidth = rules.wallThickness + 1.5;
  ctx.beginPath();
  for (const w of shownWalls) {
    ctx.moveTo(w.x1, w.y1);
    ctx.lineTo(w.x2, w.y2);
  }
  ctx.stroke();
  ctx.strokeStyle = "#cfd7df";
  ctx.lineWidth = Math.max(2, rules.wallThickness - 2.4);
  ctx.beginPath();
  for (const w of shownWalls) {
    ctx.moveTo(w.x1 - 0.6, w.y1 - 0.6);
    ctx.lineTo(w.x2 - 0.6, w.y2 - 0.6);
  }
  ctx.stroke();

  // 6. Team view fog over the map it remembers: dim where explored, dark where not; what it sees now is cut out
  if (team !== null && exploredSet) {
    const fog = offscreen("fog", ctx, width, height);
    const target: Layer2D = fog ? fog.g : ctx;
    const visibleNow = new Set(f0.visibleCells[team]);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const cellId = r * cols + c;
        if (!fog && visibleNow.has(cellId)) continue;
        target.fillStyle = exploredSet.has(cellId) ? "rgba(10, 15, 22, 0.56)" : "rgba(6, 9, 14, 0.94)";
        target.fillRect(c * cellSize, r * cellSize, cellSize, cellSize);
      }
    }
    if (fog) {
      fog.g.globalCompositeOperation = "destination-out";
      traceVision(fog.g, visionOf(team));
      fog.g.fillStyle = "#000";
      fog.g.fill("nonzero");
      fog.g.globalCompositeOperation = "source-over";
      ctx.drawImage(fog.layer, 0, 0, width, height);
    }
    drawZone();
  }

  // 7. Sound pings: what a team heard but could not see
  for (const ping of f0.soundPings) {
    if (team !== null && ping.targetTeam !== team) continue;
    const age = Math.max(0, fx - (ping.tick + 1));
    const pAlpha = Math.max(0.08, 1 - Math.min(1, age / 13));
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

  // 8. Fading tread marks (last 22 frames)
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
      if (!seesTank(tf, a.id, a.x, a.y)) continue;
      const nx = -Math.sin(a.hullAngle) * rules.tankRadius * 0.54;
      const ny = Math.cos(a.hullAngle) * rules.tankRadius * 0.54;
      ctx.beginPath();
      ctx.moveTo(a.x + nx, a.y + ny);
      ctx.lineTo(b.x + nx, b.y + ny);
      ctx.moveTo(a.x - nx, a.y - ny);
      ctx.lineTo(b.x - nx, b.y - ny);
      ctx.stroke();
    }
  }

  // 9. Shells between frames, stopped where they ended, with tracer trails
  const liveTanks = f0.tanks.filter((t) => t.alive);
  const shells = shellsBetween(f0.shells, f1.shells, alpha, rules.dt, walls, liveTanks, rules.tankRadius + rules.shellRadius)
    .filter((s) => seesShell(f0, s));
  const trailMap = new Map<number, Array<{ x: number; y: number }>>();
  for (let fi = Math.max(0, idx0 - 8); fi <= idx0; fi++) {
    for (const s of frames[fi]?.shells || []) {
      if (!seesShell(frames[fi], s)) continue;
      if (!trailMap.has(s.id)) trailMap.set(s.id, []);
      trailMap.get(s.id)!.push({ x: s.x, y: s.y });
    }
  }
  for (const s of shells) {
    const pts = trailMap.get(s.id);
    if (!pts) continue;
    const allPts = [...pts, { x: s.x, y: s.y }];
    for (let i = 1; i < allPts.length; i++) {
      const frac = i / allPts.length;
      ctx.strokeStyle = s.ownerTeam === 0
        ? `rgba(255, 136, 86, ${(frac * 0.72).toFixed(2)})`
        : `rgba(92, 206, 255, ${(frac * 0.72).toFixed(2)})`;
      ctx.lineWidth = 1.2 + frac * 2.6;
      ctx.beginPath();
      ctx.moveTo(allPts[i - 1].x, allPts[i - 1].y);
      ctx.lineTo(allPts[i].x, allPts[i].y);
      ctx.stroke();
    }
  }

  // Recent firing per tank: recoil & muzzle flash, and the engine's 2 s muzzle reveal
  const recentFireAge = new Map<number, number>();
  const revealed = new Set<number>();
  for (let fi = Math.max(0, idx0 - revealTicks + 1); fi <= idx0; fi++) {
    for (const ev of frames[fi]?.events || []) {
      if (ev.type !== "fire") continue;
      revealed.add(ev.tankId);
      const age = fx - fi;
      const prev = recentFireAge.get(ev.tankId);
      if (age < 4 && (prev === undefined || age < prev)) recentFireAge.set(ev.tankId, age);
    }
  }

  // 10. Tanks, drawn inside the engine's hit circle
  for (let ti = 0; ti < f0.tanks.length; ti++) {
    const t0 = f0.tanks[ti];
    const t1 = f1.tanks[ti] || t0;
    const x = lerp(t0.x, t1.x, alpha);
    const y = lerp(t0.y, t1.y, alpha);
    const hullAngle = lerpAngle(t0.hullAngle, t1.hullAngle, alpha);
    const turretAngle = lerpAngle(t0.turretAngle, t1.turretAngle, alpha);
    const own = team === null || t0.team === team;
    const r = rules.tankRadius;

    if (!t0.alive) {
      if (!own && !teamSeesPoint(sight, f0, team!, x, y)) continue;
      if (!isCellExplored(x, y)) continue;
      drawWreck(ctx, x, y, hullAngle, r, options.dqTanks?.has(t0.id) ?? false);
      continue;
    }
    if (!seesTank(f0, t0.id, x, y)) continue;

    if (t0.inBush && !revealed.has(t0.id)) {
      ctx.strokeStyle = "rgba(116, 232, 146, 0.65)";
      ctx.lineWidth = 1.8;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.arc(x, y, r + 5, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    if (own && t0.reloadingProgress > 0) {
      ctx.strokeStyle = "rgba(255, 214, 92, 0.25)";
      ctx.lineWidth = 3.5;
      ctx.beginPath();
      ctx.arc(x, y, r + 7, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = "#ffd15c";
      ctx.beginPath();
      ctx.arc(x, y, r + 7, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * t0.reloadingProgress);
      ctx.stroke();
    }

    const moving = Math.hypot(t1.x - t0.x, t1.y - t0.y) > 0.2;
    drawTank(ctx, {
      x, y, hull: hullAngle, turret: turretAngle, r,
      treadPhase: moving ? (clamped * 2.5) % 5 : 0,
      fireAge: recentFireAge.get(t0.id) ?? null,
      frontPlate: true
    }, TEAM_LOOK[t0.team] ?? TEAM_LOOK[0]);

    // HP pips (teams see enemy HP) and, for its own tanks only, ammo
    const pip = 10.5;
    const barW = rules.maxHp * pip - 2;
    ctx.fillStyle = "rgba(10, 12, 16, 0.75)";
    ctx.beginPath();
    ctx.roundRect(x - barW / 2 - 2, y - r - 15, barW + 4, 8, 3);
    ctx.fill();
    for (let h = 0; h < rules.maxHp; h++) {
      ctx.fillStyle = h < t0.hp ? (t0.hp === 1 ? "#ff6859" : t0.hp === 2 ? "#f2c14e" : "#56dc82") : "rgba(255,255,255,0.16)";
      ctx.fillRect(x - barW / 2 + h * pip, y - r - 13, pip - 2, 4);
    }
    if (!options.compact) {
      ctx.fillStyle = own && t0.ammo <= 4 ? "#ff8c6b" : "#f2efe6";
      ctx.font = "700 10px JetBrains Mono, monospace";
      ctx.textAlign = "center";
      ctx.fillText(own ? `T${t0.id} · ${t0.ammo}` : `T${t0.id}`, x, y - r - 18);
    }
    if (own && options.coasting?.(t0.team)) drawThinking(ctx, x + barW / 2 + 8, y - r - 22, fx);
  }

  // 11. Glowing shells at their true radius
  for (const s of shells) {
    ctx.save();
    ctx.shadowColor = s.ownerTeam === 0 ? "#ff7e47" : "#4cc8ff";
    ctx.shadowBlur = 10;
    ctx.fillStyle = "#fff9e6";
    ctx.beginPath();
    ctx.arc(s.x, s.y, rules.shellRadius, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = s.ownerTeam === 0 ? "#e06238" : "#2f95c9";
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.restore();
  }

  // 12. Wreck smoke (blocks sight) the viewed team can see
  for (const sm of f0.smokes) {
    if (team !== null && !teamSeesSmoke(sight, f0, team, sm)) continue;
    const lifeFrac = Math.min(1, sm.ttl / rules.wreckSmokeDuration);
    const fadeOut = sm.ttl < 1.5 ? sm.ttl / 1.5 : 1;
    ctx.save();
    ctx.translate(sm.x, sm.y);
    for (let k = 0; k < 7; k++) {
      const ang = (k / 7) * Math.PI * 2 + clamped * 0.015 * (k % 2 === 0 ? 1 : -1);
      const dist = sm.radius * (0.28 + seeded01(sm.id * 13 + k) * 0.25);
      const pr = sm.radius * (0.46 + seeded01(sm.id * 29 + k) * 0.16);
      const px = Math.cos(ang) * dist;
      const py = Math.sin(ang) * dist;
      const pGrad = ctx.createRadialGradient(px, py, 4, px, py, pr);
      pGrad.addColorStop(0, `rgba(68, 66, 70, ${(0.84 * fadeOut).toFixed(2)})`);
      pGrad.addColorStop(1, "rgba(42, 42, 46, 0)");
      ctx.fillStyle = pGrad;
      ctx.beginPath();
      ctx.arc(px, py, pr, 0, Math.PI * 2);
      ctx.fill();
    }
    if (lifeFrac > 0.25) {
      const emberGrad = ctx.createRadialGradient(0, 0, 2, 0, 0, sm.radius * 0.36);
      emberGrad.addColorStop(0, `rgba(255, 138, 42, ${(0.72 * lifeFrac).toFixed(2)})`);
      emberGrad.addColorStop(1, "rgba(255, 72, 24, 0)");
      ctx.fillStyle = emberGrad;
      ctx.beginPath();
      ctx.arc(0, 0, sm.radius * 0.36, 0, Math.PI * 2);
      ctx.fill();
    }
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

  // 13. Combat effects and labels, each judged by what the viewed team knew when it happened
  for (let fi = Math.max(0, idx0 - 30); fi <= idx0; fi++) {
    const f = frames[fi];
    if (!f) continue;
    const age = fx - fi;
    for (const ev of f.events) {
      if (team !== null && !teamKnowsEvent(sight, frames, fi, ev, team, teamOf)) continue;
      drawEventFx(ctx, ev, age, f, frames[Math.max(0, fi - 1)], rules.tankRadius, options.compact);
    }
  }

  ctx.restore();

  // 14. Screen overlays: kill cam, then the result once the last frame is reached
  if (options.camera) drawKillCamOverlay(ctx, width, height, options.camera, ui);
  if (time >= last) {
    const result = tacticalResult(replay);
    drawResultBanner(ctx, width, result.text, result.color, options.compact ? ui * 0.85 : ui, letterbox(height, options.camera, ui));
  }
}

function drawEventFx(
  ctx: CanvasRenderingContext2D,
  ev: TacticalEvent,
  age: number,
  frame: TacticalReplayFrame,
  before: TacticalReplayFrame,
  tankRadius: number,
  compact?: boolean
): void {
  const label = (text: string, rgb: string, a: number, x: number, y: number, size = 11) => {
    if (compact) return;
    ctx.fillStyle = `rgba(${rgb}, ${a.toFixed(2)})`;
    ctx.font = `800 ${size}px JetBrains Mono, monospace`;
    ctx.textAlign = "center";
    ctx.fillText(text, x, y);
  };

  if (ev.type === "bounce" && age <= 7) {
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
    const a = Math.max(0, 1 - age / 16);
    if (age <= 7) {
      ctx.fillStyle = `rgba(255, 196, 86, ${((1 - age / 7) * 0.65).toFixed(2)})`;
      ctx.beginPath();
      ctx.arc(ev.x, ev.y, 6 + age * 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
    const text = `${ev.arc.toUpperCase()} -${ev.damage}${ev.ricochet ? " RICOCHET!" : ""}${ev.friendlyFire ? " FRIENDLY" : ""}`;
    const rgb = ev.friendlyFire || ev.arc === "rear" ? "255, 100, 96" : ev.ricochet ? "255, 224, 102" : "255, 240, 210";
    label(text, rgb, a, ev.x, ev.y - 10 - age * 1.6);
    return;
  }

  if (ev.type === "ram" && age <= 16) {
    const a = Math.max(0, 1 - age / 16);
    ctx.strokeStyle = `rgba(88, 232, 255, ${a.toFixed(2)})`;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(ev.x, ev.y, 10 + age * 3.2, 0, Math.PI * 2);
    ctx.stroke();
    // The event carries the uncapped ram damage; a tank never loses more than the HP it had.
    const lost = (id: number, dmg: number) => Math.min(dmg, before.tanks.find((t) => t.id === id)?.hp ?? dmg);
    label(`RAM T${ev.tankA} -${lost(ev.tankA, ev.dmgA)} · T${ev.tankB} -${lost(ev.tankB, ev.dmgB)}`, "128, 244, 255", a, ev.x, ev.y - 14 - age * 1.5);
    return;
  }

  if (ev.type === "kill" && age <= 15) {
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

  if (ev.type === "reload" && age <= 15) {
    label("+1 AMMO", "255, 218, 102", Math.max(0, 1 - age / 15), ev.x, ev.y - 16 - age * 1.4, 10.5);
    return;
  }

  if (ev.type === "zone_burn" && age <= 16) {
    const a = Math.max(0, 1 - age / 16);
    if (age <= 6) {
      ctx.fillStyle = `rgba(255, 86, 74, ${((1 - age / 6) * 0.45).toFixed(2)})`;
      ctx.beginPath();
      ctx.arc(ev.x, ev.y, tankRadius + age * 1.5, 0, Math.PI * 2);
      ctx.fill();
    }
    label("ZONE -1", "255, 120, 104", a, ev.x, ev.y - tankRadius - 22 - age * 1.2);
    return;
  }

  if (ev.type === "fault") {
    const span = ev.disqualified ? 30 : 16;
    if (age > span) return;
    const a = Math.max(0, 1 - age / span);
    const text = ev.disqualified ? "DISQUALIFIED" : /timed out/i.test(ev.reason) ? "TIMEOUT" : "FAULT";
    for (const t of frame.tanks) {
      if (t.team !== ev.team) continue;
      label(text, ev.disqualified ? "255, 112, 104" : "242, 193, 78", a, t.x, t.y + tankRadius + 16 + age * 0.6);
    }
  }
}
