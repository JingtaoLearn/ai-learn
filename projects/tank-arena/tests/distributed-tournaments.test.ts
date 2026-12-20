import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type {
  ComputeLease, ComputeWorkerInfo, MatchReplay, MatchSummary, StrategyRecord, TournamentPlanItem, TournamentSummary
} from "../src/shared/types.js";
import { setCpuNormalizationScaleForTest } from "../src/sandbox/cpuCalibration.js";
import { runMatch } from "../src/sandbox/runner.js";
import { hostThreadBudget } from "../src/sandbox/threadBudget.js";
import { ArenaDatabase } from "../src/server/db.js";
import { createServer } from "../src/server/index.js";
import { computeRatings } from "../src/server/rating.js";
import { buildTournamentPlan, LOCAL_WORKER_ID, TournamentCoordinator, type CoordinatorOptions } from "../src/server/compute.js";
import { RemoteComputeWorker } from "../src/worker/remoteWorker.js";
import { TournamentTab } from "../web/src/components/TournamentTab";

// One-tick matches keep every result a real replay of its plan item while the suite stays fast.
vi.mock("../src/sandbox/runner.js", () => ({ runMatch: vi.fn() }));

const BUILTINS = ["builtin-target-dummy", "builtin-chaser-bot", "builtin-phantom-dodger", "builtin-ricochet-sniper"];
let realRunMatch: typeof runMatch;
let db: ArenaDatabase;
const coordinators: TournamentCoordinator[] = [];
const dir = mkdtempSync(path.join(tmpdir(), "tank-distributed-"));
const template = path.join(dir, "seeded.db");
let copies = 0;

beforeAll(async () => {
  realRunMatch = (await vi.importActual<typeof import("../src/sandbox/runner.js")>("../src/sandbox/runner.js")).runMatch;
  // Seeding validates every builtin, so seed once and copy the file per test.
  const seeded = new ArenaDatabase(template);
  await seeded.seedBuiltins();
  seeded.close();
});

// A fresh database per test: a restart resumes every unfinished tournament it finds.
beforeEach(() => {
  vi.mocked(runMatch).mockReset()
    .mockImplementation((strategies, seed, _maxTicks, signal, threadClass) => realRunMatch(strategies, seed, 1, signal, threadClass));
  const file = path.join(dir, `test-${copies++}.db`);
  copyFileSync(template, file);
  db = new ArenaDatabase(file);
});

