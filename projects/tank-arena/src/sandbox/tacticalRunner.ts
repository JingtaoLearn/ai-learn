import vm from "node:vm";
import type {
  MatchParticipant,
  MatchReplay,
  StrategyRecord,
  TacticalActionTape,
  TacticalEvent,
  TacticalSquadAction,
  TacticalTankAction,
  ValidationReport,
  ValidationStage
} from "../shared/types.js";
import {
  DEFAULT_RULES,
  TACTICAL_RULES,
  TEAM_COLORS,
  TacticalFogSimulation,
  generateArena
} from "../engine/index.js";
import { hashCode, MAX_STRATEGY_BYTES } from "./validator.js";

const MAX_STRIKES = 3;
const INIT_TIMEOUT_MS = 120;
const TACTICAL_TICK_TIMEOUT_MS = 30;
const TACTICAL_MAX_AVG_MS = 12;
const TACTICAL_MAX_PEAK_MS = 30;
const MAX_SCRIPT_CACHE = 64;

const FORBIDDEN_RULES: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /\brequire\s*\(/, label: "require(...)" },
  { pattern: /\bimport\s*\(/, label: "dynamic import(...)" },
  { pattern: /^\s*import\s+/m, label: "ES module import statement" },
  { pattern: /\bprocess\b/, label: "process global" },
  { pattern: /\bchild_process\b/, label: "child_process reference" },
  { pattern: /\bworker_threads\b/, label: "worker_threads reference" },
  { pattern: /\bglobalThis\b/, label: "globalThis escape" },
  { pattern: /\beval\s*\(/, label: "eval(...)" },
  { pattern: /\bnew\s+Function\b/, label: "new Function(...)" },
  { pattern: /\bFunction\s*\(/, label: "Function(...)" },
  { pattern: /\bfetch\s*\(/, label: "fetch(...)" },
  { pattern: /\bWebSocket\b/, label: "WebSocket" },
  { pattern: /\bXMLHttpRequest\b/, label: "XMLHttpRequest" },
  { pattern: /__proto__/, label: "__proto__ access" },
  { pattern: /\bconstructor\s*\.\s*constructor\b/, label: "constructor.constructor escape" },
  { pattern: /\bsetTimeout\b|\bsetInterval\b/, label: "async timer usage" }
];

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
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
  return vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
}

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
    let __decide = null;
    let __init = null;
    const exports = {};
    const module = { exports };
    ${code}
    if (typeof decideSquad === "function") __decide = decideSquad;
    else if (typeof decide === "function") __decide = decide;
    else if (typeof module.exports === "function") __decide = module.exports;
    else if (module.exports && typeof module.exports.decideSquad === "function") __decide = module.exports.decideSquad;
    else if (module.exports && typeof module.exports.decide === "function") __decide = module.exports.decide;
    else if (typeof exports.decideSquad === "function") __decide = exports.decideSquad;
    else if (typeof exports.decide === "function") __decide = exports.decide;

    if (typeof init === "function") __init = init;
    else if (module.exports && typeof module.exports.init === "function") __init = module.exports.init;
    else if (typeof exports.init === "function") __init = exports.init;

    ({ decide: __decide, init: __init });
  `;

  const script = new vm.Script(wrapper, { filename: `tactical-${codeHash.slice(0, 8)}.js` });
  cache.set(key, script);
  if (cache.size > MAX_SCRIPT_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return script;
}

function parseSquadAction(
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

/**
 * Executes a deterministic 2v2 Tactical Fog match between 2 competing squad strategies.
 */
export function executeTacticalMatchInProcess(
  strategies: StrategyRecord[],
  seed: number,
  maxTicks = TACTICAL_RULES.maxTicks,
  scriptCache: Map<string, vm.Script> = defaultTacticalCache
): { replay: MatchReplay; durationMs: number } {
  if (strategies.length !== 2) {
    throw new Error(`Tactical Fog 2v2 requires exactly 2 squad strategies, got ${strategies.length}`);
  }

  const started = performance.now();
  const sim = new TacticalFogSimulation(seed, { ...TACTICAL_RULES, maxTicks });

  const contexts: Array<vm.Context | null> = [null, null];
  const strikes: [number, number] = [0, 0];
  const totalTickMs: [number, number] = [0, 0];
  const tickCounts: [number, number] = [0, 0];
  const maxTickMs: [number, number] = [0, 0];
  const dqReason: [string | undefined, string | undefined] = [undefined, undefined];
  const bootEvents: TacticalEvent[] = [];
  const tapeTicks: TacticalActionTape["ticks"] = [];
  const tapeFaults: TacticalActionTape["faults"] = [];

  for (const team of [0, 1] as const) {
    const strat = strategies[team];
    try {
      const ctx = buildSafeSandbox();
      const script = getOrCompileTacticalScript(strat.codeHash || strat.id, strat.code, scriptCache);
      const loaded = script.runInContext(ctx, { timeout: INIT_TIMEOUT_MS }) as {
        decide?: unknown;
        init?: unknown;
      } | null;

      if (!loaded || typeof loaded.decide !== "function") {
        throw new Error("Tactical strategy must define decideSquad(state, memory) or decide(state, memory).");
      }

      const memory: Record<string, unknown> = Object.create(null);
      if (typeof loaded.init === "function") {
        ctx.__initFn = loaded.init;
        ctx.__meta = {
          seed,
          team,
          squadSize: sim.rules.squadSize,
          strategyName: strat.name,
          variant: "tactical-fog"
        };
        ctx.__mem = memory;
        vm.runInContext("__initFn(__meta, __mem)", ctx, { timeout: INIT_TIMEOUT_MS });
      }

      ctx.__decideFn = loaded.decide;
      ctx.__mem = memory;
      contexts[team] = ctx;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      dqReason[team] = reason;
      sim.teamFaults[team]++;
      sim.disqualifyTeam(team, reason, bootEvents);
      tapeFaults.push({ tick: -1, team, reason, disqualified: true });
    }
  }

  const callScript = new vm.Script("__decideFn(__state, __mem)", { filename: "tactical-tick.js" });
  const tacticalFrames = [sim.captureFrame(bootEvents)];

  while (!sim.done) {
    const preEvents: TacticalEvent[] = [];
    const teamActions: [TacticalSquadAction | null, TacticalSquadAction | null] = [null, null];

    for (const team of [0, 1] as const) {
      const aliveAllies = sim.tanks.filter((t) => t.team === team && t.alive);
      if (aliveAllies.length === 0) continue;
      const ctx = contexts[team];
      if (!ctx) continue;

      const state = sim.buildStateForTeam(team);
      const t0 = performance.now();
      let raw: unknown;
      let errMsg: string | null = null;
      let timedOut = false;

      try {
        ctx.__state = state;
        raw = callScript.runInContext(ctx, { timeout: TACTICAL_TICK_TIMEOUT_MS });
      } catch (err) {
        errMsg = err instanceof Error ? err.message : String(err);
        if (errMsg.includes("timed out")) timedOut = true;
      }

      const elapsedMs = performance.now() - t0;
      tickCounts[team]++;
      totalTickMs[team] += elapsedMs;
      if (elapsedMs > maxTickMs[team]) maxTickMs[team] = elapsedMs;

      if (!errMsg) {
        const parsed = parseSquadAction(
          raw,
          state.allies.map((a) => a.id)
        );
        if (parsed.ok) {
          strikes[team] = 0;
          teamActions[team] = parsed.action;
        } else {
          errMsg = parsed.error;
        }
      }

      if (errMsg) {
        strikes[team]++;
        sim.teamFaults[team]++;
        if (timedOut || strikes[team] >= MAX_STRIKES) {
          dqReason[team] = errMsg;
          contexts[team] = null;
          sim.disqualifyTeam(team, errMsg, preEvents);
          tapeFaults.push({ tick: sim.tick, team, reason: errMsg, disqualified: true });
        } else {
          preEvents.push({ type: "fault", tick: sim.tick, team, reason: errMsg, disqualified: false });
          tapeFaults.push({ tick: sim.tick, team, reason: errMsg, disqualified: false });
        }
      }
    }

    const tickRow: Array<[number, number, number, 0 | 1] | null> = [null, null, null, null];
    for (let tankId = 0; tankId < 4; tankId++) {
      const sq = teamActions[tankId < 2 ? 0 : 1];
      const a = sq ? sq[String(tankId)] : undefined;
      if (a) tickRow[tankId] = [a.drive, a.turn, a.turretTurn, a.fire ? 1 : 0];
    }
    tapeTicks.push(tickRow);

    tacticalFrames.push(sim.step(teamActions, preEvents));
  }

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
      faults: sim.teamFaults[team],
      avgTickMs: tickCounts[team] > 0 ? Number((totalTickMs[team] / tickCounts[team]).toFixed(3)) : 0,
      maxTickMs: Number(maxTickMs[team].toFixed(3)),
      disqualifiedReason: dqReason[team]
    };
  });

  const replay: MatchReplay = {
    variant: "tactical-fog",
    seed,
    // Keep placeholder classic fields so shared MatchReplay type invariants always hold
    arena: generateArena(seed),
    rules: DEFAULT_RULES,
    participants,
    frames: [],
    tacticalArena: sim.arena,
    tacticalRules: sim.rules,
    tacticalFrames,
    actionTape: {
      variant: "tactical-fog",
      ticks: tapeTicks,
      faults: tapeFaults
    },
    winnerSeat: sim.winnerTeam,
    winnerStrategyId: sim.winnerTeam !== null ? strategies[sim.winnerTeam].id : null,
    outcome: sim.outcome,
    totalTicks: sim.tick
  };

  return { replay, durationMs: Math.round(performance.now() - started) };
}

/**
 * 4-stage unified validator for `tactical-fog` 2v2 squad strategies.
 */
export async function validateTacticalStrategyCode(code: string): Promise<ValidationReport> {
  const byteLength = Buffer.byteLength(code || "", "utf8");
  const codeHash = hashCode(code || "");
  const stages: ValidationStage[] = [];
  const metrics = {
    ticksSimulated: 0,
    avgTickMs: 0,
    maxTickMs: 0,
    fireCount: 0,
    moveCount: 0,
    sampleActions: [] as Array<{ drive: number; turn: number; fire: boolean }>
  };

  const staticErrors: string[] = [];
  if (!code || !code.trim()) staticErrors.push("Strategy source code cannot be empty.");
  if (byteLength > MAX_STRATEGY_BYTES) {
    staticErrors.push(`Code exceeds ${MAX_STRATEGY_BYTES} bytes limit (got ${byteLength} bytes).`);
  }

  const stripped = stripComments(code || "");
  for (const rule of FORBIDDEN_RULES) {
    if (rule.pattern.test(stripped)) {
      staticErrors.push(`Forbidden API or syntax detected: ${rule.label}`);
    }
  }
  if (staticErrors.length === 0) {
    try {
      new vm.Script(`"use strict";\n${code}\n`, { filename: "tactical-syntax.js" });
    } catch (err) {
      staticErrors.push(`JavaScript syntax error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (staticErrors.length > 0) {
    stages.push({
      stage: "static_security",
      label: "Static Security & Syntax",
      passed: false,
      message: staticErrors[0],
      details: staticErrors
    });
    stages.push({
      stage: "interface_contract",
      label: "Tactical Squad Contract",
      passed: false,
      message: "Skipped because static check failed."
    });
    stages.push({
      stage: "smoke_simulation",
      label: "120-Tick Tactical Fog Smoke Test",
      passed: false,
      message: "Skipped because static check failed."
    });
    stages.push({
      stage: "latency_budget",
      label: "Squad Tick Latency Budget",
      passed: false,
      message: "Skipped because static check failed."
    });
    return { valid: false, codeHash, byteLength, stages, metrics };
  }

  stages.push({
    stage: "static_security",
    label: "Static Security & Syntax",
    passed: true,
    message: `Syntax clean, ${byteLength} bytes, no restricted APIs detected.`
  });

  // Stage 2: Load & check decideSquad / decide
  let ctx: vm.Context;
  let hasInit = false;
  try {
    ctx = buildSafeSandbox();
    const script = getOrCompileTacticalScript(codeHash, code, new Map());
    const loaded = script.runInContext(ctx, { timeout: INIT_TIMEOUT_MS }) as {
      decide?: unknown;
      init?: unknown;
    } | null;
    if (!loaded || typeof loaded.decide !== "function") {
      throw new Error("Tactical strategy must define decideSquad(state, memory) or decide(state, memory).");
    }
    hasInit = typeof loaded.init === "function";
    ctx.__decideFn = loaded.decide;
    ctx.__initFn = loaded.init;
  } catch (err) {
    stages.push({
      stage: "interface_contract",
      label: "Tactical Squad Contract",
      passed: false,
      message: err instanceof Error ? err.message : String(err)
    });
    stages.push({
      stage: "smoke_simulation",
      label: "120-Tick Tactical Fog Smoke Test",
      passed: false,
      message: "Skipped because interface check failed."
    });
    stages.push({
      stage: "latency_budget",
      label: "Squad Tick Latency Budget",
      passed: false,
      message: "Skipped because interface check failed."
    });
    return { valid: false, codeHash, byteLength, stages, metrics };
  }

  stages.push({
    stage: "interface_contract",
    label: "Tactical Squad Contract",
    passed: true,
    message: hasInit
      ? "Found required decideSquad(state, memory) and optional init(meta, memory)."
      : "Found required decideSquad(state, memory) function."
  });

  // Stage 3: 120-tick real Tactical Fog smoke simulation across 2 seeds
  const callScript = new vm.Script("__decideFn(__state, __mem)", { filename: "tactical-smoke.js" });
  const smokeErrors: string[] = [];
  let totalMs = 0;
  let maxMs = 0;
  let ticksRun = 0;
  let fireCount = 0;
  let moveCount = 0;

  for (const seed of [101, 202]) {
    const sim = new TacticalFogSimulation(seed);
    const memory: Record<string, unknown> = Object.create(null);
    ctx.__mem = memory;
    if (hasInit) {
      try {
        ctx.__meta = { seed, team: 0, squadSize: 2, variant: "tactical-fog" };
        vm.runInContext("__initFn(__meta, __mem)", ctx, { timeout: INIT_TIMEOUT_MS });
      } catch (err) {
        smokeErrors.push(`init() failed on seed ${seed}: ${err instanceof Error ? err.message : String(err)}`);
        break;
      }
    }

    for (let t = 0; t < 60 && !sim.done; t++) {
      const state = sim.buildStateForTeam(0);
      const t0 = performance.now();
      let raw: unknown;
      try {
        ctx.__state = state;
        raw = callScript.runInContext(ctx, { timeout: TACTICAL_TICK_TIMEOUT_MS });
      } catch (err) {
        smokeErrors.push(`Tick ${t} (seed ${seed}): ${err instanceof Error ? err.message : String(err)}`);
        break;
      }
      const elapsed = performance.now() - t0;
      ticksRun++;
      totalMs += elapsed;
      if (elapsed > maxMs) maxMs = elapsed;

      const parsed = parseSquadAction(
        raw,
        state.allies.map((a) => a.id)
      );
      if (!parsed.ok) {
        smokeErrors.push(`Tick ${t} (seed ${seed}): ${parsed.error}`);
        break;
      }

      const vals = Object.values(parsed.action) as TacticalTankAction[];
      for (const a of vals) {
        if (a.fire) fireCount++;
        if (Math.abs(a.drive) > 0.05 || Math.abs(a.turn) > 0.05 || Math.abs(a.turretTurn) > 0.05) moveCount++;
        if (metrics.sampleActions.length < 3) {
          metrics.sampleActions.push({ drive: a.drive, turn: a.turn, fire: a.fire });
        }
      }

      const dummyOpp: TacticalSquadAction = {
        "2": { drive: 0.4, turn: 0.2, turretTurn: -0.2, fire: t % 20 === 0 },
        "3": { drive: 0.4, turn: -0.2, turretTurn: 0.2, fire: false }
      };
      sim.step([parsed.action, dummyOpp]);
    }
    if (smokeErrors.length > 0) break;
  }

  metrics.ticksSimulated = ticksRun;
  metrics.avgTickMs = ticksRun > 0 ? Number((totalMs / ticksRun).toFixed(3)) : 0;
  metrics.maxTickMs = Number(maxMs.toFixed(3));
  metrics.fireCount = fireCount;
  metrics.moveCount = moveCount;

  const smokePassed = smokeErrors.length === 0 && ticksRun >= 10;
  stages.push({
    stage: "smoke_simulation",
    label: "120-Tick Tactical Fog Smoke Test",
    passed: smokePassed,
    message: smokePassed
      ? `Completed ${ticksRun} ticks across 2 fog-of-war arenas (moves=${moveCount}, fires=${fireCount}).`
      : smokeErrors[0] || "Smoke simulation failed.",
    details: smokeErrors.length > 0 ? smokeErrors : undefined
  });

  const latencyPassed =
    smokePassed && metrics.avgTickMs <= TACTICAL_MAX_AVG_MS && metrics.maxTickMs <= TACTICAL_MAX_PEAK_MS;
  stages.push({
    stage: "latency_budget",
    label: "Squad Tick Latency Budget",
    passed: latencyPassed,
    message: latencyPassed
      ? `Avg ${metrics.avgTickMs}ms/tick (limit ${TACTICAL_MAX_AVG_MS}ms), peak ${metrics.maxTickMs}ms (limit ${TACTICAL_MAX_PEAK_MS}ms).`
      : smokePassed
        ? `Exceeded latency budget: avg ${metrics.avgTickMs}ms (limit ${TACTICAL_MAX_AVG_MS}ms), peak ${metrics.maxTickMs}ms (limit ${TACTICAL_MAX_PEAK_MS}ms).`
        : "Skipped because smoke simulation failed."
  });

  return { valid: stages.every((s) => s.passed), codeHash, byteLength, stages, metrics };
}
