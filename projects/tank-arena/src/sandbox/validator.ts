import crypto from "node:crypto";
import vm from "node:vm";
import { Worker } from "node:worker_threads";
import type {
  StrategyAction,
  StrategyState,
  ValidationLatencyProfile,
  ValidationReport,
  ValidationStage
} from "../shared/types.js";
import { TankSimulation } from "../engine/index.js";
import { strategyRandomSeed } from "../engine/prng.js";
import { getCpuNormalizationScale } from "./cpuCalibration.js";
import { callTimeoutMs, CLASSIC_THINKING_CONFIG, INIT_TIMEOUT_MS, threadCpuCaps } from "./genericDriver.js";
import { latencyStage, profileValidationLatency } from "./latencyProfile.js";
import { hostThreadBudget } from "./threadBudget.js";
import { STRATEGY_WORKER_SOURCE } from "./workerSource.js";

export const MAX_STRATEGY_BYTES = 64 * 1024;
export const TICK_TIMEOUT_MS = 25;
export const MAX_AVG_TICK_MS = 8;
export const MAX_PEAK_TICK_MS = 25;

/** Each validation run seats the candidate on a different side so seat-specific IDs and spawns are exercised. */
export const VALIDATION_RUNS = [
  { seed: 101, seat: 0 },
  { seed: 101, seat: 1 },
  { seed: 202, seat: 0 },
  { seed: 202, seat: 1 }
] as const;
export const VALIDATION_TICKS_PER_RUN = 30;

// The worker's own caps decide, as in matches; these only catch a hung or slow-spawning worker.
const WORKER_SLACK_MS = 500;
const TICK_SLACK_MS = 100;

/** Wall-clock the smoke test's decisions may take in total, bounding the CPU one validation uses. */
export const VALIDATION_DECISION_BUDGET_MS = 15_000;
/** Validation workers alive at once; each can keep a core busy. */
export const MAX_CONCURRENT_VALIDATIONS = 2;

/** Validations one caller may have waiting for a slot; a guard on memory, far above what any honest client queues. */
export const MAX_QUEUED_VALIDATIONS_PER_PRINCIPAL = 32;

export interface ValidationOptions {
  /** Aborting cancels a queued or running validation with a 503 ValidationCancelledError. */
  signal?: AbortSignal;
  decisionBudgetMs?: number;
  /** Who asks, e.g. an Auto Eval competitor: waiting callers take turns for free slots. */
  principal?: string;
}

export class ValidationCancelledError extends Error {
  readonly statusCode = 503;
  constructor() {
    super("Validation was cancelled: the request ran out of time or its client disconnected. Retry later.");
    this.name = "ValidationCancelledError";
  }
}

export function throwIfValidationCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ValidationCancelledError();
}

export class ValidationQueueFullError extends Error {
  readonly statusCode = 429;
  readonly retryAfterSec = 5;
  constructor() {
    super(`This client already has ${MAX_QUEUED_VALIDATIONS_PER_PRINCIPAL} validations waiting. Retry when some finish.`);
    this.name = "ValidationQueueFullError";
  }
}

let validationSlotsInUse = 0;
// Waiters per principal; Map order is the rotation, and a served principal moves to the back.
const validationWaiters = new Map<string, Array<() => void>>();

export function validationsRunning(): number {
  return validationSlotsInUse;
}

/** Validations waiting for a slot, in all. */
export function validationsQueued(): number {
  let n = 0;
  for (const queue of validationWaiters.values()) n += queue.length;
  return n;
}

function nextValidationWaiter(): (() => void) | undefined {
  for (const [principal, queue] of validationWaiters) {
    const next = queue.shift();
    validationWaiters.delete(principal);
    if (queue.length) validationWaiters.set(principal, queue);
    if (next) return next;
  }
  return undefined;
}

/**
 * Waits for a validation slot. Waiting principals take turns, each in its own order, so one caller's burst delays
 * only itself. The returned release hands the slot to the next turn.
 */
