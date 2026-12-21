import type { ArenaLayout, ArenaRules, WallSegment } from "../shared/types.js";
import { MAP_REVISION, type MapRevision } from "./mapRevision.js";
import { DEFAULT_RULES, TankSimulation, type SpawnPoint } from "./physics.js";
import { createPrng } from "./prng.js";

export const ARENA_COLS = 10;
export const ARENA_ROWS = 7;
export const CELL_SIZE = 90;
export const ARENA_WIDTH = ARENA_COLS * CELL_SIZE;   // 900
export const ARENA_HEIGHT = ARENA_ROWS * CELL_SIZE;  // 630

interface InternalEdge {
  kind: "v" | "h";
  c: number;
  r: number;
}

function edgeKey(e: InternalEdge): string {
  return `${e.kind}:${e.c}:${e.r}`;
}

/** The edge half a turn away about the maze centre. */
function mirrorEdge(e: InternalEdge): InternalEdge {
  if (e.kind === "v") {
    return { kind: "v", c: ARENA_COLS - 2 - e.c, r: ARENA_ROWS - 1 - e.r };
  }
  return { kind: "h", c: ARENA_COLS - 1 - e.c, r: ARENA_ROWS - 2 - e.r };
}

function edgeOfKey(key: string): InternalEdge {
  const [kind, c, r] = key.split(":");
  return { kind: kind as InternalEdge["kind"], c: Number(c), r: Number(r) };
}

function isGridConnected(blocked: Set<string>): boolean {
  const visited = new Uint8Array(ARENA_COLS * ARENA_ROWS);
  const queue: number[] = [0];
  visited[0] = 1;
  let count = 0;

  while (queue.length > 0) {
    const idx = queue.shift()!;
    count++;
    const c = idx % ARENA_COLS;
    const r = Math.floor(idx / ARENA_COLS);

    if (c + 1 < ARENA_COLS && !blocked.has(`v:${c}:${r}`)) {
      const n = r * ARENA_COLS + (c + 1);
      if (!visited[n]) { visited[n] = 1; queue.push(n); }
    }
    if (c - 1 >= 0 && !blocked.has(`v:${c - 1}:${r}`)) {
      const n = r * ARENA_COLS + (c - 1);
      if (!visited[n]) { visited[n] = 1; queue.push(n); }
    }
    if (r + 1 < ARENA_ROWS && !blocked.has(`h:${c}:${r}`)) {
      const n = (r + 1) * ARENA_COLS + c;
      if (!visited[n]) { visited[n] = 1; queue.push(n); }
    }
    if (r - 1 >= 0 && !blocked.has(`h:${c}:${r - 1}`)) {
      const n = (r - 1) * ARENA_COLS + c;
      if (!visited[n]) { visited[n] = 1; queue.push(n); }
    }
  }

  return count === ARENA_COLS * ARENA_ROWS;
}

function hasDeadEnd(blocked: Set<string>): boolean {
  for (let r = 0; r < ARENA_ROWS; r++) {
    for (let c = 0; c < ARENA_COLS; c++) {
      let open = 0;
      if (c + 1 < ARENA_COLS && !blocked.has(`v:${c}:${r}`)) open++;
      if (c - 1 >= 0 && !blocked.has(`v:${c - 1}:${r}`)) open++;
      if (r + 1 < ARENA_ROWS && !blocked.has(`h:${c}:${r}`)) open++;
      if (r - 1 >= 0 && !blocked.has(`h:${c}:${r - 1}`)) open++;
      if (open < 2) return true;
    }
  }
  return false;
}

/**
 * The interior edges `seed` walls off under `revision`, as `kind:c:r` keys, and whether revision 2's coin turned them
 * half a turn. Revision 1 adds walls in point-symmetric pairs; revision 2 adds them one at a time. Both keep the same
 * wall budget and rules: the grid stays connected and every cell keeps at least two exits.
 */
