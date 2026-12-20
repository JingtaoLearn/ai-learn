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
import { executeMatchInProcess } from "./inProcessRunner.js";
import { executeTacticalMatchInProcess } from "./tacticalRunner.js";
import { hostThreadBudget } from "./threadBudget.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_JS_PATH = path.resolve(__dirname, "matchWorker.js");

/** Classic free-for-all seats up to four strategies; Tactical Fog two. */
const MAX_MATCH_ACTORS = 4;
const ENGINE_MS_PER_TICK = 10;

/**
 * Exceeds all seats' CPU budgets in raw CPU on the slowest normalized host, plus one last call and the boot at their
 * wall-clock limits, so it only fires for a hung worker (or contention beyond that headroom on a faster host).
 */
export function matchHardTimeoutMs(
  maxTicks = DEFAULT_RULES.maxTicks,
  actorCount = MAX_MATCH_ACTORS,
  variant: GameVariant = "classic"
): number {
  const cfg = variant === "tactical-fog" ? TACTICAL_THINKING_CONFIG : CLASSIC_THINKING_CONFIG;
  const perActorMs = actorDecisionBudgetMs(maxTicks, cfg) / MIN_CPU_SCALE + wallLimitMs(cfg.hardTimeoutMs) +
    2 * wallLimitMs(INIT_TIMEOUT_MS);
  return Math.max(30_000, actorCount * perActorMs + maxTicks * ENGINE_MS_PER_TICK);
}

/** `cpuMs` is the worker thread's CPU time for the match, when the platform reports it. */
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
  /** Per seat: why it forfeits a rerun after its strategy brought the worker down. */
  forfeits: Array<string | null>;
}

interface WorkerSlot {
  worker: Worker;
  busy: boolean;
  currentTask: QueuedTask | null;
  timer: NodeJS.Timeout | null;
  /** Seat whose strategy code the worker is running, or -1. */
  actorProbe: Int32Array;
}

/**
 * Persistent warm Match-Worker pool.
 * Keeps compiled `vm.Script` caches and V8 TurboFan JIT warm across matches,
 * eliminating per-match thread spawn overhead and per-tick cross-thread IPC.
 */
export class MatchWorkerPool {
  readonly maxWorkers: number;
  private readonly useWorkerThreads: boolean;
  private slots: WorkerSlot[] = [];
  private queue: QueuedTask[] = [];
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

    // Fallback for uncompiled Vitest `.ts` runs (identical deterministic VM sandbox)
    if (!this.useWorkerThreads) {
      return new Promise((resolve, reject) => {
        setImmediate(() => {
          if (signal?.aborted) {
            reject(matchAbortedError());
            return;
          }
          try {
            const isTactical = strategies[0]?.gameVariant === "tactical-fog";
            resolve(
              isTactical
                ? executeTacticalMatchInProcess(strategies, seed, maxTicks)
                : executeMatchInProcess(strategies, seed, maxTicks)
            );
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
      });
    }

    return new Promise((resolve, reject) => {
      const task: QueuedTask = {
        id: this.nextId++,
        strategies,
        seed,
        maxTicks,
        resolve,
        reject,
        signal,
        forfeits: strategies.map(() => null)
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
      this.failSlot(
        slot!,
        new Error(`Match worker exceeded hard timeout (${hardTimeoutMs}ms).`),
        // Under heavy load the seat mid-call at the deadline need not be the culprit.
        null
      );
    }, hardTimeoutMs);

    Atomics.store(slot.actorProbe, 0, -1);
    slot.worker.postMessage({
      id: task.id,
      strategies: task.strategies,
      seed: task.seed,
      maxTicks: task.maxTicks,
      forfeits: task.forfeits,
      // Measured here once, so no match thread calibrates while others run.
      cpuScale: getCpuNormalizationScale()
    });
  }

  /**
   * Recycles a dead or hung worker. If it died inside one seat's strategy code, that seat forfeits
   * and the match reruns, so a hostile strategy cannot fail the tournament; otherwise the match fails.
   */
  private failSlot(slot: WorkerSlot, err: Error, forfeitReason: string | null): void {
    const task = slot.currentTask;
    const seat = Atomics.load(slot.actorProbe, 0);
    this.recycleSlot(slot);
    if (task && forfeitReason && seat >= 0 && seat < task.forfeits.length && !task.forfeits[seat] && !this.closed) {
      task.forfeits[seat] = forfeitReason;
      this.queue.unshift(task);
    } else {
      task?.reject(err);
    }
    this.dispatch();
  }

  private spawnSlot(): WorkerSlot {
    const actorProbe = new SharedArrayBuffer(4);
    const worker = new Worker(WORKER_JS_PATH, {
      workerData: { actorProbe },
      resourceLimits: {
        maxOldGenerationSizeMb: 128,
        maxYoungGenerationSizeMb: 32
      }
    });

    const slot: WorkerSlot = {
      worker,
      busy: false,
      currentTask: null,
      timer: null,
      actorProbe: new Int32Array(actorProbe)
    };

    worker.on(
      "message",
      (msg: { id: number; ok: boolean; replay?: MatchReplay; durationMs?: number; cpuMs?: number; error?: string }) => {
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
          task.reject(new Error(msg.error || "Match execution failed in worker."));
        }
        this.dispatch();
      }
    );

    worker.on("error", (err) => {
      const outOfMemory = (err as { code?: string }).code === "ERR_WORKER_OUT_OF_MEMORY";
      this.failSlot(
        slot,
        err instanceof Error ? err : new Error(String(err)),
        outOfMemory
          ? "Strategy exhausted the match worker's memory and forfeited."
          : "Strategy crashed the match worker and forfeited."
      );
    });

    worker.on("exit", (code) => {
      if (slot.currentTask && !this.closed) {
        this.failSlot(
          slot,
          new Error(`Match worker exited unexpectedly with code ${code}.`),
          "Strategy crashed the match worker and forfeited."
        );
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
