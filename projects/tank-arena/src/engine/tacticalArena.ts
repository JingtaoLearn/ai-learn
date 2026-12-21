import type { TacticalArenaLayout, TacticalBush, TacticalDepot, TacticalRules, WallSegment } from "../shared/types.js";
import { MAP_REVISION, type MapRevision } from "./mapRevision.js";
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

/** The edge half a turn away about the arena centre. */
function mirrorEdge(e: InternalEdge): InternalEdge {
  if (e.kind === "v") {
    return { kind: "v", c: TACTICAL_COLS - 2 - e.c, r: TACTICAL_ROWS - 1 - e.r };
  }
  return { kind: "h", c: TACTICAL_COLS - 1 - e.c, r: TACTICAL_ROWS - 2 - e.r };
}

function edgeOfKey(key: string): InternalEdge {
  const [kind, c, r] = key.split(":");
  return { kind: kind as InternalEdge["kind"], c: Number(c), r: Number(r) };
}

/** The cell half a turn away about the arena centre. */
const mirrorCell = ([c, r]: [number, number]): [number, number] => [TACTICAL_COLS - 1 - c, TACTICAL_ROWS - 1 - r];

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
 * The interior edges `seed` walls off under `revision` (`kind:c:r` keys), its bush cells in bush order, and whether
 * revision 2's coin turned both half a turn. Revision 1 adds walls and bushes in point-symmetric pairs; revision 2 adds
 * them one at a time. Both keep the same wall budget and rules (the grid stays connected and every cell keeps at least
 * two exits) and the same bush rules (6 bushes in distinct interior cells, off the home depots).
 */
export function drawTacticalLayout(
  seed: number,
  revision: MapRevision
): { blocked: Set<string>; bushCells: Array<[number, number]>; turned: boolean } {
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
    const added = revision === 1 ? [k1, edgeKey(mirrorEdge(e))] : [k1];
    for (const key of added) blocked.add(key);
    if (!isConnected(blocked) || hasDeadEnd(blocked)) {
      for (const key of added) blocked.delete(key);
    }
  }

  const bushCells: Array<[number, number]> = [];
  const usedCells = new Set<string>(["0:0", "0:1", "11:7", "11:6", "1:1", "10:6"]);
  for (let tries = 0; tries < 60 && bushCells.length < 6; tries++) {
    const c = 1 + Math.floor(rand() * (TACTICAL_COLS - 2));
    const r = 1 + Math.floor(rand() * (TACTICAL_ROWS - 2));
    const cells: Array<[number, number]> = revision === 1 ? [[c, r], mirrorCell([c, r])] : [[c, r]];
    const keys = cells.map(([cc, rr]) => `${cc}:${rr}`);
    if (keys[0] === keys[1] || keys.some((key) => usedCells.has(key))) continue;
    for (const key of keys) usedCells.add(key);
    bushCells.push(...cells);
  }

  // The last draw: a layout and its half-turned twin are equally likely, so neither team's spawn is favoured. Depots
  // and spawns sit at half-turn twins of each other, so they need not move.
  const turned = revision === 2 && rand() < 0.5;
  return turned
    ? {
        blocked: new Set([...blocked].map((key) => edgeKey(mirrorEdge(edgeOfKey(key))))),
        bushCells: bushCells.map(mirrorCell),
        turned
      }
    : { blocked, bushCells, turned };
}

/**
 * Generates a deterministic 12x8 tactical arena (`drawTacticalLayout`) with steel ricochet walls, concealment bushes,
 * and resupply depots.
 */
export function generateTacticalArena(seed: number, revision: MapRevision = MAP_REVISION): TacticalArenaLayout {
  const { blocked, bushCells } = drawTacticalLayout(seed, revision);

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

  // Concealment bushes at the centres of their cells
  const bushes: TacticalBush[] = bushCells.map(([c, r], i) => ({
    id: i + 1,
    x: (c + 0.5) * TACTICAL_CELL_SIZE,
    y: (r + 0.5) * TACTICAL_CELL_SIZE,
    radius: 34
  }));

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

/** A seeded match's simulation: the map `seed` generates under `mapRevision`, and its sound-ping jitter. */
export function createTacticalSimulation(
  seed: number,
  rules: TacticalRules = TACTICAL_RULES,
  rulesRevision: number = TACTICAL_RULES_REVISION,
  mapRevision: MapRevision = MAP_REVISION
): TacticalFogSimulation {
  return new TacticalFogSimulation(
    generateTacticalArena(seed, mapRevision), createPrng(seed ^ 0x2f6e2b1), rules, rulesRevision
  );
}
