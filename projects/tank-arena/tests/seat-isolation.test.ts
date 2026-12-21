import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { setCpuNormalizationScaleForTest } from "../src/sandbox/cpuCalibration.js";
import { setThinkingLatency, threadCpuCaps } from "../src/sandbox/genericDriver.js";
import { executeMatchInProcess, playMatchInSeats } from "../src/sandbox/inProcessRunner.js";
import { MatchWorkerPool } from "../src/sandbox/matchPool.js";
import { runMatch } from "../src/sandbox/runner.js";
import { SEAT_HEAP_MB } from "../src/sandbox/seatProcess.js";
import { MAX_DECISION_OUTPUT_BYTES } from "../src/sandbox/seatRuntime.js";
import { validateStrategyCode } from "../src/sandbox/validator.js";
import { TournamentCoordinator } from "../src/server/compute.js";
import { ArenaDatabase } from "../src/server/db.js";
import type { ClassicActionTape, MatchReplay, StrategyRecord, ValidationReport } from "../src/shared/types.js";
import { killBusiestSeat, seatProcessCpuMs, seatsExit } from "./seatProcesses.js";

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
// On Linux, V8's last collections near the limit and a piped crash dump can outlast the kill deadline; the strategy
// still caused it.
const KILLED_AT_DEADLINE = String.raw`No answer from the strategy's process within \d+ ms: it hung or the host stalled, and it was killed\.`;
const OUT_OF_HEAP = new RegExp(String.raw`^(Strategy exhausted its 128 MB heap\.` + (process.platform === "linux" ? `|${KILLED_AT_DEADLINE}` : "") + ")$");
const HUGE_ALLOCATION = "const huge = new Array(3e7).fill(1.5); memory.huge = huge;";
// Busy for 150 ms per decision, under every hard cap, so the busiest seat process is this one.
const SPIN = "const until = Date.now() + 150; while (Date.now() < until) {}";
const CRASHED = new RegExp(String.raw`^(Strategy's process crashed \(signal SIGSEGV\)\.|` + KILLED_AT_DEADLINE + ")$");
const HOST_KILLED = /^The host ended the strategy's process \((signal SIGKILL|exit code \d+)\)\.$/;
// Windows has no SIGSEGV to send; a forced kill there is the host's.
const linuxOnly = process.platform !== "linux";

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
    expect(replay.participants[1].disqualifiedReason).toMatch(OUT_OF_HEAP);
    const dqTick = replay.actionTape!.faults[0].tick;
    expect(dqTick).toBeGreaterThanOrEqual(30);
    // Through that tick the mover saw and did exactly what it does against an idle opponent.
    const calm = executeMatchInProcess([mover, idle], 101, 120).replay;
    expect(column(replay, 0, dqTick + 1)).toEqual(column(calm, 0, dqTick + 1));
  }, 60_000);

  it("disqualifies only the seat that makes one allocation larger than its heap", async () => {
    const replay = await onlyItsSeatLoses(turnsHostile("huge-allocation", 5, HUGE_ALLOCATION));
    expect(replay.participants[1].disqualifiedReason).toMatch(OUT_OF_HEAP);
  }, 60_000);

  it("disqualifies only the seat that keeps more than 64 MB of ArrayBuffers", async () => {
    const hoarder = turnsHostile("buffer-hoarder", 3, "(memory.bufs ||= []).push(new Uint8Array(20e6).fill(1));");
    const replay = await onlyItsSeatLoses(hoarder);
    expect(replay.participants[1].disqualifiedReason).toBe("Strategy kept 76 MB of ArrayBuffers after a call; the limit is 64 MB.");
  }, 60_000);

  it.skipIf(linuxOnly)("refuses one ArrayBuffer beyond the seat's data limit inside the call", async () => {
    const replay = await onlyItsSeatLoses(turnsHostile("big-buffer", 3, "new Uint8Array(9e8).fill(1);"));
    expect(replay.participants[1].disqualifiedReason).toBe("RangeError: Array buffer allocation failed");
  }, 60_000);

  it.skipIf(linuxOnly)("disqualifies only the seat whose process crashes", async () => {
    // Long enough to be found busy and killed before it ends.
    const replay = await onlyItsSeatLoses(turnsHostile("spinner", 3, SPIN), () => killBusiestSeat("SIGSEGV"), 2400);
    expect(replay.participants[1].disqualifiedReason).toMatch(CRASHED);
  }, 90_000);

  it("fails a match whose seat the host kills instead of disqualifying it, and plays it again", async () => {
    const spinner = turnsHostile("spinner", 3, SPIN);
    const [failed, other] = await Promise.allSettled([
      server.runMatch([mover, spinner], 101, 2400),
      server.runMatch([idle, mover], 202, 120),
      killBusiestSeat("SIGKILL")
    ]);
    expect(failed).toMatchObject({ status: "rejected", reason: { name: "SeatHostFaultError", message: expect.stringMatching(HOST_KILLED) } });
    expect(other).toMatchObject({ status: "fulfilled", value: { replay: { totalTicks: 120 } } });
    // The tournament path plays it again, and no seat is disqualified.
    const [replayed] = await Promise.all([runMatch([mover, spinner], 101, 2400), killBusiestSeat("SIGKILL")]);
    expect(replayed.replay.participants.map((p) => [p.faults, p.disqualifiedReason])).toEqual([[0, undefined], [0, undefined]]);
  }, 120_000);

  it("ends its seat processes when the pool closes", async () => {
    const pool = new MatchWorkerPool(1);
    const before = await seatProcessCpuMs();
    await pool.runMatch([idle, mover], 101, 30);
    const seats = [...(await seatProcessCpuMs()).keys()].filter((pid) => !before.has(pid));
    expect(seats.length).toBeGreaterThanOrEqual(2);
    await pool.close();
    await seatsExit(seats);
  }, 60_000);

  it("gives strategies neither gc, which their seat process collects with, nor WebAssembly", async () => {
    const probe = strat("globals-probe", `function decide() {
      const hidden = typeof gc === "undefined" && !("gc" in globalThis) && typeof WebAssembly === "undefined" && !("WebAssembly" in globalThis);
      return { drive: hidden ? 0.5 : -0.5, turn: 0, fire: false };
    }`);
    const seen = [[0.5, 0, 0], [0.5, 0, 0], [0.5, 0, 0]];
    expect(column((await playMatchInSeats([probe, idle], 101, 3)).replay, 0, 3)).toEqual(seen);
    expect(column(executeMatchInProcess([probe, idle], 101, 3).replay, 0, 3)).toEqual(seen);
  }, 60_000);

  it("faults a seat whose output exceeds the cap without parsing it, and the match goes on", () => {
    const bloated = turnsHostile("bloated", 3, `return { drive: 0, turn: 0, fire: false, junk: "x".repeat(${2 * MAX_DECISION_OUTPUT_BYTES}) };`);
    const { replay } = executeMatchInProcess([bloated, mover], 101, 60);
    expect(replay.participants[0].disqualifiedReason).toMatch(/exceeds 65536 bytes/);
    expect(replay.participants[1].faults).toBe(0);
  }, 60_000);

  it("accepts output under the cap however many values it has", () => {
    // 9,000 numbers serialize to about 18 KB; counting 8 per value would have put it over 64 KiB.
    const chatty = strat("chatty", `function decide() { return { drive: 0.25, turn: 0, fire: false, pad: Array.from({ length: 9000 }, () => 0) }; }`);
    const { replay } = executeMatchInProcess([chatty, idle], 101, 10);
    expect(replay.participants[0].faults).toBe(0);
    expect(column(replay, 0, 10).every((action) => action?.[0] === 0.25)).toBe(true);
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
    // Keeps ~40 MB alive and replaces an eighth of it every decision, so its heap needs full collections.
    const churner = strat("churner", `function decide(s, memory) {
      const big = memory.big ||= [];
      big.push(Array.from({ length: 50000 }, (_, i) => ({ i, a: [i], b: "g" + (i % 97) })));
      if (big.length > 8) big.shift();
      return { drive: 0, turn: 0, fire: false };
    }`);
    const victimCpu = async (opponent: StrategyRecord) => {
      const { participants } = (await server.runMatch([victim, opponent], 101, 200)).replay;
      // A faulted churner would leave the victim playing alone.
      expect(participants[1].faults, participants[1].disqualifiedReason).toBe(0);
      return participants[0];
    };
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
    expect(report.stages[2].message.replace("Tick 0 (seed 101, seat 0): ", "")).toMatch(OUT_OF_HEAP);
    // The server hears of the death; it does not wait out the call's deadline (Linux may, see OUT_OF_HEAP).
    if (process.platform !== "linux") expect(performance.now() - started).toBeLessThan(2_500);
  }, 30_000);

  it("fails only the validation whose process makes a huge allocation, beside one that passes", async () => {
    const steady = validateStrategyCode(mover.code);
    const huge = await validateStrategyCode(`function decide(s, memory) { ${HUGE_ALLOCATION} return { drive: 0, turn: 0, fire: false }; }`);
    expect(huge.stages[2].message.replace("Tick 0 (seed 101, seat 0): ", "")).toMatch(OUT_OF_HEAP);
    expect((await steady).valid).toBe(true);
  }, 90_000);

  it.skipIf(linuxOnly)("fails the validation whose process crashes", async () => {
    const spinning = validateStrategyCode(`function decide() { ${SPIN} return { drive: 0, turn: 0, fire: false }; }`);
    await killBusiestSeat("SIGSEGV");
    const crashed = await spinning;
    expect(crashed.valid).toBe(false);
    expect(crashed.stages[2].message.replace(/^Tick \d+ \(seed 101, seat 0\): /, "")).toMatch(CRASHED);
  }, 90_000);

  it("answers 503 instead of failing a candidate whose process the host kills", async () => {
    const spinning = validateStrategyCode(`function decide() { ${SPIN} return { drive: 0, turn: 0, fire: false }; }`);
    await killBusiestSeat("SIGKILL");
    await expect(spinning).rejects.toMatchObject({
      name: "SeatHostFaultError", statusCode: 503, retryAfterSec: 5, message: expect.stringMatching(HOST_KILLED)
    });
  }, 90_000);
});
