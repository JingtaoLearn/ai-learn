import { describe, expect, it } from "vitest";
import {
  ARENA_COLS,
  ARENA_ROWS,
  CELL_SIZE,
  compactReplayForStorage,
  createTacticalSimulation,
  drawArenaWalls,
  drawTacticalLayout,
  generateArena,
  generateTacticalArena,
  getSpawnPoints,
  hydrateMatchReplay,
  MAP_REVISION,
  normalizeAngle,
  recordedMapRevision,
  TACTICAL_CELL_SIZE,
  TACTICAL_COLS,
  TACTICAL_ROWS,
  type MapRevision
} from "../src/engine/index.js";
import { BUILTIN_STRATEGIES } from "../src/builtins/strategies.js";
import { BUILTIN_TACTICAL_STRATEGIES } from "../src/builtins/tacticalStrategies.js";
import { executeMatchInProcess, executeTacticalMatchInProcess } from "../src/sandbox/inProcessRunner.js";
import type { MatchReplay, StrategyRecord, WallSegment } from "../src/shared/types.js";

// Each layout takes a few milliseconds to draw, so the tests share a memo and stay well inside the worker's RPC timeout.
const SEEDS = Array.from({ length: 300 }, (_, i) => (i * 2654435761) % 2 ** 31);
const COIN_SEEDS = Array.from({ length: 800 }, (_, i) => (i * 2246822519 + 7) % 2 ** 31);
const memo = new Map<string, unknown>();
const once = <T>(key: string, make: () => T): T => {
  if (!memo.has(key)) memo.set(key, make());
  return memo.get(key) as T;
};

/** The interior cell edges (`kind:c:r`) a layout's wall segments cover, merged runs split per cell. */
function edgesOf(walls: WallSegment[], cols: number, rows: number, cell: number): Set<string> {
  const out = new Set<string>();
  for (const w of walls) {
    if (w.y1 === w.y2 && w.y1 > 0 && w.y1 < rows * cell) {
      for (let x = Math.min(w.x1, w.x2); x < Math.max(w.x1, w.x2); x += cell) out.add(`h:${x / cell}:${w.y1 / cell - 1}`);
    } else if (w.x1 === w.x2 && w.x1 > 0 && w.x1 < cols * cell) {
      for (let y = Math.min(w.y1, w.y2); y < Math.max(w.y1, w.y2); y += cell) out.add(`v:${w.x1 / cell - 1}:${y / cell}`);
    }
  }
  return out;
}

/** Cells reachable from cell 0 and the fewest exits any cell has. */
function grid(blocked: Set<string>, cols: number, rows: number): { reachable: number; minExits: number } {
  const exits = (c: number, r: number) => [
    c + 1 < cols && !blocked.has(`v:${c}:${r}`) ? [c + 1, r] : null,
    c > 0 && !blocked.has(`v:${c - 1}:${r}`) ? [c - 1, r] : null,
    r + 1 < rows && !blocked.has(`h:${c}:${r}`) ? [c, r + 1] : null,
    r > 0 && !blocked.has(`h:${c}:${r - 1}`) ? [c, r - 1] : null
  ].filter((n): n is number[] => n !== null);
  let minExits = Infinity;
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) minExits = Math.min(minExits, exits(c, r).length);
  const seen = new Set(["0:0"]);
  const queue = [[0, 0]];
  while (queue.length) {
    const [c, r] = queue.pop()!;
    for (const [nc, nr] of exits(c, r)) if (!seen.has(`${nc}:${nr}`)) { seen.add(`${nc}:${nr}`); queue.push([nc, nr]); }
  }
  return { reachable: seen.size, minExits };
}

/** The edges half a turn away about the grid centre. */
function halfTurn(blocked: Set<string>, cols: number, rows: number): Set<string> {
  return new Set([...blocked].map((key) => {
    const [kind, c, r] = key.split(":");
    return kind === "v" ? `v:${cols - 2 - Number(c)}:${rows - 1 - Number(r)}` : `h:${cols - 1 - Number(c)}:${rows - 2 - Number(r)}`;
  }));
}

const sameSet = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every((k) => b.has(k));

function tacticalCells(seed: number, revision: MapRevision) {
  return once(`t:${seed}:${revision}`, () => {
    const arena = generateTacticalArena(seed, revision);
    const walls = edgesOf(arena.walls, TACTICAL_COLS, TACTICAL_ROWS, TACTICAL_CELL_SIZE);
    const bushes = arena.bushes.map((b) => `${(b.x / TACTICAL_CELL_SIZE) - 0.5}:${(b.y / TACTICAL_CELL_SIZE) - 0.5}`);
    return { arena, walls, bushes };
  });
}

