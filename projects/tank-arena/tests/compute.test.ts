import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createServer } from "../src/server/index.js";
import { RemoteComputeWorker } from "../src/worker/remoteWorker.js";

describe("Async Tournament Routing & Remote Feng Worker", () => {
  let app: FastifyInstance;
  let baseUrl = "";

  beforeAll(async () => {
    // Use low heavyThreshold=2 so we can test light (<=2) vs heavy (>2) routing fast
    app = await createServer(":memory:", {
      heavyThreshold: 2,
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