afterEach(() => {
  for (const c of coordinators.splice(0)) c.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  db.close();
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Remote-protocol tests keep the server's own slots out unless they opt in.
function start(options: CoordinatorOptions = {}) {
  const c = new TournamentCoordinator(db, { heavyThreshold: 0, watchdogIntervalMs: 0, localAssist: false, ...options });
  coordinators.push(c);
  return c;
}

function heartbeat(c: TournamentCoordinator, workerId: string, extra: Record<string, unknown> = {}) {
  return c.recordHeartbeat({
    workerId, hostname: workerId, cores: 4, memoryMb: 4096, busy: false,
    protocol: 2, session: `${workerId}-1`, platform: "linux", cpuScale: 1, slots: 1, ...extra
  });
}

function cup(id: string, size: number, seeds = [101, 202]) {
  const strategies = BUILTINS.slice(0, size).map((s) => db.getStrategy(s)!);
  return { id, name: id, gameVariant: "classic" as const, mode: "1v1" as const, strategies, seeds, swapSeats: true };
}

function lease(
  c: TournamentCoordinator, workerId: string, slots = 1, session = `${workerId}-1`, heldLeaseIds?: string[]
): ComputeLease {
  const res = c.leaseChunk({ workerId, session, slots, platform: "linux", cpuScale: 1, heldLeaseIds });
  if (!("lease" in res) || !res.lease) throw new Error(`No chunk for ${workerId}`);
  return res.lease;
}

const indexes = (l: ComputeLease) => l.items.map((item) => item.index);

async function result(item: TournamentPlanItem) {
  const { replay, durationMs } = await runMatch(item.strategyIds.map((id) => db.getStrategy(id)!), item.seed);
  return { planIndex: item.index, mode: item.mode, replay, durationMs };
}

async function report(c: TournamentCoordinator, tournamentId: string, workerId: string, chunk: ComputeLease, item: TournamentPlanItem) {
  return c.recordRemoteMatch(tournamentId, { workerId, leaseId: chunk.leaseId, ...(await result(item)) });
}

/** Leases and reports chunks until none is left; returns them in lease order. */
async function drain(c: TournamentCoordinator, workerId: string, session = `${workerId}-1`): Promise<ComputeLease[]> {
  const chunks: ComputeLease[] = [];
  for (;;) {
    const res = c.leaseChunk({ workerId, session, slots: 1, platform: "linux", cpuScale: 1 });
    if (!("lease" in res) || !res.lease) return chunks;
    chunks.push(res.lease);
    for (const item of res.lease.items) await report(c, res.lease.tournamentId, workerId, res.lease, item);
  }
}

describe("chunked tournament leases", () => {
  it("tells sparring whenever leased matches leave a worker", async () => {
    const c = start();
    const freed = vi.fn();
    c.onSlotsFreed = freed;
    heartbeat(c, "w");
    const t = c.enqueueTournament(cup("slots-freed", 2));
    const chunk = lease(c, "w");
    expect(c.isRunningRemoteJob("w")).toBe(true);
    expect(freed).not.toHaveBeenCalled();
    await report(c, t.id, "w", chunk, chunk.items[0]);
    expect(freed).toHaveBeenCalledTimes(1);
    c.releaseLease(t.id, { workerId: "w", leaseId: chunk.leaseId });
    expect(freed).toHaveBeenCalledTimes(2);
    expect(c.isRunningRemoteJob("w")).toBe(false);
  });

  it("returns only a dead worker's unfinished matches to the pool and hands them to a live worker", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const c = start({ remoteLeaseTimeoutMs: 60_000 });
    heartbeat(c, "dead");
    heartbeat(c, "alive");
    const t = c.enqueueTournament(cup("dead-worker", 3));
    expect(t).toMatchObject({ computeTarget: "remote", totalMatches: 12, effectiveConcurrency: 2 });
    const dead = lease(c, "dead");
    const alive = lease(c, "alive");
    expect([indexes(dead), indexes(alive)]).toEqual([[0, 1, 2, 3], [4, 5, 6, 7]]);
    expect(await report(c, t.id, "dead", dead, dead.items[0])).toMatchObject({ ok: true, recorded: true });

    // Only the dead worker goes silent; a new result renews every chunk the live worker holds.
    clock.mockReturnValue(62_000);
    heartbeat(c, "alive");
    await report(c, t.id, "alive", alive, alive.items[0]);
    c.checkStaleRemoteJobs();

    expect(db.getTournament(t.id)?.errorMessage).toMatch(/^dead went offline; its 3 unfinished matches went back to the pool/);
    expect(c.leaseChunk({ workerId: "dead", session: "dead-1", slots: 1, platform: "linux", cpuScale: 1 })).toEqual({ lease: null });
    expect(indexes(lease(c, "alive"))).toEqual([1, 2, 3, 8]);
    expect(db.getTournament(t.id)).toMatchObject({ completedMatches: 2, activeWorkers: ["alive"], workerId: "alive" });
    clock.mockRestore();
  });

  it("acknowledges duplicate and late results without recording a plan index twice", async () => {
    const c = start();
    heartbeat(c, "x");
    heartbeat(c, "y");
    const t = c.enqueueTournament(cup("late-results", 2, [101, 202, 303]));
    const x = lease(c, "x");
    const first = { workerId: "x", leaseId: x.leaseId, ...(await result(x.items[0])) };
    expect(c.recordRemoteMatch(t.id, first)).toMatchObject({ ok: true, recorded: true, leaseActive: true, completedMatches: 1 });
    expect(c.recordRemoteMatch(t.id, first)).toMatchObject({ ok: true, recorded: false, completedMatches: 1 });

    // x hands its chunk back; y gets the returned matches before later ones.
    expect(c.releaseLease(t.id, { workerId: "x", leaseId: x.leaseId })).toEqual({ returned: 3 });
    const y = lease(c, "y");
    expect(indexes(y)).toEqual([1, 2, 3, 4]);
    const late = { workerId: "x", leaseId: x.leaseId, ...(await result(x.items[1])) };
    expect(c.recordRemoteMatch(t.id, late)).toMatchObject({ ok: true, recorded: true, leaseActive: false });
    expect(c.recordRemoteMatch(t.id, { ...late, workerId: "y", leaseId: y.leaseId })).toMatchObject({ recorded: false, leaseActive: true });
    expect(c.recordRemoteMatch(t.id, { ...late, workerId: "never-leased" })).toMatchObject({ ok: false, status: 409 });

    for (const item of y.items.slice(1)) await report(c, t.id, "y", y, item);
    const last = lease(c, "y");
    expect(indexes(last)).toEqual([5]);
    expect(await report(c, t.id, "y", last, last.items[0])).toMatchObject({ done: true, leaseActive: false, completedMatches: 6 });
    expect(c.recordRemoteMatch(t.id, late)).toMatchObject({ ok: false, status: 404 });
    expect(db.getTournament(t.id)).toMatchObject({ status: "completed", completedMatches: 6, workerMatches: { x: 2, y: 4 } });
    expect(db.listMatchesByTournament(t.id).map((m) => m.workerId).sort()).toEqual(["x", "x", "y", "y", "y", "y"]);
  });

  it("counts a worker busy for sparring only while all its slots hold leased matches, and reports its chunks", async () => {
    const c = start();
    heartbeat(c, "pool", { slots: 2 });
    const t = c.enqueueTournament(cup("busy", 3));
    expect(t.routingReason).toContain("-> remote workers pool (2 slots)");
    expect(c.isRunningRemoteJob("pool")).toBe(false);

    const chunk = lease(c, "pool", 2);
    expect(chunk.items).toHaveLength(8);
    expect(c.isRunningRemoteJob("pool")).toBe(true);
    expect(c.getComputeStatus(true)).toMatchObject({
      remoteOnline: true,
      workers: [{
        workerId: "pool", protocol: 2, platform: "linux", cpuScale: 1, slots: 2, ineligibleReason: null,
        leasedMatches: 8, tournamentCount: 1, tournamentIds: [t.id]
      }]
    });
    expect(c.getComputeStatus().workers[0]).not.toHaveProperty("tournamentIds");
    expect(db.getTournament(t.id)).toMatchObject({ status: "running", activeWorkers: ["pool"], effectiveConcurrency: 2 });

    for (const item of chunk.items.slice(0, 7)) await report(c, t.id, "pool", chunk, item);
    // One leased match for two slots: the idle slot may take sparring.
    expect(c.isRunningRemoteJob("pool")).toBe(false);
    expect(c.getComputeStatus().workers[0]).toMatchObject({ leasedMatches: 1, matchesRecorded: 7 });
  });

  it("runs a remote tournament on the server only while no worker can take it, then hands the rest back", async () => {
    const c = start({ localConcurrency: 1 });
    heartbeat(c, "w");
    const t = c.enqueueTournament(cup("fallback", 3));
    const first = lease(c, "w");
    await report(c, t.id, "w", first, first.items[0]);

    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    vi.mocked(runMatch).mockImplementation(async (strategies, seed) => {
      await gate;
      return realRunMatch(strategies, seed, 1);
    });
    // A clean stop returns the unstarted matches, and with no other worker the server takes one chunk.
    c.releaseLease(t.id, { workerId: "w", leaseId: first.leaseId, stopping: true });
    expect(db.getTournament(t.id)).toMatchObject({ workerId: LOCAL_WORKER_ID, activeWorkers: [LOCAL_WORKER_ID] });
    expect(db.getTournament(t.id)?.errorMessage).toMatch(/server runs the remaining matches/);

    // The worker returns while the server's chunk (1 slot x 4) is still running.
    const back = lease(c, "w");
    expect(indexes(back)).toEqual([5, 6, 7, 8]);
    open();
    for (const item of back.items) await report(c, t.id, "w", back, item);
    const rest = lease(c, "w");
    expect(indexes(rest)).toEqual([9, 10, 11]);
    for (const item of rest.items) await report(c, t.id, "w", rest, item);
    await vi.waitFor(() => expect(db.getTournament(t.id)?.status).toBe("completed"));
    expect(db.getTournament(t.id)?.workerMatches).toEqual({ w: 8, [LOCAL_WORKER_ID]: 4 });
  });

  it("refuses chunks to non-Linux or uncalibrated workers, but serves and flags a pre-chunk worker", async () => {
    const c = start();
    heartbeat(c, "win", { platform: "win32", cpuScale: null, slots: 8 });
    expect(c.getComputeStatus()).toMatchObject({
      remoteOnline: false,
      workers: [{ workerId: "win", ineligibleReason: expect.stringMatching(/Linux/) }]
    });
    // Only an ineligible worker is online, so a heavy cup stays on the server.
    expect(c.enqueueTournament(cup("windows-only", 2, [101])).computeTarget).toBe("local");

    // A heartbeat from before chunk leases reports no platform or calibration.
    c.recordHeartbeat({ workerId: "old", hostname: "old", cores: 1, memoryMb: 2048, busy: false, activeJobId: null });
    const t = c.enqueueTournament(cup("flagged", 4));
    // Its slots are estimated from its cores and the bots' measured cost, so only the shape is fixed.
    expect(t.routingReason).toMatch(/-> remote workers old \(\d slots\)$/);
    expect(c.leaseChunk({ workerId: "win", platform: "win32", cpuScale: 1, slots: 8 })).toEqual({ refused: expect.stringMatching(/Linux/) });
    expect(c.leaseChunk({ workerId: "nocal", platform: "linux", slots: 2 })).toEqual({ refused: expect.stringMatching(/calibration/) });

    const claimed = c.claimRemoteJob("old").job!.remainingItems.map((item) => item.index);
    expect(claimed.length % 8).toBe(0);
    expect(claimed.length).toBeLessThan(t.totalMatches);
    expect(claimed).toEqual([...Array(claimed.length).keys()]);
    expect(db.getTournament(t.id)).toMatchObject({ uncalibratedWorkers: ["old"], workerId: "old" });
    expect(indexes(lease(c, "linux-box"))).toEqual([0, 1, 2, 3].map((k) => claimed.length + k));
  });

  it("accepts any real host's scale, refuses broken ones and reports each host's calibration", () => {
    const c = start();
    setCpuNormalizationScaleForTest(2.5);
    const measured = { scale: 2.72, source: "measured", trials: 300, spreadPct: 1.4 };
    heartbeat(c, "fast", { cpuScale: 2.72, cpuCalibration: { ...measured, note: "<b>dropped</b>" } });
    heartbeat(c, "broken", { cpuScale: 50, cpuCalibration: { scale: 50, source: "measured" } });
    heartbeat(c, "odd", { cpuScale: 1.2, cpuCalibration: { scale: 1.2, source: "guessed" } });
    const status = c.getComputeStatus();
    expect(status.local?.cpuCalibration).toEqual({ scale: 2.5, source: "pinned" });
    const byId = Object.fromEntries(status.workers.map((w) => [w.workerId, w]));
    expect(byId.fast).toMatchObject({ cpuScale: 2.72, cpuCalibration: measured, ineligibleReason: null });
    expect(byId.broken).toMatchObject({ cpuScale: null, cpuCalibration: null, ineligibleReason: expect.stringMatching(/calibration/) });
    expect(byId.odd).toMatchObject({ cpuScale: 1.2, cpuCalibration: null, ineligibleReason: null });
    setCpuNormalizationScaleForTest(null);
  });

  it("resumes a remote tournament after a server restart and leases only the matches it never recorded", async () => {
    const before = start();
    heartbeat(before, "w");
    const t = before.enqueueTournament(cup("restart-remote", 3));
    const chunk = lease(before, "w");
    for (const item of chunk.items.slice(0, 2)) await report(before, t.id, "w", chunk, item);
    before.close();

    const after = start();
    after.recoverInterruptedJobs();
    expect(db.getTournament(t.id)).toMatchObject({ status: "running", completedMatches: 2, workerMatches: { w: 2 }, activeWorkers: [] });
    expect(db.getTournament(t.id)?.errorMessage).toMatch(/^Resumed after a server restart with 2 of 12 /);
    // A match the worker finished across the restart still counts, though the new server never leased it.
    expect(await report(after, t.id, "w", chunk, chunk.items[2])).toMatchObject({ ok: true, recorded: true, leaseActive: false });

    heartbeat(after, "w", { session: "w-2" });
    const leased: number[] = [];
    for (let next = after.leaseChunk({ workerId: "w", session: "w-2", slots: 1, platform: "linux", cpuScale: 1 });
      "lease" in next && next.lease;
      next = after.leaseChunk({ workerId: "w", session: "w-2", slots: 1, platform: "linux", cpuScale: 1 })) {
      const chunkAfter = next.lease;
      leased.push(...indexes(chunkAfter));
      for (const item of chunkAfter.items) await report(after, t.id, "w", chunkAfter, item);
    }
    expect(leased).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(db.getTournament(t.id)).toMatchObject({ status: "completed", completedMatches: 12, workerMatches: { w: 12 }, errorMessage: null });
    expect(db.listMatchesByTournament(t.id)).toHaveLength(12);
  });

  it("resumes a server-run tournament after a restart without replaying its recorded matches", async () => {
    const light = { heavyThreshold: 100, heavyCpuSecThreshold: 999 };
    const plan = buildTournamentPlan("1v1", BUILTINS.slice(0, 2), [101, 202], true);
    const finished = await Promise.all(plan.slice(0, 2).map(result));
    // The server's own run never gets a match done before it stops.
    vi.mocked(runMatch).mockImplementation(() => new Promise(() => {}));
    const before = start(light);
    const t = before.enqueueTournament(cup("restart-local", 2));
    for (const r of finished) db.saveMatch({ tournamentId: t.id, ...r, workerId: LOCAL_WORKER_ID });
    before.close();

    vi.mocked(runMatch).mockReset().mockImplementation((strategies, seed) => realRunMatch(strategies, seed, 1));
    start(light).recoverInterruptedJobs();
    await vi.waitFor(() => expect(db.getTournament(t.id)?.status).toBe("completed"));
    expect(runMatch).toHaveBeenCalledTimes(2);
    expect(db.getTournament(t.id)).toMatchObject({ completedMatches: 4, workerMatches: { [LOCAL_WORKER_ID]: 4 } });
  });

  it("coalesces a large tournament's routine summary writes but writes status changes and the end at once", async () => {
    const c = start({ largeTournamentMatches: 0, progressWriteMs: 300 });
    heartbeat(c, "big", { slots: 2 });
    const t = c.enqueueTournament(cup("throttled", 2, [101, 202, 303]));
    const results = await Promise.all(buildTournamentPlan("1v1", BUILTINS.slice(0, 2), [101, 202, 303], true).map(result));
    const chunk = lease(c, "big", 2);
    expect(db.getTournament(t.id)).toMatchObject({ status: "running", completedMatches: 0 });

    const send = (r: (typeof results)[number]) => c.recordRemoteMatch(t.id, { workerId: "big", leaseId: chunk.leaseId, ...r });
    expect([send(results[0]), send(results[1])]).toMatchObject([{ completedMatches: 1 }, { completedMatches: 2 }]);
    expect(db.getTournament(t.id)?.completedMatches).toBe(0);
    await vi.waitFor(() => expect(db.getTournament(t.id)?.completedMatches).toBe(2), { timeout: 3_000 });
    for (const r of results.slice(2)) send(r);
    expect(db.getTournament(t.id)).toMatchObject({ status: "completed", completedMatches: 6 });
  });

  it("returns a chunk whose lease reply was lost while the worker keeps finishing its other chunks", async () => {
    const c = start();
    heartbeat(c, "w");
    const t = c.enqueueTournament(cup("lost-reply", 3));
    const first = lease(c, "w", 1, "w-1", []);
    // The server grants a second chunk, but its reply never reaches the worker.
    expect(indexes(lease(c, "w", 1, "w-1", [first.leaseId]))).toEqual([4, 5, 6, 7]);
    // Finishing the first chunk is progress, which alone would keep the lost one alive for good.
    for (const item of first.items) await report(c, t.id, "w", first, item);
    c.checkStaleRemoteJobs();
    expect(c.getComputeStatus().workers[0]).toMatchObject({ leasedMatches: 4 });
    expect(indexes(lease(c, "w", 1, "w-1", []))).toEqual([4, 5, 6, 7]);
    expect(c.getComputeStatus().workers[0]).toMatchObject({ leasedMatches: 4 });
  });

  it("rejects results that break the outcome rules or come from a worker that never held the match", async () => {
    const c = start();
    heartbeat(c, "v");
    heartbeat(c, "other");
    const t = c.enqueueTournament(cup("invalid-results", 2, [101]));
    const chunk = lease(c, "v");
    const base = await result(chunk.items[0]);
    const [seat0, seat1] = base.replay.participants;
    const send = (patch: Partial<MatchReplay>, workerId = "v") =>
      c.recordRemoteMatch(t.id, { workerId, leaseId: chunk.leaseId, ...base, replay: { ...base.replay, ...patch } });
    for (const invalid of [
      { outcome: "loss" as never },
      { outcome: "win" as const, winnerSeat: 0, winnerStrategyId: seat1.strategyId },
      { outcome: "win" as const, winnerSeat: null, winnerStrategyId: null },
      { outcome: "draw" as const, winnerSeat: 0, winnerStrategyId: seat0.strategyId },
      { participants: [{ ...seat0, kills: -1 }, seat1] },
      { participants: [seat0, { ...seat1, faults: Number.NaN }] }
    ]) {
      expect(send(invalid)).toMatchObject({ ok: false, status: 400 });
    }
    expect(send({}, "other")).toMatchObject({ ok: false, status: 409 });
    expect(send({ outcome: "win", winnerSeat: 1, winnerStrategyId: seat1.strategyId })).toMatchObject({ ok: true, recorded: true });
    expect(db.listMatchesByTournament(t.id)).toMatchObject([{ outcome: "win", winnerStrategyId: seat1.strategyId, workerId: "v" }]);
  });

  it("logs and retries a failed batched summary write instead of throwing from its timer", async () => {
    const c = start({ largeTournamentMatches: 0, progressWriteMs: 50 });
    heartbeat(c, "big", { slots: 2 });
    const t = c.enqueueTournament(cup("write-retry", 2, [101]));
    const first = await result(buildTournamentPlan("1v1", BUILTINS.slice(0, 2), [101], true)[0]);
    const chunk = lease(c, "big", 2);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(db, "updateTournament").mockImplementationOnce(() => { throw new Error("database is locked"); });

    c.recordRemoteMatch(t.id, { workerId: "big", leaseId: chunk.leaseId, ...first });
    await vi.waitFor(() => expect(db.getTournament(t.id)?.completedMatches).toBe(1), { timeout: 3_000 });
    expect(errors).toHaveBeenCalledWith(expect.stringMatching(/Writing tournament .* failed; retrying: database is locked/));
  });

  it("resumes Free-for-all and Tactical Fog tournaments, breaking fair-share ties oldest first", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const before = start();
    heartbeat(before, "w", { slots: 8 });
    // Equal sizes leave only age to break the fair-share tie.
    const ffa = before.enqueueTournament({ ...cup("ffa-older", 4, [101]), mode: "ffa" });
    clock.mockReturnValue(2_000);
    const tactical = before.enqueueTournament({
      ...cup("tactical-newer", 2),
      gameVariant: "tactical-fog",
      strategies: ["builtin-tac-frontier-recruits", "builtin-tac-iron-vanguard"].map((id) => db.getStrategy(id)!)
    });
    const chunks = [lease(before, "w", 8), lease(before, "w", 8)];
    expect(chunks.map((l) => [l.tournamentId, l.items.length])).toEqual([[ffa.id, 4], [tactical.id, 4]]);
    for (const chunk of chunks) await report(before, chunk.tournamentId, "w", chunk, chunk.items[0]);
    before.close();

    clock.mockReturnValue(3_000);
    const after = start();
    after.recoverInterruptedJobs();
    heartbeat(after, "w", { session: "w-2" });
    expect((await drain(after, "w", "w-2")).map((l) => l.tournamentId)).toEqual([ffa.id, tactical.id]);
    expect(db.getTournament(ffa.id)).toMatchObject({ status: "completed", completedMatches: 4 });
    expect(db.getTournament(tactical.id)).toMatchObject({ status: "completed", completedMatches: 4 });
    expect(db.listMatchesByTournament(tactical.id).map((m) => m.gameVariant)).toEqual(Array(4).fill("tactical-fog"));
    clock.mockRestore();
  });

  it("waits out the presence window after a restart before running a remote tournament on the server", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const before = start();
    heartbeat(before, "w");
    const t = before.enqueueTournament(cup("restart-wait", 2, [101]));
    before.close();

    const after = start();
    after.recoverInterruptedJobs();
    clock.mockReturnValue(1_000 + after.workerOnlineTtlMs - 1);
    after.checkStaleRemoteJobs();
    expect(db.getTournament(t.id)?.workerId).toBeNull();
    clock.mockReturnValue(1_000 + after.workerOnlineTtlMs + 1);
    after.checkStaleRemoteJobs();
    expect(db.getTournament(t.id)?.workerId).toBe(LOCAL_WORKER_ID);
    clock.mockRestore();
    await vi.waitFor(() => expect(db.getTournament(t.id)?.status).toBe("completed"));
  });

  it("records one result when a server run and a late remote result race for the same match", async () => {
    const c = start({ localConcurrency: 1 });
    heartbeat(c, "w");
    const t = c.enqueueTournament(cup("race", 2, [101]));
    const chunk = lease(c, "w");
    const late = await result(chunk.items[0]);
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    vi.mocked(runMatch).mockImplementation(async (strategies, seed) => {
      await gate;
      return realRunMatch(strategies, seed, 1);
    });
    // The worker stops, so the server starts both matches; the worker's result for the first still arrives.
    c.releaseLease(t.id, { workerId: "w", leaseId: chunk.leaseId, stopping: true });
    expect(db.getTournament(t.id)).toMatchObject({ activeWorkers: [LOCAL_WORKER_ID] });
    expect(c.recordRemoteMatch(t.id, { workerId: "w", leaseId: chunk.leaseId, ...late })).toMatchObject({ ok: true, recorded: true });
    open();
    await vi.waitFor(() => expect(db.getTournament(t.id)?.status).toBe("completed"));
    expect(db.getTournament(t.id)?.workerMatches).toEqual({ w: 1, [LOCAL_WORKER_ID]: 1 });
    expect(db.listMatchesByTournament(t.id).map((m) => [m.participants[0].strategyId, m.workerId])).toEqual([
      [chunk.items[0].strategyIds[0], "w"],
      [chunk.items[1].strategyIds[0], LOCAL_WORKER_ID]
    ]);
  });

  it("refuses an old worker's report once the tournament has ended", async () => {
    const c = start();
    c.recordHeartbeat({ workerId: "old", hostname: "old", cores: 1, memoryMb: 2048, busy: false, activeJobId: null });
    heartbeat(c, "new");
    const t = c.enqueueTournament(cup("old-late", 2, [101]));
    const late = await result(c.claimRemoteJob("old").job!.remainingItems[0]);
    // The old worker stops and the new one finishes the tournament.
    c.completeRemoteJob(t.id, "Worker stopping; resume pending matches.", "old");
    await drain(c, "new");
    expect(db.getTournament(t.id)?.status).toBe("completed");
    expect(c.recordRemoteMatch(t.id, { workerId: "old", ...late })).toMatchObject({ ok: false, status: 404 });
    expect(c.completeRemoteJob(t.id, "Tournament job not active.", "old")).toMatchObject({ status: "completed" });
    expect(db.listMatchesByTournament(t.id)).toHaveLength(2);
  });

  it("ends with the standings a full recompute from the stored matches gives", async () => {
    const c = start();
    heartbeat(c, "s", { slots: 4 });
    const t = c.enqueueTournament(cup("standings", 3));
    const chunk = lease(c, "s", 4);
    expect(chunk.items).toHaveLength(12);
    for (const item of chunk.items) {
      const r = await result(item);
      const seat = item.index % 3 === 0 ? null : item.index % 2;
      const replay: MatchReplay = seat === null
        ? { ...r.replay, outcome: "draw", winnerSeat: null, winnerStrategyId: null }
        : { ...r.replay, outcome: "win", winnerSeat: seat, winnerStrategyId: r.replay.participants[seat].strategyId };
      expect(c.recordRemoteMatch(t.id, { workerId: "s", leaseId: chunk.leaseId, ...r, replay })).toMatchObject({ ok: true, recorded: true });
    }
    const final = db.getTournament(t.id)!;
    const recomputed = computeRatings(BUILTINS.slice(0, 3).map((id) => db.getStrategy(id)!), db.listMatchesByTournament(t.id));
    expect(final.status).toBe("completed");
    expect(final.standings).toEqual(recomputed.standings);
    expect(final.matrix).toEqual(recomputed.matrix);
    expect(new Set(final.standings.map((s) => s.rating)).size).toBeGreaterThan(1);
  });

  it("returns a restarted worker's chunks at once instead of at lease expiry", async () => {
    const c = start();
    heartbeat(c, "r");
    c.enqueueTournament(cup("restart", 3));
    const before = lease(c, "r");
    heartbeat(c, "r", { session: "r-2" });
    expect(c.getComputeStatus().workers[0]).toMatchObject({ leasedMatches: 0 });
    expect(indexes(lease(c, "r", 1, "r-2"))).toEqual(indexes(before));
  });
});

