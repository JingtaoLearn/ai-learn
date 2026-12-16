import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createServer } from "../src/server/index.js";
import { STARTER_TEMPLATE_CODE } from "../src/builtins/strategies.js";

describe("Tank Arena REST API", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await createServer(":memory:");
  });

  afterAll(async () => {
    await app.close();
  });

  it("seeds built-in strategies and exposes unified interface spec", async () => {
    const health = await app.inject({ method: "GET", url: "/api/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json().strategies).toBe(4);

    const spec = await app.inject({ method: "GET", url: "/api/spec" });
    expect(spec.statusCode).toBe(200);
    expect(spec.json().version).toBe("v1");
  });

  it("rejects invalid strategy submissions with 422 and accepts valid versioned strategies", async () => {
    const bad = await app.inject({
      method: "POST",
      url: "/api/strategies",
      payload: {
        name: "BadBot",
        author: "Tester",
        code: `function decide() { return { drive: NaN, turn: 0, fire: false }; }`
      }
    });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().report.valid).toBe(false);

    const ok1 = await app.inject({
      method: "POST",
      url: "/api/strategies",
      payload: {
        name: "MyCustomBot",
        author: "Tester",
        description: "First version",
        code: STARTER_TEMPLATE_CODE
      }
    });
    expect(ok1.statusCode).toBe(201);
    expect(ok1.json().strategy.version).toBe(1);

    // Exact duplicate code returns 200 with duplicate=true
    const dup = await app.inject({
      method: "POST",
      url: "/api/strategies",
      payload: {
        name: "MyCustomBot",
        author: "Tester",
        code: STARTER_TEMPLATE_CODE
      }
    });
    expect(dup.statusCode).toBe(200);
    expect(dup.json().duplicate).toBe(true);

    // Updated code increments version to v2
    const ok2 = await app.inject({
      method: "POST",
      url: "/api/strategies",
      payload: {
        name: "MyCustomBot",
        author: "Tester",
        code: STARTER_TEMPLATE_CODE + "\n// v2 tweak\n"
      }
    });
    expect(ok2.statusCode).toBe(201);
    expect(ok2.json().strategy.version).toBe(2);

    // Custom strategy deletion succeeds without JSON body
    const del = await app.inject({
      method: "DELETE",
      url: `/api/strategies/${ok2.json().strategy.id}`
    });
    expect(del.statusCode).toBe(200);
    expect(del.json().ok).toBe(true);
  });

  it("runs a 1v1 match and a seat-swapped round-robin tournament", async () => {
    const matchRes = await app.inject({
      method: "POST",
      url: "/api/matches",
      payload: {
        strategyIds: ["builtin-ricochet-sniper", "builtin-target-dummy"],
        seed: 1234,
        maxTicks: 400
      }
    });
    expect(matchRes.statusCode).toBe(201);
    const body = matchRes.json();
    expect(body.replay.frames.length).toBeGreaterThan(2);
    expect(body.summary.seed).toBe(1234);

    const tourRes = await app.inject({
      method: "POST",
      url: "/api/tournaments",
      payload: {
        name: "Test Cup",
        strategyIds: ["builtin-ricochet-sniper", "builtin-chaser-bot"],
        mode: "1v1",
        seedCount: 1,
        baseSeed: 500,
        swapSeats: true
      }
    });
    expect(tourRes.statusCode).toBe(201);
    const tour = tourRes.json().tournament;
    expect(tour.totalMatches).toBe(2);
    expect(tour.standings.length).toBe(2);
  });
});
