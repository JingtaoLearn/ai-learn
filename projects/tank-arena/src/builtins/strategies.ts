export interface BuiltinStrategySpec {
  id: string;
  name: string;
  author: string;
  description: string;
  code: string;
}

export const STARTER_TEMPLATE_CODE = `/**
 * Unified Tank Arena Strategy Template (v1)
 * Required: function decide(state, memory) -> { drive, turn, fire }
 * Optional: function init(meta, memory)
 */
function init(meta, memory) {
  memory.patrolDir = 1;
}

function decide(state, memory) {
  const me = state.me;
  const enemy = state.enemies.find((e) => e.alive);
  if (!enemy) {
    return { drive: 0, turn: 0, fire: false };
  }

  // Angle toward nearest living enemy
  const dx = enemy.x - me.x;
  const dy = enemy.y - me.y;
  const targetAngle = Math.atan2(dy, dx);
  let diff = targetAngle - me.angle;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;

  const turn = Math.max(-1, Math.min(1, diff * 2.5));
  const aligned = Math.abs(diff) < 0.14;
  const dist = Math.hypot(dx, dy);

  return {
    drive: dist > 160 ? 0.75 : 0.2,
    turn,
    fire: aligned && me.cooldown <= 0 && me.activeShells < me.maxShells
  };
}
`;

export const AI_PROMPT_SPEC = `Write a JavaScript strategy for Tank Arena (2D ricochet maze tank battle).

STRICT CONTRACT:
- Pure synchronous JavaScript (no import, require, fetch, timers, eval, process, globalThis).
- Must define: function decide(state, memory) returning { drive, turn, fire }.
- Optional: function init(meta, memory) called once at round start.
- drive: finite number in [-1, 1] (+1 forward, -1 reverse).
- turn: finite number in [-1, 1] (+1 clockwise, -1 counter-clockwise).
- fire: boolean.
- Performance budget: < 8ms average, < 25ms peak per tick (20 Hz, dt = 0.05s).

STATE SHAPE:
- state.tick, state.dt (0.05), state.time
- state.me: { id, name, x, y, angle, radius (14), alive, cooldown, activeShells, maxShells (5) }
- state.enemies: [{ id, name, x, y, angle, radius, alive, cooldown }]
- state.shells: [{ id, ownerId, x, y, vx, vy, bouncesLeft (0..3), ttl }]
- state.arena: { width (900), height (630), cols (10), rows (7), cellSize (90), walls: [{ x1, y1, x2, y2 }] }
- state.rules: { tankSpeed (135), reverseScale (0.72), turnSpeed (3.2), shellSpeed (270), maxBounces (3), shellTtl (6), fireCooldown (0.35), selfDamageGrace (0.22) }

KEY MECHANICS:
- Shells bounce up to 3 times off arena.walls and can kill the shooter after selfDamageGrace (0.22s).
- One hit destroys any tank.
- Combine obstacle navigation, incoming shell trajectory dodging (including wall reflections), and direct + 1-bounce/2-bounce ricochet bank-shot aiming.

Return ONLY the runnable JavaScript code defining decide(state, memory).`;