export function drawArenaWalls(seed: number, revision: MapRevision): { blocked: Set<string>; turned: boolean } {
  const rand = createPrng(seed);
  const candidates: InternalEdge[] = [];

  for (let r = 0; r < ARENA_ROWS; r++) {
    for (let c = 0; c < ARENA_COLS - 1; c++) {
      candidates.push({ kind: "v", c, r });
    }
  }
  for (let r = 0; r < ARENA_ROWS - 1; r++) {
    for (let c = 0; c < ARENA_COLS; c++) {
      candidates.push({ kind: "h", c, r });
    }
  }

  for (let i = candidates.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
  }

  const blocked = new Set<string>();
  const targetWalls = 24 + Math.floor(rand() * 10);

  for (const edge of candidates) {
    if (blocked.size >= targetWalls) break;
    const k1 = edgeKey(edge);
    if (blocked.has(k1)) continue;
    const added = revision === 1 ? [k1, edgeKey(mirrorEdge(edge))] : [k1];
    for (const key of added) blocked.add(key);

    if (!isGridConnected(blocked) || hasDeadEnd(blocked)) {
      for (const key of added) blocked.delete(key);
    }
  }

  // The last draw: a map and its half-turned twin are equally likely, so neither spawn corner is favoured.
  const turned = revision === 2 && rand() < 0.5;
  return { blocked: turned ? new Set([...blocked].map((key) => edgeKey(mirrorEdge(edgeOfKey(key))))) : blocked, turned };
}

/**
 * Generates a deterministic, loop-preserving 2D obstacle maze (`drawArenaWalls`). Every cell retains degree >= 2 so
 * tanks always have flanking and bank-shot paths.
 */
export function generateArena(seed: number, revision: MapRevision = MAP_REVISION): ArenaLayout {
  const { blocked } = drawArenaWalls(seed, revision);

  const walls: WallSegment[] = [
    { x1: 0, y1: 0, x2: ARENA_WIDTH, y2: 0 },
    { x1: ARENA_WIDTH, y1: 0, x2: ARENA_WIDTH, y2: ARENA_HEIGHT },
    { x1: ARENA_WIDTH, y1: ARENA_HEIGHT, x2: 0, y2: ARENA_HEIGHT },
    { x1: 0, y1: ARENA_HEIGHT, x2: 0, y2: 0 }
  ];

  for (let r = 0; r < ARENA_ROWS - 1; r++) {
    let runStart = -1;
    for (let c = 0; c <= ARENA_COLS; c++) {
      const hasWall = c < ARENA_COLS && blocked.has(`h:${c}:${r}`);
      if (hasWall && runStart === -1) {
        runStart = c;
      } else if (!hasWall && runStart !== -1) {
        const y = (r + 1) * CELL_SIZE;
        walls.push({ x1: runStart * CELL_SIZE, y1: y, x2: c * CELL_SIZE, y2: y });
        runStart = -1;
      }
    }
  }

  for (let c = 0; c < ARENA_COLS - 1; c++) {
    let runStart = -1;
    for (let r = 0; r <= ARENA_ROWS; r++) {
      const hasWall = r < ARENA_ROWS && blocked.has(`v:${c}:${r}`);
      if (hasWall && runStart === -1) {
        runStart = r;
      } else if (!hasWall && runStart !== -1) {
        const x = (c + 1) * CELL_SIZE;
        walls.push({ x1: x, y1: runStart * CELL_SIZE, x2: x, y2: r * CELL_SIZE });
        runStart = -1;
      }
    }
  }

  return {
    seed,
    width: ARENA_WIDTH,
    height: ARENA_HEIGHT,
    cols: ARENA_COLS,
    rows: ARENA_ROWS,
    cellSize: CELL_SIZE,
    walls
  };
}

export function getSpawnPoints(count: number, seed: number): SpawnPoint[] {
  const rand = createPrng(seed ^ 0x9e3779b9);
  const offset = Math.floor(rand() * 2);
  const c0 = offset === 0 ? 0.5 : 1.5;
  const r0 = offset === 0 ? 0.5 : 1.5;

  const corners: SpawnPoint[] = [
    { x: c0 * CELL_SIZE, y: r0 * CELL_SIZE, angle: 0.45 },
    { x: (ARENA_COLS - c0) * CELL_SIZE, y: (ARENA_ROWS - r0) * CELL_SIZE, angle: Math.PI + 0.45 },
    { x: (ARENA_COLS - c0) * CELL_SIZE, y: r0 * CELL_SIZE, angle: Math.PI - 0.45 },
    { x: c0 * CELL_SIZE, y: (ARENA_ROWS - r0) * CELL_SIZE, angle: -0.45 }
  ];

  return corners.slice(0, count);
}

/** A seeded match's simulation: the maze `seed` generates under `mapRevision`, and its spawn points. */
export function createClassicSimulation(
  seed: number,
  entries: Array<{ strategyId: string; name: string }>,
  rules: ArenaRules = DEFAULT_RULES,
  mapRevision: MapRevision = MAP_REVISION
): TankSimulation {
  return new TankSimulation(
    { arena: generateArena(seed, mapRevision), spawns: getSpawnPoints(entries.length, seed) }, entries, rules
  );
}
