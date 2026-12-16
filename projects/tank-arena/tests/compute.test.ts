import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createServer } from "../src/server/index.js";
import { buildTournamentPlan } from "../src/server/compute.js";
import { chooseDynamicConcurrency } from "../src/server/scheduler.js";
import { RemoteComputeWorker } from "../src/worker/remoteWorker.js";

describe("Async Tournament Routing, Wave-First Plan & Remote Feng Worker", () => {
  let app: FastifyInstance;
  let baseUrl = "";

  beforeAll(async () => {
    // Use low heavyThreshold=2 and high heavyCpuSecThreshold=999 to cleanly test count routing
    app = await createServer(":memory:", {
      heavyThreshold: 2,
      heavyCpuSecThreshold: 999,
      localConcurrency: 2,
      workerOnlineTtlMs: 30_000,
      remoteLeaseTimeoutMs: 60_000,
      watchdogIntervalMs: 0
    });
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
  });

  it("keeps light tournaments local even when feng-learn is online, and offloads heavy tournaments to feng-learn", async () => {
    const worker = new RemoteComputeWorker({
      serverUrl: baseUrl,
      workerId: "feng-learn",
      concurrency: 2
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

    // 3. Heavy tournament (4 matches > threshold 2) MUST route to feng-learn
    const heavyRes = await app.inject({
      method: "POST",
      url: "/api/tournaments",
      payload: {
        name: "Heavy Feng Cup",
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
    expect(heavyTour.computeTarget).toBe("feng-learn");
    expect(heavyTour.status).toBe("queued");

    // 4. Remote worker claims and completes the heavy tournament end-to-end
    const worked = await worker.pollAndExecuteOnce();
    expect(worked).toBe(true);

    const detail = await app.inject({ method: "GET", url: `/api/tournaments/${heavyTour.id}` });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().tournament.status).toBe("completed");
    expect(detail.json().tournament.completedMatches).toBe(4);
    expect(detail.json().tournament.workerId).toBe("feng-learn");
    expect(detail.json().matches.length).toBe(4);
  });
});