async function acquireValidationSlot(signal?: AbortSignal, principal = ""): Promise<() => void> {
  throwIfValidationCancelled(signal);
  if (validationSlotsInUse < MAX_CONCURRENT_VALIDATIONS && validationWaiters.size === 0) {
    validationSlotsInUse++;
  } else {
    const queue = validationWaiters.get(principal) ?? [];
    if (queue.length >= MAX_QUEUED_VALIDATIONS_PER_PRINCIPAL) throw new ValidationQueueFullError();
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const waiting = validationWaiters.get(principal);
        const i = waiting ? waiting.indexOf(granted) : -1;
        if (i >= 0) waiting!.splice(i, 1);
        if (waiting && !waiting.length) validationWaiters.delete(principal);
        reject(new ValidationCancelledError());
      };
      const granted = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      queue.push(granted);
      if (!validationWaiters.has(principal)) validationWaiters.set(principal, queue);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = nextValidationWaiter();
    if (next) next();
    else validationSlotsInUse--;
  };
}

export function decisionBudgetError(budgetMs: number, ticks: number): string {
  return `Smoke-test decisions used up the ${budgetMs / 1000} s total decision budget after ${ticks} ticks.`;
}

interface ForbiddenRule {
  pattern: RegExp;
  label: string;
}

const FORBIDDEN_RULES: ForbiddenRule[] = [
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

export function hashCode(code: string): string {
  return crypto.createHash("sha256").update(code, "utf8").digest("hex");
}

/**
 * The source as the scan reads it: `\u` escapes decoded, comments blanked, string text kept. Advisory only; the realm
 * has no host globals and no code generation from strings.
 */
export function scanText(source: string): string {
  const text = source.replace(/\\u\{([0-9a-fA-F]{1,6})\}|\\u([0-9a-fA-F]{4})/g, (_, wide?: string, short?: string) => {
    const cp = parseInt(wide ?? short ?? "", 16);
    return cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
  });
  let out = "";
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") {
      out += ch + (text[i + 1] ?? "");
      i++;
    } else if (quote) {
      out += ch;
      if (ch === quote) quote = "";
    } else if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      out += ch;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i + 1 < text.length && text[i + 1] !== "\n") i++;
      out += " ";
    } else if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
      out += " ";
    } else {
      out += ch;
    }
  }
  return out;
}

/** Labels of the restricted APIs the source names outside comments. */
export function forbiddenApis(source: string): string[] {
  const text = scanText(source);
  return FORBIDDEN_RULES.filter((rule) => rule.pattern.test(text)).map((rule) => rule.label);
}

export class StrategyWorkerClient {
  private worker: Worker;
  private nextId = 1;
  private disposed = false;

  private constructor(
    worker: Worker,
    private readonly releaseSlot: () => void,
    /** What the worker's decision timings measure, as its hard caps do. */
    readonly measure: ValidationLatencyProfile["measure"],
    private readonly tickWallMs: number,
    private readonly initWallMs: number
  ) {
    this.worker = worker;
  }

