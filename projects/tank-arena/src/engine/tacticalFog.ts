import type {
  TacticalArenaLayout,
  TacticalBush,
  TacticalDepot,
  TacticalEvent,
  TacticalReplayFrame,
  TacticalRules,
  TacticalSafeZone,
  TacticalSmoke,
  TacticalSoundPing,
  TacticalSquadAction,
  TacticalStrategyState,
  WallSegment
} from "../shared/types.js";
import { createPrng } from "./prng.js";
import { clamp, intersectRaySegment, normalizeAngle } from "./physics.js";

export const TACTICAL_COLS = 12;
export const TACTICAL_ROWS = 8;
export const TACTICAL_CELL_SIZE = 90;
export const TACTICAL_WIDTH = TACTICAL_COLS * TACTICAL_CELL_SIZE; // 1080
export const TACTICAL_HEIGHT = TACTICAL_ROWS * TACTICAL_CELL_SIZE; // 720
export const TEAM_COLORS = ["#c96442", "#2f6b8a"];

export const TACTICAL_RULES: TacticalRules = {
  dt: 0.05,
  maxTicks: 2400,
  shrinkStartTick: 1500,
  squadSize: 2,
  tankRadius: 14,
  tankSpeed: 125,
  reverseScale: 0.65,
  turnSpeed: 2.6,
  turretSpeed: 3.8,
  maxHp: 3,
  maxAmmo: 24,
  maxActiveShells: 3,
  fireCooldown: 0.4,
  reloadSecondsPerShell: 1.5,
  shellRadius: 3.5,
  shellSpeed: 270,
  maxBounces: 3,
  shellTtl: 6.0,
  selfDamageGrace: 0.22,
  wallThickness: 6,
  visionRadius: 360,
  bushSpotFactor: 0.5,
  muzzleRevealRadius: 540,
  muzzleRevealSeconds: 2.0,
  wreckSmokeDuration: 10.0,
  wreckSmokeRadius: 52,
  soundPingDuration: 0.6,
  ramMinClosingSpeed: 75,
  ramCooldownSeconds: 0.8
};

/** Replays without `tacticalRulesRevision` predate rev 2 (symmetric wreck smoke) and hydrate with rev 1 sight. */
export const TACTICAL_RULES_REVISION = 2;

const EPS = 1e-6;

interface InternalEdge {
  kind: "v" | "h";
  c: number;
  r: number;
}

function edgeKey(e: InternalEdge): string {
  return `${e.kind}:${e.c}:${e.r}`;
}

function mirrorEdge(e: InternalEdge): InternalEdge {
  if (e.kind === "v") {
    return { kind: "v", c: TACTICAL_COLS - 2 - e.c, r: TACTICAL_ROWS - 1 - e.r };
  }
  return { kind: "h", c: TACTICAL_COLS - 1 - e.c, r: TACTICAL_ROWS - 2 - e.r };
}

function isConnected(blocked: Set<string>): boolean {
  const visited = new Uint8Array(TACTICAL_COLS * TACTICAL_ROWS);
  const q: number[] = [0];
  visited[0] = 1;
  let count = 0;
  while (q.length > 0) {
    const idx = q.shift()!;
    count++;
    const c = idx % TACTICAL_COLS;
    const r = Math.floor(idx / TACTICAL_COLS);
    if (c + 1 < TACTICAL_COLS && !blocked.has(`v:${c}:${r}`)) {
      const n = r * TACTICAL_COLS + (c + 1);
      if (!visited[n]) { visited[n] = 1; q.push(n); }
    }
    if (c - 1 >= 0 && !blocked.has(`v:${c - 1}:${r}`)) {
      const n = r * TACTICAL_COLS + (c - 1);
      if (!visited[n]) { visited[n] = 1; q.push(n); }
    }
    if (r + 1 < TACTICAL_ROWS && !blocked.has(`h:${c}:${r}`)) {
      const n = (r + 1) * TACTICAL_COLS + c;
      if (!visited[n]) { visited[n] = 1; q.push(n); }
    }
    if (r - 1 >= 0 && !blocked.has(`h:${c}:${r - 1}`)) {
      const n = (r - 1) * TACTICAL_COLS + c;
      if (!visited[n]) { visited[n] = 1; q.push(n); }
    }
  }
  return count === TACTICAL_COLS * TACTICAL_ROWS;
}

function hasDeadEnd(blocked: Set<string>): boolean {
  for (let r = 0; r < TACTICAL_ROWS; r++) {
    for (let c = 0; c < TACTICAL_COLS; c++) {
      let open = 0;
      if (c + 1 < TACTICAL_COLS && !blocked.has(`v:${c}:${r}`)) open++;
      if (c - 1 >= 0 && !blocked.has(`v:${c - 1}:${r}`)) open++;
      if (r + 1 < TACTICAL_ROWS && !blocked.has(`h:${c}:${r}`)) open++;
      if (r - 1 >= 0 && !blocked.has(`h:${c}:${r - 1}`)) open++;
      if (open < 2) return true;
    }
  }
  return false;
}

/**
 * Generates a deterministic 12x8 point-symmetric tactical arena with steel ricochet walls,
 * concealment bushes, and resupply depots.
 */
