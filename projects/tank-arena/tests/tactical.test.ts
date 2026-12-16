import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import { TACTICAL_RULES, TacticalFogSimulation, classifyArmorArc } from "../src/engine/tacticalFog.js";
import { compactReplayForStorage, hydrateMatchReplay } from "../src/engine/hydrateReplay.js";
import {
  BUILTIN_TACTICAL_STRATEGIES,
  TACTICAL_STARTER_TEMPLATE_CODE
} from "../src/builtins/tacticalStrategies.js";
import { executeTacticalMatchInProcess, validateTacticalStrategyCode } from "../src/sandbox/tacticalRunner.js";
import { createServer } from "../src/server/index.js";

describe("Tactical Fog 2v2 Realistic Physics Engine", () => {
  it("hides full map at tick 0 and permanently shares explored cells across squad", () => {
    const sim = new TacticalFogSimulation(42);
    const s0 = sim.buildStateForTeam(0);

    // At tick 0, team 0 must NOT know all 96 cells or all walls!
    expect(s0.map.exploredCells.length).toBeGreaterThan(0);
    expect(s0.map.exploredCells.length).toBeLessThan(96);
    expect(s0.map.discoveredWalls.length).toBeLessThan(sim.arena.walls.length);

    const initialExplored = new Set(s0.map.exploredCells);

    // Drive forward for 40 ticks -> exploredCells must never shrink (permanent storage)
    for (let i = 0; i < 40; i++) {
      sim.step([
        {
          "0": { drive: 1, turn: 0.1, turretTurn: 0.3, fire: false },
          "1": { drive: 1, turn: -0.1, turretTurn: -0.2, fire: false }
        },
        {
          "2": { drive: 0, turn: 0, turretTurn: 0, fire: false },
          "3": { drive: 0, turn: 0, turretTurn: 0, fire: false }
        }
      ]);
    }
    const s40 = sim.buildStateForTeam(0);
    for (const c of initialExplored) {
      expect(s40.map.exploredCells).toContain(c);
    }
    expect(s40.map.exploredCells.length).toBeGreaterThanOrEqual(initialExplored.size);
  });

  it("enforces independent per-tank ammo and stationary-only depot reload (moving cancels reload)", () => {
    const sim = new TacticalFogSimulation(77);
    const depot0 = sim.arena.depots[0];
    const t0 = sim.tanks[0];
    const t1 = sim.tanks[1];

    // Place tank 0 inside depot with reduced ammo; tank 1 elsewhere with full ammo
    t0.x = depot0.x;
    t0.y = depot0.y;
    t0.ammo = 10;
    t1.ammo = 24;

    // Remain stationary for 20 ticks (< 30 required for 1.5s) -> reload in progress, not yet +1
    for (let i = 0; i < 20; i++) {
      sim.step([{ "0": { drive: 0, turn: 0, turretTurn: 0, fire: false }, "1": { drive: 0, turn: 0, turretTurn: 0, fire: false } }, null]);
    }
    expect(t0.ammo).toBe(10);
    expect(t0.reloadTicks).toBe(20);

    // Move slightly -> reload MUST reset to 0 immediately!
    sim.step([{ "0": { drive: 0.5, turn: 0, turretTurn: 0, fire: false }, "1": { drive: 0, turn: 0, turretTurn: 0, fire: false } }, null]);
    expect(t0.reloadTicks).toBe(0);

    // Re-center in depot and remain strictly stationary for 30 ticks (1.5s) -> +1 shell for t0 only!
    t0.x = depot0.x;
    t0.y = depot0.y;
    for (let i = 0; i < 30; i++) {
      sim.step([{ "0": { drive: 0, turn: 0, turretTurn: 0, fire: false }, "1": { drive: 0, turn: 0, turretTurn: 0, fire: false } }, null]);
    }
    expect(t0.ammo).toBe(11);
    expect(t1.ammo).toBe(24); // Independent per tank, never shared
  });

  it("classifies directional armor arcs accurately and applies mutual arc-based ramming damage", () => {
    expect(classifyArmorArc(0, 0)).toBe("front");
    expect(classifyArmorArc(0, Math.PI / 2)).toBe("side");
    expect(classifyArmorArc(0, Math.PI)).toBe("rear");

    const sim = new TacticalFogSimulation(99);
    // Position tank 0 facing east (hullAngle = 0) charging directly into tank 2's SIDE (hullAngle = PI/2)!
    const a = sim.tanks[0];
    const b = sim.tanks[2];
    a.x = 400;
    a.y = 300;
    a.hullAngle = 0;
    b.x = 429; // just outside 2*14=28
    b.y = 300;
    b.hullAngle = Math.PI / 2;

    const frame = sim.step([
      { "0": { drive: 1, turn: 0, turretTurn: 0, fire: false }, "1": { drive: 0, turn: 0, turretTurn: 0, fire: false } },
      { "2": { drive: 0, turn: 0, turretTurn: 0, fire: false }, "3": { drive: 0, turn: 0, turretTurn: 0, fire: false } }
    ]);

    const ramEv = frame.events.find((e) => e.type === "ram");
    expect(ramEv).toBeDefined();
    if (ramEv && ramEv.type === "ram") {
      expect(ramEv.arcA).toBe("front");
      expect(ramEv.dmgA).toBe(1);
      expect(ramEv.arcB).toBe("side");
      expect(ramEv.dmgB).toBe(2);
    }
    expect(a.hp).toBe(2);
    expect(b.hp).toBe(1);
  });

  it("validates starter template and built-in tactical squads and runs a full 2v2 fog match", async () => {
    const starterRep = await validateTacticalStrategyCode(TACTICAL_STARTER_TEMPLATE_CODE);
    expect(starterRep.valid).toBe(true);

    for (const spec of BUILTIN_TACTICAL_STRATEGIES) {
      const rep = await validateTacticalStrategyCode(spec.code);
      expect(rep.valid, `${spec.name} should pass validation`).toBe(true);
    }

    const mkStrat = (spec: (typeof BUILTIN_TACTICAL_STRATEGIES)[number]) => ({
      id: spec.id,
      envId: "public",
      gameVariant: "tactical-fog" as const,
      name: spec.name,
      model: "builtin",
      author: spec.author,
      agentHarness: "builtin",
      promptVersion: "builtin",
      version: "20261216-000000",
      parentStrategyId: null,
      iterationRound: 1,
      basedOnTournamentId: null,
      iterationNotes: "",
      description: spec.description,
      code: spec.code,
      codeHash: spec.id,
      isBuiltin: true,
      validation: starterRep,
      createdAt: new Date().toISOString()
    });

    const { replay } = executeTacticalMatchInProcess(
      [mkStrat(BUILTIN_TACTICAL_STRATEGIES[2]), mkStrat(BUILTIN_TACTICAL_STRATEGIES[1])],
      101,
      400
    );
    expect(replay.variant).toBe("tactical-fog");
    expect(replay.tacticalFrames && replay.tacticalFrames.length).toBeGreaterThan(10);
    expect(replay.tacticalRules?.maxAmmo).toBe(TACTICAL_RULES.maxAmmo);
  });

  it("isolates classic and tactical-fog variants across REST API endpoints", async () => {
    const app = await createServer(":memory:");
    try {
      const classicRes = await app.inject({ method: "GET", url: "/api/strategies?variant=classic" });
      expect(classicRes.statusCode).toBe(200);
      const classicList = classicRes.json().strategies;
      expect(classicList.length).toBe(4);
      expect(classicList.every((s: { gameVariant: string }) => s.gameVariant === "classic")).toBe(true);

      const tacRes = await app.inject({ method: "GET", url: "/api/strategies?variant=tactical-fog" });
      expect(tacRes.statusCode).toBe(200);
      const tacList = tacRes.json().strategies;
      expect(tacList.length).toBe(3);
      expect(tacList.every((s: { gameVariant: string }) => s.gameVariant === "tactical-fog")).toBe(true);

      const llmsTac = await app.inject({ method: "GET", url: "/llms-tactical.txt" });
      expect(llmsTac.statusCode).toBe(200);
      expect(llmsTac.body).toContain("decideSquad");

      const matchRes = await app.inject({
        method: "POST",
        url: "/api/matches",
        payload: { strategyIds: [tacList[0].id, tacList[1].id], seed: 101, maxTicks: 300 }
      });
      expect(matchRes.statusCode).toBe(201);
      const matchJson = matchRes.json();
      expect(matchJson.summary.gameVariant).toBe("tactical-fog");
      expect(matchJson.replay.variant).toBe("tactical-fog");
      expect(matchJson.replay.tacticalFrames.length).toBeGreaterThan(5);

      // Path-scoped /api/games/:variant/* endpoints
      const gamesRes = await app.inject({ method: "GET", url: "/api/games" });
      expect(gamesRes.statusCode).toBe(200);
      expect(gamesRes.json().variants.map((v: { id: string }) => v.id)).toEqual(["classic", "tactical-fog"]);

      const scopedTac = await app.inject({ method: "GET", url: "/api/games/tactical-fog/strategies" });
      expect(scopedTac.statusCode).toBe(200);
      expect(scopedTac.json().strategies.length).toBe(3);

      const scopedLlms = await app.inject({ method: "GET", url: "/api/games/tactical-fog/llms.txt" });
      expect(scopedLlms.statusCode).toBe(200);
      expect(scopedLlms.body).toContain("decideSquad");

      // Cross-variant guard on sparring opponents
      const badSpar = await app.inject({
        method: "POST",
        url: "/api/strategies/sparring",
        payload: {
          gameVariant: "tactical-fog",
          code: TACTICAL_STARTER_TEMPLATE_CODE,
          opponentIds: [classicList[0].id]
        }
      });
      expect(badSpar.statusCode).toBe(400);

      // Cross-variant guard on parentStrategyId
      const badParent = await app.inject({
        method: "POST",
        url: "/api/strategies",
        payload: {
          gameVariant: "tactical-fog",
          name: "CrossCheck-01",
          model: "test-model",
          promptVersion: "manual",
          parentStrategyId: classicList[0].id,
          code: TACTICAL_STARTER_TEMPLATE_CODE
        }
      });
      expect(badParent.statusCode).toBe(400);

      // Compact action-tape storage & bit-for-bit deterministic frontend re-hydration!
      const compactRes = await app.inject({
        method: "GET",
        url: `/api/matches/${matchJson.summary.id}?compact=1`
      });
      expect(compactRes.statusCode).toBe(200);
      const compactPayload = compactRes.json();
      expect(compactPayload.replay.actionTape?.variant).toBe("tactical-fog");
      expect(compactPayload.replay.tacticalFrames.length).toBe(0);

      // Re-hydrate from compact action tape and verify bit-for-bit equality with full server simulation!
      const hydrated = hydrateMatchReplay(compactPayload.replay);
      expect(hydrated.tacticalFrames?.length).toBe(matchJson.replay.tacticalFrames.length);
      expect(hydrated.tacticalFrames).toEqual(matchJson.replay.tacticalFrames);

      // Verify compact action tape is dramatically smaller than full frame snapshots
      const fullBytes = JSON.stringify(matchJson.replay).length;
      const compactBytes = JSON.stringify(compactReplayForStorage(matchJson.replay)).length;
      expect(compactBytes).toBeLessThan(fullBytes * 0.25);

      // Gzip compression on GET /api/matches/:id
      const gzRes = await app.inject({
        method: "GET",
        url: `/api/matches/${matchJson.summary.id}`,
        headers: { "accept-encoding": "gzip" }
      });
      expect(gzRes.statusCode).toBe(200);
      expect(gzRes.headers["content-encoding"]).toBe("gzip");
      const decoded = JSON.parse(zlib.gunzipSync(gzRes.rawPayload).toString("utf8"));
      expect(decoded.summary.id).toBe(matchJson.summary.id);
      expect(decoded.replay.variant).toBe("tactical-fog");
      expect(decoded.replay.tacticalFrames.length).toBe(matchJson.replay.tacticalFrames.length);
    } finally {
      await app.close();
    }
  });
});