  /** Waits for one of the MAX_CONCURRENT_VALIDATIONS slots, then a host thread; both are held until dispose(). */
  static async create(
    code: string,
    tickTimeoutMs = TICK_TIMEOUT_MS,
    mode: "classic" | "tactical-fog" = "classic",
    signal?: AbortSignal,
    principal?: string
  ): Promise<{
    client: StrategyWorkerClient | null;
    error?: string;
    hasInit?: boolean;
  }> {
    const releaseSlot = await acquireValidationSlot(signal, principal);
    let releaseThread: () => void;
    try {
      releaseThread = await hostThreadBudget().acquire("validation", signal, () => new ValidationCancelledError());
    } catch (err) {
      releaseSlot();
      throw err;
    }
    const release = () => {
      releaseThread();
      releaseSlot();
    };
    const onCpu = threadCpuCaps();
    const tickWallMs = callTimeoutMs(tickTimeoutMs);
    const initWallMs = callTimeoutMs(INIT_TIMEOUT_MS);
    const created = await new Promise<{ client: StrategyWorkerClient | null; error?: string; hasInit?: boolean }>((resolve) => {
      const worker = new Worker(STRATEGY_WORKER_SOURCE, {
        eval: true,
        workerData: {
          code,
          mode,
          tickTimeoutMs,
          initTimeoutMs: INIT_TIMEOUT_MS,
          threadCpu: onCpu,
          cpuScale: onCpu ? getCpuNormalizationScale() : 1,
          tickWallMs,
          initWallMs
        },
        resourceLimits: {
          maxOldGenerationSizeMb: 48,
          maxYoungGenerationSizeMb: 16
        }
      });

      const timer = setTimeout(() => {
        worker.terminate().catch(() => {});
        resolve({ client: null, error: "Strategy worker did not start in time." });
      }, WORKER_SLACK_MS + initWallMs);

      worker.once("message", (msg: { type?: string; ok?: boolean; error?: string; hasInit?: boolean }) => {
        clearTimeout(timer);
        if (msg.type === "ready" && msg.ok) {
          const measure = onCpu ? "thread-cpu" : "wall-clock";
          resolve({ client: new StrategyWorkerClient(worker, release, measure, tickWallMs, initWallMs), hasInit: msg.hasInit });
        } else {
          worker.terminate().catch(() => {});
          resolve({ client: null, error: msg.error || "Failed to load strategy." });
        }
      });

      worker.once("error", (err) => {
        clearTimeout(timer);
        worker.terminate().catch(() => {});
        resolve({ client: null, error: err.message || String(err) });
      });
    });
    if (!created.client) release();
    return created;
  }

  /** A fresh realm for the next run; its Math.random draws what a match with that seed draws for that seat. */
  async reset(meta: Record<string, unknown>, randomSeed: number): Promise<{ ok: boolean; error?: string }> {
    if (this.disposed) return { ok: false, error: "Worker already terminated." };
    const id = this.nextId++;
    return new Promise((resolve) => {
      // Loading and init() may each run to their wall-clock limit.
      const timer = setTimeout(() => {
        this.dispose();
        resolve({ ok: false, error: "init(meta, memory) timed out." });
      }, WORKER_SLACK_MS + 2 * this.initWallMs);

      const onMsg = (msg: { type?: string; id?: number; ok?: boolean; error?: string }) => {
        if (msg.type === "reset_done" && msg.id === id) {
          clearTimeout(timer);
          this.worker.off("message", onMsg);
          resolve({ ok: Boolean(msg.ok), error: msg.error });
        }
      };
      this.worker.on("message", onMsg);
      this.worker.postMessage({ type: "reset", id, meta, randomSeed });
    });
  }

  async decide(state: StrategyState): Promise<{
    ok: boolean;
    action?: StrategyAction;
    elapsedMs: number;
    /** Strategy timing in `measure` units. */
    cpuMs: number;
    error?: string;
    timedOut?: boolean;
  }> {
    const guardMs = this.tickWallMs + TICK_SLACK_MS;
    if (this.disposed) {
      return { ok: false, elapsedMs: guardMs, cpuMs: guardMs, error: "Worker terminated." };
    }
    const id = this.nextId++;
    const started = performance.now();

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.dispose();
        const elapsedMs = Number((performance.now() - started).toFixed(2));
        resolve({
          ok: false,
          elapsedMs,
          cpuMs: elapsedMs,
          error: `Strategy exceeded hard tick limit (${guardMs}ms) and was terminated.`,
          timedOut: true
        });
      }, guardMs);

      const onMsg = (msg: {
        type?: string;
        id?: number;
        ok?: boolean;
        action?: StrategyAction;
        elapsedMs?: number;
        cpuMs?: number;
        error?: string;
      }) => {
        if (msg.type === "action" && msg.id === id) {
          clearTimeout(timer);
          this.worker.off("message", onMsg);
          const elapsedMs = Number((msg.elapsedMs ?? performance.now() - started).toFixed(3));
          resolve({
            ok: Boolean(msg.ok),
            action: msg.action,
            elapsedMs,
            cpuMs: Number((msg.cpuMs ?? elapsedMs).toFixed(3)),
            error: msg.error
          });
        }
      };
      this.worker.on("message", onMsg);
      this.worker.postMessage({ type: "tick", id, state });
    });
  }

  async tickRaw(state: unknown): Promise<{
    ok: boolean;
    raw?: unknown;
    elapsedMs: number;
    /** Strategy timing in `measure` units. */
    cpuMs: number;
    timedOut?: boolean;
    error?: string;
  }> {
    if (this.disposed) return { ok: false, elapsedMs: 0, cpuMs: 0, error: "Worker disposed" };
    const guardMs = this.tickWallMs + TICK_SLACK_MS;
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.dispose();
        resolve({
          ok: false,
          elapsedMs: guardMs,
          cpuMs: guardMs,
          timedOut: true,
          error: `Strategy hard-timed out (> ${guardMs}ms).`
        });
      }, guardMs);

      const onMsg = (msg: {
        id?: number;
        ok?: boolean;
        raw?: unknown;
        elapsedMs?: number;
        cpuMs?: number;
        timedOut?: boolean;
        error?: string;
      }) => {
        if (msg.id !== id) return;
        clearTimeout(timer);
        this.worker.off("message", onMsg);
        resolve({
          ok: Boolean(msg.ok),
          raw: msg.raw,
          elapsedMs: Number(msg.elapsedMs || 0),
          cpuMs: Number(msg.cpuMs ?? msg.elapsedMs ?? 0),
          timedOut: msg.timedOut,
          error: msg.error
        });
      };

      this.worker.on("message", onMsg);
      this.worker.postMessage({ id, type: "tick", state });
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.worker.terminate().catch(() => {});
    this.releaseSlot();
  }
}