export function generateTacticalArena(seed: number): TacticalArenaLayout {
  const rand = createPrng(seed ^ 0x51a7c311);
  const candidates: InternalEdge[] = [];
  for (let r = 0; r < TACTICAL_ROWS; r++) {
    for (let c = 0; c < TACTICAL_COLS - 1; c++) candidates.push({ kind: "v", c, r });
  }
  for (let r = 0; r < TACTICAL_ROWS - 1; r++) {
    for (let c = 0; c < TACTICAL_COLS; c++) candidates.push({ kind: "h", c, r });
  }
  for (let i = candidates.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
  }

  const blocked = new Set<string>();
  const targetWalls = 32 + Math.floor(rand() * 12);
  for (const e of candidates) {
    if (blocked.size >= targetWalls) break;
    const k1 = edgeKey(e);
    if (blocked.has(k1)) continue;
    const m = mirrorEdge(e);
    const k2 = edgeKey(m);
    blocked.add(k1);
    blocked.add(k2);
    if (!isConnected(blocked) || hasDeadEnd(blocked)) {
      blocked.delete(k1);
      blocked.delete(k2);
    }
  }

  // Keep per-cell wall segments (not long merged segments) so fog-of-war wall discovery
  // reveals only the portions of walls actually seen by scouts!
  const walls: WallSegment[] = [];
  for (let c = 0; c < TACTICAL_COLS; c++) {
    walls.push({ x1: c * TACTICAL_CELL_SIZE, y1: 0, x2: (c + 1) * TACTICAL_CELL_SIZE, y2: 0 });
    walls.push({
      x1: c * TACTICAL_CELL_SIZE,
      y1: TACTICAL_HEIGHT,
      x2: (c + 1) * TACTICAL_CELL_SIZE,
      y2: TACTICAL_HEIGHT
    });
  }
  for (let r = 0; r < TACTICAL_ROWS; r++) {
    walls.push({ x1: 0, y1: r * TACTICAL_CELL_SIZE, x2: 0, y2: (r + 1) * TACTICAL_CELL_SIZE });
    walls.push({
      x1: TACTICAL_WIDTH,
      y1: r * TACTICAL_CELL_SIZE,
      x2: TACTICAL_WIDTH,
      y2: (r + 1) * TACTICAL_CELL_SIZE
    });
  }
  for (let r = 0; r < TACTICAL_ROWS - 1; r++) {
    for (let c = 0; c < TACTICAL_COLS; c++) {
      if (blocked.has(`h:${c}:${r}`)) {
        const y = (r + 1) * TACTICAL_CELL_SIZE;
        walls.push({ x1: c * TACTICAL_CELL_SIZE, y1: y, x2: (c + 1) * TACTICAL_CELL_SIZE, y2: y });
      }
    }
  }
  for (let c = 0; c < TACTICAL_COLS - 1; c++) {
    for (let r = 0; r < TACTICAL_ROWS; r++) {
      if (blocked.has(`v:${c}:${r}`)) {
        const x = (c + 1) * TACTICAL_CELL_SIZE;
        walls.push({ x1: x, y1: r * TACTICAL_CELL_SIZE, x2: x, y2: (r + 1) * TACTICAL_CELL_SIZE });
      }
    }
  }

  // Place 3 symmetric pairs of concealment bushes (6 bushes total) in interior cells
  const bushes: TacticalBush[] = [];
  const usedCells = new Set<string>(["0:0", "0:1", "11:7", "11:6", "1:1", "10:6"]);
  let bushId = 1;
  for (let tries = 0; tries < 60 && bushes.length < 6; tries++) {
    const c = 1 + Math.floor(rand() * (TACTICAL_COLS - 2));
    const r = 1 + Math.floor(rand() * (TACTICAL_ROWS - 2));
    const mc = TACTICAL_COLS - 1 - c;
    const mr = TACTICAL_ROWS - 1 - r;
    const k1 = `${c}:${r}`;
    const k2 = `${mc}:${mr}`;
    if (k1 === k2 || usedCells.has(k1) || usedCells.has(k2)) continue;
    usedCells.add(k1);
    usedCells.add(k2);
    bushes.push({
      id: bushId++,
      x: (c + 0.5) * TACTICAL_CELL_SIZE,
      y: (r + 0.5) * TACTICAL_CELL_SIZE,
      radius: 34
    });
    bushes.push({
      id: bushId++,
      x: (mc + 0.5) * TACTICAL_CELL_SIZE,
      y: (mr + 0.5) * TACTICAL_CELL_SIZE,
      radius: 34
    });
  }

  // Place 4 point-symmetric depots strictly at cell centers (guaranteed zero wall intersection):
  // 2 home-sector depots + 2 contested mid-map depots
  const depots: TacticalDepot[] = [
    { id: 1, team: 0, x: 1.5 * TACTICAL_CELL_SIZE, y: 1.5 * TACTICAL_CELL_SIZE, radius: 34 },
    {
      id: 2,
      team: 1,
      x: (TACTICAL_COLS - 1.5) * TACTICAL_CELL_SIZE,
      y: (TACTICAL_ROWS - 1.5) * TACTICAL_CELL_SIZE,
      radius: 34
    },
    { id: 3, team: null, x: 5.5 * TACTICAL_CELL_SIZE, y: 3.5 * TACTICAL_CELL_SIZE, radius: 34 },
    { id: 4, team: null, x: 6.5 * TACTICAL_CELL_SIZE, y: 4.5 * TACTICAL_CELL_SIZE, radius: 34 }
  ];

  return {
    seed,
    width: TACTICAL_WIDTH,
    height: TACTICAL_HEIGHT,
    cols: TACTICAL_COLS,
    rows: TACTICAL_ROWS,
    cellSize: TACTICAL_CELL_SIZE,
    walls,
    bushes,
    depots
  };
}

interface InternalTank {
  id: number;
  team: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  hullAngle: number;
  turretAngle: number;
  radius: number;
  hp: number;
  maxHp: number;
  alive: boolean;
  ammo: number;
  maxAmmo: number;
  activeShells: number;
  maxShells: number;
  cooldown: number;
  reloadTicks: number;
  muzzleRevealUntilTick: number;
  zoneBurnTicks: number;
  inBush: boolean;
  kills: number;
}

interface InternalShell {
  id: number;
  ownerId: number;
  ownerTeam: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  bouncesLeft: number;
  bouncesUsed: number;
  ttl: number;
  age: number;
}

interface InternalPing extends TacticalSoundPing {
  targetTeam: number;
  expiresTick: number;
}

