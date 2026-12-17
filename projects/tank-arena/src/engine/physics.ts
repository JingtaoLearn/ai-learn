import type {
  ArenaLayout,
  ArenaRules,
  MatchEvent,
  ReplayFrame,
  ShellSnapshot,
  StrategyAction,
  StrategyState,
  TankSnapshot,
  WallSegment
} from "../shared/types.js";
import { generateArena, getSpawnPoints } from "./maze.js";

export const DEFAULT_RULES: ArenaRules = {
  dt: 0.05,
  maxTicks: 2400,
  shrinkStartTick: 1500,
  tankRadius: 14,
  tankSpeed: 135,
  reverseScale: 0.72,
  turnSpeed: 3.2,
  shellRadius: 3.5,
  shellSpeed: 270,
  maxBounces: 3,
  shellTtl: 6.0,
  fireCooldown: 0.35,
  maxActiveShells: 5,
  selfDamageGrace: 0.22,
  wallThickness: 6
};

export const TANK_COLORS = ["#c96442", "#2f6b8a", "#3f7d4d", "#8d58a3"];

const EPS = 1e-6;

export function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function normalizeAngle(a: number): number {
  let r = a % (Math.PI * 2);
  if (r > Math.PI) r -= Math.PI * 2;
  if (r < -Math.PI) r += Math.PI * 2;
  return r;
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
  if (a < EPS) {
    return fx * fx + fy * fy <= r * r ? 0 : null;
  }
  const b = 2 * (fx * dx + fy * dy);
  const c = fx * fx + fy * fy - r * r;
  if (c <= 0) return 0;
  const disc = b * b - 4 * a * c;
  if (disc < 0) return null;
  const sqrtDisc = Math.sqrt(disc);
  const t1 = (-b - sqrtDisc) / (2 * a);
  if (t1 >= 0 && t1 <= 1) return t1;
  const t2 = (-b + sqrtDisc) / (2 * a);
  if (t2 >= 0 && t2 <= 1) return t2;
  return null;
}

export class TankSimulation {
  readonly arena: ArenaLayout;
  readonly rules: ArenaRules;
  tick = 0;
  tanks: TankSnapshot[];
  shells: ShellSnapshot[] = [];
  private nextShellId = 1;
  done = false;
  winnerSeat: number | null = null;
  outcome: "win" | "draw" = "draw";
  safeZone: { minX: number; minY: number; maxX: number; maxY: number };

  constructor(
    seed: number,
    entries: Array<{ strategyId: string; name: string }>,
    rules: ArenaRules = DEFAULT_RULES
  ) {
    if (entries.length < 2 || entries.length > 4) {
      throw new Error(`Expected 2 to 4 participants, received ${entries.length}`);
    }
    this.arena = generateArena(seed);
    this.rules = { ...rules };
    this.safeZone = { minX: 0, minY: 0, maxX: this.arena.width, maxY: this.arena.height };
    const spawns = getSpawnPoints(entries.length, seed);

    this.tanks = entries.map((entry, idx) => ({
      id: idx,
      strategyId: entry.strategyId,
      name: entry.name,
      color: TANK_COLORS[idx % TANK_COLORS.length],
      x: spawns[idx].x,
      y: spawns[idx].y,
      angle: spawns[idx].angle,
      radius: this.rules.tankRadius,
      alive: true,
      cooldown: 0,
      activeShells: 0,
      maxShells: this.rules.maxActiveShells,
      kills: 0,
      faults: 0
    }));
  }

  buildStateForTank(tankId: number): StrategyState {
    const me = this.tanks[tankId];
    return {
      tick: this.tick,
      dt: this.rules.dt,
      time: Number((this.tick * this.rules.dt).toFixed(4)),
      me: {
        id: me.id,
        name: me.name,
        x: me.x,
        y: me.y,
        angle: me.angle,
        radius: me.radius,
        alive: me.alive,
        cooldown: me.cooldown,
        activeShells: me.activeShells,
        maxShells: me.maxShells
      },
      enemies: this.tanks
        .filter((t) => t.id !== tankId)
        .map((t) => ({
          id: t.id,
          name: t.name,
          x: t.x,
          y: t.y,
          angle: t.angle,
          radius: t.radius,
          alive: t.alive,
          cooldown: t.cooldown
        })),
      shells: this.shells.map((s) => ({
        id: s.id,
        ownerId: s.ownerId,
        x: s.x,
        y: s.y,
        vx: s.vx,
        vy: s.vy,
        bouncesLeft: s.bouncesLeft,
        ttl: s.ttl
      })),
      arena: {
        width: this.arena.width,
        height: this.arena.height,
        cols: this.arena.cols,
        rows: this.arena.rows,
        cellSize: this.arena.cellSize,
        walls: this.arena.walls.map((w) => ({ ...w }))
      },
      rules: {
        dt: this.rules.dt,
        maxTicks: this.rules.maxTicks,
        shrinkStartTick: this.rules.shrinkStartTick,
        tankRadius: this.rules.tankRadius,
        tankSpeed: this.rules.tankSpeed,
        reverseScale: this.rules.reverseScale,
        turnSpeed: this.rules.turnSpeed,
        shellRadius: this.rules.shellRadius,
        shellSpeed: this.rules.shellSpeed,
        maxBounces: this.rules.maxBounces,
        shellTtl: this.rules.shellTtl,
        fireCooldown: this.rules.fireCooldown,
        maxActiveShells: this.rules.maxActiveShells,
        selfDamageGrace: this.rules.selfDamageGrace,
        wallThickness: this.rules.wallThickness
      }
    };
  }

