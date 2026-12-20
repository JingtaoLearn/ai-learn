import { describe, expect, it } from "vitest";
import { MIN_CPU_SCALE, setCpuNormalizationScaleForTest } from "../src/sandbox/cpuCalibration.js";
import { executeMatchInProcess } from "../src/sandbox/inProcessRunner.js";
import { executeTacticalMatchInProcess } from "../src/sandbox/tacticalRunner.js";
import { validateStrategyCode } from "../src/sandbox/validator.js";
import type { GameVariant, StrategyRecord } from "../src/shared/types.js";

function strat(id: string, code: string, gameVariant: GameVariant = "classic"): StrategyRecord {
  return {
    id,
    envId: "public",
    gameVariant,
    name: id,
    version: "1",
    model: "test",
    author: "test",
    agentHarness: "test",
    promptVersion: "v1",
    parentStrategyId: null,
    iterationRound: 1,
    basedOnTournamentId: null,
    iterationNotes: "",
    description: "",
    code,
    codeHash: `${id}-${code.length}`,
    isBuiltin: false,
    validation: { valid: true, codeHash: id, byteLength: 0, stages: [], metrics: { ticksSimulated: 0, avgTickMs: 0, maxTickMs: 0, fireCount: 0, moveCount: 0, sampleActions: [] } },
    createdAt: new Date().toISOString()
  };
}

const idle = strat("idle", "function decide() { return { drive: 0, turn: 0, fire: false }; }");
const idleSquad = strat("idle-squad", "function decideSquad() { return {}; }", "tactical-fog");

/** Behaves for a few decisions, then runs `hostile` on every later one. */
function turnsHostile(id: string, hostile: string, prelude = "", gameVariant: GameVariant = "classic"): StrategyRecord {
  const entry = gameVariant === "tactical-fog" ? "decideSquad" : "decide";
  const ok = gameVariant === "tactical-fog" ? "{}" : "{ drive: 0, turn: 0, fire: false }";
  return strat(id, `${prelude}
    let calls = 0;
    function ${entry}(state, memory) {
      if (++calls > 3) { ${hostile} }
      return ${ok};
    }`, gameVariant);
}

