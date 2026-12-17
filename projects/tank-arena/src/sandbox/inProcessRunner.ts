import vm from "node:vm";
import type {
  ClassicActionTape,
  MatchEvent,
  MatchParticipant,
  MatchReplay,
  ReplayFrame,
  StrategyAction,
  StrategyRecord
} from "../shared/types.js";
import { DEFAULT_RULES, TankSimulation } from "../engine/index.js";
import {
  CLASSIC_THINKING_CONFIG,
  runGenericMatch,
  type ActorTickTelemetry,
  type StrategyGameAdapter
} from "./genericDriver.js";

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
 * Executes a complete deterministic Classic Ricochet match via the shared GenericMatchDriver
 * with fair thread-CPU metering, Option B inertial coasting thinking latency, and pre-injected
 * static arena/rules.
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

  const staticPayload = {
    arena: {
      width: sim.arena.width,
      height: sim.arena.height,
      cols: sim.arena.cols,
      rows: sim.arena.rows,
      cellSize: sim.arena.cellSize,
      walls: sim.arena.walls
    },
    rules: {
      dt: sim.rules.dt,
      maxTicks: sim.rules.maxTicks,
      shrinkStartTick: sim.rules.shrinkStartTick,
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
    }
  };

  const tapeTicks: ClassicActionTape["ticks"] = [];
  const tapeFaults: ClassicActionTape["faults"] = [];

  const adapter: StrategyGameAdapter<Record<string, unknown>, StrategyAction, MatchEvent, ReplayFrame> = {
    variant: "classic",
    actorCount: strategies.length,
    thinkingConfig: CLASSIC_THINKING_CONFIG,
    staticPayload,
    entryNames: ["decide(state, memory)"],

    buildInitMeta(seat) {
      return {
        seed,
        seat,
        totalTanks: strategies.length,
        strategyName: strategies[seat].name
      };
    },

    isActorActive(seat) {
      return sim.tanks[seat]?.alive ?? false;
    },

    buildDynamicState(seat, telemetry: ActorTickTelemetry) {
      const tank = sim.tanks[seat];
      const enemies = [];
      for (let j = 0; j < sim.tanks.length; j++) {
        if (j === seat) continue;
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
      const safeZone =
        sim.rules.shrinkStartTick !== undefined && sim.tick >= sim.rules.shrinkStartTick
          ? {
              minX: Number(sim.safeZone.minX.toFixed(1)),
              minY: Number(sim.safeZone.minY.toFixed(1)),
              maxX: Number(sim.safeZone.maxX.toFixed(1)),
              maxY: Number(sim.safeZone.maxY.toFixed(1))
            }
          : { minX: 0, minY: 0, maxX: sim.arena.width, maxY: sim.arena.height };

      return {
        tick: sim.tick,
        dt: sim.rules.dt,
        time: Number((sim.tick * sim.rules.dt).toFixed(4)),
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
        shells: sim.shells.map((s) => ({
          id: s.id,
          ownerId: s.ownerId,
          x: s.x,
          y: s.y,
          vx: s.vx,
          vy: s.vy,
          bouncesLeft: s.bouncesLeft,
          ttl: s.ttl
        })),
        safeZone,
        telemetry
      };
    },

    parseAction(_seat, raw) {
      if (!raw || typeof raw !== "object") {
        return { ok: false, error: "decide(state, memory) must return an object { drive, turn, fire }." };
      }
      const obj = raw as Record<string, unknown>;
      const drive = obj.drive;
      const turn = obj.turn;
      const fire = obj.fire;
      if (typeof drive !== "number" || !Number.isFinite(drive)) {
        return { ok: false, error: "Action field 'drive' must be a finite number in [-1, 1]." };
      }
      if (typeof turn !== "number" || !Number.isFinite(turn)) {
        return { ok: false, error: "Action field 'turn' must be a finite number in [-1, 1]." };
      }
      if (typeof fire !== "boolean") {
        return { ok: false, error: "Action field 'fire' must be a boolean." };
      }
      return {
        ok: true,
        action: {
          drive: Math.round(Math.max(-1, Math.min(1, drive)) * 10000) / 10000,
          turn: Math.round(Math.max(-1, Math.min(1, turn)) * 10000) / 10000,
          fire
        }
      };
    },

    coastAction(_seat, last) {
      // Option B: Realistic inertial coasting while brain is thinking (keep drive & turn, disable fire)
      return last ? { drive: last.drive, turn: last.turn, fire: false } : { drive: 0, turn: 0, fire: false };
    },

    disqualifyActor(seat, reason, events) {
      sim.tanks[seat].faults++;
      sim.disqualifyTank(seat, reason, events);
    },

    makeFaultEvent(tick, seat, reason, disqualified) {
      sim.tanks[seat].faults++;
      return { type: "fault", tick, tankId: seat, reason, disqualified };
    },

    recordTick(actions) {
      tapeTicks.push(actions.map((a) => (a ? [a.drive, a.turn, a.fire ? 1 : 0] : null)));
    },

    recordFault(tick, seat, reason, disqualified) {
      tapeFaults.push({ tick, seat, reason, disqualified });
    },

    step(actions, preEvents) {
      return sim.step(actions, preEvents);
    },

    captureInitialFrame(bootEvents) {
      return sim.captureFrame(bootEvents);
    },

    isDone() {
      return sim.done;
    },

    getCurrentTick() {
      return sim.tick;
    }
  };

  const compiled = strategies.map((s) => ({
    script: getOrCompileScript(s.codeHash || s.id, s.code, scriptCache),
    name: s.name
  }));

  const { frames, metrics } = runGenericMatch(adapter, compiled);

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
    faults: metrics[i].faults,
    avgTickMs: metrics[i].avgTickMs,
    maxTickMs: metrics[i].maxTickMs,
    stalledTicks: metrics[i].stalledTicks,
    disqualifiedReason: metrics[i].disqualifiedReason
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
