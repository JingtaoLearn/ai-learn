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
import {
  decisionBudgetError,
  hashCode,
  MAX_STRATEGY_BYTES,
  StrategyWorkerClient,
  throwIfValidationCancelled,
  VALIDATION_DECISION_BUDGET_MS,
  VALIDATION_RUNS,
  VALIDATION_TICKS_PER_RUN,
  VALIDATION_TIMING_MEASURE,
  type ValidationOptions
} from "./validator.js";
import { latencyStage, profileValidationLatency } from "./latencyProfile.js";
import {
  runGenericMatch,
  TACTICAL_THINKING_CONFIG,
  type ActorTickTelemetry,
  type StrategyGameAdapter
} from "./genericDriver.js";

const MAX_STRIKES = 3;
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

/**
 * Executes a deterministic 2v2 Tactical Fog match between 2 competing squad strategies.
 */
export function executeTacticalMatchInProcess(
  strategies: StrategyRecord[],
  seed: number,
  maxTicks = TACTICAL_RULES.maxTicks,
  scriptCache: Map<string, vm.Script> = defaultTacticalCache,
  forfeits: ReadonlyArray<string | null | undefined> = []
): { replay: MatchReplay; durationMs: number } {
  if (strategies.length !== 2) {
    throw new Error(`Tactical Fog 2v2 requires exactly 2 squad strategies, got ${strategies.length}`);
  }

  const started = performance.now();
  const sim = new TacticalFogSimulation(seed, { ...TACTICAL_RULES, maxTicks });

  const tapeTicks: TacticalActionTape["ticks"] = [];
  const tapeFaults: TacticalActionTape["faults"] = [];

  const adapter: StrategyGameAdapter<
    Record<string, unknown>,
    TacticalSquadAction,
    TacticalEvent,
    import("../shared/types.js").TacticalReplayFrame
  > = {
    variant: "tactical-fog",
    actorCount: 2,
    maxTicks: sim.rules.maxTicks,
    thinkingConfig: TACTICAL_THINKING_CONFIG,
    staticPayload: { rules: sim.rules },
    entryNames: ["decideSquad(state, memory)", "decide(state, memory)"],

    buildInitMeta(team) {
      return {
        seed,
        team,
        squadSize: sim.rules.squadSize,
        strategyName: strategies[team].name,
        variant: "tactical-fog"
      };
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

  const { frames: tacticalFrames, metrics } = runGenericMatch(adapter, compiled, undefined, forfeits);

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
    tacticalRulesRevision: sim.rulesRevision,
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
export async function validateTacticalStrategyCode(
  code: string,
  options: ValidationOptions = {}
): Promise<ValidationReport> {
  const { signal, decisionBudgetMs = VALIDATION_DECISION_BUDGET_MS } = options;
  const byteLength = Buffer.byteLength(code || "", "utf8");
  const codeHash = hashCode(code || "");
  const stages: ValidationStage[] = [];
  const metrics: ValidationReport["metrics"] = {
    ticksSimulated: 0,
    avgTickMs: 0,
    maxTickMs: 0,
    fireCount: 0,
    moveCount: 0,
    sampleActions: []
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

  // Stage 2: Load & check decideSquad / decide inside an isolated Worker thread (memory-capped!)
  const { client, error: initErr, hasInit } = await StrategyWorkerClient.create(
    code,
    TACTICAL_THINKING_CONFIG.hardTimeoutMs,
    "tactical-fog",
    signal
  );
  if (!client) {
    stages.push({
      stage: "interface_contract",
      label: "Tactical Squad Contract",
      passed: false,
      message: initErr || "Failed to load tactical strategy in isolated worker."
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

  // Stage 3: 120-tick Tactical Fog smoke simulation, 2 seeds x both teams, inside the isolated Worker
  const smokeErrors: string[] = [];
  const runTimings: number[][] = [];
  let totalMs = 0;
  let maxMs = 0;
  let peakWallMs = 0;
  let decisionWallMs = 0;
  let ticksRun = 0;
  let fireCount = 0;
  let moveCount = 0;

  try {
    for (const { seed, seat: team } of VALIDATION_RUNS) {
      const sim = new TacticalFogSimulation(seed);
      const where = `seed ${seed}, team ${team}`;
      const resetRes = await client.reset({
        seed,
        team,
        squadSize: sim.rules.squadSize,
        strategyName: "ValidationCandidate",
        variant: "tactical-fog"
      });
      if (!resetRes.ok) {
        smokeErrors.push(`init() failed (${where}): ${resetRes.error || "Unknown error"}`);
        break;
      }

      const timings: number[] = [];
      runTimings.push(timings);
      const opponentIds = sim.tanks.filter((tk) => tk.team !== team).map((tk) => String(tk.id));
      let lastCpuMs = 0;
      for (let t = 0; t < VALIDATION_TICKS_PER_RUN && !sim.done; t++) {
        throwIfValidationCancelled(signal);
        const state = sim.buildStateForTeam(team);
        const telemetry = { lastCpuMs, lastThinkTicks: 1, totalStalledTicks: 0, unitCpuMs: TACTICAL_THINKING_CONFIG.unitCpuMs };
        const tickRes = await client.tickRaw({ ...state, telemetry }, TACTICAL_THINKING_CONFIG.hardTimeoutMs + 100);
        lastCpuMs = tickRes.cpuMs;
        ticksRun++;
        timings.push(tickRes.cpuMs);
        totalMs += tickRes.cpuMs;
        maxMs = Math.max(maxMs, tickRes.cpuMs);
        peakWallMs = Math.max(peakWallMs, tickRes.elapsedMs);
        decisionWallMs += tickRes.elapsedMs;

        if (!tickRes.ok) {
          smokeErrors.push(`Tick ${t} (${where}): ${tickRes.error || "Execution failed"}`);
          break;
        }
        if (decisionWallMs > decisionBudgetMs) {
          smokeErrors.push(decisionBudgetError(decisionBudgetMs, ticksRun));
          break;
        }

        const parsed = parseSquadAction(
          tickRes.raw,
          state.allies.map((a) => a.id)
        );
        if (!parsed.ok) {
          smokeErrors.push(`Tick ${t} (${where}): ${parsed.error}`);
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
          [opponentIds[0]]: { drive: 0.4, turn: 0.2, turretTurn: -0.2, fire: t % 20 === 0 },
          [opponentIds[1]]: { drive: 0.4, turn: -0.2, turretTurn: 0.2, fire: false }
        };
        sim.step(team === 0 ? [parsed.action, dummyOpp] : [dummyOpp, parsed.action]);
      }
      if (smokeErrors.length > 0) break;
    }
  } finally {
    client.dispose();
  }

  metrics.ticksSimulated = ticksRun;
  metrics.avgTickMs = ticksRun > 0 ? Number((totalMs / ticksRun).toFixed(3)) : 0;
  metrics.maxTickMs = Number(maxMs.toFixed(3));
  metrics.fireCount = fireCount;
  metrics.moveCount = moveCount;
  const latency = profileValidationLatency(runTimings, TACTICAL_THINKING_CONFIG, VALIDATION_TIMING_MEASURE);
  metrics.latency = latency;

  const smokePassed = smokeErrors.length === 0 && ticksRun >= 10;
  stages.push({
    stage: "smoke_simulation",
    label: "120-Tick Tactical Fog Smoke Test",
    passed: smokePassed,
    message: smokePassed
      ? `Completed ${ticksRun} ticks across 2 fog-of-war arenas as both teams (moves=${moveCount}, fires=${fireCount}).`
      : smokeErrors[0] || "Smoke simulation failed.",
    details: smokeErrors.length > 0 ? smokeErrors : undefined
  });

  stages.push(
    latencyStage(
      "Squad Latency & Thinking Profile",
      smokePassed,
      metrics.avgTickMs,
      Number(peakWallMs.toFixed(3)),
      TACTICAL_THINKING_CONFIG.hardTimeoutMs,
      latency
    )
  );

  return { valid: stages.every((s) => s.passed), codeHash, byteLength, stages, metrics };
}
