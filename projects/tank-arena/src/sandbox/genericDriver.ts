import vm from "node:vm";

/**
 * Calibration & fair thread-CPU measurement for the Generic Strategy Match Driver.
 *
 * Uses Linux `CLOCK_THREAD_CPUTIME_ID` via Node.js `process.threadCpuUsage()` so OS scheduling
 * preemption and concurrent containers/workers NEVER inflate a strategy's measured compute cost.
 *
 * Also runs a deterministic 15ms micro-benchmark once per process/worker to normalize CPU clock
 * speed across heterogeneous hosts (e.g. ailearn 2.1GHz vs feng-learn 2.7GHz).
 */

const CALIBRATION_ITERS = 250_000;
// Reference duration (ms) for CALIBRATION_ITERS of 2D geometry math on a ~2.5GHz Xeon core
const REFERENCE_MS = 12.0;

let cachedCpuScale: number | null = null;

function readThreadCpuUs(): number | null {
  const fn = (process as unknown as { threadCpuUsage?: () => { user: number; system: number } }).threadCpuUsage;
  if (typeof fn !== "function") return null;
  const u = fn();
  return u.user + u.system;
}

/** Test hook: pin `cpuScale` (or clear it with null) so timing-dependent outcomes are deterministic. */
export function setCpuNormalizationScaleForTest(scale: number | null): void {
  cachedCpuScale = scale;
}

/**
 * Returns `cpuScale` such that `normalizedMs = rawThreadCpuMs * cpuScale`.
 * Faster CPUs get `cpuScale > 1` (not rewarded with extra ticks); slower CPUs get `cpuScale < 1`.
 */
export function getCpuNormalizationScale(): number {
  if (cachedCpuScale !== null) return cachedCpuScale;
  const t0Us = readThreadCpuUs();
  const t0Wall = performance.now();
  let acc = 0.123456;
  for (let i = 1; i <= CALIBRATION_ITERS; i++) {
    const x = (i & 1023) * 0.001 + acc * 1e-6;
    const y = ((i * 7) & 1023) * 0.001;
    acc += Math.sqrt(x * x + y * y) * 0.0001;
  }
  const t1Us = readThreadCpuUs();
  const elapsedMs = t0Us !== null && t1Us !== null ? (t1Us - t0Us) / 1000 : performance.now() - t0Wall;
  // Clamp scale to [0.5, 2.0] to guard against degenerate readings
  const rawScale = elapsedMs > 0.2 ? REFERENCE_MS / elapsedMs : 1.0;
  cachedCpuScale = Math.max(0.5, Math.min(2.0, Number(rawScale.toFixed(3))));
  if (acc < 0) cachedCpuScale = 1.0; // prevent dead-code elimination
  return cachedCpuScale;
}

export interface ThinkingLatencyConfig {
  /** Standard normalized CPU ms per 1 game tick (thinking unit). */
  unitCpuMs: number;
  /** Maximum game ticks a single decision may stall before hard-interrupt (10s = 200 ticks). */
  maxStallTicks: number;
  /** Hard wall-clock safety cap (ms) against infinite loops (`while(true){}`). */
  hardTimeoutMs: number;
  /** Consecutive hard-timeout / runtime-crash strikes before DQ. */
  maxConsecutiveFaults: number;
}

export const CLASSIC_THINKING_CONFIG: ThinkingLatencyConfig = {
  unitCpuMs: 8,
  maxStallTicks: 200,
  hardTimeoutMs: 400,
  maxConsecutiveFaults: 3
};

export const TACTICAL_THINKING_CONFIG: ThinkingLatencyConfig = {
  unitCpuMs: 12,
  maxStallTicks: 200,
  hardTimeoutMs: 500,
  maxConsecutiveFaults: 3
};

/** Wall-clock cap (ms) for loading a strategy and running its optional init() in a match. */
export const INIT_TIMEOUT_MS = 150;

/** First decision of a match is charged at this weight to discount V8 JIT cold start. */
export const FIRST_CALL_CPU_WEIGHT = 0.35;

/** Ticks one decision occupies in a match: the executing tick plus the coasting (stalled) ticks before it. */
export function thinkTicksFor(effectiveCpuMs: number, cfg: ThinkingLatencyConfig): number {
  return Math.max(1, Math.min(cfg.maxStallTicks, Math.ceil(effectiveCpuMs / cfg.unitCpuMs)));
}

export interface CompiledActorRuntime {
  ctx: vm.Context;
  hasInit: boolean;
}