  captureFrame(events: MatchEvent[] = []): ReplayFrame {
    return {
      tick: this.tick,
      tanks: this.tanks.map((t) => ({
        id: t.id,
        x: Number(t.x.toFixed(2)),
        y: Number(t.y.toFixed(2)),
        angle: Number(t.angle.toFixed(4)),
        alive: t.alive,
        cooldown: Number(t.cooldown.toFixed(3))
      })),
      shells: this.shells.map((s) => ({
        id: s.id,
        ownerId: s.ownerId,
        x: Number(s.x.toFixed(2)),
        y: Number(s.y.toFixed(2)),
        vx: Number(s.vx.toFixed(2)),
        vy: Number(s.vy.toFixed(2)),
        bouncesLeft: s.bouncesLeft
      })),
      safeZone:
        this.rules.shrinkStartTick !== undefined && this.tick >= this.rules.shrinkStartTick
          ? {
              minX: Number(this.safeZone.minX.toFixed(1)),
              minY: Number(this.safeZone.minY.toFixed(1)),
              maxX: Number(this.safeZone.maxX.toFixed(1)),
              maxY: Number(this.safeZone.maxY.toFixed(1))
            }
          : undefined,
      events
    };
  }

  disqualifyTank(tankId: number, reason: string, events: MatchEvent[]): void {
    const tank = this.tanks[tankId];
    if (!tank || !tank.alive) return;
    tank.alive = false;
    events.push({ type: "fault", tick: this.tick, tankId, reason, disqualified: true });
  }

