import { types } from "node:util";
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

/** Slowest host the CPU normalization accounts for; slower readings are clamped. */
export const MIN_CPU_SCALE = 0.5;

let cachedCpuScale: number | null = null;
let threadCpuClockForTest: (() => number) | null = null;

function readThreadCpuUs(): number | null {
  if (threadCpuClockForTest) return threadCpuClockForTest();
  const fn = (process as unknown as { threadCpuUsage?: () => { user: number; system: number } }).threadCpuUsage;
  if (typeof fn !== "function") return null;
  const u = fn();
  return u.user + u.system;
}

/** Test hook: pin `cpuScale` (or clear it with null) so timing-dependent outcomes are deterministic. */
export function setCpuNormalizationScaleForTest(scale: number | null): void {
  cachedCpuScale = scale;
}

// Windows thread CPU clocks advance in ~15.6 ms steps, so only Linux judges the hard caps on them.
const THREAD_CPU_CAPS = process.platform === "linux" && readThreadCpuUs() !== null;
let threadCpuCapsForTest: boolean | null = null;

/** Whether the hard caps judge normalized thread CPU; otherwise they are wall-clock vm timeouts. */
export function threadCpuCaps(): boolean {
  return threadCpuCapsForTest ?? THREAD_CPU_CAPS;
}

/** Test hook: judge the hard caps on thread CPU (true) or the wall clock (false); null restores the platform's choice. */
export function setThreadCpuCapsForTest(on: boolean | null): void {
  threadCpuCapsForTest = on;
}

/** Test hook: read this thread's CPU time (µs) from `clock`; null restores the OS clock. */
export function setThreadCpuClockForTest(clock: (() => number) | null): void {
  threadCpuClockForTest = clock;
}

/** Wall-clock time a call judged on CPU may run before it is stopped: far beyond any call under its cap, even when starved. */
export function wallLimitMs(capMs: number): number {
  return Math.max(5 * capMs, 2_000);
}

/** The vm timeout a call under `capMs` gets. */
export function callTimeoutMs(capMs: number): number {
  return threadCpuCaps() ? wallLimitMs(capMs) : capMs;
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
  cachedCpuScale = Math.max(MIN_CPU_SCALE, Math.min(2.0, Number(rawScale.toFixed(3))));
  if (acc < 0) cachedCpuScale = 1.0; // prevent dead-code elimination
  return cachedCpuScale;
}

