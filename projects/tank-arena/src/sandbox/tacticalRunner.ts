import vm from "node:vm";
import type {
  TacticalSquadAction,
  TacticalTankAction,
  ValidationReport,
  ValidationStage
} from "../shared/types.js";
import { TacticalFogSimulation } from "../engine/index.js";
import { strategyRandomSeed } from "../engine/prng.js";
import {
  decisionBudgetError,
  hashCode,
  MAX_STRATEGY_BYTES,
  StrategyWorkerClient,
  throwIfValidationCancelled,
  VALIDATION_DECISION_BUDGET_MS,
  VALIDATION_RUNS,
  VALIDATION_TICKS_PER_RUN,
  type ValidationOptions
} from "./validator.js";
import { latencyStage, profileValidationLatency } from "./latencyProfile.js";
import { TACTICAL_THINKING_CONFIG } from "./genericDriver.js";
import { parseSquadAction } from "./tacticalMatch.js";

export { executeTacticalMatchInProcess } from "./tacticalMatch.js";

const MAX_STRIKES = 3;
const TACTICAL_TICK_TIMEOUT_MS = 30;
const TACTICAL_MAX_AVG_MS = 12;
const TACTICAL_MAX_PEAK_MS = 30;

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
      }, strategyRandomSeed(seed, team));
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
        const tickRes = await client.tickRaw({ ...state, telemetry });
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
  const latency = profileValidationLatency(runTimings, TACTICAL_THINKING_CONFIG, client.measure);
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
      Number((client.measure === "thread-cpu" ? maxMs : peakWallMs).toFixed(3)),
      TACTICAL_THINKING_CONFIG.hardTimeoutMs,
      latency
    )
  );

  return { valid: stages.every((s) => s.passed), codeHash, byteLength, stages, metrics };
}
