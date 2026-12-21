import zlib from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { createTacticalSimulation } from "../src/engine/tacticalArena.js";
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
    const sim = createTacticalSimulation(42);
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
    const sim = createTacticalSimulation(77);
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

    const sim = createTacticalSimulation(99);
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
      // As JSON, like the response it is compared with, where -0 reads as 0.
      expect(JSON.parse(JSON.stringify(hydrated.tacticalFrames))).toEqual(matchJson.replay.tacticalFrames);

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

  describe("what each team sees, recorded per frame", () => {
    const actions = (tick: number, ids: number[], turn: number) =>
      Object.fromEntries(ids.map((id) => [String(id), { drive: 1, turn, turretTurn: 0.3, fire: tick % 7 === 0 }]));

    it("records exactly the enemy tanks and shells each team's strategy sees, by their real ids", () => {
      // The squads start within sight of each other in the middle of the maze, with its walls, bushes and smoke.
      const sim = createTacticalSimulation(4242, TACTICAL_RULES);
      [[405, 315], [405, 405], [675, 315], [675, 405]].forEach(([x, y], id) => Object.assign(sim.tanks[id], { x, y }));
      let tanks = 0;
      let shells = 0;
      for (let tick = 0; tick < 400 && !sim.done; tick++) {
        const frame = sim.step([actions(tick, [0, 1], 0.15), actions(tick, [2, 3], -0.15)]);
        // A state numbers shells per team, so match each recorded shell by its position.
        const shellAt = new Map(frame.shells.map((s) => [s.id, [s.x, s.y]]));
        for (const team of [0, 1]) {
          const st = sim.buildStateForTeam(team);
          expect(frame.spotted![team]).toEqual(st.visibleEnemies.map((e) => e.id));
          expect(frame.spottedShells![team].map((id) => shellAt.get(id))).toEqual(
            st.visibleShells.filter((s) => s.ownerTeam !== team).map((s) => [Number(s.x.toFixed(1)), Number(s.y.toFixed(1))])
          );
          tanks += frame.spotted![team].length;
          shells += frame.spottedShells![team].length;
        }
      }
      expect(tanks).toBeGreaterThan(0);
      expect(shells).toBeGreaterThan(0);
    });

    it("differs from the visible cells for an enemy in a bush or one that just fired", () => {
      const sim = createTacticalSimulation(101, TACTICAL_RULES);
      sim.arena.walls.length = 0;
      sim.arena.bushes.length = 0;
      for (const t of sim.tanks) t.alive = t.id === 0 || t.id === 2;
      Object.assign(sim.tanks[0], { x: 135, y: 315 });
      const cell = (t: { x: number; y: number }) => Math.floor(t.y / 90) * 12 + Math.floor(t.x / 90);
      // 270 px away in a bush: its cell is in sight, but a bush hides a tank beyond 180 px.
      sim.arena.bushes.push({ id: 99, x: 405, y: 315, radius: 34 });
      Object.assign(sim.tanks[2], { x: 405, y: 315 });
      let frame = sim.step([null, null]);
      expect(frame.spotted![0]).toEqual([]);
      expect(frame.visibleCells[0]).toContain(cell(sim.tanks[2]));
      // 450 px away, just fired: seen within 540 px for 2 s, though its cell is out of sight.
      Object.assign(sim.tanks[2], { x: 585, y: 315, muzzleRevealUntilTick: sim.tick + 40 });
      frame = sim.step([null, null]);
      expect(frame.spotted![0]).toEqual([2]);
      expect(frame.visibleCells[0]).not.toContain(cell(sim.tanks[2]));
    });
  });

  describe("wreck smoke sight (rules revision 2)", () => {
    // Two observers 150px apart in open ground; other tanks dead so only this pair matters.
    const open = (revision?: number) => {
      const sim = createTacticalSimulation(101, TACTICAL_RULES, revision);
      sim.arena.walls.length = 0;
      sim.arena.bushes.length = 0;
      for (const t of sim.tanks) {
        t.alive = t.id === 0 || t.id === 2;
        t.inBush = false;
      }
      Object.assign(sim.tanks[0], { x: 300, y: 300 });
      Object.assign(sim.tanks[2], { x: 450, y: 300 });
      return sim;
    };
    const smoke = (id: number, x: number, y: number) => ({ id, x, y, radius: TACTICAL_RULES.wreckSmokeRadius, ttl: 10 });
    const seen = (sim: TacticalFogSimulation) =>
      [0, 1].map((team) => {
        const st = sim.buildStateForTeam(team);
        return [st.visibleEnemies.length, st.visibleSmokes.length];
      });

    it("blocks sight symmetrically, including from inside a cloud, and never hides the cloud itself", () => {
      const cases: Array<[string, Array<ReturnType<typeof smoke>>, number[][]]> = [
        ["no smoke", [], [[1, 0], [1, 0]]],
        ["midpoint", [smoke(1, 375, 300)], [[0, 1], [0, 1]]],
        ["contains observer 0", [smoke(1, 300, 300)], [[0, 1], [0, 1]]],
        ["contains observer 1", [smoke(1, 450, 300)], [[0, 1], [0, 1]]],
        ["overlapping clouds", [smoke(1, 360, 300), smoke(2, 400, 300)], [[0, 2], [0, 2]]]
      ];
      for (const [name, smokes, expected] of cases) {
        const sim = open();
        sim.smokes = smokes;
        expect(seen(sim), name).toEqual(expected);
      }
    });

    it("shows a cloud when any part is in range and walls do not hide both its nearest point and center", () => {
      const sim = open();
      const reach = TACTICAL_RULES.visionRadius + TACTICAL_RULES.wreckSmokeRadius;
      sim.smokes = [smoke(1, 300 - reach + 1, 300), smoke(2, 300, 300 - reach - 1)];
      expect(sim.buildStateForTeam(0).visibleSmokes.map((s) => [s.x, s.y])).toEqual([[300 - reach + 1, 300]]);

      sim.arena.walls.push({ x1: 200, y1: 400, x2: 400, y2: 400 });
      sim.smokes = [smoke(3, 300, 500), smoke(4, 300, 420)];
      // The cloud at y 500 is fully behind the wall; the one at y 420 spills over it toward the observer.
      expect(sim.buildStateForTeam(0).visibleSmokes.map((s) => [s.x, s.y])).toEqual([[300, 420]]);
    });

    it("numbers shells and clouds per team as it first sees them, hides who fired an enemy shell and keeps real ids in frames", () => {
      const sim = open();
      const shell = (id: number, ownerId: number, x: number, y: number) =>
        ({ id, ownerId, ownerTeam: ownerId < 2 ? 0 : 1, x, y, vx: 0, vy: 0, bouncesLeft: 3, bouncesUsed: 0, ttl: 5, age: 1 });
      const ids = (team: number) => sim.buildStateForTeam(team).visibleShells.map((s) => [s.id, s.ownerId, s.ownerTeam]);
      // Team 1 fired shells 1 and 2 far from team 0, then team 0 fired shell 3 beside its tank.
      sim.shells = [shell(1, 2, 1000, 650), shell(2, 2, 1000, 600), shell(3, 0, 320, 300)];
      expect(ids(0)).toEqual([[1, 0, 0]]);
      sim.shells[1].x = 340;
      expect(ids(0)).toEqual([[2, -1, 1], [1, 0, 0]]);
      expect(ids(1)).toEqual([[1, 2, 1], [2, 2, 1], [3, -1, 0]]);
      expect(ids(0)).toEqual([[2, -1, 1], [1, 0, 0]]);
      const frame = sim.captureFrame();
      expect(frame.shells.map((s) => s.id)).toEqual([1, 2, 3]);
      expect(frame.spottedShells).toEqual([[2], [3]]);

      // A kill out of team 0's sight left cloud 7 before cloud 8.
      sim.smokes = [smoke(7, 1000, 650), smoke(8, 375, 300)];
      expect(sim.buildStateForTeam(0).visibleSmokes.map((s) => s.id)).toEqual([1]);
      expect(sim.captureFrame().smokes.map((s) => s.id)).toEqual([7, 8]);
    });

    it("keeps revision 1 sight for replays recorded before symmetric smoke", () => {
      const sim = open(1);
      sim.smokes = [smoke(1, 300, 300)];
      expect(seen(sim)).toEqual([[1, 1], [0, 0]]);
    });

    it("hydrates old tapes with their recorded sight rules without changing match physics", () => {
      // This pairing leaves wreck smoke on the field mid-match.
      const bots = [BUILTIN_TACTICAL_STRATEGIES[0], BUILTIN_TACTICAL_STRATEGIES[2]].map((spec) => ({
        id: spec.id, name: spec.name, code: spec.code, codeHash: spec.id
      })) as Parameters<typeof executeTacticalMatchInProcess>[0];
      // A fixed CPU clock keeps thinking stalls, and so the match, deterministic.
      let cpuUs = 0;
      const clock = vi.spyOn(process, "threadCpuUsage").mockImplementation(() => ({ user: (cpuUs += 100), system: 0 }));
      const { replay } = (() => {
        try {
          return executeTacticalMatchInProcess(bots, 101);
        } finally {
          clock.mockRestore();
        }
      })();
      expect(replay.tacticalRulesRevision).toBe(2);
      expect(hydrateMatchReplay(compactReplayForStorage(replay)).tacticalFrames).toEqual(replay.tacticalFrames);

      const { tacticalRulesRevision: _rev, ...legacy } = compactReplayForStorage(replay);
      const old = hydrateMatchReplay(legacy).tacticalFrames!;
      const physics = (f: (typeof old)[number]) => ({
        tanks: f.tanks,
        shells: f.shells,
        events: f.events.filter((e) => e.type !== "fault")
      });
      expect(old.map(physics)).toEqual(replay.tacticalFrames!.map(physics));
      const sight = (f: (typeof old)[number]) => JSON.stringify([f.visibleCells, f.soundPings]);
      expect(old.some((f, i) => sight(f) !== sight(replay.tacticalFrames![i]))).toBe(true);
    });
  });
});
