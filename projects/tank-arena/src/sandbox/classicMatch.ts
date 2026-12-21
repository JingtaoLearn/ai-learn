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
  playInThread,
  type ActorTickTelemetry,
  type MatchPlan,
  type StrategyGameAdapter
} from "./genericDriver.js";

/** Checks and normalizes what decide(state, memory) returned, as matches and validation read it. */
export function parseClassicAction(raw: unknown): { ok: true; action: StrategyAction } | { ok: false; error: string } {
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
}

export interface ClassicMatchOptions {
  /** Per seat: the seed of its realm's `Math.random`. */
  randomSeeds: readonly number[];
}

type PlayedMatch = { replay: Omit<MatchReplay, "seed">; durationMs: number };

/** One Classic Ricochet match on `sim`, whose tanks are `strategies` in seat order, as the driver plays it. */
export function classicMatchPlan(
  strategies: StrategyRecord[],
  sim: TankSimulation,
  { randomSeeds }: ClassicMatchOptions
): MatchPlan<ReplayFrame, PlayedMatch> {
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
      return parseClassicAction(raw);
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

  return {
    steps: runGenericMatch(adapter, strategies.map((s) => ({ code: s.code, key: s.codeHash || s.id }))),
    finish({ frames, metrics, stalls }) {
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
  };
}

/**
 * Plays one deterministic Classic Ricochet match on `sim`, whose tanks are `strategies` in seat order, via the shared
 * GenericMatchDriver with fair thread-CPU metering, Option B inertial coasting thinking latency, and pre-injected
 * static arena/rules, every seat in this thread. The replay has no `seed`: the simulation's map need not come from one.
 */
export function runClassicMatch(strategies: StrategyRecord[], sim: TankSimulation, options: ClassicMatchOptions): PlayedMatch {
  return playInThread(classicMatchPlan(strategies, sim, options));
}