/** No wall crosses the sight line strictly between its ends; `ignoreWallIdx` skips the wall being sighted. */
export function wallsClearOfSight(
  walls: readonly WallSegment[], x1: number, y1: number, x2: number, y2: number, ignoreWallIdx = -1
): boolean {
  const dx = x2 - x1;
  const dy = y2 - y1;
  if (dx * dx + dy * dy < EPS) return true;
  for (let i = 0; i < walls.length; i++) {
    if (i === ignoreWallIdx) continue;
    const hit = intersectRaySegment(x1, y1, dx, dy, walls[i]);
    if (hit && hit.t > 0.001 && hit.t < 0.999) return false;
  }
  return true;
}

/** Rev 2: no smoke disk touches the sight line, even with an endpoint inside it (symmetric); rev 1: none crosses it. */
export function smokeClearOfSight(
  smokes: ReadonlyArray<Pick<TacticalSmoke, "x" | "y" | "radius">>, rulesRevision: number,
  x1: number, y1: number, x2: number, y2: number
): boolean {
  const dx = x2 - x1;
  const dy = y2 - y1;
  if (dx * dx + dy * dy < EPS) return true;
  for (const sm of smokes) {
    if (rulesRevision >= 2) {
      if (closestPointOnSegment(sm.x, sm.y, x1, y1, x2, y2).distSq <= sm.radius * sm.radius) return false;
    } else {
      const hitT = intersectSegmentCircle(x1, y1, dx, dy, sm.x, sm.y, sm.radius);
      if (hitT !== null && hitT > 0.001 && hitT < 0.999) return false;
    }
  }
  return true;
}

