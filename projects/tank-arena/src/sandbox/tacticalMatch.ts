import vm from "node:vm";
import type {
  MatchParticipant,
  MatchReplay,
  StrategyRecord,
  TacticalActionTape,
  TacticalEvent,
  TacticalReplayFrame,
  TacticalSquadAction
} from "../shared/types.js";
import { TEAM_COLORS, type TacticalFogSimulation } from "../engine/tacticalFog.js";
import {
  runGenericMatch,
  TACTICAL_THINKING_CONFIG,
  type ActorTickTelemetry,
  type StrategyGameAdapter
} from "./genericDriver.js";

const MAX_SCRIPT_CACHE = 64;

function getOrCompileTacticalScript(
  codeHash: string,
  code: string,
  cache: Map<string, vm.Script>
): vm.Script {
  const key = `tac:${codeHash}`;
  const cached = cache.get(key);
  if (cached) {
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }

  const wrapper = `
    "use strict";
    (() => {
      const exports = {};
      const module = { exports };
      ${code}
      if (typeof decideSquad === "function") __decideFn = decideSquad;
      else if (typeof decide === "function") __decideFn = decide;
      else if (typeof module.exports === "function") __decideFn = module.exports;
      else if (module.exports && typeof module.exports.decideSquad === "function") __decideFn = module.exports.decideSquad;
      else if (module.exports && typeof module.exports.decide === "function") __decideFn = module.exports.decide;
      else if (typeof exports.decideSquad === "function") __decideFn = exports.decideSquad;
      else if (typeof exports.decide === "function") __decideFn = exports.decide;

      if (typeof init === "function") __initFn = init;
      else if (module.exports && typeof module.exports.init === "function") __initFn = module.exports.init;
      else if (typeof exports.init === "function") __initFn = exports.init;
    })();
    JSON.stringify({ hasDecide: typeof __decideFn === "function", hasInit: typeof __initFn === "function" });
  `;

  const script = new vm.Script(wrapper, { filename: `tactical-${codeHash.slice(0, 8)}.js` });
  cache.set(key, script);
  if (cache.size > MAX_SCRIPT_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return script;
}

export function parseSquadAction(
  raw: unknown,
  allyIds: number[]
): { ok: true; action: TacticalSquadAction } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object") {
    return {
      ok: false,
      error: "decideSquad(state, memory) must return an object keyed by ally id or an array of tank actions."
    };
  }

  const out: TacticalSquadAction = {};
  const isArr = Array.isArray(raw);
  if (!isArr && Object.keys(raw).length > 0 && !allyIds.some(id => Object.hasOwn(raw, id))) {
    return { ok: false, error: "Squad actions must be keyed by ally ID, not a single Classic action." };
  }

  for (let idx = 0; idx < allyIds.length; idx++) {
    const id = allyIds[idx];
    const entry = isArr ? (raw as unknown[])[idx] : (raw as Record<string, unknown>)[String(id)];
    if (!entry) {
      out[String(id)] = { drive: 0, turn: 0, turretTurn: 0, fire: false };
      continue;
    }
    if (typeof entry !== "object") {
      return { ok: false, error: `Action for ally ${id} must be an object { drive, turn, turretTurn, fire }.` };
    }
    const obj = entry as Record<string, unknown>;
    const drive = obj.drive;
    const turn = obj.turn;
    const turretTurn = obj.turretTurn ?? 0;
    const fire = obj.fire;

    if (typeof drive !== "number" || !Number.isFinite(drive)) {
      return { ok: false, error: `Ally ${id}: 'drive' must be a finite number in [-1, 1].` };
    }
    if (typeof turn !== "number" || !Number.isFinite(turn)) {
      return { ok: false, error: `Ally ${id}: 'turn' must be a finite number in [-1, 1].` };
    }
    if (typeof turretTurn !== "number" || !Number.isFinite(turretTurn)) {
      return { ok: false, error: `Ally ${id}: 'turretTurn' must be a finite number in [-1, 1].` };
    }
    if (typeof fire !== "boolean") {
      return { ok: false, error: `Ally ${id}: 'fire' must be a boolean.` };
    }

    out[String(id)] = {
      drive: Math.round(Math.max(-1, Math.min(1, drive)) * 10000) / 10000,
      turn: Math.round(Math.max(-1, Math.min(1, turn)) * 10000) / 10000,
      turretTurn: Math.round(Math.max(-1, Math.min(1, turretTurn)) * 10000) / 10000,
      fire
    };
  }

  return { ok: true, action: out };
}

const defaultTacticalCache = new Map<string, vm.Script>();

// MatchReplay's Classic fields; nothing reads them in a Tactical Fog replay, which keeps its map in tacticalArena.
const classicPlaceholders = (): Pick<MatchReplay, "arena" | "rules"> => ({
  arena: { seed: 0, width: 0, height: 0, cols: 0, rows: 0, cellSize: 0, walls: [] },
  rules: {
    dt: 0, maxTicks: 0, tankRadius: 0, tankSpeed: 0, reverseScale: 0, turnSpeed: 0, shellRadius: 0, shellSpeed: 0,
    maxBounces: 0, shellTtl: 0, fireCooldown: 0, maxActiveShells: 0, selfDamageGrace: 0, wallThickness: 0
  }
});

export interface TacticalMatchOptions {
  /** Per team: the seed of its realm's `Math.random`. */
  randomSeeds: readonly number[];
  /** Compiled strategies by code hash, reused across matches. */
  scriptCache?: Map<string, vm.Script>;
  /** Per team: why it forfeits at boot without running its code. */
  forfeits?: ReadonlyArray<string | null | undefined>;
}