const tacticalSymmetric = (seed: number, revision: MapRevision) => {
  const { walls, bushes } = tacticalCells(seed, revision);
  const turnedBushes = new Set(bushes.map((k) => {
    const [c, r] = k.split(":").map(Number);
    return `${TACTICAL_COLS - 1 - c}:${TACTICAL_ROWS - 1 - r}`;
  }));
  return sameSet(walls, halfTurn(walls, TACTICAL_COLS, TACTICAL_ROWS)) && sameSet(new Set(bushes), turnedBushes);
};

const classicArena = (seed: number, revision: MapRevision) => once(`c:${seed}:${revision}`, () => {
  const arena = generateArena(seed, revision);
  return { arena, walls: edgesOf(arena.walls, ARENA_COLS, ARENA_ROWS, CELL_SIZE) };
});
const classicWalls = (seed: number, revision: MapRevision) => classicArena(seed, revision).walls;

describe("map revisions", () => {
  it("plays new matches on revision 2 and reads a replay without a revision as revision 1", () => {
    expect(MAP_REVISION).toBe(2);
    expect([recordedMapRevision(undefined), recordedMapRevision(1), recordedMapRevision(2)]).toEqual([1, 1, 2]);
    expect(() => recordedMapRevision(3)).toThrow(/Unknown map revision 3/);
  });

  it("keeps revision 1's rules in revision 2 Classic mazes: 24-33 walls, a connected grid, two exits per cell", () => {
    for (const seed of SEEDS) {
      const blocked = classicWalls(seed, 2);
      expect(blocked, `seed ${seed}`).toEqual(drawArenaWalls(seed, 2).blocked);
      expect(blocked.size).toBeGreaterThanOrEqual(24);
      expect(blocked.size).toBeLessThanOrEqual(33);
      expect(grid(blocked, ARENA_COLS, ARENA_ROWS), `seed ${seed}`).toEqual({ reachable: ARENA_COLS * ARENA_ROWS, minExits: 2 });
      // After the four border segments, the walls are maximal runs of the drawn edges: one cell of length per edge, and no
      // two runs of the same direction meet end to end.
      const interior = classicArena(seed, 2).arena.walls.slice(4);
      expect(interior.reduce((sum, w) => sum + Math.abs(w.x2 - w.x1) + Math.abs(w.y2 - w.y1), 0), `seed ${seed}`).toBe(CELL_SIZE * blocked.size);
      const ends = interior.flatMap((w) => [`${w.y1 === w.y2 ? "h" : "v"}:${w.x1}:${w.y1}`, `${w.y1 === w.y2 ? "h" : "v"}:${w.x2}:${w.y2}`]);
      expect(new Set(ends).size, `seed ${seed}`).toBe(ends.length);
    }
  });

  it("keeps revision 1's rules in revision 2 Tactical Fog arenas: walls, 6 valid bushes and the same depots", () => {
    const depots = generateTacticalArena(SEEDS[0], 1).depots;
    for (const seed of SEEDS) {
      const { arena, walls, bushes } = tacticalCells(seed, 2);
      expect(walls, `seed ${seed}`).toEqual(drawTacticalLayout(seed, 2).blocked);
      expect(walls.size).toBeGreaterThanOrEqual(32);
      expect(walls.size).toBeLessThanOrEqual(43);
      expect(grid(walls, TACTICAL_COLS, TACTICAL_ROWS), `seed ${seed}`).toEqual({ reachable: TACTICAL_COLS * TACTICAL_ROWS, minExits: 2 });
      expect(new Set(bushes).size).toBe(6);
      for (const key of bushes) {
        const [c, r] = key.split(":").map(Number);
        expect(Number.isInteger(c) && c >= 1 && c <= TACTICAL_COLS - 2 && Number.isInteger(r) && r >= 1 && r <= TACTICAL_ROWS - 2, key).toBe(true);
        expect(["1:1", "10:6"]).not.toContain(key);
      }
      expect(arena.bushes.map((b) => [b.id, b.radius])).toEqual([1, 2, 3, 4, 5, 6].map((id) => [id, 34]));
      expect(arena.depots).toEqual(depots);
      // One segment per walled cell edge, after the border's cell-long segments.
      expect(arena.walls, `seed ${seed}`).toHaveLength(2 * (TACTICAL_COLS + TACTICAL_ROWS) + walls.size);
    }
  });

  it("keeps spawns and depots at half-turn twins of each other, so the coin's turn favours neither side", () => {
    const W = TACTICAL_COLS * TACTICAL_CELL_SIZE;
    const H = TACTICAL_ROWS * TACTICAL_CELL_SIZE;
    const tanks = createTacticalSimulation(SEEDS[0]).tanks;
    for (const i of [0, 1]) {
      expect([tanks[i + 2].x, tanks[i + 2].y]).toEqual([W - tanks[i].x, H - tanks[i].y]);
      expect(Math.abs(normalizeAngle(tanks[i + 2].hullAngle - tanks[i].hullAngle - Math.PI))).toBeLessThan(1e-9);
    }
    const depots = generateTacticalArena(SEEDS[0]).depots;
    expect(new Set(depots.map((d) => `${W - d.x}:${H - d.y}`))).toEqual(new Set(depots.map((d) => `${d.x}:${d.y}`)));
    // Classic spawn corners depend on the seed; in 1v1 and four-tank games they are twins too.
    const key = (x: number, y: number, angle: number) => `${x}:${y}:${Math.round(normalizeAngle(angle) * 1e6)}`;
    for (const seed of SEEDS.slice(0, 20)) {
      for (const n of [2, 4]) {
        const spawns = getSpawnPoints(n, seed);
        expect(new Set(spawns.map((p) => key(ARENA_COLS * CELL_SIZE - p.x, ARENA_ROWS * CELL_SIZE - p.y, p.angle + Math.PI))), `seed ${seed}`)
          .toEqual(new Set(spawns.map((p) => key(p.x, p.y, p.angle))));
      }
    }
  });

  it("never makes a revision 2 map point-symmetric, while every revision 1 map is", () => {
    const symmetric = (revision: MapRevision) => SEEDS.filter((seed) => {
      const classic = classicWalls(seed, revision);
      return sameSet(classic, halfTurn(classic, ARENA_COLS, ARENA_ROWS)) || tacticalSymmetric(seed, revision);
    }).length;
    expect(symmetric(2)).toBe(0);
    expect(SEEDS.filter((seed) => {
      const classic = classicWalls(seed, 1);
      return sameSet(classic, halfTurn(classic, ARENA_COLS, ARENA_ROWS)) && tacticalSymmetric(seed, 1);
    })).toHaveLength(SEEDS.length);
  });

  it("turns about half of the revision 2 layouts half a turn, and never a revision 1 layout", () => {
    // Within 4 standard errors of one half.
    const bound = 4 * Math.sqrt(0.25 / COIN_SEEDS.length);
    for (const draw of [(seed: number, r: MapRevision) => drawArenaWalls(seed, r), (seed: number, r: MapRevision) => drawTacticalLayout(seed, r)]) {
      const share = COIN_SEEDS.filter((seed) => draw(seed, 2).turned).length / COIN_SEEDS.length;
      expect(Math.abs(share - 0.5)).toBeLessThan(bound);
      expect(SEEDS.slice(0, 50).some((seed) => draw(seed, 1).turned)).toBe(false);
    }
  });
});