  step(actions: Array<StrategyAction | null>, preEvents: MatchEvent[] = []): ReplayFrame {
    const events: MatchEvent[] = [...preEvents];
    const dt = this.rules.dt;
    const minWallDist = this.rules.tankRadius + this.rules.wallThickness * 0.5;

    // Late-game shrinking safe zone (breaks stalemate draws after shrinkStartTick, default 1500 = 75s)
    if (this.rules.shrinkStartTick !== undefined && this.tick >= this.rules.shrinkStartTick) {
      const frac = clamp(
        (this.tick - this.rules.shrinkStartTick) / Math.max(1, this.rules.maxTicks - this.rules.shrinkStartTick),
        0,
        1
      );
      const insetX = ((this.arena.width - 180) * 0.5) * frac;
      const insetY = ((this.arena.height - 140) * 0.5) * frac;
      this.safeZone = {
        minX: insetX,
        minY: insetY,
        maxX: this.arena.width - insetX,
        maxY: this.arena.height - insetY
      };
    }

    for (const tank of this.tanks) {
      if (!tank.alive) continue;
      tank.cooldown = Math.max(0, tank.cooldown - dt);
      const act = actions[tank.id];
      if (!act) continue;

      const turn = clamp(Number.isFinite(act.turn) ? act.turn : 0, -1, 1);
      const drive = clamp(Number.isFinite(act.drive) ? act.drive : 0, -1, 1);

      tank.angle = normalizeAngle(tank.angle + turn * this.rules.turnSpeed * dt);
      const speed = drive >= 0 ? this.rules.tankSpeed : this.rules.tankSpeed * this.rules.reverseScale;
      tank.x += Math.cos(tank.angle) * drive * speed * dt;
      tank.y += Math.sin(tank.angle) * drive * speed * dt;
    }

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
            const push = (minDist - d) * 0.5;
            const nx = dx / d;
            const ny = dy / d;
            a.x -= nx * push;
            a.y -= ny * push;
            b.x += nx * push;
            b.y += ny * push;
          }
        }
      }
    }

    const muzzleDist = this.rules.tankRadius + this.rules.shellRadius + 2;
    for (const tank of this.tanks) {
      if (!tank.alive) continue;
      const act = actions[tank.id];
      if (!act?.fire) continue;
      if (tank.cooldown > EPS || tank.activeShells >= tank.maxShells) continue;

      const mx = Math.cos(tank.angle) * muzzleDist;
      const my = Math.sin(tank.angle) * muzzleDist;
      let blockedByWall = false;
      for (const w of this.arena.walls) {
        if (intersectRaySegment(tank.x, tank.y, mx, my, w)) {
          blockedByWall = true;
          break;
        }
      }
      if (blockedByWall) continue;

      const shell: ShellSnapshot = {
        id: this.nextShellId++,
        ownerId: tank.id,
        x: tank.x + mx,
        y: tank.y + my,
        vx: Math.cos(tank.angle) * this.rules.shellSpeed,
        vy: Math.sin(tank.angle) * this.rules.shellSpeed,
        bouncesLeft: this.rules.maxBounces,
        bouncesUsed: 0,
        ttl: this.rules.shellTtl,
        age: 0
      };
      this.shells.push(shell);
      tank.activeShells++;
      tank.cooldown = this.rules.fireCooldown;
      events.push({ type: "fire", tick: this.tick, tankId: tank.id, shellId: shell.id, x: shell.x, y: shell.y });
    }

    const survivingShells: ShellSnapshot[] = [];
    for (const shell of this.shells) {
      shell.ttl -= dt;
      shell.age += dt;
      if (shell.ttl <= 0) {
        this.decrementShellCount(shell.ownerId);
        continue;
      }

      let remTime = dt;
      let alive = true;
      let bounceGuard = 0;

      while (remTime > EPS && alive && bounceGuard < 6) {
        bounceGuard++;
        const dx = shell.vx * remTime;
        const dy = shell.vy * remTime;

        let bestWall: { t: number; nx: number; ny: number; hx: number; hy: number } | null = null;
        for (const w of this.arena.walls) {
          const hit = intersectRaySegment(shell.x, shell.y, dx, dy, w);
          if (hit && (!bestWall || hit.t < bestWall.t)) {
            bestWall = hit;
          }
        }

        let bestTank: { t: number; tank: TankSnapshot } | null = null;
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
          if (hitT !== null && (!bestTank || hitT < bestTank.t)) {
            bestTank = { t: hitT, tank };
          }
        }

        if (bestTank && (!bestWall || bestTank.t <= bestWall.t)) {
          const hx = shell.x + dx * bestTank.t;
          const hy = shell.y + dy * bestTank.t;
          bestTank.tank.alive = false;
          const selfKill = bestTank.tank.id === shell.ownerId;
          if (!selfKill) {
            this.tanks[shell.ownerId].kills++;
          }
          events.push({
            type: "kill",
            tick: this.tick,
            killerId: shell.ownerId,
            victimId: bestTank.tank.id,
            x: Number(hx.toFixed(2)),
            y: Number(hy.toFixed(2)),
            selfKill,
            ricochet: shell.bouncesUsed > 0
          });
          alive = false;
          this.decrementShellCount(shell.ownerId);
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
              x: Number(bestWall.hx.toFixed(2)),
              y: Number(bestWall.hy.toFixed(2)),
              bouncesLeft: shell.bouncesLeft
            });
          } else {
            alive = false;
            this.decrementShellCount(shell.ownerId);
          }
        } else {
          shell.x += dx;
          shell.y += dy;
          remTime = 0;
        }
      }

      if (alive) {
        survivingShells.push(shell);
      }
    }
    this.shells = survivingShells;

    // Eliminate tanks caught outside the shrinking safe zone
    if (this.rules.shrinkStartTick !== undefined && this.tick >= this.rules.shrinkStartTick) {
      for (const tank of this.tanks) {
        if (!tank.alive) continue;
        if (
          tank.x < this.safeZone.minX ||
          tank.x > this.safeZone.maxX ||
          tank.y < this.safeZone.minY ||
          tank.y > this.safeZone.maxY
        ) {
          tank.alive = false;
          events.push({
            type: "kill",
            tick: this.tick,
            killerId: tank.id,
            victimId: tank.id,
            x: Number(tank.x.toFixed(2)),
            y: Number(tank.y.toFixed(2)),
            selfKill: true,
            ricochet: false
          });
        }
      }
    }

    this.tick++;
    const aliveTanks = this.tanks.filter((t) => t.alive);
    if (aliveTanks.length === 1) {
      this.done = true;
      this.outcome = "win";
      this.winnerSeat = aliveTanks[0].id;
    } else if (aliveTanks.length === 0) {
      this.done = true;
      this.outcome = "draw";
      this.winnerSeat = null;
    } else if (this.tick >= this.rules.maxTicks) {
      this.done = true;
      const sorted = [...aliveTanks].sort((a, b) => b.kills - a.kills);
      if (sorted.length >= 2 && sorted[0].kills > sorted[1].kills) {
        this.outcome = "win";
        this.winnerSeat = sorted[0].id;
      } else {
        this.outcome = "draw";
        this.winnerSeat = null;
      }
    }

    return this.captureFrame(events);
  }

  private decrementShellCount(ownerId: number): void {
    const owner = this.tanks[ownerId];
    if (owner && owner.activeShells > 0) {
      owner.activeShells--;
    }
  }
}
