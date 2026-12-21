import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { GameVariant, MatchReplay, StrategyRecord } from "../shared/types.js";
import { DEFAULT_RULES } from "../engine/index.js";
import { getCpuNormalizationScale, MIN_CPU_SCALE } from "./cpuCalibration.js";
import {
  actorDecisionBudgetMs,
  CLASSIC_THINKING_CONFIG,
  INIT_TIMEOUT_MS,
  TACTICAL_THINKING_CONFIG,
  wallLimitMs
} from "./genericDriver.js";
import { playMatchInSeats } from "./inProcessRunner.js";
import { SEAT_KILL_SLACK_MS, SEAT_START_TIMEOUT_MS, SeatHostFaultError, SeatProcessPool } from "./seatProcess.js";
import { hostThreadBudget } from "./threadBudget.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_JS_PATH = path.resolve(__dirname, "matchWorker.js");

/** Classic free-for-all seats up to four strategies; Tactical Fog two. */
const MAX_MATCH_ACTORS = 4;
const ENGINE_MS_PER_TICK = 10;

/**
 * Exceeds all seats' CPU budgets in raw CPU on the slowest normalized host, plus starting the seats' processes and one
 * last call and the boot at the limits that kill a seat, so it only fires for a hung match thread (or contention beyond
 * that headroom).
 */
export function matchHardTimeoutMs(
  maxTicks = DEFAULT_RULES.maxTicks,
  actorCount = MAX_MATCH_ACTORS,
  variant: GameVariant = "classic"
): number {
  const cfg = variant === "tactical-fog" ? TACTICAL_THINKING_CONFIG : CLASSIC_THINKING_CONFIG;
  const perActorMs = actorDecisionBudgetMs(maxTicks, cfg) / MIN_CPU_SCALE + wallLimitMs(cfg.hardTimeoutMs) +
    2 * wallLimitMs(INIT_TIMEOUT_MS) + 2 * SEAT_KILL_SLACK_MS;
  return Math.max(30_000, SEAT_START_TIMEOUT_MS + actorCount * perActorMs + maxTicks * ENGINE_MS_PER_TICK);
}

/** `cpuMs` is the CPU time of the match thread and of its seats' processes, when the platform reports it. */
export interface MatchResult {
  replay: MatchReplay;
  durationMs: number;
  cpuMs?: number;
}

export function matchAbortedError(): Error {
  return new DOMException("Match was cancelled before it started.", "AbortError");
}