describe("replays on map revision 2", () => {
  // Bots that drive, so the walls shape the game.
  const records = (specs: Array<{ id: string; name: string; code: string }>, ids: string[]) =>
    ids.map((id) => specs.find((s) => s.id === id)!).map((s) => ({ id: s.id, name: s.name, code: s.code, codeHash: s.id }) as StrategyRecord);
  // A stored replay keeps only its action tape and goes through JSON.
  const stored = (replay: MatchReplay): MatchReplay => JSON.parse(JSON.stringify(compactReplayForStorage(replay)));

  it("records map revision 2 and re-simulates a stored Tactical Fog replay on it, frame for frame", () => {
    const { replay } = executeTacticalMatchInProcess(records(BUILTIN_TACTICAL_STRATEGIES, ["builtin-tac-frontier-recruits", "builtin-tac-shadow-pincer"]), 4242, 400);
    expect(replay.mapRevision).toBe(2);
    expect(replay.tacticalArena).toEqual(generateTacticalArena(4242, 2));
    const again = hydrateMatchReplay(stored(replay));
    expect(again.tacticalFrames).toEqual(replay.tacticalFrames);
    // The recorded revision decides the map: read as revision 1, the same tape plays a different arena.
    const asRevision1 = hydrateMatchReplay({ ...stored(replay), mapRevision: undefined });
    expect(asRevision1.tacticalFrames).not.toEqual(replay.tacticalFrames);
    expect(() => hydrateMatchReplay({ ...stored(replay), mapRevision: 3 })).toThrow(/Unknown map revision 3/);
  });

  it("records map revision 2 and re-simulates a stored Classic replay on it, frame for frame", () => {
    const { replay } = executeMatchInProcess(records(BUILTIN_STRATEGIES, ["builtin-chaser-bot", "builtin-ricochet-sniper"]), 4242, 400);
    expect(replay.mapRevision).toBe(2);
    expect(replay.arena).toEqual(generateArena(4242, 2));
    expect(hydrateMatchReplay(stored(replay)).frames).toEqual(replay.frames);
    expect(hydrateMatchReplay({ ...stored(replay), mapRevision: undefined }).frames).not.toEqual(replay.frames);
  });
});
