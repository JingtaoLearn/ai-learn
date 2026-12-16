import vm from "node:vm";
import type {
  ClassicActionTape,
  MatchEvent,
  MatchParticipant,
  MatchReplay,
  StrategyAction,
  StrategyRecord,
  WallSegment
} from "../shared/types.js";
import { DEFAULT_RULES, TankSimulation } from "../engine/index.js";
import { TICK_TIMEOUT_MS } from "./validator.js";

const MAX_STRIKES = 3;
const INIT_TIMEOUT_MS = 120;
const MAX_SCRIPT_CACHE = 64;

interface SeatSandbox {
  ctx: vm.Context;
  decideFn: (state: unknown, memory: Record<string, unknown>) => unknown;
  memory: Record<string, unknown>;
}

function buildSafeSandbox(): vm.Context {
  const sandbox = Object.create(null);
  sandbox.Math = Math;
  sandbox.Number = Number;
  sandbox.String = String;
  sandbox.Boolean = Boolean;
  sandbox.Array = Array;
  sandbox.Object = Object;
  sandbox.Map = Map;
  sandbox.Set = Set;
  sandbox.JSON = JSON;
  sandbox.isFinite = isFinite;
  sandbox.isNaN = isNaN;
  sandbox.parseInt = parseInt;
  sandbox.parseFloat = parseFloat;
  sandbox.Infinity = Infinity;
  sandbox.NaN = NaN;
  sandbox.undefined = undefined;
  sandbox.Error = Error;
  sandbox.TypeError = TypeError;
  sandbox.RangeError = RangeError;
  return vm.createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false }
  });
}

function getOrCompileScript(codeHash: string, code: string, cache: Map<string, vm.Script>): vm.Script {
  const cached = cache.get(codeHash);
  if (cached) {
    // Refresh LRU order
    cache.delete(codeHash);
    cache.set(codeHash, cached);
    return cached;
  }

  const wrapper = `
    "use strict";
    let __decide = null;
    let __init = null;
    const exports = {};
    const module = { exports };
    ${code}
    if (typeof decide === "function") __decide = decide;
    else if (typeof module.exports === "function") __decide = module.exports;
    else if (module.exports && typeof module.exports.decide === "function") __decide = module.exports.decide;
    else if (typeof exports.decide === "function") __decide = exports.decide;

    if (typeof init === "function") __init = init;
    else if (module.exports && typeof module.exports.init === "function") __init = module.exports.init;
    else if (typeof exports.init === "function") __init = exports.init;

    ({ decide: __decide, init: __init });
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
 * Executes a complete deterministic match inside the current thread/worker with:
 * - Zero cross-thread per-tick IPC or structured cloning
 * - Cached compiled `vm.Script` per strategy hash (warm V8 codegen)
 * - Fresh isolated `vm.Context` + `memory` per seat per match (zero cross-round leakage)
 * - Pre-allocated frozen `arena.walls` shared across ticks (eliminates N*ticks wall cloning)
 * - Strict `vm` per-tick hard timeout + 3-strike fault disqualification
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

  // Freeze immutable walls & rules once per match so we never deep-copy them every tick
  const frozenWalls: WallSegment[] = Object.freeze(
    sim.arena.walls.map((w) => Object.freeze({ x1: w.x1, y1: w.y1, x2: w.x2, y2: w.y2 }))
  ) as WallSegment[];
  const frozenArena = Object.freeze({
    width: sim.arena.width,
    height: sim.arena.height,
    cols: sim.arena.cols,
    rows: sim.arena.rows,
    cellSize: sim.arena.cellSize,
    walls: frozenWalls
  });
  const frozenRules = Object.freeze({
    tankSpeed: sim.rules.tankSpeed,
    reverseScale: sim.rules.reverseScale,
    turnSpeed: sim.rules.turnSpeed,
    shellSpeed: sim.rules.shellSpeed,
    maxBounces: sim.rules.maxBounces,
    shellTtl: sim.rules.shellTtl,
    fireCooldown: sim.rules.fireCooldown,
    selfDamageGrace: sim.rules.selfDamageGrace
  });

  const sandboxes: Array<SeatSandbox | null> = [];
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
      const ctx = buildSafeSandbox();
      const script = getOrCompileScript(strat.codeHash || strat.id, strat.code, scriptCache);
      const loaded = script.runInContext(ctx, { timeout: INIT_TIMEOUT_MS }) as {
        decide?: unknown;
        init?: unknown;
      } | null;

      if (!loaded || typeof loaded.decide !== "function") {
        throw new Error("Strategy must define decide(state, memory).");
      }

      const memory: Record<string, unknown> = Object.create(null);
      if (typeof loaded.init === "function") {
        ctx.__initFn = loaded.init;
        ctx.__meta = {
          seed,
          seat: i,
          totalTanks: strategies.length,
          strategyName: strat.name
        };
        ctx.__mem = memory;
        vm.runInContext("__initFn(__meta, __mem)", ctx, { timeout: INIT_TIMEOUT_MS });
      }

      ctx.__decideFn = loaded.decide;
      ctx.__mem = memory;
      sandboxes.push({
        ctx,
        decideFn: loaded.decide as SeatSandbox["decideFn"],
        memory
      });
    } catch (err) {
      sandboxes.push(null);
      const reason = err instanceof Error ? err.message : String(err);
      disqualifiedReason[i] = reason;
      sim.tanks[i].faults++;
      sim.disqualifyTank(i, reason, bootEvents);
      tapeFaults.push({ tick: -1, seat: i, reason, disqualified: true });
    }
  }

  const frames = [sim.captureFrame(bootEvents)];
  const callScript = new vm.Script("__decideFn(__state, __mem)", { filename: "tick-call.js" });

  while (!sim.done) {
    const preEvents: MatchEvent[] = [];
    const actions: Array<StrategyAction | null> = new Array(strategies.length).fill(null);

    // Pre-snapshot shells once per tick (shared read-only shape across tanks)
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
      const sb = sandboxes[i];
      if (!sb) continue;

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

      const state = {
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
        shells: sharedShells.map((s) => ({ ...s })),
        arena: frozenArena,
        rules: frozenRules
      };

      const t0 = performance.now();
      let raw: unknown;
      let errMsg: string | null = null;
      let timedOut = false;

      try {
        sb.ctx.__state = state;
        raw = callScript.runInContext(sb.ctx, { timeout: TICK_TIMEOUT_MS });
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
          sandboxes[i] = null;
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

    tapeTicks.push(
      actions.map((a) => (a ? [a.drive, a.turn, a.fire ? 1 : 0] : null))
    );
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
