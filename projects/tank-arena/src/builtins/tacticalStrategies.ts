export interface BuiltinTacticalSpec {
  id: string;
  name: string;
  author: string;
  description: string;
  code: string;
}

export const TACTICAL_STARTER_TEMPLATE_CODE = `/**
 * Tank Arena — Tactical Fog 2v2 Unified Squad Strategy Template (v1)
 *
 * Required:
 *   function decideSquad(state, memory) -> { [allyId]: { drive, turn, turretTurn, fire } }
 * Optional:
 *   function init(meta, memory) -> void
 *
 * Key rules:
 * - Unknown map at tick 0: state.map.exploredCells & state.map.discoveredWalls grow permanently as allies scout.
 * - Independent hull & turret: steer chassis with drive/turn, aim gun independently with turretTurn.
 * - Finite per-tank ammo (24 rounds, NOT shared): park stationary inside a depot to reload 1 shell / 1.5s.
 * - Directional armor (3 HP): front=1, side=2, rear=3 (+1 ricochet bonus).
 * - Ramming collision deals mutual damage by impact arc (front=1, side/rear=2).
 * - Wreck smoke blocks LOS for 10s; bushes cut spotting distance by 50% until firing.
 */
function normAngle(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function decideSquad(state, memory) {
  const out = {};
  const { cols, rows, cellSize, exploredCells } = state.map;
  const explored = new Set(exploredCells);

  for (let idx = 0; idx < state.allies.length; idx++) {
    const ally = state.allies[idx];
    if (!ally.alive) continue;

    // 1. If enemy visible, aim turret independently and engage
    if (state.visibleEnemies.length > 0 && ally.ammo > 0) {
      let target = state.visibleEnemies[0];
      let bestD = Infinity;
      for (const e of state.visibleEnemies) {
        const d = Math.hypot(e.x - ally.x, e.y - ally.y);
        if (d < bestD) { bestD = d; target = e; }
      }
      const aimAng = Math.atan2(target.y - ally.y, target.x - ally.x);
      const tDiff = normAngle(aimAng - ally.turretAngle);
      // Angle front armor toward target
      const hDiff = normAngle(aimAng - ally.hullAngle);
      out[String(ally.id)] = {
        drive: bestD > 220 ? 0.65 : (bestD < 120 ? -0.4 : 0),
        turn: Math.max(-1, Math.min(1, hDiff * 2.2)),
        turretTurn: Math.max(-1, Math.min(1, tDiff * 3.5)),
        fire: Math.abs(tDiff) < 0.12 && ally.cooldown <= 0 && ally.activeShells < ally.maxShells
      };
      continue;
    }

    // 2. Otherwise explore nearest unexplored cell
    let gx = state.map.width * 0.5;
    let gy = state.map.height * 0.5;
    let bestD = Infinity;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if (explored.has(r * cols + c)) continue;
        const cx = (c + 0.5) * cellSize;
        const cy = (r + 0.5) * cellSize;
        const d = Math.hypot(cx - ally.x, cy - ally.y) + (idx === 1 ? -r * 8 : r * 8);
        if (d < bestD) { bestD = d; gx = cx; gy = cy; }
      }
    }
    const moveAng = Math.atan2(gy - ally.y, gx - ally.x);
    const hDiff = normAngle(moveAng - ally.hullAngle);
    const tDiff = normAngle(moveAng - ally.turretAngle);
    out[String(ally.id)] = {
      drive: Math.abs(hDiff) < 1.0 ? 0.85 : 0.2,
      turn: Math.max(-1, Math.min(1, hDiff * 2.4)),
      turretTurn: Math.max(-1, Math.min(1, tDiff * 2.4)),
      fire: false
    };
  }
  return out;
}
`;

