import type vm from "node:vm";
import { REALM_RANDOM_SOURCE } from "../engine/prng.js";
import { getCpuNormalizationScale, readThreadCpuUs } from "./cpuCalibration.js";
import {
  createRealm,
  cappedCall,
  StrategySeat,
  wallLimitMs,
  type CappedCall,
  type SeatBootResult,
  type SeatDecision,
  type SeatReply,
  type SeatRequest
} from "./seatRuntime.js";

export { describeThrown, MAX_DECISION_OUTPUT_BYTES, wallLimitMs, type CappedCall } from "./seatRuntime.js";

/**
 * Fair thread-CPU measurement for the Generic Strategy Match Driver: `process.threadCpuUsage()` (Linux thread CPU
 * time), so preemption by other threads and containers never inflates a strategy's measured compute cost, scaled to
 * a reference CPU by `cpuCalibration.ts`.
 */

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

export interface ActorTickTelemetry {
  lastCpuMs: number;
  lastThinkTicks: number;
  totalStalledTicks: number;
  unitCpuMs: number;
}

export interface StrategyGameAdapter<TState, TAction, TEvent, TFrame> {
  readonly variant: string;
  /** Per actor: the seed of its realm's `Math.random`. */
  readonly randomSeeds: readonly number[];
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

/** Ticks an actor coasted because its decision was still computing: [actor, first tick, ticks]. */
export type StallRun = [number, number, number];

export interface ActorRunMetrics {
  avgTickMs: number;
  maxTickMs: number;
  stalledTicks: number;
  faults: number;
  disqualifiedReason?: string;
}

export interface MatchRun<TFrame> {
  frames: TFrame[];
  metrics: ActorRunMetrics[];
  stalls: StallRun[];
}

/** A request for one seat; the requests the driver yields together are answered in order. */
export interface SeatCall {
  seat: number;
  request: SeatRequest;
}

/** A match as the driver plays it: it yields batches of seat calls and resumes with their replies. */
export type MatchSteps<TFrame> = Generator<SeatCall[], MatchRun<TFrame>, SeatReply[]>;

/** One match: the driver's steps, then what their run produces. */
export interface MatchPlan<TFrame, TResult> {
  steps: MatchSteps<TFrame>;
  finish(run: MatchRun<TFrame>): TResult;
}

/** Plays a match in this thread, each seat in a sandbox of its own, as play.mjs and tests do; the server gives each seat a process. */
export function playInThread<TFrame, TResult>(plan: MatchPlan<TFrame, TResult>): TResult {
  const seats: StrategySeat[] = [];
  let step = plan.steps.next();
  while (!step.done) {
    step = plan.steps.next(step.value.map(({ seat, request }) => (seats[seat] ??= new StrategySeat(readThreadCpuUs)).handle(request)));
  }
  return plan.finish(step.value);
}

/** A strategy sandbox as matches build it, in this thread; its `Math.random` draws the stream `randomSeed` fixes. */
export function createDriverRealm(staticPayload: Record<string, unknown>, randomSeed = 0): vm.Context {
  return createRealm(REALM_RANDOM_SOURCE, JSON.stringify(staticPayload), randomSeed);
}

/** `cappedCall` in this thread, with the platform's (or a test's) cap rule and CPU clock. */
export function runCappedCall(run: (timeoutMs: number) => unknown, capMs: number, cpuScale: number, label: string): CappedCall {
  return cappedCall(run, capMs, cpuScale, label, threadCpuCaps(), readThreadCpuUs);
}

/** The code a seat runs and its compile cache key. */
export interface SeatedStrategy {
  code: string;
  key: string;
}

/**
 * Generic Strategy Match Driver shared across ALL game variants (Classic, Tactical Fog, and future games).
 * Each strategy runs in a seat that the driver reaches only through JSON strings (see `MatchSteps`).
 *
 * Implements realistic Thinking Latency (Option B):
 * - No artificial 25ms instant-death disqualification.
 * - Each decision consumes `thinkTicks = max(1, ceil(normCpuMs / unitCpuMs))` game ticks.
 * - While thinking (ticks 1 .. thinkTicks - 1), the chassis coasts with its last drive/turn and fire=false.
 * - On tick `thinkTicks`, the computed action executes.
 * - Only decisions over hardTimeoutMs (`cappedCall`) or 3 consecutive runtime crashes trigger reboot/DQ.
 * - A seat that is lost (its process ran out of memory, crashed or stopped answering) is disqualified at the end of
 *   that tick; the match plays on.
 *
 * The seats of one tick decide at once and their results are applied in seat order, which equals deciding one after
 * another because only a disqualification changes what a later seat sees; a seat that may be disqualified this tick
 * is settled before any later seat's state is built.
 */
export function* runGenericMatch<TState, TAction, TEvent, TFrame>(
  adapter: StrategyGameAdapter<TState, TAction, TEvent, TFrame>,
  strategies: readonly SeatedStrategy[],
  initTimeoutMs = INIT_TIMEOUT_MS
): MatchSteps<TFrame> {
  const n = adapter.actorCount;
  const cfg = adapter.thinkingConfig;
  const cpuScale = getCpuNormalizationScale();
  const threadCpu = threadCpuCaps();
  const cpuBudgetMs = actorDecisionBudgetMs(adapter.maxTicks, cfg);
  const staticJson = JSON.stringify(adapter.staticPayload);

  const active = new Array<boolean>(n).fill(false);
  const consecutiveFaults = new Array<number>(n).fill(0);
  const totalFaults = new Array<number>(n).fill(0);
  const totalCpuMs = new Array<number>(n).fill(0);
  const decisionCounts = new Array<number>(n).fill(0);
  const maxCpuMs = new Array<number>(n).fill(0);
  const stalledTicks = new Array<number>(n).fill(0);
  const dqReason = new Array<string | undefined>(n).fill(undefined);
  // Each stalled tick also extends its actor's run, so replays can show when a tank coasted.
  const stalls: StallRun[] = [];
  const lastRun = new Array<StallRun | null>(n).fill(null);
  const stall = (i: number, tick: number) => {
    stalledTicks[i]++;
    const run = lastRun[i];
    if (run && run[1] + run[2] === tick) run[2]++;
    else stalls.push((lastRun[i] = [i, tick, 1]));
  };

  // Per-actor thinking latency queue (Option B inertial coasting)
  const stallRemaining = new Array<number>(n).fill(0);
  const pendingAction = new Array<TAction | null>(n).fill(null);
  const lastExecutedAction = new Array<TAction | null>(n).fill(null);
  const lastCpuMs = new Array<number>(n).fill(0);
  const lastThinkTicks = new Array<number>(n).fill(1);
  const warmedUp = new Array<boolean>(n).fill(false);

  const bootEvents: TEvent[] = [];

  // 1. Boot every seat: a fresh sandbox with the static arena and rules, its strategy loaded and init() run
  const boots = (yield strategies.map((s, i): SeatCall => ({
    seat: i,
    request: {
      op: "boot",
      spec: {
        code: s.code,
        key: s.key,
        variant: adapter.variant,
        randomSource: REALM_RANDOM_SOURCE,
        staticJson,
        randomSeed: adapter.randomSeeds[i],
        metaJson: JSON.stringify(adapter.buildInitMeta(i)),
        initCapMs: initTimeoutMs,
        decideCapMs: cfg.hardTimeoutMs,
        cpuScale,
        threadCpu
      }
    }
  }))) as SeatBootResult[];
  for (let i = 0; i < n; i++) {
    const boot = boots[i];
    if (boot.ok) {
      active[i] = true;
      continue;
    }
    const reason = boot.missingEntry ? `Strategy must define ${adapter.entryNames.join(" or ")}.` : boot.error;
    dqReason[i] = reason;
    totalFaults[i]++;
    adapter.disqualifyActor(i, reason, bootEvents);
    adapter.recordFault(-1, i, reason, true);
  }

  const frames: TFrame[] = [adapter.captureInitialFrame(bootEvents)];

  // Upper bound on what one decision can add to the CPU budget: its wall-clock limit, normalized, with margin.
  const maxChargeMs = 2 * wallLimitMs(cfg.hardTimeoutMs) * cpuScale;
  // Only a disqualification changes what a later seat sees on the same tick.
  const mayDisqualify = (i: number) =>
    consecutiveFaults[i] + 1 >= cfg.maxConsecutiveFaults || totalCpuMs[i] + maxChargeMs > cpuBudgetMs;

  // 2. Main simulation loop with realistic thinking latency
  while (!adapter.isDone()) {
    const tick = adapter.getCurrentTick();
    const preEvents: TEvent[] = [];
    const actions: Array<TAction | null> = new Array(n).fill(null);
    // Decisions asked of seats and not applied yet; each is applied in seat order, as if they had run one by one.
    const asked: SeatCall[] = [];
    const lost: number[] = [];

    const apply = (i: number, res: SeatDecision) => {
      if (res.lost !== undefined) {
        totalFaults[i]++;
        dqReason[i] = res.lost;
        active[i] = false;
        lost.push(i);
        return;
      }

      const isColdTick = !warmedUp[i];
      warmedUp[i] = true;

      const effectiveCpuMs = isColdTick ? res.cpuMs * FIRST_CALL_CPU_WEIGHT : res.cpuMs;
      const latencyCpuMs = thinkingLatencyOn ? effectiveCpuMs : 0;

      decisionCounts[i]++;
      totalCpuMs[i] += effectiveCpuMs;
      if (effectiveCpuMs > maxCpuMs[i]) maxCpuMs[i] = effectiveCpuMs;
      lastCpuMs[i] = latencyCpuMs;

      let errMsg: string | null = res.error ?? null;
      let raw: unknown;
      if (!errMsg && res.json !== undefined) {
        try {
          raw = JSON.parse(res.json);
        } catch {
          errMsg = "Strategy output is not valid JSON.";
        }
      }
      let parsedAction: TAction | null = null;
      const overBudget = totalCpuMs[i] > cpuBudgetMs;
      if (overBudget) errMsg = `Exceeded the match CPU budget (${cpuBudgetMs} ms of normalized thinking CPU).`;

      if (!errMsg) {
        const parsed = adapter.parseAction(i, raw);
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
          active[i] = false;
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
          stall(i, tick);
          actions[i] = adapter.coastAction(i, lastExecutedAction[i]);
        }
      }
    };

    for (let i = 0; i <= n; i++) {
      if (asked.length > 0 && (i === n || asked.some((call) => mayDisqualify(call.seat)))) {
        const batch = asked.splice(0);
        const replies = (yield batch) as SeatDecision[];
        batch.forEach((call, k) => apply(call.seat, replies[k]));
      }
      if (i === n || !adapter.isActorActive(i) || !active[i]) continue;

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
          stall(i, tick);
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
      asked.push({ seat: i, request: { op: "decide", json: JSON.stringify(adapter.buildDynamicState(i, telemetry)) } });
    }

    // A lost seat leaves after the tick's decisions, whichever order they ran in.
    for (const i of lost) {
      adapter.disqualifyActor(i, dqReason[i]!, preEvents);
      adapter.recordFault(tick, i, dqReason[i]!, true);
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

  // In the order seats deciding in turn start them: by first tick, then by actor.
  stalls.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  return { frames, metrics, stalls };
}