/**
 * Runs the 4-stage unified strategy validation pipeline:
 * 1. Static security & syntax verification
 * 2. Unified interface contract check (`decide(state, memory)`)
 * 3. 120-tick smoke simulation across 2 deterministic ricochet seeds, candidate in both seats
 * 4. Hard-cap check plus decision percentiles and the stalls the match driver would charge
 */
export async function validateStrategyCode(code: string, options: ValidationOptions = {}): Promise<ValidationReport> {
  const { signal, decisionBudgetMs = VALIDATION_DECISION_BUDGET_MS, principal } = options;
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

  // Stage 1: Static security & syntax check
  const staticErrors: string[] = [];
  if (!code || !code.trim()) {
    staticErrors.push("Strategy source code cannot be empty.");
  }
  if (byteLength > MAX_STRATEGY_BYTES) {
    staticErrors.push(`Code exceeds ${MAX_STRATEGY_BYTES} bytes limit (got ${byteLength} bytes).`);
  }

  for (const label of forbiddenApis(code || "")) staticErrors.push(`Forbidden API or syntax detected: ${label}`);

  if (staticErrors.length === 0) {
    try {
      new vm.Script(`"use strict";\n${code}\n`, { filename: "syntax-check.js" });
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
      label: "Unified Interface Contract",
      passed: false,
      message: "Skipped because static check failed."
    });
    stages.push({
      stage: "smoke_simulation",
      label: "120-Tick Physics Smoke Test",
      passed: false,
      message: "Skipped because static check failed."
    });
    stages.push({
      stage: "latency_budget",
      label: "Tick Latency Budget",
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

  // Stage 2: Load in isolated worker & check unified interface
  const created = await StrategyWorkerClient.create(code, CLASSIC_THINKING_CONFIG.hardTimeoutMs, "classic", signal, principal);
  if (!created.client) {
    stages.push({
      stage: "interface_contract",
      label: "Unified Interface Contract",
      passed: false,
      message: created.error || "Failed to initialize strategy."
    });
    stages.push({
      stage: "smoke_simulation",
      label: "120-Tick Physics Smoke Test",
      passed: false,
      message: "Skipped because interface contract check failed."
    });
    stages.push({
      stage: "latency_budget",
      label: "Tick Latency Budget",
      passed: false,
      message: "Skipped because interface contract check failed."
    });
    return { valid: false, codeHash, byteLength, stages, metrics };
  }

  const client = created.client;
  stages.push({
    stage: "interface_contract",
    label: "Unified Interface Contract",
    passed: true,
    message: created.hasInit
      ? "Found required decide(state, memory) and optional init(meta, memory)."
      : "Found required decide(state, memory) function."
  });

  // Stage 3: 120-tick smoke simulation, 2 seeds x both seats
  const smokeErrors: string[] = [];
  const runTimings: number[][] = [];
  let totalMs = 0;
  let maxMs = 0;
  let peakWallMs = 0;
  let decisionWallMs = 0;
  let ticksRun = 0;
  let fireCount = 0;
  let moveCount = 0;
  const samples: StrategyAction[] = [];

  try {
    for (const { seed, seat } of VALIDATION_RUNS) {
      const candidate = { strategyId: "candidate", name: "Candidate" };
      const dummy = { strategyId: "sparring", name: "SparringDummy" };
      const sim = new TankSimulation(seed, seat === 0 ? [candidate, dummy] : [dummy, candidate]);
      const where = `seed ${seed}, seat ${seat}`;
      const resetRes = await client.reset(
        { seed, seat, totalTanks: 2, strategyName: sim.tanks[seat].name },
        strategyRandomSeed(seed, seat)
      );
      if (!resetRes.ok) {
        smokeErrors.push(`init() failed (${where}): ${resetRes.error}`);
        break;
      }

      const timings: number[] = [];
      runTimings.push(timings);
      let lastCpuMs = 0;
      for (let t = 0; t < VALIDATION_TICKS_PER_RUN && !sim.done; t++) {
        throwIfValidationCancelled(signal);
        const state = sim.buildStateForTank(seat);
        state.telemetry = { lastCpuMs, lastThinkTicks: 1, totalStalledTicks: 0, unitCpuMs: CLASSIC_THINKING_CONFIG.unitCpuMs };
        const res = await client.decide(state);
        lastCpuMs = res.cpuMs;
        ticksRun++;
        timings.push(res.cpuMs);
        totalMs += res.cpuMs;
        maxMs = Math.max(maxMs, res.cpuMs);
        peakWallMs = Math.max(peakWallMs, res.elapsedMs);
        decisionWallMs += res.elapsedMs;

        if (!res.ok || !res.action) {
          smokeErrors.push(`Tick ${t} (${where}): ${res.error || "Invalid action"}`);
          break;
        }
        if (decisionWallMs > decisionBudgetMs) {
          smokeErrors.push(decisionBudgetError(decisionBudgetMs, ticksRun));
          break;
        }
        if (res.action.fire) fireCount++;
        if (Math.abs(res.action.drive) > 0.05 || Math.abs(res.action.turn) > 0.05) moveCount++;
        if (samples.length < 3) samples.push(res.action);

        // Simple deterministic sparring partner so shells & ricochets occur during smoke test
        const sparringAction: StrategyAction = {
          drive: 0.4,
          turn: Math.sin(t * 0.2) * 0.5,
          fire: t % 15 === 0
        };
        sim.step(seat === 0 ? [res.action, sparringAction] : [sparringAction, res.action]);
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
  metrics.sampleActions = samples;
  const latency = profileValidationLatency(runTimings, CLASSIC_THINKING_CONFIG, client.measure);
  metrics.latency = latency;

  const smokePassed = smokeErrors.length === 0 && ticksRun >= 10;
  stages.push({
    stage: "smoke_simulation",
    label: "120-Tick Physics Smoke Test",
    passed: smokePassed,
    message: smokePassed
      ? `Completed ${ticksRun} ticks cleanly across 2 ricochet arenas from both seats (moves=${moveCount}, fires=${fireCount}).`
      : smokeErrors[0] || "Smoke simulation failed.",
    details: smokeErrors.length > 0 ? smokeErrors : undefined
  });

  // Stage 4: only the hard cap fails validation; stalls are reported as the driver would charge them.
  stages.push(
    latencyStage(
      "Tick Latency & Thinking Profile",
      smokePassed,
      metrics.avgTickMs,
      Number((client.measure === "thread-cpu" ? maxMs : peakWallMs).toFixed(3)),
      CLASSIC_THINKING_CONFIG.hardTimeoutMs,
      latency
    )
  );

  const valid = stages.every((s) => s.passed);
  return { valid, codeHash, byteLength, stages, metrics };
}