describe("fair share across tournaments", () => {
  it("gives a small tournament queued behind a large one the next chunk", async () => {
    const c = start();
    heartbeat(c, "w", { slots: 2 });
    const large = c.enqueueTournament(cup("large", 4, [101, 202, 303, 404, 505]));
    const first = lease(c, "w", 2);
    expect(first.tournamentId).toBe(large.id);
    const small = c.enqueueTournament(cup("small", 2, [101]));

    const next = lease(c, "w", 2, "w-1", [first.leaseId]);
    expect([next.tournamentId, next.items.length]).toEqual([small.id, 2]);
    for (const item of next.items) await report(c, small.id, "w", next, item);
    expect(db.getTournament(small.id)?.status).toBe("completed");
    expect(db.getTournament(large.id)).toMatchObject({ status: "running", completedMatches: 0 });
  });

  it("splits the workers' matches evenly between two large tournaments", async () => {
    const c = start();
    heartbeat(c, "a", { slots: 4 });
    heartbeat(c, "b");
    const seeds = [101, 202, 303, 404, 505];
    const first = c.enqueueTournament(cup("first", 4, seeds));
    const second = c.enqueueTournament(cup("second", 4, seeds));
    const leased: Record<string, number> = { [first.id]: 0, [second.id]: 0 };
    for (let round = 0; round < 3; round++) {
      for (const [workerId, slots] of [["a", 4], ["b", 1]] as const) {
        const chunk = lease(c, workerId, slots);
        leased[chunk.tournamentId] += chunk.items.length;
        for (const item of chunk.items) await report(c, chunk.tournamentId, workerId, chunk, item);
      }
    }
    // Sixty matches leased in chunks of 16 and 4; oldest first would have given every one to the first tournament.
    expect(leased[first.id] + leased[second.id]).toBe(60);
    expect(Math.abs(leased[first.id] - leased[second.id])).toBeLessThanOrEqual(16);
  });

  it("hands a returned chunk out at the clock instead of after a newer tournament's backlog", () => {
    const c = start();
    for (const id of ["w1", "w2", "w3", "w4"]) heartbeat(c, id);
    const older = c.enqueueTournament(cup("older", 3));
    for (const id of ["w1", "w2", "w3"]) expect(lease(c, id).tournamentId).toBe(older.id);
    const newer = c.enqueueTournament(cup("newer", 4, [101, 202, 303, 404, 505]));
    expect([lease(c, "w4").tournamentId, lease(c, "w4").tournamentId]).toEqual([newer.id, newer.id]);

    // A restarted worker's chunk comes back; the newer tournament has had its turns, so it waits.
    heartbeat(c, "w1", { session: "w1-2" });
    expect(lease(c, "w1", 1, "w1-2").tournamentId).toBe(older.id);
  });

  it("lends the server's idle slots while every remote slot is leased, recording each match once", async () => {
    const c = start({ localAssist: true, localConcurrency: 1 });
    heartbeat(c, "w");
    const large = c.enqueueTournament(cup("large", 3));
    const held = lease(c, "w");
    const small = c.enqueueTournament(cup("small", 2, [101]));

    // Fair share sends the small one to the server first; then the server helps the large one, one chunk at a time.
    await vi.waitFor(() => expect(db.getTournament(small.id)?.status).toBe("completed"));
    expect(db.getTournament(small.id)?.workerMatches).toEqual({ [LOCAL_WORKER_ID]: 2 });
    await vi.waitFor(() => expect(db.getTournament(large.id)?.completedMatches).toBe(8));
    for (const item of held.items) await report(c, large.id, "w", held, item);
    expect(db.getTournament(large.id)).toMatchObject({ status: "completed", workerMatches: { w: 4, [LOCAL_WORKER_ID]: 8 } });
    expect(db.listMatchesByTournament(large.id)).toHaveLength(12);
    // The server's ten games ran as tournament threads; the other four are this test playing the worker.
    expect(vi.mocked(runMatch).mock.calls.filter((call) => call[4] === "tournament")).toHaveLength(10);
  });

  it("stops a lent chunk at the next match when the server's own queue has work", async () => {
    const c = start({ localAssist: true, localConcurrency: 1, heavyThreshold: 4 });
    heartbeat(c, "w");
    const seeds: number[] = [];
    let light: TournamentSummary | null = null;
    vi.mocked(runMatch).mockImplementation(async (strategies, seed) => {
      seeds.push(seed);
      // A light cup arrives while the server runs the first match of a chunk it lent.
      if (seeds.length === 1) light = c.enqueueTournament(cup("light", 2, [909]));
      return realRunMatch(strategies, seed, 1);
    });
    const large = c.enqueueTournament(cup("large", 3));
    lease(c, "w");

    await vi.waitFor(() => expect(light && db.getTournament(light.id)?.status).toBe("completed"));
    expect(seeds.slice(0, 3)).toEqual([seeds[0], 909, 909]);
    expect(seeds[0]).not.toBe(909);
  });

  it("keeps the server out while a remote slot is free or sparring holds the server's share", async () => {
    const c = start({ localAssist: true });
    heartbeat(c, "w");
    heartbeat(c, "idle");
    const t = c.enqueueTournament(cup("unsaturated", 3));
    lease(c, "w");
    c.checkStaleRemoteJobs();
    await new Promise((resolve) => setImmediate(resolve));
    expect(db.getTournament(t.id)?.activeWorkers).toEqual(["w"]);

    c.localAssistSlots = () => 0;
    lease(c, "idle");
    c.checkStaleRemoteJobs();
    await new Promise((resolve) => setImmediate(resolve));
    expect(db.getTournament(t.id)?.activeWorkers?.sort()).toEqual(["idle", "w"]);
  });

  it("runs a cup that is heavy only by its CPU estimate on the server while every remote slot is busy", async () => {
    const c = start({ heavyThreshold: 8, heavyCpuSecThreshold: 0.01, localConcurrency: 2 });
    heartbeat(c, "w");
    expect(c.enqueueTournament(cup("tiny-while-idle", 2, [101])).computeTarget).toBe("remote");
    lease(c, "w");

    const busy = c.enqueueTournament(cup("tiny-while-busy", 2, [101]));
    expect(busy.computeTarget).toBe("local");
    expect(busy.routingReason).toMatch(/-> local, about \d+s here \(every remote slot is busy/);
    expect(c.enqueueTournament(cup("large-while-busy", 4)).computeTarget).toBe("remote");
    await vi.waitFor(() => expect(db.getTournament(busy.id)?.status).toBe("completed"));
  });
});

describe("pair lists and background tournaments", () => {
  const leaseAs = (c: TournamentCoordinator, workerId: string, slots = 1, background?: boolean) =>
    c.leaseChunk({ workerId, session: `${workerId}-1`, slots, platform: "linux", cpuScale: 1, background });

  it("plays only an explicit pair list, each pair on its own seeds, and resumes it after a restart", async () => {
    const [a, b, x, y] = BUILTINS;
    const pairs = [{ a, b, seeds: [11, 12] }, { a: x, b: y, seeds: [21] }];
    const before = start();
    heartbeat(before, "w");
    const t = before.enqueueTournament({ ...cup("pairs", 4), seeds: [], pairs });
    expect(t).toMatchObject({ pairCount: 2, seeds: [], totalMatches: 6, computeTarget: "remote" });
    expect(db.getTournamentPairs(t.id)).toEqual(pairs);
    expect(db.listTournamentSeeds("public")).toEqual(expect.arrayContaining([11, 12, 21]));
    const chunk = lease(before, "w");
    // Wave by wave: every pair's first seed in both seats, then the next seeds.
    expect(chunk.items.map((item) => [item.seed, ...item.strategyIds])).toEqual([[11, a, b], [21, x, y], [11, b, a], [21, y, x]]);
    await report(before, t.id, "w", chunk, chunk.items[0]);
    before.close();

    const after = start();
    after.recoverInterruptedJobs();
    expect(db.getTournament(t.id)).toMatchObject({ status: "running", completedMatches: 1 });
    heartbeat(after, "w", { session: "w-2" });
    await drain(after, "w", "w-2");
    expect(db.getTournament(t.id)).toMatchObject({ status: "completed", completedMatches: 6, errorMessage: null });
    expect(db.listTournamentGames(t.id).map((g) => g.seed).sort()).toEqual([11, 11, 12, 12, 21, 21]);
  });

  it("leases background work only to accepting workers with nothing else to run, one match per slot", async () => {
    const c = start();
    heartbeat(c, "any");
    heartbeat(c, "desk", { background: false });
    const bg = c.enqueueTournament({ ...cup("background", 3), background: true });
    expect(bg).toMatchObject({ computeTarget: "remote", background: true });
    expect(bg.routingReason).toMatch(/^Background work \(12 games, .+\) -> remote workers that accept it, only while they have nothing else to run: any$/);
    // A worker started with WORKER_BACKGROUND=0 never gets it.
    expect(leaseAs(c, "desk", 2, false)).toEqual({ lease: null });
    const first = leaseAs(c, "any", 2);
    expect("lease" in first && first.lease?.items.map((item) => item.index)).toEqual([0, 1]);
    // Background matches leave the worker idle for sparring.
    expect(c.isRunningRemoteJob("any")).toBe(false);

    // Foreground work comes first, for every worker, whenever it was queued.
    const fg = c.enqueueTournament(cup("foreground", 2));
    const next = leaseAs(c, "any", 2);
    expect("lease" in next && next.lease).toMatchObject({ tournamentId: fg.id });
    expect("lease" in next && next.lease!.items).toHaveLength(4);
    expect(c.isRunningRemoteJob("any")).toBe(true);
    // So does sparring a remote worker could take.
    c.foregroundDemand = () => true;
    expect(leaseAs(c, "any", 2)).toEqual({ lease: null });
    c.foregroundDemand = () => false;
    const later = leaseAs(c, "any", 2);
    expect("lease" in later && later.lease).toMatchObject({ tournamentId: bg.id, items: [{ index: 2 }, { index: 3 }] });
    expect(c.getComputeStatus(true).workers.map((w) => [w.workerId, w.acceptsBackground]).sort()).toEqual([["any", true], ["desk", false]]);
  });

  it("never lends the server to background work or falls back to it until it is promoted", async () => {
    const c = start({ localAssist: true, localConcurrency: 1 });
    heartbeat(c, "w");
    const bg = c.enqueueTournament({ ...cup("background", 2, [101]), background: true });
    const fg = c.enqueueTournament(cup("foreground", 3));
    const held = lease(c, "w");
    expect(held.tournamentId).toBe(fg.id);
    // Every remote slot holds foreground work: the server helps with the rest of it, and with nothing else.
    await vi.waitFor(() => expect(db.getTournament(fg.id)?.completedMatches).toBe(8));
    for (const item of held.items) await report(c, fg.id, "w", held, item);
    expect(db.getTournament(fg.id)?.status).toBe("completed");
    // With no worker left to take it, the server still leaves background work alone.
    c.releaseLease(bg.id, { workerId: "w", leaseId: "none", stopping: true });
    c.checkStaleRemoteJobs();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(db.getTournament(bg.id)).toMatchObject({ status: "queued", completedMatches: 0, workerMatches: {} });

    // Promoted, it is ordinary remote work, which the server runs while no worker can.
    c.promote(bg.id);
    await vi.waitFor(() => expect(db.getTournament(bg.id)?.status).toBe("completed"));
    expect(db.getTournament(bg.id)).toMatchObject({ background: false, workerMatches: { [LOCAL_WORKER_ID]: 2 } });
  });

  it("keeps a tournament in the background across a restart until it is promoted", () => {
    const before = start();
    const bg = before.enqueueTournament({ ...cup("background-restart", 2, [101]), background: true });
    before.close();
    const after = start();
    after.recoverInterruptedJobs();
    heartbeat(after, "desk", { background: false });
    expect(leaseAs(after, "desk", 1, false)).toEqual({ lease: null });
    after.promote(bg.id);
    const promoted = leaseAs(after, "desk", 1, false);
    expect("lease" in promoted && promoted.lease).toMatchObject({ tournamentId: bg.id });
    expect(db.getTournament(bg.id)).toMatchObject({ background: false });
  });
});

describe("chunk-leasing workers over HTTP", () => {
  // Worker routes have no open mode, so every worker and direct call carries the shared token.
  const token = "distributed-worker-token".padEnd(32, "-");
  const auth = { authorization: `Bearer ${token}` };

  async function withServer(options: CoordinatorOptions, run: (app: FastifyInstance, baseUrl: string) => Promise<void>) {
    vi.stubEnv("COMPUTE_WORKER_TOKEN", token);
    const app = await createServer(":memory:", {
      heavyThreshold: 2, heavyCpuSecThreshold: 999, watchdogIntervalMs: 0, localAssist: false, ...options
    });
    try {
      await run(app, await app.listen({ port: 0, host: "127.0.0.1" }));
    } finally {
      await app.close();
    }
  }

  async function createCup(app: FastifyInstance, name: string, size: number, seedCount: number): Promise<TournamentSummary> {
    const res = await app.inject({
      method: "POST",
      url: "/api/tournaments",
      payload: { name, strategyIds: BUILTINS.slice(0, size), mode: "1v1", seedCount, baseSeed: 900, swapSeats: true }
    });
    return res.json().tournament;
  }

  async function detail(app: FastifyInstance, id: string): Promise<{ tournament: TournamentSummary; matches: MatchSummary[] }> {
    return (await app.inject({ method: "GET", url: `/api/tournaments/${id}` })).json();
  }

  function countByWorker(matches: MatchSummary[]) {
    const counts: Record<string, number> = {};
    for (const m of matches) counts[m.workerId ?? "none"] = (counts[m.workerId ?? "none"] ?? 0) + 1;
    return counts;
  }

  // In-process workers report this host's platform, which need not be Linux.
  const anyPlatform = { allowUncalibratedWorkers: true };

  it("splits one tournament between two in-process workers and records who ran each match", async () => {
    await withServer(anyPlatform, async (app, baseUrl) => {
      const a = new RemoteComputeWorker({ serverUrl: baseUrl, token, workerId: "worker-a", concurrency: 1 });
      const b = new RemoteComputeWorker({ serverUrl: baseUrl, token, workerId: "worker-b", concurrency: 1 });
      await Promise.all([a.sendHeartbeat(), b.sendHeartbeat()]);
      const created = await createCup(app, "Split Cup", 3, 2);
      expect(created).toMatchObject({ computeTarget: "remote", totalMatches: 12, effectiveConcurrency: 2 });
      expect(created.routingReason).toContain("worker-a (1 slots)");
      expect(created.routingReason).toContain("worker-b (1 slots)");

      expect(await Promise.all([a.leaseAndRunOnce(), b.leaseAndRunOnce()])).toEqual([true, true]);
      const { tournament, matches } = await detail(app, created.id);
      expect(tournament).toMatchObject({ status: "completed", completedMatches: 12, activeWorkers: [] });
      const counts = countByWorker(matches);
      expect(Object.keys(counts).sort()).toEqual(["worker-a", "worker-b"]);
      expect(tournament.workerMatches).toEqual(counts);
      expect(new Set(matches.map((m) => `${m.seed}:${m.participants.map((p) => p.strategyId)}`)).size).toBe(12);
      const single = await app.inject({ method: "GET", url: `/api/matches/${matches[0].id}?compact=1` });
      expect(single.json().summary.workerId).toBe(matches[0].workerId);
    });
  });

  it("reports a worker started with WORKER_BACKGROUND=0 as refusing background work, and others as accepting it", async () => {
    await withServer(anyPlatform, async (app, baseUrl) => {
      const desk = new RemoteComputeWorker({ serverUrl: baseUrl, token, workerId: "desk", concurrency: 1, background: false });
      const spare = new RemoteComputeWorker({ serverUrl: baseUrl, token, workerId: "spare", concurrency: 1 });
      await Promise.all([desk.sendHeartbeat(), spare.sendHeartbeat()]);
      // A worker older than background work sends nothing and accepts it.
      await app.inject({
        method: "POST", url: "/api/compute/heartbeat", headers: auth,
        payload: { workerId: "old", hostname: "old", cores: 1, memoryMb: 2048, busy: false, activeJobId: null }
      });
      const { workers } = (await app.inject({ url: "/api/compute/status", headers: auth })).json() as { workers: ComputeWorkerInfo[] };
      expect(workers.map((w) => [w.workerId, w.acceptsBackground]).sort()).toEqual([["desk", false], ["old", true], ["spare", true]]);
    });
  });

  it("serves a pre-chunk worker one chunk per claim while a chunk-leasing worker shares the tournament", async () => {
    await withServer(anyPlatform, async (app, baseUrl) => {
      // The old worker's heartbeat shape; its claim, match and complete calls are pollAndExecuteOnce, unchanged.
      await app.inject({
        method: "POST",
        url: "/api/compute/heartbeat",
        headers: auth,
        payload: { workerId: "old-worker", hostname: "old", cores: 1, memoryMb: 2048, busy: false, activeJobId: null }
      });
      const old = new RemoteComputeWorker({ serverUrl: baseUrl, token, workerId: "old-worker", concurrency: 1 });
      const fresh = new RemoteComputeWorker({ serverUrl: baseUrl, token, workerId: "new-worker", concurrency: 1 });
      await fresh.sendHeartbeat();
      const created = await createCup(app, "Mixed Cup", 4, 2);
      expect(created.totalMatches).toBe(24);

      const realFetch = globalThis.fetch;
      const claimSizes: number[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        const res = await realFetch(url, init);
        if (String(url).endsWith("/api/compute/claim")) {
          const { job } = await res.clone().json();
          if (job) claimSizes.push(job.remainingItems.length);
        }
        return res;
      });
      const runOld = async () => { while (await old.pollAndExecuteOnce()) { /* next chunk */ } };
      await Promise.all([runOld(), fresh.leaseAndRunOnce()]);

      const { tournament, matches } = await detail(app, created.id);
      expect(tournament).toMatchObject({ status: "completed", completedMatches: 24 });
      expect(tournament.uncalibratedWorkers).toContain("old-worker");
      // Each claim is one chunk (estimated slots x 8), never the whole remaining plan.
      expect(claimSizes.length).toBeGreaterThan(0);
      expect(Math.max(...claimSizes)).toBeLessThan(24);
      const counts = countByWorker(matches);
      expect(counts["old-worker"]).toBeGreaterThan(0);
      expect(counts["new-worker"]).toBeGreaterThan(0);
      expect(tournament.workerMatches).toEqual(counts);
      const status = (await app.inject({ method: "GET", url: "/api/compute/status" })).json();
      expect(status.workers.find((w: { workerId: string }) => w.workerId === "old-worker")).toMatchObject({
        protocol: 1, cpuScale: null, matchesRecorded: counts["old-worker"], leasedMatches: 0
      });
    });
  });

  it("drains the running match on stop and hands the unstarted rest back for the server to finish", async () => {
    await withServer({ ...anyPlatform, localConcurrency: 1 }, async (app, baseUrl) => {
      const worker = new RemoteComputeWorker({ serverUrl: baseUrl, token, workerId: "leaving", concurrency: 1 });
      await worker.sendHeartbeat();
      const created = await createCup(app, "Stop Cup", 3, 2);
      vi.mocked(runMatch).mockImplementationOnce(async (strategies, seed) => {
        worker.stop();
        return realRunMatch(strategies, seed, 1);
      });

      expect(await worker.leaseAndRunOnce()).toBe(true);
      await vi.waitFor(async () => expect((await detail(app, created.id)).tournament.status).toBe("completed"), { timeout: 10_000 });
      expect((await detail(app, created.id)).tournament.workerMatches).toEqual({ leaving: 1, [LOCAL_WORKER_ID]: 11 });
    });
  });

  it("recovers a chunk whose lease reply never reached the worker", async () => {
    await withServer(anyPlatform, async (app, baseUrl) => {
      const worker = new RemoteComputeWorker({ serverUrl: baseUrl, token, workerId: "w", concurrency: 1 });
      await worker.sendHeartbeat();
      const created = await createCup(app, "Lost Reply Cup", 3, 2);
      const realFetch = globalThis.fetch;
      let leases = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        const res = await realFetch(url, init);
        // The server grants the second chunk, but the worker never sees the reply.
        if (String(url).endsWith("/api/compute/v2/lease") && ++leases === 2) throw new TypeError("fetch failed");
        return res;
      });
      while (await worker.leaseAndRunOnce()) { /* until no chunk is left */ }
      const { tournament } = await detail(app, created.id);
      expect(tournament).toMatchObject({ status: "completed", completedMatches: 12, workerMatches: { w: 12 } });
    });
  });

  it("shows tournament ids in the compute status only to worker or Console callers", async () => {
    vi.stubEnv("EVAL_CONSOLE_TOKEN", "c".repeat(64));
    await withServer(anyPlatform, async (app) => {
      const capabilities = { workerId: "w", protocol: 2, session: "s", platform: "linux", cpuScale: 1, slots: 1 };
      await app.inject({
        method: "POST", url: "/api/compute/heartbeat", headers: auth,
        payload: { hostname: "w", cores: 4, memoryMb: 4096, busy: false, ...capabilities }
      });
      const created = await createCup(app, "Private Ids Cup", 3, 1);
      const leased = await app.inject({ method: "POST", url: "/api/compute/v2/lease", headers: auth, payload: capabilities });
      expect(leased.statusCode).toBe(200);
      const status = async (headers: Record<string, string>) =>
        (await app.inject({ method: "GET", url: "/api/compute/status", headers })).json().workers[0];

      const anonymous = await status({});
      expect(anonymous).toMatchObject({ workerId: "w", leasedMatches: 4, tournamentCount: 1, activeJobId: null });
      expect(anonymous).not.toHaveProperty("tournamentIds");
      expect((await status(auth)).tournamentIds).toEqual([created.id]);
      expect((await status({ "x-eval-console-token": "c".repeat(64) })).tournamentIds).toEqual([created.id]);
    });
  });

  it("finishes a small tournament queued during a large one before the large one", async () => {
    await withServer(anyPlatform, async (app, baseUrl) => {
      const worker = new RemoteComputeWorker({ serverUrl: baseUrl, token, workerId: "w", concurrency: 1 });
      await worker.sendHeartbeat();
      const large = await createCup(app, "Large Cup", 4, 3);
      let small: TournamentSummary | null = null;
      const realFetch = globalThis.fetch;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        const res = await realFetch(url, init);
        // Queue the small cup once the worker is busy with the large one.
        if (!small && String(url).includes("/api/compute/v2/jobs/")) small = await createCup(app, "Small Cup", 3, 1);
        return res;
      });
      while (await worker.leaseAndRunOnce()) { /* until no chunk is left */ }

      const done = async (id: string) => (await detail(app, id)).tournament;
      const [largeDone, smallDone] = [await done(large.id), await done(small!.id)];
      expect([largeDone.totalMatches, smallDone.totalMatches]).toEqual([36, 6]);
      expect([largeDone.status, smallDone.status]).toEqual(["completed", "completed"]);
      expect(Date.parse(smallDone.updatedAt!)).toBeLessThan(Date.parse(largeDone.updatedAt!));
    });
  });

  it("reports the server's and each worker's thread budget in the compute status", async () => {
    await withServer(anyPlatform, async (app, baseUrl) => {
      await new RemoteComputeWorker({ serverUrl: baseUrl, token, workerId: "w", concurrency: 1 }).sendHeartbeat();
      // Only counts reach the public status, whatever else a worker sends.
      await app.inject({
        method: "POST", url: "/api/compute/heartbeat", headers: auth,
        payload: {
          workerId: "odd", hostname: "odd", cores: 2, memoryMb: 2048, busy: false,
          threadBudget: { size: 2, inUse: 1, running: { tournament: 1, note: "<b>" }, waiting: "none", owner: "x" }
        }
      });
      const status = (await app.inject({ method: "GET", url: "/api/compute/status" })).json();
      const idle = { tournament: 0, sparring: 0, validation: 0, match: 0 };
      expect(status.local.threadBudget).toEqual({ size: hostThreadBudget().size, inUse: 0, running: idle, waiting: idle });
      const budgets = Object.fromEntries(status.workers.map((w: ComputeWorkerInfo) => [w.workerId, w.threadBudget]));
      expect(budgets.w).toEqual(status.local.threadBudget);
      expect(budgets.odd).toEqual({ size: 2, inUse: 1, running: { ...idle, tournament: 1 }, waiting: idle });
    });
  });

  it("answers a lease from a non-Linux or uncalibrated worker with 403 and a reserved or malformed id with 400", async () => {
    await withServer({}, async (app) => {
      const lease = (payload: object, headers: Record<string, string> = auth) => app.inject({ method: "POST", url: "/api/compute/v2/lease", headers, payload });
      expect((await lease({ workerId: "linux-box", platform: "linux", cpuScale: 1, slots: 4 }, {})).statusCode).toBe(401);
      const windows = await lease({ workerId: "win-box", platform: "win32", cpuScale: 1, slots: 4 });
      expect(windows.statusCode).toBe(403);
      expect(windows.json().error).toMatch(/Linux/);
      expect((await lease({ workerId: "no-scale", platform: "linux", slots: 4 })).statusCode).toBe(403);
      expect((await lease({ workerId: "bad id!" })).statusCode).toBe(400);
      expect((await lease({ workerId: LOCAL_WORKER_ID, platform: "linux", cpuScale: 1 })).statusCode).toBe(400);
      for (const route of ["heartbeat", "claim"]) {
        for (const workerId of [LOCAL_WORKER_ID, "bad id!"]) {
          expect((await app.inject({ method: "POST", url: `/api/compute/${route}`, headers: auth, payload: { workerId } })).statusCode).toBe(400);
        }
      }
      expect((await lease({ workerId: "linux-box", platform: "linux", cpuScale: 1, slots: 4 })).json()).toEqual({ lease: null });
    });
  });
});

