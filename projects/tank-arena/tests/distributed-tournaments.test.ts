import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { ComputeLease, MatchSummary, StrategyRecord, TournamentPlanItem, TournamentSummary } from "../src/shared/types.js";
import { runMatch } from "../src/sandbox/runner.js";
import { ArenaDatabase } from "../src/server/db.js";
import { createServer } from "../src/server/index.js";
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
  vi.mocked(runMatch).mockReset().mockImplementation((strategies, seed) => realRunMatch(strategies, seed, 1));
  const file = path.join(dir, `test-${copies++}.db`);
  copyFileSync(template, file);
  db = new ArenaDatabase(file);
});

afterEach(() => {
  for (const c of coordinators.splice(0)) c.close();
  vi.restoreAllMocks();
  db.close();
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

function start(options: CoordinatorOptions = {}) {
  const c = new TournamentCoordinator(db, { heavyThreshold: 0, watchdogIntervalMs: 0, ...options });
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

function lease(c: TournamentCoordinator, workerId: string, slots = 1, session = `${workerId}-1`): ComputeLease {
  const res = c.leaseChunk({ workerId, session, slots, platform: "linux", cpuScale: 1 });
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

describe("chunked tournament leases", () => {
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

    // Only the dead worker stops reporting; a new result renews every chunk the live worker holds.
    clock.mockReturnValue(62_000);
    heartbeat(c, "alive");
    await report(c, t.id, "alive", alive, alive.items[0]);
    c.checkStaleRemoteJobs();

    expect(db.getTournament(t.id)?.errorMessage).toMatch(/dead made no progress for 60 s; its 3 unfinished matches/);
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
    expect(c.recordRemoteMatch(t.id, { ...late, workerId: "never-leased" })).toMatchObject({ ok: false, notActive: true });

    for (const item of y.items.slice(1)) await report(c, t.id, "y", y, item);
    const last = lease(c, "y");
    expect(indexes(last)).toEqual([5]);
    expect(await report(c, t.id, "y", last, last.items[0])).toMatchObject({ done: true, leaseActive: false, completedMatches: 6 });
    expect(c.recordRemoteMatch(t.id, late)).toMatchObject({ ok: false, notActive: true });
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
    expect(c.getComputeStatus()).toMatchObject({
      remoteOnline: true,
      workers: [{
        workerId: "pool", protocol: 2, platform: "linux", cpuScale: 1, slots: 2, ineligibleReason: null,
        leasedMatches: 8, tournamentIds: [t.id]
      }]
    });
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

describe("chunk-leasing workers over HTTP", () => {
  async function withServer(options: CoordinatorOptions, run: (app: FastifyInstance, baseUrl: string) => Promise<void>) {
    const app = await createServer(":memory:", { heavyThreshold: 2, heavyCpuSecThreshold: 999, watchdogIntervalMs: 0, ...options });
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
      const a = new RemoteComputeWorker({ serverUrl: baseUrl, workerId: "worker-a", concurrency: 1 });
      const b = new RemoteComputeWorker({ serverUrl: baseUrl, workerId: "worker-b", concurrency: 1 });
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

  it("serves a pre-chunk worker one chunk per claim while a chunk-leasing worker shares the tournament", async () => {
    await withServer(anyPlatform, async (app, baseUrl) => {
      // The old worker's heartbeat shape; its claim, match and complete calls are pollAndExecuteOnce, unchanged.
      await app.inject({
        method: "POST",
        url: "/api/compute/heartbeat",
        payload: { workerId: "old-worker", hostname: "old", cores: 1, memoryMb: 2048, busy: false, activeJobId: null }
      });
      const old = new RemoteComputeWorker({ serverUrl: baseUrl, workerId: "old-worker", concurrency: 1 });
      const fresh = new RemoteComputeWorker({ serverUrl: baseUrl, workerId: "new-worker", concurrency: 1 });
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
      const worker = new RemoteComputeWorker({ serverUrl: baseUrl, workerId: "leaving", concurrency: 1 });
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

  it("answers a lease from a non-Linux or uncalibrated worker with 403", async () => {
    await withServer({}, async (app) => {
      const lease = (payload: object) => app.inject({ method: "POST", url: "/api/compute/v2/lease", payload });
      const windows = await lease({ workerId: "win-box", platform: "win32", cpuScale: 1, slots: 4 });
      expect(windows.statusCode).toBe(403);
      expect(windows.json().error).toMatch(/Linux/);
      expect((await lease({ workerId: "no-scale", platform: "linux", slots: 4 })).statusCode).toBe(403);
      expect((await lease({ workerId: "bad id!" })).statusCode).toBe(400);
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