describe("strategy faults stay inside the faulting seat", () => {
  it("drains a decision's promise jobs inside that decision's timed call", () => {
    const code = `
      let jobsRan = 0;
      function decide() {
        const seen = jobsRan;
        Promise.resolve().then(() => { jobsRan++; });
        return { drive: seen > 0 ? 1 : -1, turn: 0, fire: false };
      }`;
    const { replay } = executeMatchInProcess([strat("jobs", code), idle], 101, 20);
    expect(replay.actionTape?.ticks[5]?.[0]?.[0]).toBe(1);
  });

  it("does not expose FinalizationRegistry, whose callbacks would run outside any timed call", () => {
    const code = `function decide() { return { drive: typeof FinalizationRegistry === "undefined" ? 1 : -1, turn: 0, fire: false }; }`;
    const { replay } = executeMatchInProcess([strat("fr", code), idle], 101, 10);
    expect(replay.actionTape?.ticks[3]?.[0]?.[0]).toBe(1);
  });

  it("validates in the same realm environment that matches use", async () => {
    const code = `function decide() {
      if (typeof FinalizationRegistry !== "undefined") throw new Error("FinalizationRegistry exposed");
      return { drive: 0, turn: 0, fire: false };
    }`;
    const report = await validateStrategyCode(code);
    expect(report.valid, JSON.stringify(report.stages)).toBe(true);
  });

  it("faults a strategy whose realm JSON.stringify returns invalid JSON", () => {
    const hostile = turnsHostile("bad-json", `JSON.stringify = () => "not json";`);
    const { replay } = executeMatchInProcess([hostile, idle], 101, 60);
    expect(replay.participants[0].disqualifiedReason).toMatch(/JSON/);
    expect(replay.participants[1].disqualifiedReason).toBeUndefined();
  });

  it("faults a Tactical Fog squad whose realm JSON.stringify returns invalid JSON", () => {
    const hostile = turnsHostile("bad-json-squad", `JSON.stringify = () => "{";`, "", "tactical-fog");
    const { replay } = executeTacticalMatchInProcess([idleSquad, hostile], 101, 60);
    expect(replay.participants[1].disqualifiedReason).toMatch(/JSON/);
    expect(replay.participants[0].disqualifiedReason).toBeUndefined();
  });

  it("describes a thrown error without calling the strategy's toString", () => {
    const hostile = turnsHostile("bad-tostring", `Error.prototype.toString = function () { throw "host ran realm code"; }; throw new Error("decide failed");`);
    const { replay } = executeMatchInProcess([hostile, idle], 101, 60);
    expect(replay.participants[0].disqualifiedReason).toBe("Error: decide failed");
  });

  it("describes a timeout without calling the strategy's toString", () => {
    const hostile = turnsHostile("timeout-tostring", `Error.prototype.toString = function () { throw "host ran realm code"; }; for (;;) {}`);
    // Three timeouts stay under the match CPU budget whatever this host's scale.
    setCpuNormalizationScaleForTest(MIN_CPU_SCALE);
    try {
      const { replay } = executeMatchInProcess([hostile, idle], 101, 200);
      expect(replay.participants[0].disqualifiedReason).toMatch(/timed out/);
      // Still recognised as a timeout: the restart stall spaces the faults 11 ticks apart.
      const faultTicks = replay.actionTape!.faults.filter((f) => f.seat === 0).map((f) => f.tick);
      expect(faultTicks[1] - faultTicks[0]).toBe(11);
    } finally {
      setCpuNormalizationScaleForTest(null);
    }
  });

  it("describes a thrown proxy without running its traps", () => {
    const hostile = turnsHostile("proxy-throw", `throw new Proxy({}, { get() { throw "trap ran"; }, getPrototypeOf() { throw "trap ran"; }, getOwnPropertyDescriptor() { throw "trap ran"; } });`);
    const { replay } = executeMatchInProcess([hostile, idle], 101, 60);
    expect(replay.participants[0].disqualifiedReason).toMatch(/non-Error/);
  });

  it("keeps the host from running an __argJson setter the strategy defines", () => {
    const hostile = turnsHostile(
      "arg-setter",
      `Object.defineProperty(realm, "__argJson", { get() { return "{}"; }, set() { throw "host ran realm setter"; } });`,
      "const realm = this;"
    );
    const { replay } = executeMatchInProcess([hostile, idle], 101, 60);
    expect(replay.participants[0].faults).toBeGreaterThan(0);
    expect(replay.participants[1].disqualifiedReason).toBeUndefined();
  });

  it("gives strategies no way to block without burning CPU", () => {
    const code = `function decide() {
      const blocking = typeof Atomics.wait + typeof Atomics.waitAsync;
      return { drive: blocking === "undefinedundefined" ? 1 : -1, turn: 0, fire: false };
    }`;
    const { replay } = executeMatchInProcess([strat("no-wait", code), idle], 101, 10);
    expect(replay.actionTape?.ticks[3]?.[0]?.[0]).toBe(1);
    const sleeper = turnsHostile("sleeper", "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);");
    expect(executeMatchInProcess([sleeper, idle], 101, 60).replay.participants[0].disqualifiedReason).toMatch(/not a function/);
  });

  it("disqualifies a strategy whose timed-out decisions use up its match CPU budget", () => {
    // Two timeouts then one valid decision never reaches three consecutive faults.
    const hostile = turnsHostile("cpu-burner", "if (calls % 3 !== 0) for (;;) {}");
    setCpuNormalizationScaleForTest(1);
    try {
      const { replay } = executeMatchInProcess([hostile, idle], 101, 60);
      // 60 ticks get the 1 s floor, crossed on the third 400 ms timeout.
      expect(replay.participants[0].disqualifiedReason).toMatch(/CPU budget/);
      expect(replay.participants[1].disqualifiedReason).toBeUndefined();
    } finally {
      setCpuNormalizationScaleForTest(null);
    }
  });
});
