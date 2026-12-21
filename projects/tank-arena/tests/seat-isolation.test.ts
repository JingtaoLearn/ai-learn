import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { setCpuNormalizationScaleForTest } from "../src/sandbox/cpuCalibration.js";
import { setThinkingLatency, threadCpuCaps } from "../src/sandbox/genericDriver.js";
import { executeMatchInProcess, playMatchInSeats } from "../src/sandbox/inProcessRunner.js";
import { MatchWorkerPool } from "../src/sandbox/matchPool.js";
import { SEAT_HEAP_MB } from "../src/sandbox/seatProcess.js";
import { MAX_DECISION_OUTPUT_BYTES } from "../src/sandbox/seatRuntime.js";
import { validateStrategyCode } from "../src/sandbox/validator.js";
import { TournamentCoordinator } from "../src/server/compute.js";
import { ArenaDatabase } from "../src/server/db.js";
import type { ClassicActionTape, MatchReplay, StrategyRecord, ValidationReport } from "../src/shared/types.js";
import { crashBusiestSeat } from "./seatProcesses.js";

const VALID: ValidationReport = {
  valid: true, codeHash: "test", byteLength: 0, stages: [],
  metrics: { ticksSimulated: 0, avgTickMs: 0, maxTickMs: 0, fireCount: 0, moveCount: 0, sampleActions: [] }
};

function strat(id: string, code: string): StrategyRecord {
  return {
    id, envId: "public", gameVariant: "classic", name: id, version: "1", model: "test", author: "test",
    agentHarness: "test", promptVersion: "v1", parentStrategyId: null, iterationRound: 1, basedOnTournamentId: null,
    iterationNotes: "", description: "", code, codeHash: `${id}-${code.length}`, isBuiltin: false,
    validation: VALID, createdAt: new Date().toISOString()
  };
}

/** Stands still for `calm` decisions, then runs `hostile` on every later one. */
const turnsHostile = (id: string, calm: number, hostile: string) => strat(id, `
  let calls = 0;
  function decide(state, memory) {
    if (++calls > ${calm}) { ${hostile} }
    return { drive: 0, turn: 0, fire: false };
  }`);

const idle = strat("idle", "function decide() { return { drive: 0, turn: 0, fire: false }; }");
// Never fires, so on any map its matches run to their tick limit unless a seat is disqualified.
const mover = strat("mover", "function decide(s) { return { drive: 0.6, turn: s.tick % 40 < 20 ? 0.4 : -0.4, fire: false }; }");
const column = (replay: MatchReplay, seat: number, ticks: number) =>
  (replay.actionTape as ClassicActionTape).ticks.slice(0, ticks).map((row) => row[seat]);
const HEAP_EXHAUSTED = `Strategy exhausted its ${SEAT_HEAP_MB} MB heap.`;
const HUGE_ALLOCATION = "const huge = new Array(3e7).fill(1.5); memory.huge = huge;";
// Busy for 150 ms per decision, under every hard cap, so the busiest seat process is this one.
const SPIN = "const until = Date.now() + 150; while (Date.now() < until) {}";

// Built from source, the pool steps matches on this thread, as the server does under Vitest, with every strategy in a
// process of its own.
const server = new MatchWorkerPool(2);

afterEach(() => {
  setThinkingLatency(true);
  setCpuNormalizationScaleForTest(null);
});

afterAll(() => server.close());

/** Plays `[mover, hostile]` beside an unrelated match; both must finish, the hostile seat alone disqualified. */
async function onlyItsSeatLoses(hostile: StrategyRecord, during?: () => Promise<unknown>, ticks = 120) {
  const [{ replay }, other] = await Promise.all([
    server.runMatch([mover, hostile], 101, ticks),
    server.runMatch([idle, mover], 202, 120),
    during?.()
  ]);
  expect(replay.participants[0].faults).toBe(0);
  expect(replay.participants[0].disqualifiedReason).toBeUndefined();
  expect(replay.winnerSeat).toBe(0);
  expect(replay.actionTape!.faults).toEqual([expect.objectContaining({ seat: 1, disqualified: true })]);
  expect(other.replay.totalTicks).toBe(120);
  expect(other.replay.participants.every((p) => p.faults === 0)).toBe(true);
  return replay;
}

