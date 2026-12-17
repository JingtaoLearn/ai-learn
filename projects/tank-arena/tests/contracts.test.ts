import { expect, it, vi } from "vitest";
import { validateStrategyCode } from "../src/sandbox/validator.js";
import { validateTacticalStrategyCode } from "../src/sandbox/tacticalRunner.js";
import { executeMatchInProcess } from "../src/sandbox/inProcessRunner.js";
import { runSparring } from "../src/sandbox/sparring.js";
import type { StrategyRecord } from "../src/shared/types.js";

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
