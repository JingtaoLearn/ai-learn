import vm from "node:vm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPrng, strategyRandomSeed } from "../src/engine/prng.js";
import { setCpuNormalizationScaleForTest, setThreadCpuClockForTest } from "../src/sandbox/cpuCalibration.js";
import { createDriverRealm } from "../src/sandbox/genericDriver.js";
import { executeMatchInProcess } from "../src/sandbox/inProcessRunner.js";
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
    for (const seed of [0, 1, strategyRandomSeed(101, 0), 0xffffffff]) {
      const next = createPrng(seed);
      expect(draws(createDriverRealm({}, seed), 50)).toEqual(Array.from({ length: 50 }, next));
    }
  });

  it("derives a different seed for every match seed and seat, and the same one every time", () => {
    const seeds = new Set<number>();
    for (let matchSeed = 1; matchSeed <= 250; matchSeed++) {
      for (let seat = 0; seat < 4; seat++) seeds.add(strategyRandomSeed(matchSeed, seat));
    }
    expect(seeds.size).toBe(1000);
    expect(strategyRandomSeed(101, 1)).toBe(strategyRandomSeed(101, 1));
    expect(draws(createDriverRealm({}, strategyRandomSeed(101, 0)), 5)).not.toEqual(draws(createDriverRealm({}, strategyRandomSeed(101, 1)), 5));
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