describe("a process per seat", () => {
  it("disqualifies only the seat that exhausts its heap; the opponent plays on as before", async () => {
    setThinkingLatency(false);
    const hog = turnsHostile("heap-hog", 30, "const hog = memory.hog ||= []; for (;;) hog.push(new Array(1e6).fill(1.5));");
    const replay = await onlyItsSeatLoses(hog);
    expect(replay.participants[1].disqualifiedReason).toBe(HEAP_EXHAUSTED);
    const dqTick = replay.actionTape!.faults[0].tick;
    expect(dqTick).toBeGreaterThanOrEqual(30);
    // Through that tick the mover saw and did exactly what it does against an idle opponent.
    const calm = executeMatchInProcess([mover, idle], 101, 120).replay;
    expect(column(replay, 0, dqTick + 1)).toEqual(column(calm, 0, dqTick + 1));
  }, 60_000);

  it("disqualifies only the seat that makes one allocation larger than its heap", async () => {
    const replay = await onlyItsSeatLoses(turnsHostile("huge-allocation", 5, HUGE_ALLOCATION));
    expect(replay.participants[1].disqualifiedReason).toBe(HEAP_EXHAUSTED);
  }, 60_000);

  it("disqualifies only the seat whose process crashes", async () => {
    let crashed = 0;
    // Long enough to be found busy and killed before it ends.
    const replay = await onlyItsSeatLoses(turnsHostile("spinner", 3, SPIN), async () => (crashed = await crashBusiestSeat()), 600);
    expect(crashed).toBeGreaterThan(0);
    expect(replay.participants[1].disqualifiedReason).toMatch(/^Strategy's process crashed \((signal SIGSEGV|exit code \d+)\)\.$/);
  }, 90_000);

  it("faults a seat whose output exceeds the cap without parsing it, and the match goes on", () => {
    const bloated = turnsHostile("bloated", 3, `return { drive: 0, turn: 0, fire: false, junk: "x".repeat(${2 * MAX_DECISION_OUTPUT_BYTES}) };`);
    const { replay } = executeMatchInProcess([bloated, mover], 101, 60);
    expect(replay.participants[0].disqualifiedReason).toMatch(/exceeds 65536 bytes/);
    expect(replay.participants[1].faults).toBe(0);
  }, 60_000);

  it("faults a seat that returns a 100 MB string, and its tournament completes", async () => {
    const db = new ArenaDatabase(":memory:");
    const coordinator = new TournamentCoordinator(db, { watchdogIntervalMs: 0 });
    try {
      const add = (name: string, code: string) => db.createStrategy({
        name, model: "test", author: "test", agentHarness: "test", promptVersion: "v1", description: "", code, validation: VALID
      }).record;
      const huge = add("huge", `let calls = 0;
        function decide() { return ++calls > 3 ? "x".repeat(100 * 1024 * 1024) : { drive: 0, turn: 0, fire: false }; }`);
      const steady = add("steady", mover.code);
      const { id } = coordinator.enqueueTournament({
        id: "huge-output", name: "huge-output", gameVariant: "classic", mode: "1v1", strategies: [huge, steady], seeds: [101, 202], swapSeats: true
      });
      await vi.waitFor(() => expect(db.getTournament(id)?.status).toBe("completed"), { timeout: 60_000, interval: 100 });
      const matches = db.listMatchesByTournament(id).map((m) => db.getMatch(m.id)!.replay);
      expect(matches).toHaveLength(4);
      for (const replay of matches) {
        const seat = replay.participants.findIndex((p) => p.strategyId === huge.id);
        expect(replay.participants[seat].disqualifiedReason).toMatch(/exceeds 65536 bytes/);
        expect(replay.participants[1 - seat].faults).toBe(0);
        expect(replay.participants[1 - seat].disqualifiedReason).toBeUndefined();
      }
    } finally {
      coordinator.close();
      db.close();
    }
  }, 120_000);

  it.each([
    ["in this thread", async (s: StrategyRecord[]) => executeMatchInProcess(s, 101, 20).replay],
    ["in seat processes", async (s: StrategyRecord[]) => (await playMatchInSeats(s, 101, 20)).replay]
  ])("lets later seats see a disqualification on its tick, as if seats decided one after another (%s)", async (_label, play) => {
    setThinkingLatency(false);
    // Drives at the share of enemies still alive.
    const watcher = (id: string) => strat(id, "function decide(s) { return { drive: s.enemies.filter((e) => e.alive).length / 4, turn: 0, fire: false }; }");
    const doomed = strat("doomed", `let n = 0; function decide() { if (++n > 5) throw new Error("down"); return { drive: 0, turn: 0, fire: false }; }`);
    const replay = await play([watcher("first"), doomed, watcher("third"), idle]);
    const dq = replay.actionTape!.faults.find((f) => f.disqualified)!;
    expect(dq).toMatchObject({ seat: 1, tick: 7 });
    const row = (replay.actionTape as ClassicActionTape).ticks[dq.tick];
    // Seat 0 decided before the disqualification, seat 2 after it.
    expect([row[0]![0], row[2]![0]]).toEqual([0.75, 0.5]);
  }, 60_000);

  it("keeps another seat's garbage collection pauses off a seat's charged CPU", async () => {
    setThinkingLatency(false);
    setCpuNormalizationScaleForTest(1);
    // Fixed work plus ~20 MB of short-lived objects, so its own allocation runs into any heap it shares.
    const victim = strat("victim", `function decide() {
      let x = 0;
      for (let i = 0; i < 1e6; i++) x += i % 7;
      let junk = null;
      for (let i = 0; i < 600000; i++) junk = { i, prev: junk ? 1 : 0 };
      return { drive: x > 0 && junk ? 0 : 1, turn: 0, fire: false };
    }`);
    // Keeps ~70 MB alive and replaces a twelfth of it every decision, so its heap needs full collections.
    const churner = strat("churner", `function decide(s, memory) {
      const big = memory.big ||= [];
      big.push(Array.from({ length: 60000 }, (_, i) => ({ i, a: [i], b: "g" + (i % 97) })));
      if (big.length > 12) big.shift();
      return { drive: 0, turn: 0, fire: false };
    }`);
    const victimCpu = async (opponent: StrategyRecord) => (await server.runMatch([victim, opponent], 101, 200)).replay.participants[0];
    const calm = await victimCpu(idle);
    const peaks = [(await victimCpu(churner)).maxTickMs, (await victimCpu(churner)).maxTickMs, (await victimCpu(churner)).maxTickMs].sort((a, b) => a - b);
    // On Linux a shared heap's pauses made the victim's peak 7-19 times its calm average; in a seat of its own, 1.5-6.5.
    const clockStep = threadCpuCaps() ? 0 : 16;
    expect(peaks[1]).toBeLessThan(6 * calm.avgTickMs + clockStep);
  }, 120_000);

  it("describes a thrown value without running its getters, so validation cannot hang", async () => {
    const started = performance.now();
    const thrown = await validateStrategyCode(`function decide() {
      throw { get message() { for (;;) {} }, get code() { for (;;) {} }, toString() { for (;;) {} } };
    }`);
    expect(thrown.stages[2].message).toBe("Tick 0 (seed 101, seat 0): Strategy threw a non-Error value.");
    const error = await validateStrategyCode(`function decide() {
      const err = new Error("hidden");
      Object.defineProperty(err, "message", { get() { for (;;) {} } });
      Object.defineProperty(err, "name", { get() { for (;;) {} } });
      throw err;
    }`);
    expect(error.stages[2].message).toBe("Tick 0 (seed 101, seat 0): Error");
    expect(performance.now() - started).toBeLessThan(10_000);
  }, 30_000);

  it("validates in a process with a match seat's heap, and reports one that runs out of it at once", async () => {
    const started = performance.now();
    const report = await validateStrategyCode(`function decide(s, memory) {
      const hog = memory.hog ||= [];
      for (;;) hog.push(new Array(1e6).fill(1.5));
    }`);
    expect(report.valid).toBe(false);
    expect(report.stages[2].message).toBe(`Tick 0 (seed 101, seat 0): ${HEAP_EXHAUSTED}`);
    // The server hears of the death; it does not wait out the call's deadline.
    expect(performance.now() - started).toBeLessThan(2_500);
  }, 30_000);

  it("fails only the validation whose process makes a huge allocation or crashes, beside one that passes", async () => {
    const steady = validateStrategyCode(mover.code);
    const huge = await validateStrategyCode(`function decide(s, memory) { ${HUGE_ALLOCATION} return { drive: 0, turn: 0, fire: false }; }`);
    expect(huge.stages[2].message).toBe(`Tick 0 (seed 101, seat 0): ${HEAP_EXHAUSTED}`);
    const spinning = validateStrategyCode(`function decide() { ${SPIN} return { drive: 0, turn: 0, fire: false }; }`);
    await crashBusiestSeat();
    const crashed = await spinning;
    expect(crashed.valid).toBe(false);
    expect(crashed.stages[2].message).toMatch(/^Tick \d+ \(seed 101, seat 0\): Strategy's process crashed \((signal SIGSEGV|exit code \d+)\)\.$/);
    expect((await steady).valid).toBe(true);
  }, 90_000);
});