export interface ActorTickTelemetry {
  lastCpuMs: number;
  lastThinkTicks: number;
  totalStalledTicks: number;
  unitCpuMs: number;
}

export interface StrategyGameAdapter<TState, TAction, TEvent, TFrame> {
  readonly variant: string;
  readonly actorCount: number;
  readonly thinkingConfig: ThinkingLatencyConfig;
  readonly staticPayload: Record<string, unknown>;
  readonly entryNames: string[];
  /** Called once per actor to build init(meta, memory) argument. */
  buildInitMeta(actorIndex: number): unknown;
  /** Whether the actor is still alive/active and should be queried when not stalled. */
  isActorActive(actorIndex: number): boolean;
  /** Build dynamic per-tick state (excluding static arena/rules which are pre-injected once). */
  buildDynamicState(actorIndex: number, telemetry: ActorTickTelemetry): TState;
  /** Validate and normalize raw JSON output from decide()/decideSquad(). */
  parseAction(actorIndex: number, raw: unknown): { ok: true; action: TAction } | { ok: false; error: string };
  /** Option B: Realistic inertial coasting action while thinking (preserve drive/turn, disable fire). */
  coastAction(actorIndex: number, lastAction: TAction | null): TAction;
  /** Handle fatal DQ of an actor (e.g. init failure or 3 consecutive crashes/infinite loops). */
  disqualifyActor(actorIndex: number, reason: string, events: TEvent[]): void;
  /** Record a non-fatal fault event (single crash or infinite-loop reset). */
  makeFaultEvent(tick: number, actorIndex: number, reason: string, disqualified: boolean): TEvent;
  /** Record action & optional fault into compact tape. */
  recordTick(actions: Array<TAction | null>): void;
  recordFault(tick: number, actorIndex: number, reason: string, disqualified: boolean): void;
  /** Advance simulation by 1 tick. */
  step(actions: Array<TAction | null>, preEvents: TEvent[]): TFrame;
  /** Capture initial tick 0 frame. */
  captureInitialFrame(bootEvents: TEvent[]): TFrame;
  isDone(): boolean;
  getCurrentTick(): number;
}

export interface ActorRunMetrics {
  avgTickMs: number;
  maxTickMs: number;
  stalledTicks: number;
  faults: number;
  disqualifiedReason?: string;
}

const INVOKE_INIT_SCRIPT = new vm.Script("__invokeInit(__argJson)", { filename: "driver-init.js" });
const INVOKE_DECIDE_SCRIPT = new vm.Script("__invokeDecide(__argJson)", { filename: "driver-tick.js" });
const SET_STATIC_SCRIPT = new vm.Script("__setStatic(__argJson)", { filename: "driver-static.js" });

/**
 * Creates a strictly isolated VM Realm with ZERO host-realm object references
 * and pre-injected static arena/rules merged inside the sandbox on each tick
 * (eliminating redundant per-tick serialization of static walls/bushes/rules).
 */
export function createDriverRealm(staticPayload: Record<string, unknown>): vm.Context {
  const ctx = vm.createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false }
  });
  vm.runInContext(
    `"use strict";
     const __mem = Object.create(null);
     let __decideFn = null;
     let __initFn = null;
     let __staticData = Object.create(null);
     function __setStatic(staticJson) {
       __staticData = JSON.parse(staticJson);
     }
     function __invokeInit(metaJson) {
       if (typeof __initFn === "function") {
         __initFn(JSON.parse(metaJson), __mem);
       }
     }
     function __invokeDecide(dynJson) {
       const state = JSON.parse(dynJson);
       for (const k in __staticData) {
         if (!(k in state)) state[k] = __staticData[k];
       }
       const res = __decideFn(state, __mem);
       return JSON.stringify(res);
     }`,
    ctx,
    { timeout: 50 }
  );
  ctx.__argJson = JSON.stringify(staticPayload);
  try {
    SET_STATIC_SCRIPT.runInContext(ctx, { timeout: 50 });
  } finally {
    ctx.__argJson = "";
  }
  return ctx;
}

/**
 * Executes a single decision call inside an isolated Realm and measures fair thread-CPU time.
 */
