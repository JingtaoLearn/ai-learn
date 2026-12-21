import crypto from "node:crypto";
import vm from "node:vm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createClassicSimulation } from "../src/engine/maze.js";
import { DEFAULT_RULES } from "../src/engine/physics.js";
import { createPrng } from "../src/engine/prng.js";
import { createTacticalSimulation } from "../src/engine/tacticalArena.js";
import { runClassicMatch } from "../src/sandbox/classicMatch.js";
import { setCpuNormalizationScaleForTest, setThreadCpuClockForTest } from "../src/sandbox/cpuCalibration.js";
import { createDriverRealm } from "../src/sandbox/genericDriver.js";
import { executeMatchInProcess } from "../src/sandbox/inProcessRunner.js";
import { freshSeeds, normalizeSeed, realmRandomSeed, SEED_LIMIT } from "../src/sandbox/seeds.js";
import { runTacticalMatch } from "../src/sandbox/tacticalMatch.js";
import { executeTacticalMatchInProcess } from "../src/sandbox/tacticalRunner.js";
import { validateStrategyCode } from "../src/sandbox/validator.js";
import type { ClassicActionTape, GameVariant, StrategyRecord } from "../src/shared/types.js";

// Every action comes from Math.random, drawn at load, in init and in each decision.
const RANDOM_CLASSIC = `
  const offset = Math.random() * 0.1;
  function init(meta, memory) { memory.fireOdds = Math.random() * 0.2; }
  function decide(state, memory) {
    return { drive: Math.random() * 1.8 - 0.9 + offset, turn: Math.random() * 2 - 1, fire: Math.random() < memory.fireOdds };
  }`;
const RANDOM_TACTICAL = `
  function decideSquad(state, memory) {
    const out = {};
    for (const ally of state.allies) {
      out[ally.id] = { drive: Math.random() * 2 - 1, turn: Math.random() * 2 - 1, turretTurn: Math.random() * 2 - 1, fire: Math.random() < 0.05 };
    }
    return out;
  }`;

function strat(id: string, code: string, gameVariant: GameVariant = "classic"): StrategyRecord {
  return { id, name: id, code, codeHash: `${id}-${code.length}`, gameVariant, version: "1", model: "test", promptVersion: "v1" } as StrategyRecord;
}

const draws = (ctx: vm.Context, n: number) => JSON.parse(vm.runInContext(`JSON.stringify(Array.from({ length: ${n} }, () => Math.random()))`, ctx));

