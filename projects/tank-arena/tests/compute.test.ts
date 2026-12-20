import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { runMatch } from "../src/sandbox/runner.js";
import type { StrategyRecord } from "../src/shared/types.js";
import { ArenaDatabase } from "../src/server/db.js";
import { createServer } from "../src/server/index.js";
import { buildTournamentPlan, chunkLeaseTimeoutMs, LOCAL_WORKER_ID, TournamentCoordinator, type CoordinatorOptions } from "../src/server/compute.js";
import { chooseDynamicConcurrency } from "../src/server/scheduler.js";
import { matchHardTimeoutMs } from "../src/sandbox/matchPool.js";
import { RemoteComputeWorker } from "../src/worker/remoteWorker.js";

describe("Tournament execution and recovery", () => {
  const heartbeat = { workerId: "test-worker", hostname: "test", cores: 4, memoryMb: 4096, busy: false };
  let db: ArenaDatabase;
  let coordinator: TournamentCoordinator;
  let strategies: StrategyRecord[];

  beforeAll(async () => {
    db = new ArenaDatabase(":memory:");
    await db.seedBuiltins();
    strategies = [db.getStrategy("builtin-target-dummy")!, db.getStrategy("builtin-chaser-bot")!];
  });

  afterEach(() => {
    coordinator?.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  afterAll(() => db.close());

  function start(options: CoordinatorOptions = {}) {
    coordinator = new TournamentCoordinator(db, { heavyThreshold: 0, watchdogIntervalMs: 0, ...options });
    coordinator.recordHeartbeat(heartbeat);
  }

  function tournament(id: string, seeds = [101, 202]) {
    return { id, name: id, gameVariant: "classic" as const, mode: "1v1" as const, strategies, seeds, swapSeats: false };
  }

  async function report(planIndex: number, seed: number) {
    return { workerId: heartbeat.workerId, planIndex, mode: "1v1", ...(await runMatch(strategies, seed, 1)) };
  }

  it("replays only the unsaved match locally when the final remote write fails", async () => {
    start();
    const { id } = coordinator.enqueueTournament(tournament("write-failure"));
    coordinator.claimRemoteJob(heartbeat.workerId);
    coordinator.recordRemoteMatch(id, await report(0, 101));
    const savedId = db.getTournament(id)!.matchIds[0];
    const final = await report(1, 202);
    vi.spyOn(db, "saveMatch").mockImplementationOnce(() => { throw new Error("Write failed"); });
    expect(() => coordinator.recordRemoteMatch(id, final)).toThrow("Write failed");

    // The failed worker waits out its retry delay, so with no other worker the server runs the rest.
    const resumed = coordinator.completeRemoteJob(id, "Write failed", heartbeat.workerId);
    expect(resumed).toMatchObject({ computeTarget: "remote", workerId: LOCAL_WORKER_ID, completedMatches: 1, status: "running" });
    await vi.waitFor(() => expect(db.getTournament(id)?.status).toBe("completed"), { timeout: 10_000 });
    expect(db.listMatchesByTournament(id)).toMatchObject([
      { id: savedId, seed: 101, workerId: heartbeat.workerId },
      { seed: 202, workerId: LOCAL_WORKER_ID }
    ]);
    expect(db.getTournament(id)?.workerMatches).toEqual({ [heartbeat.workerId]: 1, [LOCAL_WORKER_ID]: 1 });
  });

  it("accepts completion only from the claimant and still records its late result once the chunk is back in the pool", async () => {
    start();
    const { id } = coordinator.enqueueTournament(tournament("early-complete", [101]));
    coordinator.claimRemoteJob(heartbeat.workerId);
    const late = await report(0, 101);
    coordinator.completeRemoteJob(id, undefined, "other-worker");
    coordinator.completeRemoteJob(id, "no claimant");
    expect(db.getTournament(id)).toMatchObject({ status: "running", workerId: heartbeat.workerId });

    // A clean hand-back returns the match to the pool; the worker can still serve, so nothing moves local.
    const returned = coordinator.completeRemoteJob(id, undefined, heartbeat.workerId);
    expect(returned).toMatchObject({ computeTarget: "remote", completedMatches: 0, activeWorkers: [] });
    expect(coordinator.recordRemoteMatch(id, late)).toMatchObject({ ok: true, recorded: true, leaseActive: false, done: true });
    expect(coordinator.recordRemoteMatch(id, late).ok).toBe(false);
    expect(db.getTournament(id)).toMatchObject({ status: "completed", completedMatches: 1, workerMatches: { [heartbeat.workerId]: 1 } });
    expect(coordinator.completeRemoteJob(id, "stale", heartbeat.workerId)).toEqual(db.getTournament(id));
  });

  it("counts only distinct reports for the claimed plan, including ordered seats", async () => {
    start();
    const { id } = coordinator.enqueueTournament(tournament("remote-reports"));
    const first = await report(0, 101);
    expect(coordinator.recordRemoteMatch(id, first).ok).toBe(false);
    coordinator.claimRemoteJob(heartbeat.workerId);
    const { replay } = first;
    for (const invalid of [
      { ...first, workerId: "other-worker" },
      { ...first, planIndex: 20 },
      { ...first, planIndex: 1 },
      { ...first, mode: "ffa-2" },
      { ...first, replay: { ...replay, variant: "tactical-fog" as const } },
      { ...first, replay: { ...replay, participants: [...replay.participants].reverse() } }
    ]) {
      expect(coordinator.recordRemoteMatch(id, invalid).ok).toBe(false);
    }
    coordinator.recordRemoteMatch(id, first);
    coordinator.recordRemoteMatch(id, first);
    expect(db.getTournament(id)).toMatchObject({ status: "running", completedMatches: 1 });
    expect(coordinator.recordRemoteMatch(id, await report(1, 202))).toMatchObject({ done: true, completedMatches: 2 });
    expect(db.listMatchesByTournament(id)).toHaveLength(2);
  });

  it("allows a full match but only new persisted results renew a busy worker's lease", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(0);
    start();
    const { id } = coordinator.enqueueTournament(tournament("stalled-worker"));
    coordinator.claimRemoteJob(heartbeat.workerId);
    const active = { ...heartbeat, busy: true, activeJobId: id };
    const first = await report(0, 101);
    const fullMatch = matchHardTimeoutMs();
    // A Classic duel: each seat may crash its match thread once, and each rerun restarts the hard timeout.
    const lease = chunkLeaseTimeoutMs("classic", 2);
    expect(lease).toBe(3 * matchHardTimeoutMs(undefined, 2) + 60_000);
    clock.mockReturnValue(fullMatch);
    coordinator.recordHeartbeat(active);
    coordinator.checkStaleRemoteJobs();
    expect(coordinator.recordRemoteMatch(id, first).ok).toBe(true);

    clock.mockReturnValue(fullMatch + lease - 1_000);
    coordinator.recordHeartbeat(active);
    coordinator.checkStaleRemoteJobs();
    expect(db.getTournament(id)).toMatchObject({ computeTarget: "remote", activeWorkers: [heartbeat.workerId] });

    // The stalled worker still heartbeats, but its chunk expires and it may not take the match back yet.
    clock.mockReturnValue(fullMatch + lease + 1_000);
    coordinator.recordHeartbeat(active);
    coordinator.recordRemoteMatch(id, first);
    coordinator.checkStaleRemoteJobs();
    expect(coordinator.getComputeStatus().remoteOnline).toBe(true);
    expect(db.getTournament(id)).toMatchObject({ workerId: LOCAL_WORKER_ID, activeWorkers: [LOCAL_WORKER_ID], completedMatches: 1 });
    expect(db.getTournament(id)?.errorMessage).toMatch(/test-worker made no progress/);
    clock.mockRestore();
    await vi.waitFor(() => expect(db.getTournament(id)?.status).toBe("completed"), { timeout: 10_000 });
  });

  it("uses a bounded local environment override when a CPU-only heavy job fails over", async () => {
    vi.stubEnv("LOCAL_TOURNAMENT_CONCURRENCY", "99");
    start({ heavyThreshold: 100, heavyCpuSecThreshold: 0.01 });
    const job = coordinator.enqueueTournament(tournament("cpu-heavy", [101]));
    expect(job.computeTarget).toBe("remote");
    coordinator.claimRemoteJob(heartbeat.workerId);
    const local = coordinator.completeRemoteJob(job.id, "Unavailable", heartbeat.workerId);
    expect(local).toMatchObject({ workerId: LOCAL_WORKER_ID, effectiveConcurrency: 8 });
    await vi.waitFor(() => expect(db.getTournament(job.id)?.status).toBe("completed"), { timeout: 10_000 });
  });

  it("resumes every interrupted job from its rows and fails one whose rows do not fit the plan", async () => {
    start();
    const partial = coordinator.enqueueTournament(tournament("duplicate-seed"));
    const full = coordinator.enqueueTournament(tournament("out-of-order"));
    for (let i = 0; i < 3; i++) db.saveTournament({ ...partial, id: `interrupted-${i}` });
    const first = await report(0, 101);
    db.saveMatch({ tournamentId: partial.id, ...first });
    db.saveMatch({ tournamentId: partial.id, ...first });
    db.saveMatch({ tournamentId: full.id, ...(await report(1, 202)) });
    db.saveMatch({ tournamentId: full.id, ...first });
    coordinator.close();

    start();
    coordinator.recoverInterruptedJobs();
    expect(db.getTournament(full.id)).toMatchObject({ status: "completed", completedMatches: 2 });
    const failed = db.getTournament(partial.id);
    expect(failed).toMatchObject({
      status: "failed", completedMatches: 2, errorMessage: "Persisted matches do not match the tournament plan."
    });
    expect(coordinator.completeRemoteJob(partial.id, undefined, heartbeat.workerId)).toEqual(failed);
    expect(db.listAllInterruptedTournaments().map((t) => t.id).sort()).toEqual(["interrupted-0", "interrupted-1", "interrupted-2"]);
    expect(db.getTournament("interrupted-0")?.errorMessage).toMatch(/^Resumed after a server restart with 0 of 2 /);
  });

  it("drains in-flight local games on failure without starting more or blocking the next tournament", async () => {
    start({ heavyThreshold: 100, heavyCpuSecThreshold: 999, localConcurrency: 2 });
    vi.spyOn(db, "saveMatch").mockImplementationOnce(() => { throw new Error("Disk full"); });
    const { id } = coordinator.enqueueTournament(tournament("failed-local", [101, 202, 303, 404]));
    const next = coordinator.enqueueTournament(tournament("next-local", [101]));

    await vi.waitFor(() => expect(db.getTournament(next.id)?.status).toBe("completed"), { timeout: 10_000 });
    const failed = db.getTournament(id);
    expect(failed).toMatchObject({ status: "failed", completedMatches: 1, errorMessage: "Disk full" });
    expect(db.listMatchesByTournament(id)).toHaveLength(1);
    expect(coordinator.completeRemoteJob(id, undefined, heartbeat.workerId)).toEqual(failed);
  });

  it("fails rather than running or claiming a smaller FFA when a strategy disappears", async () => {
    start({ heavyThreshold: 1, heavyCpuSecThreshold: 999 });
    const ffa = { mode: "ffa" as const, strategies: [...strategies, { ...strategies[0], id: "gone" }] };
    const local = coordinator.enqueueTournament({ ...tournament("local-ffa", [101]), ...ffa });
    const remote = coordinator.enqueueTournament({ ...tournament("remote-ffa"), ...ffa });

    expect(coordinator.claimRemoteJob(heartbeat.workerId).job).toBeNull();
    for (const { id } of [local, remote]) {
      await vi.waitFor(() => expect(db.getTournament(id)).toMatchObject({
        status: "failed", completedMatches: 0, errorMessage: expect.stringContaining("gone")
      }));
      expect(db.listMatchesByTournament(id)).toHaveLength(0);
    }
  });

  it("drains the other remote slot before reporting an error and never starts the next wave", async () => {
    start();
    coordinator.enqueueTournament(tournament("remote-drain", [101, 202, 303, 404]));
    const worker = new RemoteComputeWorker({ serverUrl: "memory://arena", workerId: heartbeat.workerId, concurrency: 2 });
    const events: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (String(url).endsWith("/claim")) return Response.json(coordinator.claimRemoteJob(heartbeat.workerId));
      if (String(url).endsWith("/match")) {
        events.push("match");
        if (events.length === 1) return Response.json({ error: "Write failed" }, { status: 500 });
      } else {
        events.push(`complete: ${JSON.parse(String(init?.body)).errorMessage}`);
      }
      return Response.json({ ok: true });
    });

    await worker.pollAndExecuteOnce();
    expect(events).toEqual(["match", "match", "complete: Write failed"]);
  });

  it("drains the current match on stop without dispatching the remaining games", async () => {
    start();
    const { id } = coordinator.enqueueTournament(tournament("stop-remote", [101, 202]));
    const worker = new RemoteComputeWorker({ serverUrl: "memory://arena", workerId: heartbeat.workerId, concurrency: 1 });
    const reports: number[] = [];
    let remoteMatchId: string | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (String(url).endsWith("/claim")) return Response.json(coordinator.claimRemoteJob(heartbeat.workerId));
      const body = JSON.parse(String(init?.body));
      if (String(url).endsWith("/match")) {
        worker.stop();
        reports.push(body.planIndex);
        const result = coordinator.recordRemoteMatch(id, body);
        remoteMatchId = db.getTournament(id)?.matchIds[0];
        return Response.json(result);
      }
      return Response.json(coordinator.completeRemoteJob(id, body.errorMessage, body.workerId));
    });
    await worker.pollAndExecuteOnce();
    expect(reports).toEqual([0]);
    expect(await worker.pollAndExecuteOnce()).toBe(false);
    expect(remoteMatchId).toBeTruthy();
    await vi.waitFor(() => expect(db.getTournament(id)).toMatchObject({
      status: "completed", completedMatches: 2, workerMatches: { [heartbeat.workerId]: 1, [LOCAL_WORKER_ID]: 1 }
    }), { timeout: 10_000 });
    expect(db.listMatchesByTournament(id)).toMatchObject([{ id: remoteMatchId, seed: 101 }, { seed: 202 }]);
  });

  it("reports an incomplete FFA roster instead of submitting a reduced game from the worker", async () => {
    const worker = new RemoteComputeWorker({ serverUrl: "memory://arena", workerId: heartbeat.workerId });
    const reports: unknown[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (String(url).endsWith("/claim")) {
        const ids = [...strategies.map((s) => s.id), "gone"];
        const remainingItems = buildTournamentPlan("ffa", ids, [101], false);
        return Response.json({ job: { tournamentId: "bad-ffa", name: "FFA", strategies, remainingItems } });
      }
      const { workerId, errorMessage } = JSON.parse(String(init?.body));
      reports.push({ workerId, errorMessage });
      return Response.json({ ok: true });
    });

    await worker.pollAndExecuteOnce();
    expect(reports).toEqual([{ workerId: heartbeat.workerId, errorMessage: expect.stringContaining("gone") }]);
  });

  it("rejects both the in-flight and queued matches when the compiled worker pool closes", async () => {
    // Source imports under Vitest use the in-process fallback, not the worker thread.
    const outDir = `dist/pool-test-${crypto.randomUUID()}`;
    const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
    try {
      execFileSync(process.execPath, [tsc, "-p", "tsconfig.json", "--noCheck", "--outDir", outDir]);
      const url = new URL(`../${outDir}/sandbox/matchPool.js`, import.meta.url);
      const { MatchWorkerPool } = await import(/* @vite-ignore */ url.href);
      const pool = new MatchWorkerPool(1);
      const pending = Promise.allSettled([pool.runMatch(strategies, 101), pool.runMatch(strategies, 202)]);
      await pool.close();
      expect(await Promise.race([pending, Promise.resolve("still pending")])).toMatchObject([
        { status: "rejected", reason: { message: expect.stringMatching(/closed/i) } },
        { status: "rejected", reason: { message: expect.stringMatching(/closed/i) } }
      ]);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});

describe("Async Tournament Routing, Wave-First Plan & Remote Workers", () => {
  let app: FastifyInstance;
  let baseUrl = "";
  const token = "test-worker-token".padEnd(32, "-");

  beforeAll(async () => {
    // Worker routes exist only with a configured token.
    vi.stubEnv("COMPUTE_WORKER_TOKEN", token);
    // Use low heavyThreshold=2 and high heavyCpuSecThreshold=999 to cleanly test count routing
    app = await createServer(":memory:", {
      heavyThreshold: 2,
      heavyCpuSecThreshold: 999,
      localConcurrency: 2,
      workerOnlineTtlMs: 30_000,
      remoteLeaseTimeoutMs: 60_000,
      watchdogIntervalMs: 0,
      // The in-process worker reports this host's platform, which need not be Linux.
      allowUncalibratedWorkers: true
    });
    vi.unstubAllEnvs();
    baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  });

  afterAll(async () => {
    await app.close();
  });

  it("orders 1v1 tournament plans wave-first by seed before repeating pairs", () => {
    const plan = buildTournamentPlan("1v1", ["A", "B", "C"], [101, 202], true);
    // 3 pairs * 2 seeds * 2 seats = 12 matches
    expect(plan.length).toBe(12);
    // First 3 matches must all be seed 101 covering all 3 distinct pairs (Wave 1)
    expect(plan.slice(0, 3).map((m) => m.seed)).toEqual([101, 101, 101]);
    expect(plan.slice(0, 3).map((m) => m.strategyIds.join("-"))).toEqual(["A-B", "A-C", "B-C"]);
    // Next 3 matches are seed 101 swapped seats (Wave 2)
    expect(plan.slice(3, 6).map((m) => m.strategyIds.join("-"))).toEqual(["B-A", "C-A", "C-B"]);
    // Seed 202 starts only at index 6
    expect(plan[6].seed).toBe(202);
  });

  it("chooses dynamic concurrency conservatively on busy primary server and adaptively on compute nodes", () => {
    const busyLocal = chooseDynamicConcurrency({
      cores: 2,
      loadAvg1m: 1.8,
      maxBotAvgTickMs: 2.0,
      tanksPerMatch: 2,
      isPrimaryServer: true
    });
    expect(busyLocal.concurrency).toBe(1);

    const idleFengHeavy = chooseDynamicConcurrency({
      cores: 4,
      loadAvg1m: 0.4,
      maxBotAvgTickMs: 1.8,
      tanksPerMatch: 2,
      isPrimaryServer: false
    });
    expect(idleFengHeavy.concurrency).toBe(3);

    const idleFengLight = chooseDynamicConcurrency({
      cores: 4,
      loadAvg1m: 0.3,
      maxBotAvgTickMs: 0.5,
      tanksPerMatch: 2,
      isPrimaryServer: false
    });
    expect(idleFengLight.concurrency).toBe(4);

    // A large workstation may be set above the web server's cap of 8, but not above its cores.
    const workstation = { cores: 16, loadAvg1m: 0, maxBotAvgTickMs: 1, tanksPerMatch: 2, isPrimaryServer: false };
    expect(chooseDynamicConcurrency({ ...workstation, overrideConcurrency: 12 }).concurrency).toBe(12);
    expect(chooseDynamicConcurrency({ ...workstation, overrideConcurrency: 40 }).concurrency).toBe(16);
  });

  it("keeps light tournaments local even when a worker is online, and offloads heavy tournaments to remote workers", async () => {
    const worker = new RemoteComputeWorker({
      serverUrl: baseUrl,
      workerId: "feng-learn",
      concurrency: 2,
      token
    });

    // 1. Worker sends heartbeat -> server marks remoteOnline=true
    await worker.sendHeartbeat();
    const statusRes = await app.inject({ method: "GET", url: "/api/compute/status" });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json().remoteOnline).toBe(true);
    expect(statusRes.json().heavyThreshold).toBe(2);

    // 2. Light tournament (2 matches <= threshold 2) MUST stay local
    const lightRes = await app.inject({
      method: "POST",
      url: "/api/tournaments",
      payload: {
        name: "Light Local Cup",
        strategyIds: ["builtin-target-dummy", "builtin-chaser-bot"],
        mode: "1v1",
        seedCount: 1,
        baseSeed: 700,
        swapSeats: true
      }
    });
    expect(lightRes.statusCode).toBe(202);
    expect(lightRes.json().tournament.totalMatches).toBe(2);
    expect(lightRes.json().tournament.computeTarget).toBe("local");

    // 3. Heavy tournament (4 matches > threshold 2) MUST route to the remote workers
    const heavyRes = await app.inject({
      method: "POST",
      url: "/api/tournaments",
      payload: {
        name: "Heavy Remote Cup",
        strategyIds: ["builtin-target-dummy", "builtin-chaser-bot"],
        mode: "1v1",
        seedCount: 2,
        baseSeed: 800,
        swapSeats: true
      }
    });
    expect(heavyRes.statusCode).toBe(202);
    const heavyTour = heavyRes.json().tournament;
    expect(heavyTour.totalMatches).toBe(4);
    expect(heavyTour.computeTarget).toBe("remote");
    expect(heavyTour.routingReason).toContain("remote workers feng-learn (2 slots)");
    expect(heavyTour.status).toBe("queued");

    // 4. Remote worker leases and completes the heavy tournament end-to-end
    const worked = await worker.leaseAndRunOnce();
    expect(worked).toBe(true);

    const detail = await app.inject({ method: "GET", url: `/api/tournaments/${heavyTour.id}` });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().tournament.status).toBe("completed");
    expect(detail.json().tournament.completedMatches).toBe(4);
    expect(detail.json().tournament.workerId).toBe("feng-learn");
    expect(detail.json().matches.length).toBe(4);
  });
});
