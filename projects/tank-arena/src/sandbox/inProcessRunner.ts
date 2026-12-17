import vm from "node:vm";
import type {
  ClassicActionTape,
  MatchEvent,
  MatchParticipant,
  MatchReplay,
  StrategyAction,
  StrategyRecord
} from "../shared/types.js";
import { DEFAULT_RULES, TankSimulation } from "../engine/index.js";
import { TICK_TIMEOUT_MS } from "./validator.js";
import { createIsolatedRealm, runDecideInRealm, runInitInRealm } from "./isolatedRealm.js";

const MAX_STRIKES = 3;
const INIT_TIMEOUT_MS = 120;
const MAX_SCRIPT_CACHE = 64;

function getOrCompileScript(codeHash: string, code: string, cache: Map<string, vm.Script>): vm.Script {
  const cached = cache.get(codeHash);
  if (cached) {
    cache.delete(codeHash);
    cache.set(codeHash, cached);
    return cached;
  }

  const wrapper = `
    "use strict";
    (() => {
      const exports = {};
      const module = { exports };
      ${code}
      if (typeof decide === "function") __decideFn = decide;
      else if (typeof module.exports === "function") __decideFn = module.exports;
      else if (module.exports && typeof module.exports.decide === "function") __decideFn = module.exports.decide;
      else if (typeof exports.decide === "function") __decideFn = exports.decide;

      if (typeof init === "function") __initFn = init;
      else if (module.exports && typeof module.exports.init === "function") __initFn = module.exports.init;
      else if (typeof exports.init === "function") __initFn = exports.init;
    })();
    JSON.stringify({ hasDecide: typeof __decideFn === "function", hasInit: typeof __initFn === "function" });
  `;

  const script = new vm.Script(wrapper, { filename: `strategy-${codeHash.slice(0, 8)}.js` });
  cache.set(codeHash, script);
  if (cache.size > MAX_SCRIPT_CACHE) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  return script;
}

const defaultScriptCache = new Map<string, vm.Script>();

/**
 * Executes a complete deterministic Classic Ricochet match inside strictly isolated VM Realms
 * (zero host-realm object references; JSON-serialized boundary).
 */
