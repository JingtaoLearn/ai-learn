import type { TacticalArenaLayout, TacticalBush, TacticalDepot, TacticalRules, WallSegment } from "../shared/types.js";
import { createPrng } from "./prng.js";
import {
  TACTICAL_CELL_SIZE,
  TACTICAL_COLS,
  TACTICAL_HEIGHT,
  TACTICAL_ROWS,
  TACTICAL_RULES,
  TACTICAL_RULES_REVISION,
  TACTICAL_WIDTH,
  TacticalFogSimulation
} from "./tacticalFog.js";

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

/** A seeded match's simulation: the map `seed` generates and its sound-ping jitter. */
export function createTacticalSimulation(
  seed: number,
  rules: TacticalRules = TACTICAL_RULES,
  rulesRevision: number = TACTICAL_RULES_REVISION
): TacticalFogSimulation {
  return new TacticalFogSimulation(generateTacticalArena(seed), createPrng(seed ^ 0x2f6e2b1), rules, rulesRevision);
}