function measureDecideCall(
  ctx: vm.Context,
  dynStateJson: string,
  hardTimeoutMs: number,
  cpuScale: number
): { raw?: unknown; cpuMs: number; error?: string; timedOut?: boolean } {
  ctx.__argJson = dynStateJson;
  const cpuStartUs = readThreadCpuUs();
  const wallStart = performance.now();
  let rawJson: unknown;
  let error: string | undefined;
  let timedOut = false;

  try {
    rawJson = INVOKE_DECIDE_SCRIPT.runInContext(ctx, { timeout: hardTimeoutMs });
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    if (error.includes("timed out")) timedOut = true;
  } finally {
    ctx.__argJson = "";
  }

  const cpuEndUs = readThreadCpuUs();
  const rawMs =
    cpuStartUs !== null && cpuEndUs !== null
      ? Math.max(0, (cpuEndUs - cpuStartUs) / 1000)
      : Math.max(0, performance.now() - wallStart);
  const cpuMs = rawMs * cpuScale;

  if (error) return { cpuMs, error, timedOut };
  if (typeof rawJson !== "string") return { raw: undefined, cpuMs };
  return { raw: JSON.parse(rawJson), cpuMs };
}

/**
 * Generic Strategy Match Driver shared across ALL game variants (Classic, Tactical Fog, and future games).
 *
 * Implements realistic Thinking Latency (Option B):
 * - No artificial 25ms instant-death disqualification.
 * - Each decision consumes `thinkTicks = max(1, ceil(normCpuMs / unitCpuMs))` game ticks.
 * - While thinking (ticks 1 .. thinkTicks - 1), the chassis coasts with its last drive/turn and fire=false.
 * - On tick `thinkTicks`, the computed action executes.
 * - Only true infinite loops (> hardTimeoutMs) or 3 consecutive runtime crashes trigger reboot/DQ.
 */