export const BUILTIN_TACTICAL_STRATEGIES: BuiltinTacticalSpec[] = [
  {
    id: "builtin-tac-frontier-recruits",
    name: "FrontierRecruits",
    author: "Arena Built-in",
    description: "Tier 0 tactical squad: explores unknown cells, reacts to sound pings, and fires direct shots.",
    code: `function norm(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function rayDist(x, y, ang, maxD, walls) {
  const dx = Math.cos(ang) * maxD;
  const dy = Math.sin(ang) * maxD;
  let best = maxD;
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
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1 && t * maxD < best) best = t * maxD;
  }
  return best;
}

function decideSquad(state, memory) {
  const out = {};
  const walls = state.map.discoveredWalls;
  const explored = new Set(state.map.exploredCells);
  const { cols, rows, cellSize, safeZone } = state.map;

  for (let idx = 0; idx < state.allies.length; idx++) {
    const ally = state.allies[idx];
    if (!ally.alive) continue;

    // Resupply when low ammo and depot known
    if (ally.ammo <= 4 && state.map.discoveredDepots.length > 0) {
      let dep = state.map.discoveredDepots[0];
      let dd = Infinity;
      for (const d of state.map.discoveredDepots) {
        const dist = Math.hypot(d.x - ally.x, d.y - ally.y);
        if (dist < dd) { dd = dist; dep = d; }
      }
      if (dd <= dep.radius - 6) {
        out[String(ally.id)] = { drive: 0, turn: 0, turretTurn: 0.5, fire: false };
        continue;
      }
      const ang = Math.atan2(dep.y - ally.y, dep.x - ally.x);
      const diff = norm(ang - ally.hullAngle);
      out[String(ally.id)] = { drive: 0.85, turn: Math.max(-1, Math.min(1, diff * 2.5)), turretTurn: 0, fire: false };
      continue;
    }

    // Engage visible enemy
    if (state.visibleEnemies.length > 0 && ally.ammo > 0) {
      let target = state.visibleEnemies[0];
      let bestD = Infinity;
      for (const e of state.visibleEnemies) {
        const d = Math.hypot(e.x - ally.x, e.y - ally.y);
        if (d < bestD) { bestD = d; target = e; }
      }
      const aim = Math.atan2(target.y - ally.y, target.x - ally.x);
      const tDiff = norm(aim - ally.turretAngle);
      const hDiff = norm(aim - ally.hullAngle);
      const clearWall = rayDist(ally.x, ally.y, aim, bestD, walls) >= bestD - 10;
      out[String(ally.id)] = {
        drive: bestD > 200 ? 0.65 : -0.25,
        turn: Math.max(-1, Math.min(1, hDiff * 2.2)),
        turretTurn: Math.max(-1, Math.min(1, tDiff * 3.5)),
        fire: clearWall && Math.abs(tDiff) < 0.12 && ally.cooldown <= 0 && ally.activeShells < ally.maxShells
      };
      continue;
    }

    // Stay inside safeZone or explore unknown cells
    let gx = (safeZone.minX + safeZone.maxX) * 0.5;
    let gy = (safeZone.minY + safeZone.maxY) * 0.5;
    if (state.soundPings.length > 0) {
      gx = state.soundPings[0].x;
      gy = state.soundPings[0].y;
    } else {
      let bestScore = Infinity;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          if (explored.has(r * cols + c)) continue;
          const cx = (c + 0.5) * cellSize;
          const cy = (r + 0.5) * cellSize;
          if (cx < safeZone.minX || cx > safeZone.maxX || cy < safeZone.minY || cy > safeZone.maxY) continue;
          const score = Math.hypot(cx - ally.x, cy - ally.y) + (idx === 0 ? cy * 0.25 : -cy * 0.25);
          if (score < bestScore) { bestScore = score; gx = cx; gy = cy; }
        }
      }
    }

    const f = rayDist(ally.x, ally.y, ally.hullAngle, 60, walls);
    const l = rayDist(ally.x, ally.y, ally.hullAngle - 0.65, 75, walls);
    const r = rayDist(ally.x, ally.y, ally.hullAngle + 0.65, 75, walls);
    if (f < 36) {
      out[String(ally.id)] = { drive: f < 22 ? -0.55 : 0.15, turn: l > r ? -1 : 1, turretTurn: 0.4, fire: false };
      continue;
    }
    const moveAng = Math.atan2(gy - ally.y, gx - ally.x);
    const hDiff = norm(moveAng - ally.hullAngle);
    const tDiff = norm(moveAng - ally.turretAngle);
    out[String(ally.id)] = {
      drive: 0.9,
      turn: Math.max(-1, Math.min(1, hDiff * 1.6 + (r - l) * 0.02)),
      turretTurn: Math.max(-1, Math.min(1, tDiff * 2.5)),
      fire: false
    };
  }
  return out;
}`
  },
  {
    id: "builtin-tac-iron-vanguard",
    name: "IronVanguard",
    author: "Arena Built-in",
    description: "Tier 1 armored squad: angles frontal armor, dodges incoming shells, checks friendly-fire lanes, and reloads at depots.",
    code: `function norm(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function rayDist(x, y, ang, maxD, walls) {
  const dx = Math.cos(ang) * maxD;
  const dy = Math.sin(ang) * maxD;
  let best = maxD;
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
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1 && t * maxD < best) best = t * maxD;
  }
  return best;
}

function friendInLine(me, ang, dist, allies) {
  const ux = Math.cos(ang);
  const uy = Math.sin(ang);
  for (const a of allies) {
    if (!a.alive || a.id === me.id) continue;
    const px = a.x - me.x;
    const py = a.y - me.y;
    const proj = px * ux + py * uy;
    if (proj > 0 && proj < dist) {
      const perp = Math.abs(px * uy - py * ux);
      if (perp < a.radius + 14) return true;
    }
  }
  return false;
}

function findShellThreat(me, shells) {
  let urgent = null;
  let bestT = 0.95;
  for (const s of shells) {
    const rx = me.x - s.x;
    const ry = me.y - s.y;
    const spdSq = s.vx * s.vx + s.vy * s.vy;
    if (spdSq < 1) continue;
    const t = (rx * s.vx + ry * s.vy) / spdSq;
    if (t <= 0 || t > bestT) continue;
    const d = Math.hypot(me.x - (s.x + s.vx * t), me.y - (s.y + s.vy * t));
    if (d < me.radius + 16) { bestT = t; urgent = s; }
  }
  return urgent;
}

function decideSquad(state, memory) {
  if (!memory.lastSeen) memory.lastSeen = [];
  if (state.visibleEnemies.length > 0) {
    memory.lastSeen = state.visibleEnemies.map((e) => ({ x: e.x, y: e.y, tick: state.tick }));
  }

  const out = {};
  const walls = state.map.discoveredWalls;
  const explored = new Set(state.map.exploredCells);
  const { cols, rows, cellSize, safeZone } = state.map;

  for (let idx = 0; idx < state.allies.length; idx++) {
    const me = state.allies[idx];
    if (!me.alive) continue;

    // 1. Dodge incoming shell while keeping turret on target
    const threat = findShellThreat(me, state.visibleShells);
    if (threat) {
      const sAng = Math.atan2(threat.vy, threat.vx);
      const p1 = sAng + Math.PI / 2;
      const p2 = sAng - Math.PI / 2;
      const esc = rayDist(me.x, me.y, p1, 70, walls) >= rayDist(me.x, me.y, p2, 70, walls) ? p1 : p2;
      const df = norm(esc - me.hullAngle);
      const dr = norm(esc + Math.PI - me.hullAngle);
      const drive = Math.abs(df) <= Math.abs(dr) ? 1 : -1;
      const turn = Math.max(-1, Math.min(1, (drive > 0 ? df : dr) * 3.8));
      out[String(me.id)] = { drive, turn, turretTurn: 0, fire: false };
      continue;
    }

    // 2. Stationary depot resupply when low ammo and no immediate enemy
    if (me.ammo <= 5 && state.visibleEnemies.length === 0 && state.map.discoveredDepots.length > 0) {
      let dep = state.map.discoveredDepots[0];
      let dd = Infinity;
      for (const d of state.map.discoveredDepots) {
        const dist = Math.hypot(d.x - me.x, d.y - me.y);
        if (dist < dd) { dd = dist; dep = d; }
      }
      if (dd <= dep.radius - 6 && me.ammo < 14) {
        out[String(me.id)] = { drive: 0, turn: 0, turretTurn: 0.6, fire: false };
        continue;
      }
      const ang = Math.atan2(dep.y - me.y, dep.x - me.x);
      const f = rayDist(me.x, me.y, me.hullAngle, 55, walls);
      const l = rayDist(me.x, me.y, me.hullAngle - 0.65, 70, walls);
      const r = rayDist(me.x, me.y, me.hullAngle + 0.65, 70, walls);
      if (f < 34) {
        out[String(me.id)] = { drive: -0.45, turn: l > r ? -1 : 1, turretTurn: 0, fire: false };
      } else {
        out[String(me.id)] = {
          drive: 0.9,
          turn: Math.max(-1, Math.min(1, norm(ang - me.hullAngle) * 1.8 + (r - l) * 0.02)),
          turretTurn: 0,
          fire: false
        };
      }
      continue;
    }

    // 3. Engage visible enemy: angle front armor toward foe + independent turret track + check friendly fire
    if (state.visibleEnemies.length > 0) {
      let target = state.visibleEnemies[0];
      let bestD = Infinity;
      for (const e of state.visibleEnemies) {
        const d = Math.hypot(e.x - me.x, e.y - me.y);
        if (d < bestD) { bestD = d; target = e; }
      }
      const aim = Math.atan2(target.y - me.y, target.x - me.x);
      const tDiff = norm(aim - me.turretAngle);
      const hDiff = norm(aim - me.hullAngle);

      // Out of ammo? Execute frontal ramming charge into enemy!
      if (me.ammo <= 0) {
        out[String(me.id)] = {
          drive: 1,
          turn: Math.max(-1, Math.min(1, hDiff * 3.0)),
          turretTurn: Math.max(-1, Math.min(1, tDiff * 2.5)),
          fire: false
        };
        continue;
      }

      const wallOk = rayDist(me.x, me.y, aim, bestD, walls) >= bestD - 10;
      const safeFF = !friendInLine(me, aim, bestD, state.allies);
      const frontClear = rayDist(me.x, me.y, me.hullAngle, 50, walls) > 36;
      out[String(me.id)] = {
        drive: bestD > 230 && frontClear ? 0.6 : (bestD < 130 ? -0.45 : 0.1),
        turn: Math.max(-1, Math.min(1, hDiff * 2.6)),
        turretTurn: Math.max(-1, Math.min(1, tDiff * 4.0)),
        fire: wallOk && safeFF && Math.abs(tDiff) < 0.09 && me.cooldown <= 0 && me.activeShells < me.maxShells
      };
      continue;
    }

    // 4. Advance toward safeZone / recent soundPing / lastSeen / split frontier exploration
    let gx = (safeZone.minX + safeZone.maxX) * 0.5;
    let gy = (safeZone.minY + safeZone.maxY) * 0.5;
    const outOfZone =
      me.x < safeZone.minX + 45 || me.x > safeZone.maxX - 45 || me.y < safeZone.minY + 45 || me.y > safeZone.maxY - 45;
    if (!outOfZone) {
      if (state.soundPings.length > 0) {
        gx = state.soundPings[0].x;
        gy = state.soundPings[0].y;
      } else if (memory.lastSeen.length > 0 && state.tick - memory.lastSeen[0].tick < 120) {
        gx = memory.lastSeen[0].x;
        gy = memory.lastSeen[0].y;
      } else {
        let bestS = Infinity;
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) {
            if (explored.has(r * cols + c)) continue;
            const cx = (c + 0.5) * cellSize;
            const cy = (r + 0.5) * cellSize;
            if (cx < safeZone.minX || cx > safeZone.maxX || cy < safeZone.minY || cy > safeZone.maxY) continue;
            const laneBias = idx === 0 ? cy * 0.35 : (state.map.height - cy) * 0.35;
            const s = Math.hypot(cx - me.x, cy - me.y) + laneBias;
            if (s < bestS) { bestS = s; gx = cx; gy = cy; }
          }
        }
      }
    }

    const f = rayDist(me.x, me.y, me.hullAngle, 62, walls);
    const l = rayDist(me.x, me.y, me.hullAngle - 0.65, 80, walls);
    const r = rayDist(me.x, me.y, me.hullAngle + 0.65, 80, walls);
    if (f < 36) {
      out[String(me.id)] = { drive: f < 22 ? -0.55 : 0.15, turn: l > r ? -1 : 1, turretTurn: 0.5, fire: false };
    } else {
      const ang = Math.atan2(gy - me.y, gx - me.x);
      out[String(me.id)] = {
        drive: 0.92,
        turn: Math.max(-1, Math.min(1, norm(ang - me.hullAngle) * 1.6 + (r - l) * 0.025)),
        turretTurn: Math.max(-1, Math.min(1, norm(ang - me.turretAngle) * 3.0)),
        fire: false
      };
    }
  }
  return out;
}`
  },
  {
    id: "builtin-tac-shadow-pincer",
    name: "ShadowPincer",
    author: "Arena Built-in",
    description: "Tier 2 tactical squad: coordinated bush ambush, independent-turret 1-bounce bank-shot sniping with friendly-fire & self-hit guards, and pincer flanking.",
    code: `function norm(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function rayDist(x, y, ang, maxD, walls) {
  const dx = Math.cos(ang) * maxD;
  const dy = Math.sin(ang) * maxD;
  let best = maxD;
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
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1 && t * maxD < best) best = t * maxD;
  }
  return best;
}

function traceBankShot(me, ang, walls, allies, enemies) {
  const muzzle = me.radius + 6;
  if (rayDist(me.x, me.y, ang, muzzle + 3, walls) < muzzle + 2) return null;
  let x = me.x + Math.cos(ang) * muzzle;
  let y = me.y + Math.sin(ang) * muzzle;
  let vx = Math.cos(ang);
  let vy = Math.sin(ang);
  let traveled = 0;
  const maxDist = 640;

  for (let b = 0; b <= 1; b++) {
    const rem = maxDist - traveled;
    if (rem <= 2) break;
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
      if (t >= 0 && t <= 1 && u >= 0 && u <= 1 && (!bestW || t < bestW.t)) {
        const len = Math.hypot(wx, wy);
        let nx = -wy / len;
        let ny = wx / len;
        if (nx * dx + ny * dy > 0) { nx = -nx; ny = -ny; }
        bestW = { t, nx, ny, hx: x + dx * t, hy: y + dy * t };
      }
    }
    const segLen = bestW ? rem * bestW.t : rem;

    // Reject if hits any ally or bounces into self
    for (const a of allies) {
      if (!a.alive) continue;
      if (a.id === me.id && b === 0) continue;
      const px = a.x - x;
      const py = a.y - y;
      const proj = Math.max(0, Math.min(segLen, px * vx + py * vy));
      if (Math.hypot(a.x - (x + vx * proj), a.y - (y + vy * proj)) < a.radius + 12) return null;
    }

    for (const e of enemies) {
      const px = e.x - x;
      const py = e.y - y;
      const proj = Math.max(0, Math.min(segLen, px * vx + py * vy));
      if (Math.hypot(e.x - (x + vx * proj), e.y - (y + vy * proj)) < e.radius + 4) {
        return { ang, bounces: b, dist: traveled + proj };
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
  return null;
}

function decideSquad(state, memory) {
  if (!memory.lastSeen) memory.lastSeen = null;
  if (state.visibleEnemies.length > 0) {
    memory.lastSeen = { x: state.visibleEnemies[0].x, y: state.visibleEnemies[0].y, tick: state.tick };
  }

  const out = {};
  const walls = state.map.discoveredWalls;
  const explored = new Set(state.map.exploredCells);
  const { cols, rows, cellSize, safeZone } = state.map;

  for (let idx = 0; idx < state.allies.length; idx++) {
    const me = state.allies[idx];
    if (!me.alive) continue;

    // 1. Dodge incoming shell threat
    let threat = null;
    for (const s of state.visibleShells) {
      const rx = me.x - s.x;
      const ry = me.y - s.y;
      const spdSq = s.vx * s.vx + s.vy * s.vy;
      if (spdSq < 1) continue;
      const t = (rx * s.vx + ry * s.vy) / spdSq;
      if (t > 0 && t < 0.9 && Math.hypot(me.x - (s.x + s.vx * t), me.y - (s.y + s.vy * t)) < me.radius + 16) {
        threat = s;
        break;
      }
    }
    if (threat) {
      const sAng = Math.atan2(threat.vy, threat.vx);
      const p1 = sAng + Math.PI / 2;
      const p2 = sAng - Math.PI / 2;
      const esc = rayDist(me.x, me.y, p1, 70, walls) >= rayDist(me.x, me.y, p2, 70, walls) ? p1 : p2;
      const df = norm(esc - me.hullAngle);
      const dr = norm(esc + Math.PI - me.hullAngle);
      const drive = Math.abs(df) <= Math.abs(dr) ? 1 : -1;
      out[String(me.id)] = {
        drive,
        turn: Math.max(-1, Math.min(1, (drive > 0 ? df : dr) * 4)),
        turretTurn: 0,
        fire: false
      };
      continue;
    }

    // 2. Find best direct or 1-bounce bank shot independently with turret
    let bestShot = null;
    if (state.visibleEnemies.length > 0 && me.ammo > 0) {
      const candAngles = [me.turretAngle];
      for (const e of state.visibleEnemies) candAngles.push(Math.atan2(e.y - me.y, e.x - me.x));
      for (let k = 0; k < 24; k++) candAngles.push((k * Math.PI * 2) / 24 - Math.PI);

      for (const ang of candAngles) {
        const hit = traceBankShot(me, ang, walls, state.allies, state.visibleEnemies);
        if (!hit) continue;
        const turnCost = Math.abs(norm(ang - me.turretAngle));
        const score = hit.dist + hit.bounces * 45 + turnCost * 90;
        if (!bestShot || score < bestShot.score) bestShot = { ...hit, score };
      }
    }

    // 3. Coordinated hull movement: Ally 0 holds front-angled pressure / bush ambush; Ally 1 flanks
    let gx = (safeZone.minX + safeZone.maxX) * 0.5;
    let gy = (safeZone.minY + safeZone.maxY) * 0.5;
    let wantPark = false;

    const outOfZone =
      me.x < safeZone.minX + 50 || me.x > safeZone.maxX - 50 || me.y < safeZone.minY + 50 || me.y > safeZone.maxY - 50;

    if (!outOfZone && me.ammo <= 4 && state.map.discoveredDepots.length > 0 && state.visibleEnemies.length === 0) {
      const dep = state.map.discoveredDepots[0];
      gx = dep.x;
      gy = dep.y;
      if (Math.hypot(dep.x - me.x, dep.y - me.y) <= dep.radius - 6) wantPark = true;
    } else if (!outOfZone && state.visibleEnemies.length > 0) {
      const foe = state.visibleEnemies[0];
      if (me.ammo <= 0) {
        // Ram flank charge!
        gx = foe.x;
        gy = foe.y;
      } else if (idx === 0) {
        // Tank 0 angles front armor & holds mid-range cover
        gx = foe.x;
        gy = foe.y;
        if (Math.hypot(foe.x - me.x, foe.y - me.y) < 220) wantPark = true;
      } else {
        // Tank 1 swings 90 deg to flank enemy side/rear armor!
        const toFoe = Math.atan2(foe.y - me.y, foe.x - me.x);
        const flankAng = toFoe + Math.PI * 0.45;
        gx = Math.max(40, Math.min(state.map.width - 40, foe.x - Math.cos(flankAng) * 140));
        gy = Math.max(40, Math.min(state.map.height - 40, foe.y - Math.sin(flankAng) * 140));
      }
    } else if (!outOfZone && state.soundPings.length > 0) {
      gx = state.soundPings[0].x;
      gy = state.soundPings[0].y;
    } else if (!outOfZone && memory.lastSeen && state.tick - memory.lastSeen.tick < 100) {
      gx = memory.lastSeen.x;
      gy = memory.lastSeen.y;
    } else if (!outOfZone) {
      // Frontier exploration split north vs south
      let bestS = Infinity;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          if (explored.has(r * cols + c)) continue;
          const cx = (c + 0.5) * cellSize;
          const cy = (r + 0.5) * cellSize;
          if (cx < safeZone.minX || cx > safeZone.maxX || cy < safeZone.minY || cy > safeZone.maxY) continue;
          const bias = idx === 0 ? cy * 0.4 : (state.map.height - cy) * 0.4;
          const s = Math.hypot(cx - me.x, cy - me.y) + bias;
          if (s < bestS) { bestS = s; gx = cx; gy = cy; }
        }
      }
    }

    const moveAng = Math.atan2(gy - me.y, gx - me.x);
    let drive = 0.9;
    let turn = Math.max(-1, Math.min(1, norm(moveAng - me.hullAngle) * 1.8));
    if (wantPark) {
      drive = 0;
      turn = state.visibleEnemies.length > 0
        ? Math.max(-1, Math.min(1, norm(Math.atan2(state.visibleEnemies[0].y - me.y, state.visibleEnemies[0].x - me.x) - me.hullAngle) * 2.5))
        : 0;
    } else {
      const f = rayDist(me.x, me.y, me.hullAngle, 60, walls);
      const l = rayDist(me.x, me.y, me.hullAngle - 0.65, 80, walls);
      const r = rayDist(me.x, me.y, me.hullAngle + 0.65, 80, walls);
      if (f < 36) {
        drive = f < 22 ? -0.55 : 0.15;
        turn = l > r ? -1 : 1;
      } else {
        turn = Math.max(-1, Math.min(1, turn + (r - l) * 0.024));
      }
    }

    let turretTurn = Math.max(-1, Math.min(1, norm(moveAng - me.turretAngle) * 2.6));
    let fire = false;
    if (bestShot) {
      const tDiff = norm(bestShot.ang - me.turretAngle);
      turretTurn = Math.max(-1, Math.min(1, tDiff * 4.2));
      fire = Math.abs(tDiff) < 0.09 && me.cooldown <= 0 && me.activeShells < me.maxShells;
    }

    out[String(me.id)] = { drive, turn, turretTurn, fire };
  }
  return out;
}`
  }
];