describe("remote worker chunk loop", () => {
  it("skips a reassigned chunk's matches and hands a failed chunk back with the error", async () => {
    const ids = BUILTINS.slice(0, 2);
    const strategies = ids.map((id) => db.getStrategy(id)!) as StrategyRecord[];
    const items = buildTournamentPlan("1v1", ids, [101, 202], true);
    const leases = [
      { leaseId: "L1", tournamentId: "T1", name: "T1", items, strategies, leaseTimeoutMs: 1 },
      { leaseId: "L2", tournamentId: "T2", name: "T2", items, strategies, leaseTimeoutMs: 1 }
    ];
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const route = new URL(String(url)).pathname.split("/").pop();
      const body = JSON.parse(String(init?.body));
      if (route === "lease") return Response.json({ lease: leases.shift() ?? null });
      calls.push(`${route} ${body.leaseId} ${body.planIndex ?? body.error}`);
      return route === "match"
        ? Response.json({ recorded: true, leaseActive: false, done: false, completedMatches: 1, totalMatches: 4 })
        : Response.json({ ok: true, returned: 3 });
    });
    vi.mocked(runMatch)
      .mockImplementationOnce((s, seed) => realRunMatch(s, seed, 1))
      .mockImplementationOnce(async () => { throw new Error("pool broke"); });

    const worker = new RemoteComputeWorker({ serverUrl: "http://arena.test", workerId: "w", concurrency: 1 });
    expect(await worker.leaseAndRunOnce()).toBe(true);
    expect(calls).toEqual(["match L1 0", "release L2 pool broke"]);
    expect(runMatch).toHaveBeenCalledTimes(2);
  });
});

