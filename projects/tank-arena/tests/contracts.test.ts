import { expect, it, vi } from "vitest";
import { validateStrategyCode } from "../src/sandbox/validator.js";
import { validateTacticalStrategyCode } from "../src/sandbox/tacticalRunner.js";
import { executeMatchInProcess } from "../src/sandbox/inProcessRunner.js";
import { runSparring } from "../src/sandbox/sparring.js";
import type { StrategyRecord } from "../src/shared/types.js";
import { CLASSIC_THINKING_CONFIG, INIT_TIMEOUT_MS } from "../src/sandbox/genericDriver.js";
import { profileValidationLatency } from "../src/sandbox/latencyProfile.js";

it("accepts the documented init, safe zone and telemetry fields in both smoke simulations", async () => {
  const classic = await validateStrategyCode(`
    function init(meta, memory) { memory.name = meta.strategyName.trim(); }
    function decide(state, memory) {
      if (!memory.name || state.safeZone.maxX !== state.arena.width || state.telemetry.unitCpuMs !== 8)
        throw Error("Invalid initial state");
      return { drive: 0, turn: 0, fire: false };
    }`);
  expect(classic.valid, JSON.stringify(classic.stages)).toBe(true);
  const tactical = await validateTacticalStrategyCode(`
    function decideSquad(state) {
      if (state.telemetry.unitCpuMs !== 12) throw Error("Missing squad telemetry");
      return state.allies.map(() => ({ drive: 0, turn: 0, turretTurn: 0, fire: false }));
    }`);
  expect(tactical.valid, JSON.stringify(tactical.stages)).toBe(true);
});

it("does not silently convert a Classic action into a stationary squad", async () => {
  const report = await validateTacticalStrategyCode("function decide() {return {drive:1, turn:0, fire:false}}");
  expect(report.valid).toBe(false);
  expect(report.stages[2].message).toContain("ally");
});

it("counts only coasting ticks, not the ticks where delayed decisions execute", () => {
  let cpu = 0;
  const clock = vi.spyOn(process, "threadCpuUsage").mockImplementation(() => ({ user: cpu += 12_000, system: 0 }));
  try {
    const bots = ["a", "b"].map(id => ({
      id, name: id, codeHash: "turn-check", code: "function decide(s){ return {drive:0,turn:s.tick/10,fire:false} }"
    } as StrategyRecord));
    const { replay } = executeMatchInProcess(bots, 101, 5);
    expect(replay.actionTape?.ticks.map(row => row[0]?.[1])).toEqual([0, 0, 0.1, 0.1, 0.3]);
    expect(replay.participants[0].stalledTicks).toBe(2);
  } finally {
    clock.mockRestore();
  }
});

it("plays the late phase in a default benchmark and distinguishes zone exits from self kills", async () => {
  const code = "function decide(){return {drive:0,turn:0,fire:false}}";
  const idle = { id: "idle", name: "idle", code, codeHash: "idle", gameVariant: "classic" } as StrategyRecord;
  const result = await runSparring(code, [idle], { seeds: [101], swapSeats: false });
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.report.matches[0].ticks).toBeGreaterThan(1500);
    expect(result.report.matches[0].summary).toContain("safe zone");
    expect(result.report.selfKills).toBe(0);
  }
});

it("validates Tactical strategies as both teams", async () => {
  const hardCoded = await validateTacticalStrategyCode(`function decideSquad() {
    const a = { drive: 1, turn: 0, turretTurn: 0, fire: false };
    return { 0: a, 1: a };
  }`);
  expect(hardCoded.valid).toBe(false);
  expect(hardCoded.stages[2].message).toContain("team 1");

  for (const body of [
    "const out = {}; for (const a of state.allies) out[a.id] = { drive: 1, turn: 0, turretTurn: 0, fire: false }; return out;",
    "return { [state.allies[0].id]: { drive: 1, turn: 0, turretTurn: 0, fire: false } };",
    "return {};",
    "return [{ drive: 1, turn: 0, turretTurn: 0, fire: false }];"
  ]) {
    const report = await validateTacticalStrategyCode(`
      function init(meta, memory) { memory.team = meta.team; }
      function decideSquad(state, memory) {
        if (memory.team !== state.team || state.allies.some((a) => a.id < 2 !== (state.team === 0))) throw Error("Wrong seat metadata");
        ${body}
      }`);
    expect(report.valid, `${body}: ${JSON.stringify(report.stages)}`).toBe(true);
  }
});