export const BUILTIN_STRATEGIES: BuiltinStrategySpec[] = [
  {
    id: "builtin-target-dummy",
    name: "TargetDummy",
    author: "Arena Built-in",
    description: "Tier 0 baseline: slow patrol with opportunistic straight shots.",
    code: `function decide(state, memory) {
  const me = state.me;
  const enemy = state.enemies.find((e) => e.alive);
  if (!enemy) return { drive: 0, turn: 0, fire: false };

  const dx = enemy.x - me.x;
  const dy = enemy.y - me.y;
  let diff = Math.atan2(dy, dx) - me.angle;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;

  const turn = Math.max(-1, Math.min(1, diff * 1.4));
  const fire = Math.abs(diff) < 0.12 && state.tick % 12 === 0;
  return { drive: 0.35, turn, fire };
}`
  },
  {
    id: "builtin-chaser-bot",
    name: "ChaserBot",
    author: "Arena Built-in",
    description: "Tier 1 aggressive pursuer: whisker wall-avoidance and direct line-of-sight firing.",
    code: `function rayWallDist(px, py, ang, maxD, walls) {
  const dx = Math.cos(ang) * maxD;
  const dy = Math.sin(ang) * maxD;
  let best = maxD;
  for (let i = 0; i < walls.length; i++) {
    const w = walls[i];
    const wx = w.x2 - w.x1;
    const wy = w.y2 - w.y1;
    const denom = dx * wy - dy * wx;
    if (Math.abs(denom) < 1e-6) continue;
    const qpx = w.x1 - px;
    const qpy = w.y1 - py;
    const t = (qpx * wy - qpy * wx) / denom;
    const u = (qpx * dy - qpy * dx) / denom;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
      const d = t * maxD;
      if (d < best) best = d;
    }
  }
  return best;
}

function normAngle(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function decide(state, memory) {
  const me = state.me;
  const walls = state.arena.walls;
  let enemy = null;
  let bestDist = Infinity;
  for (const e of state.enemies) {
    if (!e.alive) continue;
    const d = Math.hypot(e.x - me.x, e.y - me.y);
    if (d < bestDist) { bestDist = d; enemy = e; }
  }
  if (!enemy) return { drive: 0, turn: 0, fire: false };

  const aimAng = Math.atan2(enemy.y - me.y, enemy.x - me.x);
  const losWall = rayWallDist(me.x, me.y, aimAng, bestDist, walls);
  const hasLos = losWall >= bestDist - 8;

  const front = rayWallDist(me.x, me.y, me.angle, 56, walls);
  const left = rayWallDist(me.x, me.y, me.angle - 0.65, 64, walls);
  const right = rayWallDist(me.x, me.y, me.angle + 0.65, 64, walls);

  if (hasLos) {
    const diff = normAngle(aimAng - me.angle);
    const turn = Math.max(-1, Math.min(1, diff * 3.0));
    const drive = bestDist > 180 && front > 36 ? 0.85 : (bestDist < 105 ? -0.5 : 0.15);
    return {
      drive,
      turn,
      fire: Math.abs(diff) < 0.11 && me.cooldown <= 0 && me.activeShells < 3
    };
  }

  let steer = normAngle(aimAng - me.angle);
  if (front < 38) {
    steer = left > right ? -1 : 1;
    return { drive: front < 22 ? -0.6 : 0.2, turn: steer, fire: false };
  }
  const avoid = (right - left) * 0.025;
  return {
    drive: 0.9,
    turn: Math.max(-1, Math.min(1, steer * 1.4 + avoid)),
    fire: false
  };
}`
  },
  {
    id: "builtin-phantom-dodger",
    name: "PhantomDodger",
    author: "Arena Built-in",
    description: "Tier 2 evasive specialist: simulates incoming shell threats, sidesteps danger, and counter-fires.",
    code: `function normAngle(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function rayWallDist(px, py, ang, maxD, walls) {
  const dx = Math.cos(ang) * maxD;
  const dy = Math.sin(ang) * maxD;
  let best = maxD;
  for (let i = 0; i < walls.length; i++) {
    const w = walls[i];
    const wx = w.x2 - w.x1;
    const wy = w.y2 - w.y1;
    const denom = dx * wy - dy * wx;
    if (Math.abs(denom) < 1e-6) continue;
    const qpx = w.x1 - px;
    const qpy = w.y1 - py;
    const t = (qpx * wy - qpy * wx) / denom;
    const u = (qpx * dy - qpy * dx) / denom;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1 && t * maxD < best) {
      best = t * maxD;
    }
  }
  return best;
}

function findThreat(me, shells) {
  let urgent = null;
  let minT = 1.1;
  for (const s of shells) {
    const rx = me.x - s.x;
    const ry = me.y - s.y;
    const spdSq = s.vx * s.vx + s.vy * s.vy;
    if (spdSq < 1) continue;
    const t = (rx * s.vx + ry * s.vy) / spdSq;
    if (t < 0 || t > minT) continue;
    const px = s.x + s.vx * t;
    const py = s.y + s.vy * t;
    const d = Math.hypot(me.x - px, me.y - py);
    if (d < me.radius + 16) {
      minT = t;
      urgent = { s, t, d };
    }
  }
  return urgent;
}

function decide(state, memory) {
  const me = state.me;
  const walls = state.arena.walls;
  const threat = findThreat(me, state.shells);

  // Priority 1: Evade imminent shell impact perpendicular to shell velocity
  if (threat) {
    const s = threat.s;
    const sAng = Math.atan2(s.vy, s.vx);
    const p1 = sAng + Math.PI / 2;
    const p2 = sAng - Math.PI / 2;
    const d1 = rayWallDist(me.x, me.y, p1, 70, walls);
    const d2 = rayWallDist(me.x, me.y, p2, 70, walls);
    const escapeAng = d1 >= d2 ? p1 : p2;
    const diffFwd = normAngle(escapeAng - me.angle);
    const diffRev = normAngle(escapeAng + Math.PI - me.angle);
    if (Math.abs(diffFwd) <= Math.abs(diffRev)) {
      return { drive: 1, turn: Math.max(-1, Math.min(1, diffFwd * 4)), fire: false };
    }
    return { drive: -1, turn: Math.max(-1, Math.min(1, diffRev * 4)), fire: false };
  }

  let enemy = null;
  let bestDist = Infinity;
  for (const e of state.enemies) {
    if (!e.alive) continue;
    const d = Math.hypot(e.x - me.x, e.y - me.y);
    if (d < bestDist) { bestDist = d; enemy = e; }
  }
  if (!enemy) return { drive: 0, turn: 0, fire: false };

  const aimAng = Math.atan2(enemy.y - me.y, enemy.x - me.x);
  const los = rayWallDist(me.x, me.y, aimAng, bestDist, walls);
  const hasLos = los >= bestDist - 8;

  if (hasLos) {
    const diff = normAngle(aimAng - me.angle);
    const front = rayWallDist(me.x, me.y, me.angle, 50, walls);
    return {
      drive: bestDist < 150 ? -0.6 : (front > 40 ? 0.5 : 0),
      turn: Math.max(-1, Math.min(1, diff * 3.5)),
      fire: Math.abs(diff) < 0.09 && me.cooldown <= 0 && me.activeShells < 3
    };
  }

  // Roam open corridors using whisker probes
  const f = rayWallDist(me.x, me.y, me.angle, 70, walls);
  const l = rayWallDist(me.x, me.y, me.angle - 0.7, 85, walls);
  const r = rayWallDist(me.x, me.y, me.angle + 0.7, 85, walls);
  if (f < 36) {
    return { drive: -0.5, turn: l > r ? -1 : 1, fire: false };
  }
  const toEnemy = normAngle(aimAng - me.angle);
  const turn = Math.max(-1, Math.min(1, toEnemy * 0.9 + (r - l) * 0.025));
  return { drive: 0.95, turn, fire: false };
}`
  },
  {
    id: "builtin-ricochet-sniper",
    name: "RicochetSniper",
    author: "Arena Built-in",
    description: "Tier 3 bank-shot specialist: raycasts 0/1/2-bounce reflection angles, checks self-hit safety, and dodges incoming fire.",
    code: `function normAngle(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function traceRicochet(sx, sy, ang, maxBounces, maxDist, walls, me, enemies) {
  let x = sx;
  let y = sy;
  let vx = Math.cos(ang);
  let vy = Math.sin(ang);
  let traveled = 0;

  for (let b = 0; b <= maxBounces; b++) {
    const rem = maxDist - traveled;
    if (rem <= 1) break;
    const dx = vx * rem;
    const dy = vy * rem;

    let bestW = null;
    for (let i = 0; i < walls.length; i++) {
      const w = walls[i];
      const wx = w.x2 - w.x1;
      const wy = w.y2 - w.y1;
      const denom = dx * wy - dy * wx;
      if (Math.abs(denom) < 1e-6) continue;
      const qpx = w.x1 - x;
      const qpy = w.y1 - y;
      const t = (qpx * wy - qpy * wx) / denom;
      const u = (qpx * dy - qpy * dx) / denom;
      if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
        if (!bestW || t < bestW.t) {
          const wLen = Math.hypot(wx, wy);
          let nx = -wy / wLen;
          let ny = wx / wLen;
          if (nx * dx + ny * dy > 0) { nx = -nx; ny = -ny; }
          bestW = { t, nx, ny, hx: x + dx * t, hy: y + dy * t };
        }
      }
    }

    const segLen = bestW ? rem * bestW.t : rem;
    const ex = x + vx * segLen;
    const ey = y + vy * segLen;

    // Reject shot if it bounces back into ourselves
    if (b > 0) {
      const px = me.x - x;
      const py = me.y - y;
      const proj = Math.max(0, Math.min(segLen, px * vx + py * vy));
      const dSelf = Math.hypot(me.x - (x + vx * proj), me.y - (y + vy * proj));
      if (dSelf < me.radius + 10) return { hitEnemy: false, selfDanger: true, bounces: b, dist: traveled + proj };
    }

    // Check enemy hit along this segment
    for (let j = 0; j < enemies.length; j++) {
      const e = enemies[j];
      if (!e.alive) continue;
      const px = e.x - x;
      const py = e.y - y;
      const proj = Math.max(0, Math.min(segLen, px * vx + py * vy));
      const dEnemy = Math.hypot(e.x - (x + vx * proj), e.y - (y + vy * proj));
      if (dEnemy < e.radius + 4) {
        return { hitEnemy: true, selfDanger: false, bounces: b, dist: traveled + proj };
      }
    }

    if (!bestW) break;
    traveled += segLen;
    x = bestW.hx + bestW.nx * 0.5;
    y = bestW.hy + bestW.ny * 0.5;
    const dot = vx * bestW.nx + vy * bestW.ny;
    vx -= 2 * dot * bestW.nx;
    vy -= 2 * dot * bestW.ny;
  }

  return { hitEnemy: false, selfDanger: false, bounces: 0, dist: maxDist };
}

function rayDist(px, py, ang, maxD, walls) {
  const dx = Math.cos(ang) * maxD;
  const dy = Math.sin(ang) * maxD;
  let best = maxD;
  for (let i = 0; i < walls.length; i++) {
    const w = walls[i];
    const wx = w.x2 - w.x1;
    const wy = w.y2 - w.y1;
    const denom = dx * wy - dy * wx;
    if (Math.abs(denom) < 1e-6) continue;
    const qpx = w.x1 - px;
    const qpy = w.y1 - py;
    const t = (qpx * wy - qpy * wx) / denom;
    const u = (qpx * dy - qpy * dx) / denom;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1 && t * maxD < best) {
      best = t * maxD;
    }
  }
  return best;
}

function decide(state, memory) {
  const me = state.me;
  const walls = state.arena.walls;
  const enemies = state.enemies.filter((e) => e.alive);
  if (enemies.length === 0) return { drive: 0, turn: 0, fire: false };

  // 1. Dodge imminent shell threats
  for (const s of state.shells) {
    const rx = me.x - s.x;
    const ry = me.y - s.y;
    const spdSq = s.vx * s.vx + s.vy * s.vy;
    if (spdSq < 1) continue;
    const t = (rx * s.vx + ry * s.vy) / spdSq;
    if (t > 0 && t < 0.85) {
      const d = Math.hypot(me.x - (s.x + s.vx * t), me.y - (s.y + s.vy * t));
      if (d < me.radius + 15) {
        const sAng = Math.atan2(s.vy, s.vx);
        const p1 = sAng + Math.PI / 2;
        const p2 = sAng - Math.PI / 2;
        const esc = rayDist(me.x, me.y, p1, 65, walls) >= rayDist(me.x, me.y, p2, 65, walls) ? p1 : p2;
        const df = normAngle(esc - me.angle);
        const dr = normAngle(esc + Math.PI - me.angle);
        if (Math.abs(df) <= Math.abs(dr)) {
          return { drive: 1, turn: Math.max(-1, Math.min(1, df * 4)), fire: false };
        }
        return { drive: -1, turn: Math.max(-1, Math.min(1, dr * 4)), fire: false };
      }
    }
  }

  // 2. Scan firing solutions: direct + 1-bounce + 2-bounce bank shots
  const muzzle = me.radius + 6;
  let bestShot = null;

  // Test current barrel angle first for instant firing
  const curCheck = traceRicochet(
    me.x + Math.cos(me.angle) * muzzle,
    me.y + Math.sin(me.angle) * muzzle,
    me.angle,
    2,
    680,
    walls,
    me,
    enemies
  );
  if (curCheck.hitEnemy && !curCheck.selfDanger && me.cooldown <= 0 && me.activeShells < 4) {
    return { drive: 0.15, turn: 0, fire: true };
  }

  // Scan 36 candidate angles around the compass (every 10 deg) + exact enemy bearings
  const candidates = [];
  for (const e of enemies) {
    candidates.push(Math.atan2(e.y - me.y, e.x - me.x));
  }
  for (let k = 0; k < 36; k++) {
    candidates.push((k * Math.PI * 2) / 36 - Math.PI);
  }

  for (let i = 0; i < candidates.length; i++) {
    const ang = candidates[i];
    if (rayDist(me.x, me.y, ang, muzzle + 4, walls) < muzzle + 2) continue;
    const tr = traceRicochet(
      me.x + Math.cos(ang) * muzzle,
      me.y + Math.sin(ang) * muzzle,
      ang,
      2,
      680,
      walls,
      me,
      enemies
    );
    if (tr.hitEnemy && !tr.selfDanger) {
      const turnCost = Math.abs(normAngle(ang - me.angle));
      const score = tr.dist + tr.bounces * 80 + turnCost * 120;
      if (!bestShot || score < bestShot.score) {
        bestShot = { ang, score, bounces: tr.bounces };
      }
    }
  }

  if (bestShot) {
    const diff = normAngle(bestShot.ang - me.angle);
    const turn = Math.max(-1, Math.min(1, diff * 3.8));
    const readyFire = Math.abs(diff) < 0.08 && me.cooldown <= 0 && me.activeShells < 4;
    return { drive: Math.abs(diff) < 0.3 ? 0.25 : 0.05, turn, fire: readyFire };
  }

  // 3. Navigate maze toward closest enemy using open-corridor whiskers
  const target = enemies[0];
  const toEnemy = normAngle(Math.atan2(target.y - me.y, target.x - me.x) - me.angle);
  const f = rayDist(me.x, me.y, me.angle, 65, walls);
  const l = rayDist(me.x, me.y, me.angle - 0.65, 85, walls);
  const r = rayDist(me.x, me.y, me.angle + 0.65, 85, walls);
  if (f < 36) {
    return { drive: f < 22 ? -0.6 : 0.15, turn: l > r ? -1 : 1, fire: false };
  }
  const turn = Math.max(-1, Math.min(1, toEnemy * 1.1 + (r - l) * 0.028));
  return { drive: 0.9, turn, fire: false };
}`
  }
];