export function executeMatchInProcess(
  strategies: StrategyRecord[],
  seed: number,
  maxTicks = DEFAULT_RULES.maxTicks,
  scriptCache: Map<string, vm.Script> = defaultScriptCache
): { replay: MatchReplay; durationMs: number } {
  const started = performance.now();
  const sim = new TankSimulation(
    seed,
    strategies.map((s) => ({ strategyId: s.id, name: s.name })),
    { ...DEFAULT_RULES, maxTicks }
  );

  const arenaPayload = {
    width: sim.arena.width,
    height: sim.arena.height,
    cols: sim.arena.cols,
    rows: sim.arena.rows,
    cellSize: sim.arena.cellSize,
    walls: sim.arena.walls
  };
  const rulesPayload = {
    dt: sim.rules.dt,
    maxTicks: sim.rules.maxTicks,
    tankRadius: sim.rules.tankRadius,
    tankSpeed: sim.rules.tankSpeed,
    reverseScale: sim.rules.reverseScale,
    turnSpeed: sim.rules.turnSpeed,
    shellRadius: sim.rules.shellRadius,
    shellSpeed: sim.rules.shellSpeed,
    maxBounces: sim.rules.maxBounces,
    shellTtl: sim.rules.shellTtl,
    fireCooldown: sim.rules.fireCooldown,
    maxActiveShells: sim.rules.maxActiveShells,
    selfDamageGrace: sim.rules.selfDamageGrace,
    wallThickness: sim.rules.wallThickness
  };

  const contexts: Array<vm.Context | null> = [];
  const strikes = new Array<number>(strategies.length).fill(0);
  const totalTickMs = new Array<number>(strategies.length).fill(0);
  const tickCounts = new Array<number>(strategies.length).fill(0);
  const maxTickMs = new Array<number>(strategies.length).fill(0);
  const disqualifiedReason = new Array<string | undefined>(strategies.length).fill(undefined);

  const bootEvents: MatchEvent[] = [];
  const tapeTicks: ClassicActionTape["ticks"] = [];
  const tapeFaults: ClassicActionTape["faults"] = [];

  for (let i = 0; i < strategies.length; i++) {
    const strat = strategies[i];
    try {
      const ctx = createIsolatedRealm();
      const script = getOrCompileScript(strat.codeHash || strat.id, strat.code, scriptCache);
      const rawLoaded = script.runInContext(ctx, { timeout: INIT_TIMEOUT_MS });
      const loaded =
        typeof rawLoaded === "string"
          ? (JSON.parse(rawLoaded) as { hasDecide: boolean; hasInit: boolean })
          : null;

      if (!loaded || !loaded.hasDecide) {
        throw new Error("Strategy must define decide(state, memory).");
      }

      if (loaded.hasInit) {
        runInitInRealm(
          ctx,
          {
            seed,
            seat: i,
            totalTanks: strategies.length,
            strategyName: strat.name
          },
          INIT_TIMEOUT_MS
        );
      }

      contexts.push(ctx);
    } catch (err) {
      contexts.push(null);
      const reason = err instanceof Error ? err.message : String(err);
      disqualifiedReason[i] = reason;
      sim.tanks[i].faults++;
      sim.disqualifyTank(i, reason, bootEvents);
      tapeFaults.push({ tick: -1, seat: i, reason, disqualified: true });
    }
  }

  const frames = [sim.captureFrame(bootEvents)];

  while (!sim.done) {
    const preEvents: MatchEvent[] = [];
    const actions: Array<StrategyAction | null> = new Array(strategies.length).fill(null);

    const tickTime = Number((sim.tick * sim.rules.dt).toFixed(4));
    const sharedShells = sim.shells.map((s) => ({
      id: s.id,
      ownerId: s.ownerId,
      x: s.x,
      y: s.y,
      vx: s.vx,
      vy: s.vy,
      bouncesLeft: s.bouncesLeft,
      ttl: s.ttl
    }));

    for (let i = 0; i < sim.tanks.length; i++) {
      const tank = sim.tanks[i];
      if (!tank.alive) continue;
      const ctx = contexts[i];
      if (!ctx) continue;

      const enemies = [];
      for (let j = 0; j < sim.tanks.length; j++) {
        if (j === i) continue;
        const e = sim.tanks[j];
        enemies.push({
          id: e.id,
          name: e.name,
          x: e.x,
          y: e.y,
          angle: e.angle,
          radius: e.radius,
          alive: e.alive,
          cooldown: e.cooldown
        });
      }

      const stateJson = JSON.stringify({
        tick: sim.tick,
        dt: sim.rules.dt,
        time: tickTime,
        me: {
          id: tank.id,
          name: tank.name,
          x: tank.x,
          y: tank.y,
          angle: tank.angle,
          radius: tank.radius,
          alive: tank.alive,
          cooldown: tank.cooldown,
          activeShells: tank.activeShells,
          maxShells: tank.maxShells
        },
        enemies,
        shells: sharedShells,
        arena: arenaPayload,
        rules: rulesPayload
      });

      const t0 = performance.now();
      let raw: unknown;
      let errMsg: string | null = null;
      let timedOut = false;

      try {
        raw = runDecideInRealm(ctx, stateJson, TICK_TIMEOUT_MS);
      } catch (err) {
        errMsg = err instanceof Error ? err.message : String(err);
        if (errMsg.includes("timed out")) timedOut = true;
      }

      const elapsedMs = performance.now() - t0;
      tickCounts[i]++;
      totalTickMs[i] += elapsedMs;
      if (elapsedMs > maxTickMs[i]) maxTickMs[i] = elapsedMs;

      if (!errMsg) {
        if (!raw || typeof raw !== "object") {
          errMsg = "decide(state, memory) must return an object { drive, turn, fire }.";
        } else {
          const obj = raw as Record<string, unknown>;
          const drive = obj.drive;
          const turn = obj.turn;
          const fire = obj.fire;
          if (typeof drive !== "number" || !Number.isFinite(drive)) {
            errMsg = "Action field 'drive' must be a finite number in [-1, 1].";
          } else if (typeof turn !== "number" || !Number.isFinite(turn)) {
            errMsg = "Action field 'turn' must be a finite number in [-1, 1].";
          } else if (typeof fire !== "boolean") {
            errMsg = "Action field 'fire' must be a boolean.";
          } else {
            strikes[i] = 0;
            actions[i] = {
              drive: Math.round(Math.max(-1, Math.min(1, drive)) * 10000) / 10000,
              turn: Math.round(Math.max(-1, Math.min(1, turn)) * 10000) / 10000,
              fire
            };
          }
        }
      }

      if (errMsg) {
        strikes[i]++;
        tank.faults++;
        if (timedOut || strikes[i] >= MAX_STRIKES) {
          disqualifiedReason[i] = errMsg;
          contexts[i] = null;
          sim.disqualifyTank(i, errMsg, preEvents);
          tapeFaults.push({ tick: sim.tick, seat: i, reason: errMsg, disqualified: true });
        } else {
          preEvents.push({
            type: "fault",
            tick: sim.tick,
            tankId: i,
            reason: errMsg,
            disqualified: false
          });
          tapeFaults.push({ tick: sim.tick, seat: i, reason: errMsg, disqualified: false });
          actions[i] = { drive: 0, turn: 0, fire: false };
        }
      }
    }

    tapeTicks.push(actions.map((a) => (a ? [a.drive, a.turn, a.fire ? 1 : 0] : null)));
    frames.push(sim.step(actions, preEvents));
  }

  const participants: MatchParticipant[] = sim.tanks.map((t, i) => ({
    seat: i,
    strategyId: strategies[i].id,
    name: strategies[i].name,
    version: strategies[i].version,
    model: strategies[i].model,
    promptVersion: strategies[i].promptVersion,
    color: t.color,
    alive: t.alive,
    kills: t.kills,
    faults: t.faults,
    avgTickMs: tickCounts[i] > 0 ? Number((totalTickMs[i] / tickCounts[i]).toFixed(3)) : 0,
    maxTickMs: Number(maxTickMs[i].toFixed(3)),
    disqualifiedReason: disqualifiedReason[i]
  }));

  const replay: MatchReplay = {
    variant: "classic",
    seed,
    arena: sim.arena,
    rules: sim.rules,
    participants,
    frames,
    actionTape: {
      variant: "classic",
      ticks: tapeTicks,
      faults: tapeFaults
    },
    winnerSeat: sim.winnerSeat,
    winnerStrategyId: sim.winnerSeat !== null ? strategies[sim.winnerSeat].id : null,
    outcome: sim.outcome,
    totalTicks: sim.tick
  };

  return { replay, durationMs: Math.round(performance.now() - started) };
}