it("validates Classic strategies from both seats", async () => {
  const seatZeroOnly = await validateStrategyCode(`function decide(state) {
    if (state.me.id !== 0) throw Error("Assumed seat 0");
    return { drive: 1, turn: 0, fire: false };
  }`);
  expect(seatZeroOnly.valid).toBe(false);
  expect(seatZeroOnly.stages[2].message).toContain("seat 1");

  const seatAware = await validateStrategyCode(`
    function init(meta, memory) { memory.seat = meta.seat; }
    function decide(state, memory) {
      if (memory.seat !== state.me.id) throw Error("Wrong seat metadata");
      return { drive: 1, turn: 0, fire: false };
    }`);
  expect(seatAware.valid, JSON.stringify(seatAware.stages)).toBe(true);
});

it("gives init() the same time limit in validation as in matches", async () => {
  // 135 ms fits the shared 150 ms limit; validation used to stop init at 120 ms.
  const slowInit = (entry: string) => `
    function init() { const end = Date.now() + 135; while (Date.now() < end) {} }
    ${entry}`;
  const classic = slowInit("function decide() { return { drive: 0, turn: 0, fire: false }; }");
  expect(INIT_TIMEOUT_MS).toBe(150);
  const report = await validateStrategyCode(classic);
  expect(report.valid, JSON.stringify(report.stages)).toBe(true);
  const tactical = await validateTacticalStrategyCode(slowInit("function decideSquad() { return {}; }"));
  expect(tactical.valid, JSON.stringify(tactical.stages)).toBe(true);
  const bots = ["a", "b"].map((id) => ({ id, name: id, codeHash: "slow-init", code: classic }) as StrategyRecord);
  expect(executeMatchInProcess(bots, 101, 3).replay.participants.map((p) => p.disqualifiedReason)).toEqual([undefined, undefined]);

  const tooSlow = await validateStrategyCode(classic.replace("135", "200"));
  expect(tooSlow.valid).toBe(false);
});

it("estimates per-decision match stalls instead of judging cadence by the average", () => {
  const p = profileValidationLatency([[10, 1, 30, 1], [1, 1]], CLASSIC_THINKING_CONFIG, "wall-clock");
  // First call of each run x0.35 (10 -> 3.5 ms: 1 tick); 30 ms -> ceil(30 / 8) = 4 ticks, 3 of them stalled.
  expect(p).toMatchObject({
    decisions: 6, peakMs: 30, stalledDecisions: 1, estimatedStalledTicks: 3,
    estimatedMatchTicks: 9, stallFraction: 0.333, maxThinkTicks: 4
  });
});

it("passes a single CPU spike under the hard cap but reports its stalls", async () => {
  const spin = "memory.n = (memory.n || 0) + 1; if (memory.n === 6) { const end = Date.now() + 150; while (Date.now() < end) {} }";
  const reports = [
    await validateStrategyCode(`function decide(state, memory) { ${spin} return { drive: 0, turn: 0, fire: false }; }`),
    await validateTacticalStrategyCode(`function decideSquad(state, memory) { ${spin} return {}; }`)
  ];
  for (const report of reports) {
    const latency = report.stages[3];
    expect(report.valid, JSON.stringify(report.stages)).toBe(true);
    expect(report.metrics.latency!.stalledDecisions).toBeGreaterThanOrEqual(4);
    expect(report.metrics.latency!.estimatedStalledTicks).toBeGreaterThanOrEqual(4 * 10);
    expect(report.metrics.latency!.stallFraction).toBeGreaterThan(0);
    expect(latency.message).toContain(`estimated stalled ticks ${report.metrics.latency!.estimatedStalledTicks} of`);
    expect(latency.message).not.toMatch(/cadence/);
  }
});