describe("seeded Math.random", () => {
  // Only Math.random may vary here: every decision measures 0 ms and takes one tick.
  beforeAll(() => {
    setThreadCpuClockForTest(() => 0);
    setCpuNormalizationScaleForTest(1);
  });
  afterAll(() => {
    setThreadCpuClockForTest(null);
    setCpuNormalizationScaleForTest(null);
  });

  it("gives a realm createPrng's stream for its seed", () => {
    for (const seed of [0, 1, realmRandomSeed(101, 0), 0xffffffff]) {
      const next = createPrng(seed);
      expect(draws(createDriverRealm({}, seed), 50)).toEqual(Array.from({ length: 50 }, next));
    }
  });

  it("derives a different seed for every match seed and seat, the same one every time, by a one-way hash", () => {
    const seeds = new Set<number>();
    for (let matchSeed = 1; matchSeed <= 250; matchSeed++) {
      for (let seat = 0; seat < 4; seat++) seeds.add(realmRandomSeed(matchSeed, seat));
    }
    expect(seeds.size).toBe(1000);
    expect(realmRandomSeed(101, 1)).toBe(realmRandomSeed(101, 1));
    expect(realmRandomSeed(101, 1)).toBe(crypto.createHash("sha256").update("realm:101:1").digest().readUInt32BE(0));
    expect(draws(createDriverRealm({}, realmRandomSeed(101, 0)), 5)).not.toEqual(draws(createDriverRealm({}, realmRandomSeed(101, 1)), 5));
  });

  it("replays a Classic match exactly, and draws differently by seed and by seat", () => {
    const random = strat("random", RANDOM_CLASSIC);
    const twin = strat("random-twin", RANDOM_CLASSIC);
    const tape = (seed: number) => (executeMatchInProcess([random, twin], seed, 120).replay.actionTape as ClassicActionTape).ticks;
    const first = tape(101);
    expect(tape(101)).toEqual(first);
    expect(tape(202)).not.toEqual(first);
    // The same code in both seats draws two streams.
    expect(first.map((row) => row[0])).not.toEqual(first.map((row) => row[1]));
  });

  it("replays a Tactical Fog match exactly", () => {
    const squads = [strat("a", RANDOM_TACTICAL, "tactical-fog"), strat("b", RANDOM_TACTICAL, "tactical-fog")];
    const first = executeTacticalMatchInProcess(squads, 101, 120).replay.actionTape;
    expect(executeTacticalMatchInProcess(squads, 101, 120).replay.actionTape).toEqual(first);
    expect(executeTacticalMatchInProcess(squads, 202, 120).replay.actionTape).not.toEqual(first);
  });

  it("refuses a match without one integer Math.random seed per seat or team", () => {
    const seats = (n: number) => Array.from({ length: n }, (_, i) => strat(`s${i}`, RANDOM_CLASSIC));
    const classic = (n: number) => createClassicSimulation(101, seats(n).map((s) => ({ strategyId: s.id, name: s.name })), {
      ...DEFAULT_RULES, maxTicks: 3
    });
    const squads = [strat("a", RANDOM_TACTICAL, "tactical-fog"), strat("b", RANDOM_TACTICAL, "tactical-fog")];
    for (const randomSeeds of [[], [1], [1, 2, 3], [1, Number.NaN], [1, 2.5]]) {
      expect(() => runClassicMatch(seats(2), classic(2), { randomSeeds }), `classic ${randomSeeds}`).toThrow(/Math\.random seed/);
      expect(() => runTacticalMatch(squads, createTacticalSimulation(101), { randomSeeds }), `tactical ${randomSeeds}`).toThrow(/Math\.random seed/);
    }
    expect(() => runClassicMatch(seats(3), classic(3), { randomSeeds: [1, 2] })).toThrow(/3 seats/);
    expect(runClassicMatch(seats(3), classic(3), { randomSeeds: [1, 2, 3] }).replay.totalTicks).toBe(3);
  });

  it("validation draws what a match with its seed draws for the same seat", async () => {
    const report = await validateStrategyCode(RANDOM_CLASSIC);
    expect(report.valid).toBe(true);
    // The smoke test's first run is seed 101 with the candidate in seat 0.
    const match = executeMatchInProcess([strat("random", RANDOM_CLASSIC), strat("other", RANDOM_CLASSIC)], 101, 3);
    const ticks = (match.replay.actionTape as ClassicActionTape).ticks;
    const official = ticks.map((row) => ({ drive: row[0]![0], turn: row[0]![1], fire: row[0]![2] === 1 }));
    expect(report.metrics.sampleActions).toEqual(official);
  });
});

describe("server seeds", () => {
  afterEach(() => vi.restoreAllMocks());

  it("folds a seed a caller names into [0, 2^31)", () => {
    expect([0, 101, 101.9, -101, SEED_LIMIT - 1, SEED_LIMIT + 5, 2 ** 40 + 7].map(normalizeSeed))
      .toEqual([0, 101, 101, 101, SEED_LIMIT - 1, 5, 7]);
  });

  it("draws distinct crypto-random seeds in [0, 2^31) that skip every used one", () => {
    const queued = [5, 9, 5, 0, 9, SEED_LIMIT - 1];
    const draw = vi.spyOn(crypto, "randomInt").mockImplementation((() => queued.shift()) as typeof crypto.randomInt);
    expect(freshSeeds(3, [9, 7])).toEqual([5, 0, SEED_LIMIT - 1]);
    expect(draw).toHaveBeenCalledWith(0, SEED_LIMIT);
    draw.mockRestore();
    const seeds = freshSeeds(200, []);
    expect(new Set(seeds).size).toBe(200);
    expect(seeds.every((seed) => Number.isInteger(seed) && seed >= 0 && seed < SEED_LIMIT)).toBe(true);
  });
});
