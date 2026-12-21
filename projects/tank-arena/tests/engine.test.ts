import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createClassicSimulation,
  createPrng,
  DEFAULT_RULES,
  generateArena,
  generateTacticalArena,
  getSpawnPoints,
  hydrateMatchReplay,
  intersectRaySegment,
  TACTICAL_RULES
} from "../src/engine/index.js";
import type { MatchReplay, TacticalReplayFrame } from "../src/shared/types.js";

describe("2D Ricochet Engine", () => {
  it("generates deterministic mazes for the same seed", () => {
    const a1 = generateArena(42);
    const a2 = generateArena(42);
    const b = generateArena(99);
    expect(a1.walls).toEqual(a2.walls);
    expect(a1.walls.length).toBeGreaterThan(8);
    expect(a1.walls).not.toEqual(b.walls);
  });

  it("computes exact ray-segment intersection and inward normal", () => {
    const wall = { x1: 100, y1: 0, x2: 100, y2: 200 };
    const hit = intersectRaySegment(50, 80, 100, 0, wall);
    expect(hit).not.toBeNull();
    expect(hit!.t).toBeCloseTo(0.5, 5);
    expect(hit!.hx).toBeCloseTo(100, 5);
    expect(hit!.nx).toBeCloseTo(-1, 5);
    expect(hit!.ny).toBeCloseTo(0, 5);
  });

  it("reflects shells off walls and records bounce events", () => {
    const sim = createClassicSimulation(7, [
      { strategyId: "s0", name: "Alpha" },
      { strategyId: "s1", name: "Beta" }
    ]);
    // Place Tank 0 near top wall pointing upward-right so its shell bounces off y=0
    sim.tanks[0].x = 45;
    sim.tanks[0].y = 32;
    sim.tanks[0].angle = -Math.PI / 3;
    sim.tanks[1].x = 840;
    sim.tanks[1].y = 580;

    let sawFire = false;
    let sawBounce = false;
    let reflectedDownward = false;

    for (let t = 0; t < 10; t++) {
      const frame = sim.step([
        { drive: 0, turn: 0, fire: t === 0 },
        { drive: 0, turn: 0, fire: false }
      ]);
      for (const ev of frame.events) {
        if (ev.type === "fire") sawFire = true;
        if (ev.type === "bounce") {
          sawBounce = true;
          if (sim.shells.some((s) => s.bouncesUsed > 0 && s.vy > 0)) {
            reflectedDownward = true;
          }
        }
      }
      if (reflectedDownward) break;
    }

    expect(sawFire).toBe(true);
    expect(sawBounce).toBe(true);
    expect(reflectedDownward).toBe(true);
  });
});

describe("seeded maps and matches", () => {
  // Recorded before map generation moved out of the rule files: a seed must keep its revision-1 maze, spawns, ping jitter
  // and frames, and a replay that records no map revision re-simulates on them.
  const GOLDEN: Record<number, Record<string, string>> = {
    101: {
      classicMap: "01eb0f941a03d2c40c278ca92bf867c31eb5763806b2eb894716d1cf0927f2de",
      tacticalMap: "21267f6f9eb8c9f24f6fab5853dc76ac5ac4d448b81899e0e432e572384d1be9",
      classicFrames: "c59a2b6f912bf61853629ce06a2d49dfa53352f73e2c8263e81131c3a5fcbbd5",
      tacticalFrames: "49d907bf350b05a21e1714971e7274171586ccea051f2ac0da32606ca7c3a4ee"
    },
    202: {
      classicMap: "de15adce6a9bd720eb77668773958603d0f247bf95fc41037551c852665025be",
      tacticalMap: "1e2368ff81b6b38501a2207467cbca1e1c5dad2903364233eeef4f9cdea25301",
      classicFrames: "6966c0432b8901ff4d9e70e5446cbe56843e18460e9dc744e05f33fa717f12cc",
      tacticalFrames: "43189bf845df07194180bd712017386baa28467238e97ef7d66e55ee663ed66b"
    }
  };
  const sha256 = (value: unknown) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const r4 = (x: number) => Math.round(x * 10000) / 10000;

  // Random actions with frequent fire, so frames carry shots, kills, smoke and jittered sound pings.
  function hydrated(tactical: boolean, seed: number) {
    const next = createPrng(seed);
    const ticks = Array.from({ length: 600 }, () => (tactical ? [0, 1, 2, 3] : [0, 1]).map(() => {
      if (next() < 0.05) return null;
      return tactical
        ? [r4(next() * 2 - 1), r4(next() * 2 - 1), r4(next() * 2 - 1), next() < 0.1 ? 1 : 0]
        : [r4(next() * 2 - 1), r4(next() * 2 - 1), next() < 0.05 ? 1 : 0];
    }));
    const variant = tactical ? "tactical-fog" : "classic";
    const replay = hydrateMatchReplay({
      variant, seed, rules: DEFAULT_RULES, participants: [{ strategyId: "a", name: "A" }, { strategyId: "b", name: "B" }],
      frames: [], ...(tactical ? { tacticalRules: TACTICAL_RULES, tacticalRulesRevision: 2 } : {}),
      actionTape: { variant, ticks, faults: [] }, winnerSeat: null, winnerStrategyId: null, outcome: "draw", totalTicks: 0
    } as unknown as MatchReplay);
    return tactical ? replay.tacticalFrames! : replay.frames;
  }

  it.each([101, 202])("seed %i gives the maps, spawns, ping jitter and frames it always gave", (seed) => {
    expect(sha256([generateArena(seed, 1), getSpawnPoints(4, seed)])).toBe(GOLDEN[seed].classicMap);
    expect(sha256(generateTacticalArena(seed, 1))).toBe(GOLDEN[seed].tacticalMap);
    expect(sha256(hydrated(false, seed))).toBe(GOLDEN[seed].classicFrames);
    const frames = hydrated(true, seed) as TacticalReplayFrame[];
    expect(frames.some((f) => f.soundPings.length > 0)).toBe(true);
    expect(sha256(frames)).toBe(GOLDEN[seed].tacticalFrames);
  });
});