function closestPointOnSegment(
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

function intersectSegmentCircle(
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

/**
 * Classifies impact arc relative to victim tank's hullAngle.
 * incomingFromAngle = angle pointing FROM victim center TOWARD the incoming hit/ram source.
 */
export function classifyArmorArc(hullAngle: number, incomingFromAngle: number): "front" | "side" | "rear" {
  const rel = Math.abs(normalizeAngle(incomingFromAngle - hullAngle));
  const deg = (rel * 180) / Math.PI;
  if (deg <= 50) return "front";
  if (deg >= 130) return "rear";
  return "side";
}

export class TacticalFogSimulation {
  readonly arena: TacticalArenaLayout;
  readonly rules: TacticalRules;
  readonly rand: () => number;
  tick = 0;
  tanks: InternalTank[];
  shells: InternalShell[] = [];
  smokes: TacticalSmoke[] = [];
  pings: InternalPing[] = [];
  safeZone: TacticalSafeZone;

  // Persistent team-shared map discovery (State 1: permanent once seen by any ally)
  exploredCells: [Set<number>, Set<number>] = [new Set<number>(), new Set<number>()];
  discoveredWallIndices: [Set<number>, Set<number>] = [new Set<number>(), new Set<number>()];
  discoveredBushIds: [Set<number>, Set<number>] = [new Set<number>(), new Set<number>()];
  discoveredDepotIds: [Set<number>, Set<number>] = [new Set<number>(), new Set<number>()];

  // Current tick active visible cells per team (State 2)
  visibleCells: [Set<number>, Set<number>] = [new Set<number>(), new Set<number>()];

  private nextShellId = 1;
  private nextSmokeId = 1;
  private ramCooldownUntil = new Map<string, number>();

  done = false;
  winnerTeam: number | null = null;
  outcome: "win" | "draw" = "draw";
  teamFaults: [number, number] = [0, 0];

  constructor(
    seed: number,
    rules: TacticalRules = TACTICAL_RULES,
    readonly rulesRevision: number = TACTICAL_RULES_REVISION
  ) {
    this.arena = generateTacticalArena(seed);
    this.rules = { ...rules };
    this.rand = createPrng(seed ^ 0x2f6e2b1);
    this.safeZone = { minX: 0, minY: 0, maxX: this.arena.width, maxY: this.arena.height };

    const cs = this.arena.cellSize;
    const spawns: Array<{ team: number; x: number; y: number; angle: number }> = [
      // Team 0 (Red) — separated upper-left & mid-left spawns so allies never collide at tick 1
      { team: 0, x: 0.5 * cs, y: 0.5 * cs, angle: 0.25 },
      { team: 0, x: 0.5 * cs, y: 2.5 * cs, angle: 0.1 },
      // Team 1 (Blue) — mirror lower-right & mid-right spawns
      { team: 1, x: (TACTICAL_COLS - 0.5) * cs, y: (TACTICAL_ROWS - 0.5) * cs, angle: Math.PI + 0.25 },
      { team: 1, x: (TACTICAL_COLS - 0.5) * cs, y: (TACTICAL_ROWS - 2.5) * cs, angle: Math.PI + 0.1 }
    ];

    this.tanks = spawns.map((sp, id) => ({
      id,
      team: sp.team,
      x: sp.x,
      y: sp.y,
      vx: 0,
      vy: 0,
      hullAngle: sp.angle,
      turretAngle: sp.angle,
      radius: this.rules.tankRadius,
      hp: this.rules.maxHp,
      maxHp: this.rules.maxHp,
      alive: true,
      ammo: this.rules.maxAmmo,
      maxAmmo: this.rules.maxAmmo,
      activeShells: 0,
      maxShells: this.rules.maxActiveShells,
      cooldown: 0,
      reloadTicks: 0,
      muzzleRevealUntilTick: -1,
      zoneBurnTicks: 0,
      inBush: false,
      kills: 0
    }));

    this.refreshBushStatus();
    this.updateVisionAndDiscovery();
  }

  private hasLineOfSight(x1: number, y1: number, x2: number, y2: number, ignoreWallIdx = -1): boolean {
    return this.wallsClear(x1, y1, x2, y2, ignoreWallIdx) && this.smokeClear(x1, y1, x2, y2);
  }

  private wallsClear(x1: number, y1: number, x2: number, y2: number, ignoreWallIdx = -1): boolean {
    return wallsClearOfSight(this.arena.walls, x1, y1, x2, y2, ignoreWallIdx);
  }

  private smokeClear(x1: number, y1: number, x2: number, y2: number): boolean {
    return smokeClearOfSight(this.smokes, this.rulesRevision, x1, y1, x2, y2);
  }

  // Rev 2: a cloud is seen when part of its disk is in vision range and walls don't hide its nearest point or center.
  private canTeamSeeSmoke(team: number, sm: TacticalSmoke): boolean {
    if (this.rulesRevision < 2) return this.canTeamSeePoint(team, sm.x, sm.y, this.rules.visionRadius + sm.radius);
    for (const a of this.tanks) {
      if (a.team !== team || !a.alive) continue;
      const d = Math.hypot(sm.x - a.x, sm.y - a.y);
      if (d - sm.radius > this.rules.visionRadius) continue;
      if (d <= sm.radius) return true;
      const k = (d - sm.radius) / d;
      const nx = a.x + (sm.x - a.x) * k;
      const ny = a.y + (sm.y - a.y) * k;
      if (this.wallsClear(a.x, a.y, nx, ny) || this.wallsClear(a.x, a.y, sm.x, sm.y)) return true;
    }
    return false;
  }

  private refreshBushStatus(): void {
    for (const t of this.tanks) {
      t.inBush = false;
      if (!t.alive) continue;
      for (const b of this.arena.bushes) {
        if (Math.hypot(t.x - b.x, t.y - b.y) <= b.radius) {
          t.inBush = true;
          break;
        }
      }
    }
  }

  private updateVisionAndDiscovery(): void {
    const cs = this.arena.cellSize;
    const rVis = this.rules.visionRadius;
    const rVisSq = rVis * rVis;

    for (const team of [0, 1] as const) {
      const activeSet = new Set<number>();
      const allies = this.tanks.filter((t) => t.team === team && t.alive);

      // 1. Discover cells
      for (let r = 0; r < TACTICAL_ROWS; r++) {
        const cy = (r + 0.5) * cs;
        for (let c = 0; c < TACTICAL_COLS; c++) {
          const cx = (c + 0.5) * cs;
          const idx = r * TACTICAL_COLS + c;
          for (const a of allies) {
            const dSq = (cx - a.x) * (cx - a.x) + (cy - a.y) * (cy - a.y);
            if (dSq <= rVisSq && this.hasLineOfSight(a.x, a.y, cx, cy)) {
              activeSet.add(idx);
              this.exploredCells[team].add(idx);
              break;
            }
          }
        }
      }
      this.visibleCells[team] = activeSet;

      // 2. Discover walls (midpoint or quarter-points visible within visionRadius)
      for (let wi = 0; wi < this.arena.walls.length; wi++) {
        if (this.discoveredWallIndices[team].has(wi)) continue;
        const w = this.arena.walls[wi];
        const mx = (w.x1 + w.x2) * 0.5;
        const my = (w.y1 + w.y2) * 0.5;
        for (const a of allies) {
          const dSq = (mx - a.x) * (mx - a.x) + (my - a.y) * (my - a.y);
          if (dSq <= (rVis + 45) * (rVis + 45) && this.hasLineOfSight(a.x, a.y, mx, my, wi)) {
            this.discoveredWallIndices[team].add(wi);
            break;
          }
        }
      }

      // 3. Discover bushes & depots
      for (const b of this.arena.bushes) {
        if (this.discoveredBushIds[team].has(b.id)) continue;
        for (const a of allies) {
          if (Math.hypot(b.x - a.x, b.y - a.y) <= rVis && this.hasLineOfSight(a.x, a.y, b.x, b.y)) {
            this.discoveredBushIds[team].add(b.id);
            break;
          }
        }
      }
      for (const d of this.arena.depots) {
        if (this.discoveredDepotIds[team].has(d.id)) continue;
        for (const a of allies) {
          if (Math.hypot(d.x - a.x, d.y - a.y) <= rVis && this.hasLineOfSight(a.x, a.y, d.x, d.y)) {
            this.discoveredDepotIds[team].add(d.id);
            break;
          }
        }
      }
    }
  }

  private canTeamSeeEnemy(team: number, enemy: InternalTank): boolean {
    if (!enemy.alive) return false;
    const muzzleRevealed = this.tick <= enemy.muzzleRevealUntilTick;
    let spotRange = this.rules.visionRadius;
    if (muzzleRevealed) {
      spotRange = this.rules.muzzleRevealRadius;
    } else if (enemy.inBush) {
      spotRange = this.rules.visionRadius * this.rules.bushSpotFactor;
    }
    const spotSq = spotRange * spotRange;

    for (const a of this.tanks) {
      if (a.team !== team || !a.alive) continue;
      const dSq = (enemy.x - a.x) * (enemy.x - a.x) + (enemy.y - a.y) * (enemy.y - a.y);
      if (dSq <= spotSq && this.hasLineOfSight(a.x, a.y, enemy.x, enemy.y)) {
        return true;
      }
    }
    return false;
  }

  private canTeamSeePoint(team: number, x: number, y: number, radius = this.rules.visionRadius): boolean {
    const rSq = radius * radius;
    for (const a of this.tanks) {
      if (a.team !== team || !a.alive) continue;
      const dSq = (x - a.x) * (x - a.x) + (y - a.y) * (y - a.y);
      if (dSq <= rSq && this.hasLineOfSight(a.x, a.y, x, y)) return true;
    }
    return false;
  }

  /** The enemy tanks `visibleEnemies` gives this team. */
  private spottedTanks(team: number): number[] {
    return this.tanks.filter((t) => t.team !== team && this.canTeamSeeEnemy(team, t)).map((t) => t.id);
  }

  /** The enemy shells `visibleShells` gives this team. */
  private spottedShells(team: number): number[] {
    return this.shells.filter((s) => s.ownerTeam !== team && this.canTeamSeePoint(team, s.x, s.y)).map((s) => s.id);
  }

  buildStateForTeam(team: number): TacticalStrategyState {
    const reloadReqTicks = Math.round(this.rules.reloadSecondsPerShell / this.rules.dt);
    const allies = this.tanks
      .filter((t) => t.team === team)
      .map((t) => ({
        id: t.id,
        x: t.x,
        y: t.y,
        hullAngle: t.hullAngle,
        turretAngle: t.turretAngle,
        radius: t.radius,
        hp: t.hp,
        maxHp: t.maxHp,
        alive: t.alive,
        ammo: t.ammo,
        maxAmmo: t.maxAmmo,
        activeShells: t.activeShells,
        maxShells: t.maxShells,
        cooldown: t.cooldown,
        reloadingProgress: Number(clamp(t.reloadTicks / Math.max(1, reloadReqTicks), 0, 1).toFixed(2)),
        inBush: t.inBush,
        concealmentBroken: this.tick <= t.muzzleRevealUntilTick
      }));

    const visibleEnemies = this.tanks
      .filter((t) => t.team !== team && this.canTeamSeeEnemy(team, t))
      .map((t) => ({
        id: t.id,
        x: t.x,
        y: t.y,
        hullAngle: t.hullAngle,
        turretAngle: t.turretAngle,
        radius: t.radius,
        hp: t.hp,
        maxHp: t.maxHp,
        inBush: t.inBush
      }));

    const visibleShells = this.shells
      .filter((s) => s.ownerTeam === team || this.canTeamSeePoint(team, s.x, s.y))
      .map((s) => ({
        id: s.id,
        ownerId: s.ownerId,
        ownerTeam: s.ownerTeam,
        x: s.x,
        y: s.y,
        vx: s.vx,
        vy: s.vy,
        bouncesLeft: s.bouncesLeft,
        ttl: s.ttl
      }));

    const visibleSmokes = this.smokes
      .filter((sm) => this.canTeamSeeSmoke(team, sm))
      .map((sm) => ({ ...sm }));

    const soundPings = this.pings
      .filter((p) => p.targetTeam === team && p.expiresTick >= this.tick)
      .map((p) => ({ x: p.x, y: p.y, tick: p.tick, kind: p.kind }));

    const discoveredWalls = Array.from(this.discoveredWallIndices[team]).map((idx) => ({
      ...this.arena.walls[idx]
    }));
    const discoveredBushes = this.arena.bushes
      .filter((b) => this.discoveredBushIds[team].has(b.id))
      .map((b) => ({ ...b }));
    const discoveredDepots = this.arena.depots
      .filter((d) => this.discoveredDepotIds[team].has(d.id))
      .map((d) => ({ ...d }));

    return {
      tick: this.tick,
      dt: this.rules.dt,
      time: Number((this.tick * this.rules.dt).toFixed(4)),
      team,
      allies,
      visibleEnemies,
      visibleShells,
      visibleSmokes,
      soundPings,
      map: {
        width: this.arena.width,
        height: this.arena.height,
        cols: this.arena.cols,
        rows: this.arena.rows,
        cellSize: this.arena.cellSize,
        safeZone: { ...this.safeZone },
        exploredCells: Array.from(this.exploredCells[team]),
        discoveredWalls,
        discoveredBushes,
        discoveredDepots
      },
      rules: { ...this.rules }
    };
  }

  captureFrame(events: TacticalEvent[] = []): TacticalReplayFrame {
    const reloadReqTicks = Math.round(this.rules.reloadSecondsPerShell / this.rules.dt);
    return {
      tick: this.tick,
      tanks: this.tanks.map((t) => ({
        id: t.id,
        team: t.team,
        x: Number(t.x.toFixed(1)),
        y: Number(t.y.toFixed(1)),
        hullAngle: Number(t.hullAngle.toFixed(3)),
        turretAngle: Number(t.turretAngle.toFixed(3)),
        hp: t.hp,
        ammo: t.ammo,
        reloadingProgress: Number(clamp(t.reloadTicks / Math.max(1, reloadReqTicks), 0, 1).toFixed(2)),
        alive: t.alive,
        inBush: t.inBush
      })),
      shells: this.shells.map((s) => ({
        id: s.id,
        ownerId: s.ownerId,
        ownerTeam: s.ownerTeam,
        x: Number(s.x.toFixed(1)),
        y: Number(s.y.toFixed(1)),
        vx: Number(s.vx.toFixed(1)),
        vy: Number(s.vy.toFixed(1)),
        bouncesLeft: s.bouncesLeft
      })),
      smokes: this.smokes.map((sm) => ({
        id: sm.id,
        x: Number(sm.x.toFixed(1)),
        y: Number(sm.y.toFixed(1)),
        radius: sm.radius,
        ttl: Number(sm.ttl.toFixed(2))
      })),
      safeZone: {
        minX: Number(this.safeZone.minX.toFixed(1)),
        minY: Number(this.safeZone.minY.toFixed(1)),
        maxX: Number(this.safeZone.maxX.toFixed(1)),
        maxY: Number(this.safeZone.maxY.toFixed(1))
      },
      soundPings: this.pings
        .filter((p) => p.expiresTick >= this.tick)
        .map((p) => ({ x: p.x, y: p.y, tick: p.tick, kind: p.kind, targetTeam: p.targetTeam })),
      exploredCells: [Array.from(this.exploredCells[0]), Array.from(this.exploredCells[1])],
      visibleCells: [Array.from(this.visibleCells[0]), Array.from(this.visibleCells[1])],
      spotted: [this.spottedTanks(0), this.spottedTanks(1)],
      spottedShells: [this.spottedShells(0), this.spottedShells(1)],
      events
    };
  }

  disqualifyTeam(team: number, reason: string, events: TacticalEvent[]): void {
    for (const t of this.tanks) {
      if (t.team === team && t.alive) {
        t.alive = false;
        t.hp = 0;
      }
    }
    events.push({ type: "fault", tick: this.tick, team, reason, disqualified: true });
  }

  private emitPing(x: number, y: number, targetTeam: number, kind: "fire" | "ram"): void {
    const jitter = 20;
    const jx = clamp(x + (this.rand() * 2 - 1) * jitter, 0, this.arena.width);
    const jy = clamp(y + (this.rand() * 2 - 1) * jitter, 0, this.arena.height);
    const durationTicks = Math.round(this.rules.soundPingDuration / this.rules.dt);
    this.pings.push({
      x: Number(jx.toFixed(1)),
      y: Number(jy.toFixed(1)),
      tick: this.tick,
      kind,
      targetTeam,
      expiresTick: this.tick + durationTicks
    });
  }

  private destroyTank(
    victim: InternalTank,
    killerId: number | null,
    cause: "shell" | "ram" | "zone",
    selfKill: boolean,
    friendlyFire: boolean,
    ricochet: boolean,
    events: TacticalEvent[]
  ): void {
    if (!victim.alive) return;
    victim.alive = false;
    victim.hp = 0;
    victim.reloadTicks = 0;
    if (killerId !== null && !selfKill && !friendlyFire) {
      const killer = this.tanks[killerId];
      if (killer) killer.kills++;
    }
    events.push({
      type: "kill",
      tick: this.tick,
      killerId,
      victimId: victim.id,
      cause,
      selfKill,
      friendlyFire,
      ricochet,
      x: Number(victim.x.toFixed(1)),
      y: Number(victim.y.toFixed(1))
    });
    // Spawn 10s burning wreck smoke cloud that blocks sight lines
    this.smokes.push({
      id: this.nextSmokeId++,
      x: victim.x,
      y: victim.y,
      radius: this.rules.wreckSmokeRadius,
      ttl: this.rules.wreckSmokeDuration
    });
  }

  step(teamActions: [TacticalSquadAction | null, TacticalSquadAction | null], preEvents: TacticalEvent[] = []): TacticalReplayFrame {
    const events: TacticalEvent[] = [...preEvents];
    const dt = this.rules.dt;
    const minWallDist = this.rules.tankRadius + this.rules.wallThickness * 0.5;
    const reloadReqTicks = Math.round(this.rules.reloadSecondsPerShell / dt);

    // 1. Decay smokes & expired pings; update shrinking safe zone after 75s
    this.smokes = this.smokes
      .map((s) => ({ ...s, ttl: s.ttl - dt }))
      .filter((s) => s.ttl > 0);
    this.pings = this.pings.filter((p) => p.expiresTick >= this.tick);

    if (this.tick >= this.rules.shrinkStartTick) {
      const frac = clamp(
        (this.tick - this.rules.shrinkStartTick) / Math.max(1, this.rules.maxTicks - this.rules.shrinkStartTick),
        0,
        1
      );
      const insetX = ((this.arena.width - 240) * 0.5) * frac;
      const insetY = ((this.arena.height - 180) * 0.5) * frac;
      this.safeZone = {
        minX: insetX,
        minY: insetY,
        maxX: this.arena.width - insetX,
        maxY: this.arena.height - insetY
      };
    }

    // 2. Apply tank hull movement, speed-coupled hull turn, independent turret rotation, and stationary depot reloading
    for (const tank of this.tanks) {
      if (!tank.alive) {
        tank.vx = 0;
        tank.vy = 0;
        continue;
      }
      tank.cooldown = Math.max(0, tank.cooldown - dt);
      const squadAct = teamActions[tank.team];
      const act = squadAct ? squadAct[String(tank.id)] : undefined;

      const drive = act && Number.isFinite(act.drive) ? clamp(act.drive, -1, 1) : 0;
      const turn = act && Number.isFinite(act.turn) ? clamp(act.turn, -1, 1) : 0;
      const turretTurn = act && Number.isFinite(act.turretTurn) ? clamp(act.turretTurn, -1, 1) : 0;

      // Robocode-style realistic coupling: moving at full speed slightly lowers hull turn rate
      const hullTurnRate = this.rules.turnSpeed * (1 - 0.25 * Math.abs(drive));
      const dHull = turn * hullTurnRate * dt;
      tank.hullAngle = normalizeAngle(tank.hullAngle + dHull);
      // Turret rides the hull + independent turretTurn
      tank.turretAngle = normalizeAngle(tank.turretAngle + dHull + turretTurn * this.rules.turretSpeed * dt);

      const speed = drive >= 0 ? this.rules.tankSpeed : this.rules.tankSpeed * this.rules.reverseScale;
      const prevX = tank.x;
      const prevY = tank.y;
      tank.vx = Math.cos(tank.hullAngle) * drive * speed;
      tank.vy = Math.sin(tank.hullAngle) * drive * speed;
      tank.x += tank.vx * dt;
      tank.y += tank.vy * dt;

      // Stationary ammo depot resupply (moving OR attempting to fire cancels reload immediately!)
      const inDepot = this.arena.depots.some((d) => Math.hypot(tank.x - d.x, tank.y - d.y) <= d.radius);
      const moved = Math.abs(drive) >= 0.05 || Math.hypot(tank.x - prevX, tank.y - prevY) >= 0.5;
      const attemptingFire = Boolean(act?.fire);
      if (inDepot && !moved && !attemptingFire && tank.ammo < tank.maxAmmo) {
        tank.reloadTicks++;
        if (tank.reloadTicks >= reloadReqTicks) {
          tank.reloadTicks = 0;
          tank.ammo = Math.min(tank.maxAmmo, tank.ammo + 1);
          events.push({ type: "reload", tick: this.tick, tankId: tank.id, ammo: tank.ammo, x: tank.x, y: tank.y });
        }
      } else {
        tank.reloadTicks = 0;
      }
    }

    // 3. Wall sliding & Tank-vs-Tank ramming collision (mutual damage based on impact armor arc!)
    for (let iter = 0; iter < 3; iter++) {
      for (const tank of this.tanks) {
        if (!tank.alive) continue;
        for (const w of this.arena.walls) {
          const cp = closestPointOnSegment(tank.x, tank.y, w.x1, w.y1, w.x2, w.y2);
          if (cp.distSq < minWallDist * minWallDist) {
            const dist = Math.sqrt(cp.distSq);
            if (dist > EPS) {
              const push = minWallDist - dist;
              tank.x += ((tank.x - cp.x) / dist) * push;
              tank.y += ((tank.y - cp.y) / dist) * push;
            }
          }
        }
        tank.x = clamp(tank.x, minWallDist, this.arena.width - minWallDist);
        tank.y = clamp(tank.y, minWallDist, this.arena.height - minWallDist);
      }

      for (let i = 0; i < this.tanks.length; i++) {
        for (let j = i + 1; j < this.tanks.length; j++) {
          const a = this.tanks[i];
          const b = this.tanks[j];
          if (!a.alive || !b.alive) continue;
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const minDist = a.radius + b.radius;
          const dSq = dx * dx + dy * dy;
          if (dSq < minDist * minDist && dSq > EPS) {
            const d = Math.sqrt(dSq);
            const nx = dx / d;
            const ny = dy / d;

            // Check ramming collision on first pass only
            if (iter === 0) {
              const closingSpeed = (a.vx - b.vx) * nx + (a.vy - b.vy) * ny;
              const pairKey = `${a.id}:${b.id}`;
              const cdUntil = this.ramCooldownUntil.get(pairKey) ?? -1;
              if (closingSpeed >= this.rules.ramMinClosingSpeed && this.tick >= cdUntil) {
                this.ramCooldownUntil.set(
                  pairKey,
                  this.tick + Math.round(this.rules.ramCooldownSeconds / dt)
                );
                // Angle from A -> B is where B struck A; angle from B -> A is where A struck B
                const arcA = classifyArmorArc(a.hullAngle, Math.atan2(dy, dx));
                const arcB = classifyArmorArc(b.hullAngle, Math.atan2(-dy, -dx));
                const dmgA = arcA === "front" ? 1 : 2;
                const dmgB = arcB === "front" ? 1 : 2;
                const cx = (a.x + b.x) * 0.5;
                const cy = (a.y + b.y) * 0.5;

                a.hp = Math.max(0, a.hp - dmgA);
                b.hp = Math.max(0, b.hp - dmgB);
                a.reloadTicks = 0;
                b.reloadTicks = 0;

                events.push({
                  type: "ram",
                  tick: this.tick,
                  tankA: a.id,
                  tankB: b.id,
                  dmgA,
                  dmgB,
                  arcA,
                  arcB,
                  x: Number(cx.toFixed(1)),
                  y: Number(cy.toFixed(1))
                });

                // Acoustic ping for EVERY team that cannot see the collision point (symmetric!)
                for (const listenerTeam of [0, 1] as const) {
                  if (!this.canTeamSeePoint(listenerTeam, cx, cy)) {
                    this.emitPing(cx, cy, listenerTeam, "ram");
                  }
                }

                const friendlyRam = a.team === b.team;
                if (a.hp <= 0) {
                  this.destroyTank(a, b.id, "ram", false, friendlyRam, false, events);
                }
                if (b.hp <= 0) {
                  this.destroyTank(b, a.id, "ram", false, friendlyRam, false, events);
                }
              }
            }

            const push = (minDist - d) * 0.5;
            a.x -= nx * push;
            a.y -= ny * push;
            b.x += nx * push;
            b.y += ny * push;
          }
        }
      }
    }

    // 4. Process firing from turretAngle (independent finite ammo per tank + muzzle reveal + sound ping)
    const muzzleDist = this.rules.tankRadius + this.rules.shellRadius + 2;
    for (const tank of this.tanks) {
      if (!tank.alive) continue;
      const squadAct = teamActions[tank.team];
      const act = squadAct ? squadAct[String(tank.id)] : undefined;
      if (!act?.fire) continue;
      if (tank.cooldown > EPS || tank.activeShells >= tank.maxShells || tank.ammo <= 0) continue;

      const mx = Math.cos(tank.turretAngle) * muzzleDist;
      const my = Math.sin(tank.turretAngle) * muzzleDist;
      let blocked = false;
      for (const w of this.arena.walls) {
        if (intersectRaySegment(tank.x, tank.y, mx, my, w)) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;

      const shell: InternalShell = {
        id: this.nextShellId++,
        ownerId: tank.id,
        ownerTeam: tank.team,
        x: tank.x + mx,
        y: tank.y + my,
        vx: Math.cos(tank.turretAngle) * this.rules.shellSpeed,
        vy: Math.sin(tank.turretAngle) * this.rules.shellSpeed,
        bouncesLeft: this.rules.maxBounces,
        bouncesUsed: 0,
        ttl: this.rules.shellTtl,
        age: 0
      };
      this.shells.push(shell);
      tank.ammo--;
      tank.activeShells++;
      tank.cooldown = this.rules.fireCooldown;
      tank.reloadTicks = 0; // Firing cancels reload
      tank.muzzleRevealUntilTick = this.tick + Math.round(this.rules.muzzleRevealSeconds / dt);

      events.push({
        type: "fire",
        tick: this.tick,
        tankId: tank.id,
        team: tank.team,
        shellId: shell.id,
        x: Number(shell.x.toFixed(1)),
        y: Number(shell.y.toFixed(1))
      });

      const enemyTeam = 1 - tank.team;
      if (!this.canTeamSeeEnemy(enemyTeam, tank)) {
        this.emitPing(tank.x, tank.y, enemyTeam, "fire");
      }
    }

    // 5. Advance shells with exact swept ricochet + directional armor damage + friendly fire
    const surviving: InternalShell[] = [];
    for (const shell of this.shells) {
      shell.ttl -= dt;
      shell.age += dt;
      if (shell.ttl <= 0) {
        this.decrementShell(shell.ownerId);
        continue;
      }

      let remTime = dt;
      let alive = true;
      let guard = 0;

      while (remTime > EPS && alive && guard < 6) {
        guard++;
        const dx = shell.vx * remTime;
        const dy = shell.vy * remTime;

        let bestWall: { t: number; nx: number; ny: number; hx: number; hy: number } | null = null;
        for (const w of this.arena.walls) {
          const hit = intersectRaySegment(shell.x, shell.y, dx, dy, w);
          if (hit && (!bestWall || hit.t < bestWall.t)) bestWall = hit;
        }

        let bestTank: { t: number; tank: InternalTank } | null = null;
        for (const tank of this.tanks) {
          if (!tank.alive) continue;
          if (tank.id === shell.ownerId && shell.age < this.rules.selfDamageGrace) continue;
          const hitT = intersectSegmentCircle(
            shell.x,
            shell.y,
            dx,
            dy,
            tank.x,
            tank.y,
            tank.radius + this.rules.shellRadius
          );
          if (hitT !== null && (!bestTank || hitT < bestTank.t)) bestTank = { t: hitT, tank };
        }

        if (bestTank && (!bestWall || bestTank.t <= bestWall.t)) {
          const hx = shell.x + dx * bestTank.t;
          const hy = shell.y + dy * bestTank.t;
          const victim = bestTank.tank;

          // Directional armor: angle from victim toward incoming shell source (-vx, -vy)
          const incomingAngle = Math.atan2(-shell.vy, -shell.vx);
          const arc = classifyArmorArc(victim.hullAngle, incomingAngle);
          const baseDmg = arc === "front" ? 1 : arc === "side" ? 2 : 3;
          const ricochet = shell.bouncesUsed > 0;
          const damage = Math.min(victim.hp, baseDmg + (ricochet ? 1 : 0));
          const selfKill = victim.id === shell.ownerId;
          const friendlyFire = victim.team === shell.ownerTeam && !selfKill;

          victim.hp = Math.max(0, victim.hp - damage);
          events.push({
            type: "hit",
            tick: this.tick,
            shooterId: shell.ownerId,
            victimId: victim.id,
            damage,
            arc,
            ricochet,
            friendlyFire,
            x: Number(hx.toFixed(1)),
            y: Number(hy.toFixed(1))
          });

          if (victim.hp <= 0) {
            this.destroyTank(victim, shell.ownerId, "shell", selfKill, friendlyFire, ricochet, events);
          }

          alive = false;
          this.decrementShell(shell.ownerId);
          break;
        }

        if (bestWall) {
          shell.x = bestWall.hx + bestWall.nx * 0.25;
          shell.y = bestWall.hy + bestWall.ny * 0.25;
          remTime *= Math.max(0, 1 - bestWall.t);

          if (shell.bouncesLeft > 0) {
            const dot = shell.vx * bestWall.nx + shell.vy * bestWall.ny;
            shell.vx -= 2 * dot * bestWall.nx;
            shell.vy -= 2 * dot * bestWall.ny;
            shell.bouncesLeft--;
            shell.bouncesUsed++;
            events.push({
              type: "bounce",
              tick: this.tick,
              shellId: shell.id,
              ownerId: shell.ownerId,
              x: Number(bestWall.hx.toFixed(1)),
              y: Number(bestWall.hy.toFixed(1)),
              bouncesLeft: shell.bouncesLeft
            });
          } else {
            alive = false;
            this.decrementShell(shell.ownerId);
          }
        } else {
          shell.x += dx;
          shell.y += dy;
          remTime = 0;
        }
      }

      if (alive) surviving.push(shell);
    }
    this.shells = surviving;

    // 6. Shrinking safe zone damage (outside zone burns 1 HP every 1.5s)
    if (this.tick >= this.rules.shrinkStartTick) {
      for (const tank of this.tanks) {
        if (!tank.alive) continue;
        const outside =
          tank.x < this.safeZone.minX ||
          tank.x > this.safeZone.maxX ||
          tank.y < this.safeZone.minY ||
          tank.y > this.safeZone.maxY;
        if (outside) {
          tank.zoneBurnTicks++;
          if (tank.zoneBurnTicks >= 30) {
            tank.zoneBurnTicks = 0;
            tank.hp = Math.max(0, tank.hp - 1);
            events.push({
              type: "zone_burn",
              tick: this.tick,
              tankId: tank.id,
              hp: tank.hp,
              x: Number(tank.x.toFixed(1)),
              y: Number(tank.y.toFixed(1))
            });
            if (tank.hp <= 0) {
              this.destroyTank(tank, null, "zone", false, false, false, events);
            }
          }
        } else {
          tank.zoneBurnTicks = 0;
        }
      }
    }

    // 7. Refresh bush status & 3-state fog-of-war discovery
    this.tick++;
    this.refreshBushStatus();
    this.updateVisionAndDiscovery();

    // 8. Check round termination
    const alive0 = this.tanks.filter((t) => t.team === 0 && t.alive);
    const alive1 = this.tanks.filter((t) => t.team === 1 && t.alive);
    if (alive0.length > 0 && alive1.length === 0) {
      this.done = true;
      this.outcome = "win";
      this.winnerTeam = 0;
    } else if (alive1.length > 0 && alive0.length === 0) {
      this.done = true;
      this.outcome = "win";
      this.winnerTeam = 1;
    } else if (alive0.length === 0 && alive1.length === 0) {
      this.done = true;
      this.outcome = "draw";
      this.winnerTeam = null;
    } else if (this.tick >= this.rules.maxTicks) {
      this.done = true;
      const hp0 = alive0.reduce((a, t) => a + t.hp, 0);
      const hp1 = alive1.reduce((a, t) => a + t.hp, 0);
      const kills0 = this.tanks.filter((t) => t.team === 0).reduce((a, t) => a + t.kills, 0);
      const kills1 = this.tanks.filter((t) => t.team === 1).reduce((a, t) => a + t.kills, 0);
      if (hp0 !== hp1) {
        this.outcome = "win";
        this.winnerTeam = hp0 > hp1 ? 0 : 1;
      } else if (alive0.length !== alive1.length) {
        this.outcome = "win";
        this.winnerTeam = alive0.length > alive1.length ? 0 : 1;
      } else if (kills0 !== kills1) {
        this.outcome = "win";
        this.winnerTeam = kills0 > kills1 ? 0 : 1;
      } else {
        this.outcome = "draw";
        this.winnerTeam = null;
      }
    }

    return this.captureFrame(events);
  }

  private decrementShell(ownerId: number): void {
    const owner = this.tanks[ownerId];
    if (owner && owner.activeShells > 0) owner.activeShells--;
  }
}
