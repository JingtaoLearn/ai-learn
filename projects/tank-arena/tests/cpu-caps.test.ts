import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPrng } from "../src/engine/prng.js";
import { setCpuNormalizationScaleForTest, setThreadCpuClockForTest } from "../src/sandbox/cpuCalibration.js";
import { runCappedCall, setThreadCpuCapsForTest } from "../src/sandbox/genericDriver.js";
import { executeMatchInProcess } from "../src/sandbox/inProcessRunner.js";
import { realmRandomSeed } from "../src/sandbox/seeds.js";
import { validateTacticalStrategyCode } from "../src/sandbox/tacticalRunner.js";
import { validateStrategyCode } from "../src/sandbox/validator.js";
import type { StrategyRecord } from "../src/shared/types.js";

const threadCpuMs = () => {
  const u = process.threadCpuUsage();
  return (u.user + u.system) / 1000;
};
// A test-only realm whose host helpers block the thread without CPU or spend CPU.
const harness = vm.createContext({
  sleep: (ms: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  burn: (ms: number) => {
    const end = threadCpuMs() + ms;
    while (threadCpuMs() < end);
  }
});

function call(source: string, capMs: number, cpuScale = 1) {
  const script = new vm.Script(source);
  const started = performance.now();
  const result = runCappedCall((timeout) => script.runInContext(harness, { timeout }), capMs, cpuScale, "Decision");
  return { ...result, wallMs: performance.now() - started };
}

function strat(id: string, code: string): StrategyRecord {
  return {
    id, envId: "public", gameVariant: "classic", name: id, version: "1", model: "test", author: "test",
    agentHarness: "test", promptVersion: "v1", parentStrategyId: null, iterationRound: 1, basedOnTournamentId: null,
    iterationNotes: "", description: "", code, codeHash: `${id}-${code.length}`, isBuiltin: false,
    validation: { valid: true, codeHash: id, byteLength: 0, stages: [], metrics: { ticksSimulated: 0, avgTickMs: 0, maxTickMs: 0, fireCount: 0, moveCount: 0, sampleActions: [] } },
    createdAt: new Date().toISOString()
  };
}

const idle = strat("idle", "function decide() { return { drive: 0, turn: 0, fire: false }; }");
const WAIT = "const wait = (ms) => { const end = Date.now() + ms; while (Date.now() < end) {} };";
// Validation's first run (seed 101, seat 0) is the one whose realm draws this first.
const FIRST_RUN_DRAW = createPrng(realmRandomSeed(101, 0))();

afterEach(() => {
  setThreadCpuCapsForTest(null);
  setThreadCpuClockForTest(null);
  setCpuNormalizationScaleForTest(null);
});

describe("hard caps judged on normalized thread CPU", () => {
  beforeEach(() => setThreadCpuCapsForTest(true));

  it("does not fault a call that is slow on the wall clock but cheap on CPU", () => {
    const slow = call("sleep(300); 'done'", 100);
    expect(slow).toMatchObject({ value: "done", error: undefined });
    expect(slow.wallMs).toBeGreaterThan(250);
    expect(slow.cpuMs).toBeLessThan(100);
    // The wall-clock rule faults the same call.
    setThreadCpuCapsForTest(false);
    expect(call("sleep(300); 'done'", 100)).toMatchObject({ value: undefined, timedOut: true, error: expect.stringMatching(/timed out/) });
  });

  it("faults a call whose normalized CPU exceeds the cap even though it returns, and normalizes like thinking latency", () => {
    const heavy = call("burn(150); 'done'", 100);
    expect(heavy.timedOut).toBe(true);
    expect(heavy.value).toBeUndefined();
    expect(heavy.error).toMatch(/^Decision timed out: \d+ ms of normalized CPU is over the 100 ms hard cap\.$/);
    // On a host calibrated twice as slow, the same work fits.
    expect(call("burn(150); 'done'", 100, 0.5)).toMatchObject({ value: "done", error: undefined });
  });

  it("stops a runaway call at the wall-clock limit and faults it", () => {
    const runaway = call("for (;;) {}", 100);
    expect(runaway).toMatchObject({ timedOut: true, error: "Decision timed out: still running after 2000 ms of wall-clock time." });
    expect(runaway.wallMs).toBeGreaterThan(1_900);
    expect(runaway.wallMs).toBeLessThan(10_000);
  });

  it("plays a match the same when its init() and decisions are slow on the wall clock but cheap on CPU", () => {
    // CPU advances at a hundredth of wall-clock time.
    setThreadCpuClockForTest(() => performance.now() * 10);
    setCpuNormalizationScaleForTest(1);
    const waiter = (ms: number) => strat(`waits-${ms}`, `${WAIT}
      let calls = 0;
      function init() { wait(${ms / 2}); }
      function decide() {
        if (++calls === 2) wait(${ms});
        return { drive: 1, turn: calls % 2 ? 0.5 : -0.5, fire: calls % 3 === 0 };
      }`);
    const slow = executeMatchInProcess([waiter(450), idle], 101, 8).replay;
    expect(slow.participants[0]).toMatchObject({ faults: 0, disqualifiedReason: undefined });
    expect(slow.actionTape).toEqual(executeMatchInProcess([waiter(0), idle], 101, 8).replay.actionTape);
    // The wall-clock rule disqualifies the same code at boot.
    setThreadCpuCapsForTest(false);
    expect(executeMatchInProcess([waiter(450), idle], 101, 8).replay.participants[0].disqualifiedReason).toMatch(/timed out/);
  });

  it("counts CPU over the cap as a timeout fault, the same on every run", () => {
    // CPU equals wall-clock time here, so each wait is 420 ms of CPU.
    setThreadCpuClockForTest(() => performance.now() * 1000);
    setCpuNormalizationScaleForTest(1);
    const heavy = strat("heavy", `${WAIT}
      let calls = 0;
      function decide() {
        if (++calls > 3) wait(420);
        return { drive: 0, turn: 0, fire: false };
      }`);
    // 200 ticks keep the match CPU budget (3.2 s) out of the way.
    const play = () => executeMatchInProcess([heavy, idle], 101, 200).replay;
    const first = play();
    // Three in a row disqualify; each is followed by the restart stall, as for a timeout.
    const ticks = first.actionTape!.faults.filter((f) => f.seat === 0).map((f) => f.tick);
    expect(ticks).toHaveLength(3);
    expect([ticks[1] - ticks[0], ticks[2] - ticks[1]]).toEqual([11, 11]);
    expect(first.participants[0]).toMatchObject({
      faults: 3,
      disqualifiedReason: expect.stringMatching(/^Decision timed out: 4\d\d ms of normalized CPU is over the 400 ms hard cap\.$/)
    });
    expect(first.participants[1]).toMatchObject({ faults: 0, disqualifiedReason: undefined });
    const again = play();
    expect(again.actionTape!.ticks).toEqual(first.actionTape!.ticks);
    expect(again.actionTape!.faults.map((f) => f.tick)).toEqual(first.actionTape!.faults.map((f) => f.tick));
  });

  it("validates init() and decisions on normalized CPU and stops a runaway decision", async () => {
    // Slow only in the first run, so validation stays short.
    const code = (initWait: number, slowDecision: string) => `${WAIT}
      let calls = 0;
      let first = false;
      function init() { first = Math.random() === ${FIRST_RUN_DRAW}; if (first) wait(${initWait}); }
      function decide() {
        if (first && ++calls === 3) { ${slowDecision} }
        return { drive: 0, turn: 0, fire: false };
      }`;
    const slowOnWall = code(300, "wait(450);");
    setCpuNormalizationScaleForTest(0.01);
    const cheap = await validateStrategyCode(slowOnWall);
    expect(cheap.valid, JSON.stringify(cheap.stages)).toBe(true);
    expect(cheap.metrics.latency?.measure).toBe("thread-cpu");

    setCpuNormalizationScaleForTest(1);
    const heavy = await validateStrategyCode(slowOnWall);
    expect(heavy.valid).toBe(false);
    expect(heavy.stages[2].message).toMatch(/^init\(\) failed \(seed 101, seat 0\): init\(\) timed out: \d+ ms of normalized CPU is over the 150 ms hard cap\.$/);

    const runaway = await validateStrategyCode(code(0, "for (;;) {}"));
    expect(runaway.stages[2].message).toBe("Tick 2 (seed 101, seat 0): Decision timed out: still running after 2000 ms of wall-clock time.");

    // The wall-clock rule rejects the code that is only slow on the wall clock.
    setThreadCpuCapsForTest(false);
    expect((await validateStrategyCode(slowOnWall)).stages[2].message).toMatch(/timed out after 150ms/);
  });

  it("applies the same rule to Tactical Fog validation", async () => {
    const squad = `${WAIT}
      let calls = 0;
      let first = false;
      function init() { first = Math.random() === ${FIRST_RUN_DRAW}; }
      function decideSquad() {
        if (first && ++calls === 3) wait(600);
        return {};
      }`;
    setCpuNormalizationScaleForTest(0.01);
    const report = await validateTacticalStrategyCode(squad);
    expect(report.valid, JSON.stringify(report.stages)).toBe(true);
    setThreadCpuCapsForTest(false);
    expect((await validateTacticalStrategyCode(squad)).stages[2].message).toMatch(/timed out after 500ms/);
  });
});