describe("remote worker protocol fallbacks", () => {
  it("falls back to whole-tournament claims when the server has no chunk leases", async () => {
    const calls: string[] = [];
    const worker = new RemoteComputeWorker({ serverUrl: "http://arena.test", workerId: "w", sparringSlots: 0 });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const route = new URL(String(url)).pathname;
      calls.push(route);
      if (route.endsWith("/v2/lease")) return Response.json({ error: "API route not found." }, { status: 404 });
      if (route.endsWith("/claim")) {
        worker.stop();
        return Response.json({ job: null });
      }
      return Response.json({ ok: true });
    });
    await worker.startLoop(10, 60_000);
    expect(calls).toEqual(["/api/compute/heartbeat", "/api/compute/v2/lease", "/api/compute/claim"]);
  });

  it("retries a finished result through a short outage and stops a tournament reported done", async () => {
    const ids = BUILTINS.slice(0, 2);
    const strategies = ids.map((id) => db.getStrategy(id)!) as StrategyRecord[];
    const items = buildTournamentPlan("1v1", ids, [101, 202], true);
    const leases = [{ leaseId: "L1", tournamentId: "T1", name: "T1", items, strategies, leaseTimeoutMs: 60_000 }];
    const calls: string[] = [];
    let outage = 1;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const route = new URL(String(url)).pathname.split("/").pop();
      if (route === "lease") return Response.json({ lease: leases.shift() ?? null });
      calls.push(`${route} ${JSON.parse(String(init?.body)).planIndex}`);
      if (outage-- > 0) throw new TypeError("fetch failed");
      return Response.json({ recorded: true, leaseActive: true, done: true, completedMatches: 4, totalMatches: 4 });
    });

    const worker = new RemoteComputeWorker({ serverUrl: "http://arena.test", workerId: "w", concurrency: 1 });
    expect(await worker.leaseAndRunOnce()).toBe(true);
    expect(calls).toEqual(["match 0", "match 0"]);
    expect(runMatch).toHaveBeenCalledTimes(1);
  });
});

describe("Tournament tab", () => {
  it("names the online workers that may take tournaments", () => {
    vi.stubGlobal("window", { location: new URL("https://arena.test/games/classic/tournaments") });
    const worker = (workerId: string, extra: object = {}) => ({
      workerId, hostname: workerId, cores: 4, memoryMb: 4096, loadAvg1m: 0.5, busy: false, activeJobId: null,
      lastSeenAt: "2026-12-20T00:00:00Z", online: true, ...extra
    });
    const html = renderToStaticMarkup(createElement(TournamentTab, {
      variant: "classic", strategies: [], tournaments: [], onTournamentCreated: () => {}, isCurrent: () => true,
      computeStatus: {
        remoteOnline: true, heavyThreshold: 8,
        workers: [worker("feng-learn"), worker("wsl-desk", { cores: 16 }), worker("win-box", { ineligibleReason: "Linux only" })]
      }
    }));
    vi.unstubAllGlobals();
    expect(html).toContain("Remote: feng-learn (4c · load 0.5), wsl-desk (16c · load 0.5)");
    expect(html).not.toContain("win-box");
  });
});