export function runGenericMatch<TState, TAction, TEvent, TFrame>(
  adapter: StrategyGameAdapter<TState, TAction, TEvent, TFrame>,
  compiledScripts: Array<{ script: vm.Script; name: string }>,
  initTimeoutMs = INIT_TIMEOUT_MS
): { frames: TFrame[]; metrics: ActorRunMetrics[] } {
  const n = adapter.actorCount;
  const cfg = adapter.thinkingConfig;
  const cpuScale = getCpuNormalizationScale();

  const contexts: Array<vm.Context | null> = new Array(n).fill(null);
  const consecutiveFaults = new Array<number>(n).fill(0);
  const totalFaults = new Array<number>(n).fill(0);
  const totalCpuMs = new Array<number>(n).fill(0);
  const decisionCounts = new Array<number>(n).fill(0);
  const maxCpuMs = new Array<number>(n).fill(0);
  const stalledTicks = new Array<number>(n).fill(0);
  const dqReason = new Array<string | undefined>(n).fill(undefined);

  // Per-actor thinking latency queue (Option B inertial coasting)
  const stallRemaining = new Array<number>(n).fill(0);
  const pendingAction = new Array<TAction | null>(n).fill(null);
  const lastExecutedAction = new Array<TAction | null>(n).fill(null);
  const lastCpuMs = new Array<number>(n).fill(0);
  const lastThinkTicks = new Array<number>(n).fill(1);
  const warmedUp = new Array<boolean>(n).fill(false);

  const bootEvents: TEvent[] = [];

  // 1. Boot each actor in its own isolated Realm with pre-injected static arena/rules
  for (let i = 0; i < n; i++) {
    try {
      const ctx = createDriverRealm(adapter.staticPayload);
      const rawLoaded = compiledScripts[i].script.runInContext(ctx, { timeout: initTimeoutMs });
      const loaded =
        typeof rawLoaded === "string"
          ? (JSON.parse(rawLoaded) as { hasDecide: boolean; hasInit: boolean })
          : null;

      if (!loaded || !loaded.hasDecide) {
        throw new Error(`Strategy must define ${adapter.entryNames.join(" or ")}.`);
      }

      if (loaded.hasInit) {
        ctx.__argJson = JSON.stringify(adapter.buildInitMeta(i));
        try {
          INVOKE_INIT_SCRIPT.runInContext(ctx, { timeout: initTimeoutMs });
        } finally {
          ctx.__argJson = "";
        }
      }

      contexts[i] = ctx;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      dqReason[i] = reason;
      totalFaults[i]++;
      adapter.disqualifyActor(i, reason, bootEvents);
      adapter.recordFault(-1, i, reason, true);
    }
  }

  const frames: TFrame[] = [adapter.captureInitialFrame(bootEvents)];

  // 2. Main simulation loop with realistic thinking latency
  while (!adapter.isDone()) {
    const tick = adapter.getCurrentTick();
    const preEvents: TEvent[] = [];
    const actions: Array<TAction | null> = new Array(n).fill(null);

    for (let i = 0; i < n; i++) {
      if (!adapter.isActorActive(i)) continue;
      const ctx = contexts[i];
      if (!ctx) continue;

      // Case A: Actor is still thinking from an earlier heavy tick -> Option B inertial coasting!
      if (stallRemaining[i] > 0) {
        stallRemaining[i]--;
        if (stallRemaining[i] === 0 && pendingAction[i] !== null) {
          // Thinking finished on this tick -> execute the delayed action!
          const act = pendingAction[i]!;
          pendingAction[i] = null;
          actions[i] = act;
          lastExecutedAction[i] = act;
        } else {
          // Still thinking -> coast with previous drive/turn and fire=false
          stalledTicks[i]++;
          actions[i] = adapter.coastAction(i, lastExecutedAction[i]);
        }
        continue;
      }

      // Case B: Actor is ready to think on current tick
      const telemetry: ActorTickTelemetry = {
        lastCpuMs: Number(lastCpuMs[i].toFixed(3)),
        lastThinkTicks: lastThinkTicks[i],
        totalStalledTicks: stalledTicks[i],
        unitCpuMs: cfg.unitCpuMs
      };
      const dynState = adapter.buildDynamicState(i, telemetry);
      const dynJson = JSON.stringify(dynState);

      const res = measureDecideCall(ctx, dynJson, cfg.hardTimeoutMs, cpuScale);
      const isColdTick = !warmedUp[i];
      warmedUp[i] = true;

      const effectiveCpuMs = isColdTick ? res.cpuMs * FIRST_CALL_CPU_WEIGHT : res.cpuMs;

      decisionCounts[i]++;
      totalCpuMs[i] += effectiveCpuMs;
      if (effectiveCpuMs > maxCpuMs[i]) maxCpuMs[i] = effectiveCpuMs;
      lastCpuMs[i] = effectiveCpuMs;

      let errMsg: string | null = res.error ?? null;
      let parsedAction: TAction | null = null;

      if (!errMsg) {
        const parsed = adapter.parseAction(i, res.raw);
        if (parsed.ok) {
          parsedAction = parsed.action;
        } else {
          errMsg = parsed.error;
        }
      }

      if (errMsg) {
        consecutiveFaults[i]++;
        totalFaults[i]++;

        if (consecutiveFaults[i] >= cfg.maxConsecutiveFaults) {
          dqReason[i] = errMsg;
          contexts[i] = null;
          adapter.disqualifyActor(i, errMsg, preEvents);
          adapter.recordFault(tick, i, errMsg, true);
        } else {
          preEvents.push(adapter.makeFaultEvent(tick, i, errMsg, false));
          adapter.recordFault(tick, i, errMsg, false);
          // If it hit the infinite-loop hard timeout, simulate a brief onboard reboot stall (10 ticks = 0.5s)
          if (res.timedOut) {
            stallRemaining[i] = Math.min(10, cfg.maxStallTicks);
            pendingAction[i] = null;
            lastThinkTicks[i] = stallRemaining[i] + 1;
          }
          actions[i] = adapter.coastAction(i, lastExecutedAction[i]);
        }
      } else if (parsedAction !== null) {
        consecutiveFaults[i] = 0;
        const thinkTicks = thinkTicksFor(effectiveCpuMs, cfg);
        lastThinkTicks[i] = thinkTicks;

        if (thinkTicks === 1) {
          // Fast enough for 1 game tick -> execute immediately!
          actions[i] = parsedAction;
          lastExecutedAction[i] = parsedAction;
        } else {
          // Realistic Thinking Latency: coast for (thinkTicks - 1) ticks, execute when done!
          stallRemaining[i] = thinkTicks - 1;
          pendingAction[i] = parsedAction;
          stalledTicks[i]++;
          actions[i] = adapter.coastAction(i, lastExecutedAction[i]);
        }
      }
    }

    adapter.recordTick(actions);
    frames.push(adapter.step(actions, preEvents));
  }

  const metrics: ActorRunMetrics[] = Array.from({ length: n }, (_, i) => ({
    avgTickMs: decisionCounts[i] > 0 ? Number((totalCpuMs[i] / decisionCounts[i]).toFixed(3)) : 0,
    maxTickMs: Number(maxCpuMs[i].toFixed(3)),
    stalledTicks: stalledTicks[i],
    faults: totalFaults[i],
    disqualifiedReason: dqReason[i]
  }));

  return { frames, metrics };
}