export interface ThinkingLatencyConfig {
  /** Standard normalized CPU ms per 1 game tick (thinking unit). */
  unitCpuMs: number;
  /** Maximum game ticks a single decision may stall before hard-interrupt (10s = 200 ticks). */
  maxStallTicks: number;
  /** Hard cap (ms) on one decision: normalized thread CPU where `threadCpuCaps()`, else wall-clock. */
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

/** Cap for the sandbox's own setup scripts: a guard against hangs, not a strategy budget, so it must survive a saturated host. */
const HARNESS_TIMEOUT_MS = 1_000;

/** Hard cap (ms), measured like a decision's, on loading a strategy and on its optional init(), each. */
export const INIT_TIMEOUT_MS = 150;

/** First decision of a match is charged at this weight to discount V8 JIT cold start. */
export const FIRST_CALL_CPU_WEIGHT = 0.35;

/** Normalized thinking CPU one strategy may spend in a match: twice what thinking latency can charge, so only repeated hard-cap faults reach it. */
export function actorDecisionBudgetMs(maxTicks: number, cfg: ThinkingLatencyConfig): number {
  return Math.max(1_000, maxTicks * cfg.unitCpuMs * 2);
}

/** Ticks one decision occupies in a match: the executing tick plus the coasting (stalled) ticks before it. */
export function thinkTicksFor(effectiveCpuMs: number, cfg: ThinkingLatencyConfig): number {
  return Math.max(1, Math.min(cfg.maxStallTicks, Math.ceil(effectiveCpuMs / cfg.unitCpuMs)));
}

let thinkingLatencyOn = true;

/** Off makes every decision take one tick with telemetry.lastCpuMs 0, so outcomes do not depend on timing. Local runs and tests only. */
export function setThinkingLatency(on: boolean): void {
  thinkingLatencyOn = on;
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
  readonly maxTicks: number;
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

const MAX_REASON_CHARS = 500;

let actorProbe: Int32Array | null = null;

/** Lets a pool learn which actor was inside realm code when its worker died. */
export function setActorProbe(probe: Int32Array | null): void {
  actorProbe = probe;
}

function markActor(actor: number): void {
  if (actorProbe) Atomics.store(actorProbe, 0, actor);
}

function ownString(o: object, key: string): string | undefined {
  const d = Object.getOwnPropertyDescriptor(o, key);
  return d && "value" in d && typeof d.value === "string" ? d.value : undefined;
}

/** Describes a value thrown out of a realm without running realm code: no toString, getters or proxy traps. */
export function describeThrown(err: unknown): { message: string; timedOut: boolean } {
  let text: string;
  let timedOut = false;
  if (err === null || (typeof err !== "object" && typeof err !== "function")) {
    text = String(err);
  } else if (types.isProxy(err) || !types.isNativeError(err)) {
    text = "Strategy threw a non-Error value.";
  } else {
    const message = ownString(err, "message") ?? "";
    let name: string | undefined;
    let hostError = false;
    for (let o: object | null = err, depth = 0; o && depth < 8 && !types.isProxy(o); depth++) {
      if (o === Error.prototype) hostError = true;
      name ??= ownString(o, "name");
      o = Object.getPrototypeOf(o);
    }
    name ??= "Error";
    // Host errors read as their message; realm errors as Error.prototype.toString formats them.
    text = hostError || !name ? message : !message ? name : `${name}: ${message}`;
    timedOut = ownString(err, "code") === "ERR_SCRIPT_EXECUTION_TIMEOUT";
  }
  return { message: (text || "Strategy threw an empty error.").slice(0, MAX_REASON_CHARS), timedOut };
}

/** `__argJson` is a locked data property, so this assignment never runs strategy code. */
function setArg(ctx: vm.Context, json: string): void {
  ctx.__argJson = json;
}

/**
 * Creates a strictly isolated VM Realm with ZERO host-realm object references
 * and pre-injected static arena/rules merged inside the sandbox on each tick
 * (eliminating redundant per-tick serialization of static walls/bushes/rules).
 */
export function createDriverRealm(staticPayload: Record<string, unknown>): vm.Context {
  // afterEvaluate drains promise jobs inside each timed call, not later on the host's queue.
  const ctx = vm.createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false },
    microtaskMode: "afterEvaluate"
  });
  // Non-configurable, so strategy code cannot redefine it as an accessor.
  Object.defineProperty(ctx, "__argJson", { value: "", writable: true });
  vm.runInContext(
    `"use strict";
     // Its callbacks would run on the host event loop, outside any timed call.
     delete globalThis.FinalizationRegistry;
     // Blocking without CPU would dodge both thinking latency and the CPU budget.
     delete Atomics.wait;
     delete Atomics.waitAsync;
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
    { timeout: HARNESS_TIMEOUT_MS }
  );
  setArg(ctx, JSON.stringify(staticPayload));
  try {
    SET_STATIC_SCRIPT.runInContext(ctx, { timeout: HARNESS_TIMEOUT_MS });
  } finally {
    setArg(ctx, "");
  }
  return ctx;
}

export interface CappedCall {
  value?: unknown;
  /** Normalized thread CPU, or wall-clock where the platform has no thread clock. */
  cpuMs: number;
  error?: string;
  timedOut?: boolean;
}

/**
 * Runs one strategy call under `capMs`. With thread-CPU caps the call may run on until the wall-clock limit and then
 * faults only if its normalized CPU exceeded the cap, so preemption on a busy host does not count. Otherwise the cap
 * is the call's wall-clock vm timeout.
 */
export function runCappedCall(run: (timeoutMs: number) => unknown, capMs: number, cpuScale: number, label: string): CappedCall {
  const onCpu = threadCpuCaps();
  const timeoutMs = onCpu ? wallLimitMs(capMs) : capMs;
  const cpuStartUs = readThreadCpuUs();
  const wallStart = performance.now();
  let value: unknown;
  let error: string | undefined;
  let timedOut = false;
  try {
    value = run(timeoutMs);
  } catch (err) {
    ({ message: error, timedOut } = describeThrown(err));
  }
  const cpuEndUs = readThreadCpuUs();
  const rawMs =
    cpuStartUs !== null && cpuEndUs !== null
      ? Math.max(0, (cpuEndUs - cpuStartUs) / 1000)
      : Math.max(0, performance.now() - wallStart);
  const cpuMs = rawMs * cpuScale;
  if (onCpu && (timedOut || cpuMs > capMs)) {
    const why = timedOut
      ? `still running after ${timeoutMs} ms of wall-clock time`
      : `${Math.round(cpuMs)} ms of normalized CPU is over the ${capMs} ms hard cap`;
    return { cpuMs, error: `${label} timed out: ${why}.`, timedOut: true };
  }
  return { value, cpuMs, error, timedOut };
}

/**
 * Executes a single decision call inside an isolated Realm and measures fair thread-CPU time.
 * Only a returned string primitive is read back; anything else the realm returns or throws is untrusted.
 */
function measureDecideCall(
  ctx: vm.Context,
  actor: number,
  dynStateJson: string,
  hardTimeoutMs: number,
  cpuScale: number
): { raw?: unknown; cpuMs: number; error?: string; timedOut?: boolean } {
  setArg(ctx, dynStateJson);
  let call: CappedCall;
  markActor(actor);
  try {
    call = runCappedCall((timeout) => INVOKE_DECIDE_SCRIPT.runInContext(ctx, { timeout }), hardTimeoutMs, cpuScale, "Decision");
  } finally {
    markActor(-1);
    setArg(ctx, "");
  }

  const { value: rawJson, cpuMs, error, timedOut } = call;
  if (error !== undefined) return { cpuMs, error, timedOut };
  if (typeof rawJson !== "string") return { raw: undefined, cpuMs };
  try {
    return { raw: JSON.parse(rawJson), cpuMs };
  } catch {
    return { cpuMs, error: "Strategy output is not valid JSON." };
  }
}

/**
 * Generic Strategy Match Driver shared across ALL game variants (Classic, Tactical Fog, and future games).
 *
 * Implements realistic Thinking Latency (Option B):
 * - No artificial 25ms instant-death disqualification.
 * - Each decision consumes `thinkTicks = max(1, ceil(normCpuMs / unitCpuMs))` game ticks.
 * - While thinking (ticks 1 .. thinkTicks - 1), the chassis coasts with its last drive/turn and fire=false.
 * - On tick `thinkTicks`, the computed action executes.
 * - Only decisions over hardTimeoutMs (`runCappedCall`) or 3 consecutive runtime crashes trigger reboot/DQ.
 */
export function runGenericMatch<TState, TAction, TEvent, TFrame>(
  adapter: StrategyGameAdapter<TState, TAction, TEvent, TFrame>,
  compiledScripts: Array<{ script: vm.Script; name: string }>,
  initTimeoutMs = INIT_TIMEOUT_MS,
  /** Reason per actor that forfeits at boot without running its code. */
  forfeits: ReadonlyArray<string | null | undefined> = []
): { frames: TFrame[]; metrics: ActorRunMetrics[] } {
  const n = adapter.actorCount;
  const cfg = adapter.thinkingConfig;
  const cpuScale = getCpuNormalizationScale();
  const cpuBudgetMs = actorDecisionBudgetMs(adapter.maxTicks, cfg);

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
    let reason = forfeits[i] || null;
    if (!reason) {
      markActor(i);
      try {
        const ctx = createDriverRealm(adapter.staticPayload);
        const load = runCappedCall(
          (timeout) => compiledScripts[i].script.runInContext(ctx, { timeout }), initTimeoutMs, cpuScale, "Loading the strategy"
        );
        if (load.error !== undefined) throw new Error(load.error);
        const loaded =
          typeof load.value === "string"
            ? (JSON.parse(load.value) as { hasDecide: boolean; hasInit: boolean })
            : null;

        if (!loaded || !loaded.hasDecide) {
          throw new Error(`Strategy must define ${adapter.entryNames.join(" or ")}.`);
        }

        if (loaded.hasInit) {
          setArg(ctx, JSON.stringify(adapter.buildInitMeta(i)));
          let init: CappedCall;
          try {
            init = runCappedCall((timeout) => INVOKE_INIT_SCRIPT.runInContext(ctx, { timeout }), initTimeoutMs, cpuScale, "init()");
          } finally {
            setArg(ctx, "");
          }
          if (init.error !== undefined) throw new Error(init.error);
        }

        contexts[i] = ctx;
      } catch (err) {
        reason = describeThrown(err).message;
      } finally {
        markActor(-1);
      }
    }
    if (reason) {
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

      const res = measureDecideCall(ctx, i, dynJson, cfg.hardTimeoutMs, cpuScale);
      const isColdTick = !warmedUp[i];
      warmedUp[i] = true;

      const effectiveCpuMs = isColdTick ? res.cpuMs * FIRST_CALL_CPU_WEIGHT : res.cpuMs;
      const latencyCpuMs = thinkingLatencyOn ? effectiveCpuMs : 0;

      decisionCounts[i]++;
      totalCpuMs[i] += effectiveCpuMs;
      if (effectiveCpuMs > maxCpuMs[i]) maxCpuMs[i] = effectiveCpuMs;
      lastCpuMs[i] = latencyCpuMs;

      let errMsg: string | null = res.error ?? null;
      let parsedAction: TAction | null = null;
      const overBudget = totalCpuMs[i] > cpuBudgetMs;
      if (overBudget) errMsg = `Exceeded the match CPU budget (${cpuBudgetMs} ms of normalized thinking CPU).`;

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

        if (overBudget || consecutiveFaults[i] >= cfg.maxConsecutiveFaults) {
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
        const thinkTicks = thinkTicksFor(latencyCpuMs, cfg);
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
