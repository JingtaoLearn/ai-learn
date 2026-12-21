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
import type { TankSimulation } from "../engine/physics.js";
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

export interface ClassicMatchOptions {
  /** Per seat: the seed of its realm's `Math.random`. */
  randomSeeds: readonly number[];
  /** Compiled strategies by code hash, reused across matches. */
  scriptCache?: Map<string, vm.Script>;
  /** Per seat: why it forfeits at boot without running its code. */
  forfeits?: ReadonlyArray<string | null | undefined>;
}

/**
 * Plays one deterministic Classic Ricochet match on `sim`, whose tanks are `strategies` in seat order, via the shared
 * GenericMatchDriver with fair thread-CPU metering, Option B inertial coasting thinking latency, and pre-injected
 * static arena/rules. The replay has no `seed`: the simulation's map need not come from one.
 */
export function runClassicMatch(
  strategies: StrategyRecord[],
  sim: TankSimulation,
  { randomSeeds, scriptCache = defaultScriptCache, forfeits = [] }: ClassicMatchOptions
): { replay: Omit<MatchReplay, "seed">; durationMs: number } {
  if (sim.tanks.length !== strategies.length) {
    throw new Error(`The simulation seats ${sim.tanks.length} tanks for ${strategies.length} strategies.`);
  }
  if (randomSeeds.length !== strategies.length || !randomSeeds.every(Number.isInteger)) {
    throw new Error(`Expected an integer Math.random seed for each of the ${strategies.length} seats, got [${randomSeeds.join(", ")}].`);
  }
  const started = performance.now();

  const tapeTicks: ClassicActionTape["ticks"] = [];
  const tapeFaults: ClassicActionTape["faults"] = [];

  const adapter: StrategyGameAdapter<Record<string, unknown>, StrategyAction, MatchEvent, ReplayFrame> = {
    variant: "classic",
    randomSeeds,
    actorCount: strategies.length,
    maxTicks: sim.rules.maxTicks,
    thinkingConfig: CLASSIC_THINKING_CONFIG,
    staticPayload: sim.staticState(),
    entryNames: ["decide(state, memory)"],

    buildInitMeta(seat) {
      return { seat, totalTanks: strategies.length };
    },

    isActorActive(seat) {
      return sim.tanks[seat]?.alive ?? false;
    },

    buildDynamicState(seat, telemetry: ActorTickTelemetry) {
      return { ...sim.dynamicState(seat), telemetry };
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

  const { frames, metrics, stalls } = runGenericMatch(adapter, compiled, undefined, forfeits);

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

  const replay: Omit<MatchReplay, "seed"> = {
    variant: "classic",
    arena: sim.arena,
    rules: sim.rules,
    participants,
    frames,
    actionTape: {
      variant: "classic",
      ticks: tapeTicks,
      faults: tapeFaults,
      ...(stalls.length > 0 ? { stalls } : {})
    },
    winnerSeat: sim.winnerSeat,
    winnerStrategyId: sim.winnerSeat !== null ? strategies[sim.winnerSeat].id : null,
    outcome: sim.outcome,
    totalTicks: sim.tick
  };

  return { replay, durationMs: Math.round(performance.now() - started) };
}