/**
 * Plays one deterministic 2v2 Tactical Fog match on `sim` between 2 competing squad strategies, team 0 first.
 * The replay has no `seed`: the simulation's map need not come from one.
 */
export function runTacticalMatch(
  strategies: StrategyRecord[],
  sim: TacticalFogSimulation,
  { randomSeeds, scriptCache = defaultTacticalCache, forfeits = [] }: TacticalMatchOptions
): { replay: Omit<MatchReplay, "seed">; durationMs: number } {
  if (strategies.length !== 2) {
    throw new Error(`Tactical Fog 2v2 requires exactly 2 squad strategies, got ${strategies.length}`);
  }
  if (randomSeeds.length !== 2 || !randomSeeds.every(Number.isInteger)) {
    throw new Error(`Expected an integer Math.random seed for each of the 2 teams, got [${randomSeeds.join(", ")}].`);
  }

  const started = performance.now();

  const tapeTicks: TacticalActionTape["ticks"] = [];
  const tapeFaults: TacticalActionTape["faults"] = [];

  const adapter: StrategyGameAdapter<
    Record<string, unknown>,
    TacticalSquadAction,
    TacticalEvent,
    TacticalReplayFrame
  > = {
    variant: "tactical-fog",
    randomSeeds,
    actorCount: 2,
    maxTicks: sim.rules.maxTicks,
    thinkingConfig: TACTICAL_THINKING_CONFIG,
    staticPayload: { rules: sim.rules },
    entryNames: ["decideSquad(state, memory)", "decide(state, memory)"],

    buildInitMeta(team) {
      return { team, squadSize: sim.rules.squadSize, variant: "tactical-fog" };
    },

    isActorActive(team) {
      return sim.tanks.some((t) => t.team === team && t.alive);
    },

    buildDynamicState(team, telemetry: ActorTickTelemetry) {
      const state = sim.buildStateForTeam(team);
      const { rules: _omittedStaticRules, ...dyn } = state;
      return { ...dyn, telemetry };
    },

    parseAction(team, raw) {
      // Positional arrays index state.allies, which includes inactive members.
      const allyIds = sim.tanks.filter((t) => t.team === team).map((t) => t.id);
      return parseSquadAction(raw, allyIds);
    },

    coastAction(team, last) {
      // Option B: Inertial hull coasting while thinking (preserve drive & turn, disable fire & turretTurn)
      const out: TacticalSquadAction = {};
      for (const t of sim.tanks) {
        if (t.team !== team || !t.alive) continue;
        const prev = last?.[String(t.id)];
        out[String(t.id)] = prev
          ? { drive: prev.drive, turn: prev.turn, turretTurn: 0, fire: false }
          : { drive: 0, turn: 0, turretTurn: 0, fire: false };
      }
      return out;
    },

    disqualifyActor(team, reason, events) {
      sim.teamFaults[team]++;
      sim.disqualifyTeam(team, reason, events);
    },

    makeFaultEvent(tick, team, reason, disqualified) {
      sim.teamFaults[team]++;
      return { type: "fault", tick, team, reason, disqualified };
    },

    recordTick(teamActions) {
      const tickRow: Array<[number, number, number, 0 | 1] | null> = [null, null, null, null];
      for (let tankId = 0; tankId < 4; tankId++) {
        const sq = teamActions[tankId < 2 ? 0 : 1];
        const a = sq ? sq[String(tankId)] : undefined;
        if (a) tickRow[tankId] = [a.drive, a.turn, a.turretTurn, a.fire ? 1 : 0];
      }
      tapeTicks.push(tickRow);
    },

    recordFault(tick, team, reason, disqualified) {
      tapeFaults.push({ tick, team, reason, disqualified });
    },

    step(teamActions, preEvents) {
      return sim.step([teamActions[0] ?? null, teamActions[1] ?? null], preEvents);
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

  const compiled = [0, 1].map((team) => ({
    script: getOrCompileTacticalScript(strategies[team].codeHash || strategies[team].id, strategies[team].code, scriptCache),
    name: strategies[team].name
  }));

  const { frames: tacticalFrames, metrics, stalls } = runGenericMatch(adapter, compiled, undefined, forfeits);

  const participants: MatchParticipant[] = [0, 1].map((team) => {
    const teamTanks = sim.tanks.filter((t) => t.team === team);
    const alive = teamTanks.some((t) => t.alive);
    const kills = teamTanks.reduce((acc, t) => acc + t.kills, 0);
    return {
      seat: team,
      strategyId: strategies[team].id,
      name: strategies[team].name,
      version: strategies[team].version,
      model: strategies[team].model,
      promptVersion: strategies[team].promptVersion,
      color: TEAM_COLORS[team],
      alive,
      kills,
      faults: metrics[team].faults,
      avgTickMs: metrics[team].avgTickMs,
      maxTickMs: metrics[team].maxTickMs,
      stalledTicks: metrics[team].stalledTicks,
      disqualifiedReason: metrics[team].disqualifiedReason
    };
  });

  const replay: Omit<MatchReplay, "seed"> = {
    variant: "tactical-fog",
    ...classicPlaceholders(),
    participants,
    frames: [],
    tacticalArena: sim.arena,
    tacticalRules: sim.rules,
    tacticalRulesRevision: sim.rulesRevision,
    tacticalFrames,
    actionTape: {
      variant: "tactical-fog",
      ticks: tapeTicks,
      faults: tapeFaults,
      ...(stalls.length > 0 ? { stalls } : {})
    },
    winnerSeat: sim.winnerTeam,
    winnerStrategyId: sim.winnerTeam !== null ? strategies[sim.winnerTeam].id : null,
    outcome: sim.outcome,
    totalTicks: sim.tick
  };

  return { replay, durationMs: Math.round(performance.now() - started) };
}