interface QueuedTask {
  id: number;
  strategies: StrategyRecord[];
  seed: number;
  maxTicks: number;
  resolve: (res: MatchResult) => void;
  reject: (err: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface WorkerSlot {
  worker: Worker;
  busy: boolean;
  currentTask: QueuedTask | null;
  timer: NodeJS.Timeout | null;
}

/**
 * Persistent warm Match-Worker pool. Each match thread steps the simulation and runs every strategy in a seat process
 * of its own (`playMatchInSeats`), kept for its later matches; it never runs strategy code itself.
 */
export class MatchWorkerPool {
  readonly maxWorkers: number;
  private readonly useWorkerThreads: boolean;
  private slots: WorkerSlot[] = [];
  private queue: QueuedTask[] = [];
  private localSeats: SeatProcessPool | null = null;
  private nextId = 1;
  private closed = false;

  constructor(maxWorkers = Math.max(2, os.cpus().length)) {
    this.maxWorkers = Math.max(1, maxWorkers);
    this.useWorkerThreads = fs.existsSync(WORKER_JS_PATH);
  }

  /** An aborted signal cancels the match only while it is still queued; a started match runs to the end. */
  runMatch(
    strategies: StrategyRecord[],
    seed: number,
    maxTicks = DEFAULT_RULES.maxTicks,
    signal?: AbortSignal
  ): Promise<MatchResult> {
    if (this.closed) {
      return Promise.reject(new Error("MatchWorkerPool has been shut down."));
    }
    if (signal?.aborted) return Promise.reject(matchAbortedError());

    // Uncompiled Vitest `.ts` runs step the match on this thread, still with a process per strategy.
    if (!this.useWorkerThreads) {
      this.localSeats ??= new SeatProcessPool();
      return playMatchInSeats(strategies, seed, maxTicks, this.localSeats).then(({ replay, durationMs }) => ({ replay, durationMs }));
    }

    return new Promise((resolve, reject) => {
      const task: QueuedTask = {
        id: this.nextId++,
        strategies,
        seed,
        maxTicks,
        resolve,
        reject,
        signal
      };
      if (signal) {
        task.onAbort = () => {
          const idx = this.queue.indexOf(task);
          if (idx === -1) return;
          this.queue.splice(idx, 1);
          reject(matchAbortedError());
        };
        signal.addEventListener("abort", task.onAbort, { once: true });
      }
      this.queue.push(task);
      this.dispatch();
    });
  }

  private dispatch(): void {
    if (this.closed || this.queue.length === 0) return;

    let slot = this.slots.find((s) => !s.busy);
    if (!slot && this.slots.length < this.maxWorkers) {
      slot = this.spawnSlot();
      this.slots.push(slot);
    }
    if (!slot) return;

    const task = this.queue.shift()!;
    if (task.onAbort) task.signal?.removeEventListener("abort", task.onAbort);
    slot.busy = true;
    slot.currentTask = task;

    const hardTimeoutMs = matchHardTimeoutMs(task.maxTicks, task.strategies.length, task.strategies[0]?.gameVariant);
    slot.timer = setTimeout(() => {
      this.failSlot(slot!, new Error(`Match worker exceeded hard timeout (${hardTimeoutMs}ms).`));
    }, hardTimeoutMs);

    slot.worker.postMessage({
      id: task.id,
      strategies: task.strategies,
      seed: task.seed,
      maxTicks: task.maxTicks,
      // Measured here once, so no match thread calibrates while others run.
      cpuScale: getCpuNormalizationScale()
    });
  }

  /** Recycles a dead or hung match thread and fails its match: strategies run in processes of their own, so the fault is not theirs. */
  private failSlot(slot: WorkerSlot, err: Error): void {
    const task = slot.currentTask;
    this.recycleSlot(slot);
    task?.reject(err);
    this.dispatch();
  }

  private spawnSlot(): WorkerSlot {
    // Holds the simulation and replay frames; each seat's process has a heap of its own.
    const worker = new Worker(WORKER_JS_PATH, {
      resourceLimits: {
        maxOldGenerationSizeMb: 128,
        maxYoungGenerationSizeMb: 32
      }
    });

    const slot: WorkerSlot = {
      worker,
      busy: false,
      currentTask: null,
      timer: null
    };

    worker.on(
      "message",
      (msg: { id: number; ok: boolean; replay?: MatchReplay; durationMs?: number; cpuMs?: number; error?: string; hostFault?: boolean }) => {
        const task = slot.currentTask;
        if (!task || msg.id !== task.id) return;
        if (slot.timer) {
          clearTimeout(slot.timer);
          slot.timer = null;
        }
        slot.busy = false;
        slot.currentTask = null;

        if (msg.ok && msg.replay) {
          task.resolve({ replay: msg.replay, durationMs: msg.durationMs ?? 0, cpuMs: msg.cpuMs });
        } else {
          const message = msg.error || "Match execution failed in worker.";
          task.reject(msg.hostFault ? new SeatHostFaultError(message) : new Error(message));
        }
        this.dispatch();
      }
    );

    worker.on("error", (err) => {
      this.failSlot(slot, err instanceof Error ? err : new Error(String(err)));
    });

    worker.on("exit", (code) => {
      if (slot.currentTask && !this.closed) {
        this.failSlot(slot, new Error(`Match worker exited unexpectedly with code ${code}.`));
      }
    });

    return slot;
  }

  private recycleSlot(slot: WorkerSlot): void {
    if (slot.timer) {
      clearTimeout(slot.timer);
      slot.timer = null;
    }
    slot.busy = false;
    slot.currentTask = null;
    this.slots = this.slots.filter((s) => s !== slot);
    slot.worker.terminate().catch(() => {});
  }

  async close(): Promise<void> {
    this.closed = true;
    this.localSeats?.close();
    const pending = this.queue.splice(0, this.queue.length);
    for (const t of pending) {
      t.reject(new Error("MatchWorkerPool closed."));
    }
    const existing = this.slots.splice(0, this.slots.length);
    await Promise.all(
      existing.map((s) => {
        if (s.timer) clearTimeout(s.timer);
        s.currentTask?.reject(new Error("MatchWorkerPool closed."));
        s.currentTask = null;
        return s.worker.terminate().catch(() => {});
      })
    );
  }
}

let sharedPool: MatchWorkerPool | null = null;

/** As many threads as the host's thread budget, which decides when a match may start. */
export function getSharedMatchPool(minSlots?: number): MatchWorkerPool {
  sharedPool ??= new MatchWorkerPool(minSlots ?? hostThreadBudget().size);
  return sharedPool;
}

export async function shutdownSharedMatchPool(): Promise<void> {
  if (sharedPool) {
    const p = sharedPool;
    sharedPool = null;
    await p.close();
  }
}
