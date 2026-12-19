import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { MatchReplay, StrategyRecord } from "../shared/types.js";
import { DEFAULT_RULES } from "../engine/index.js";
import { executeMatchInProcess } from "./inProcessRunner.js";
import { executeTacticalMatchInProcess } from "./tacticalRunner.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_JS_PATH = path.resolve(__dirname, "matchWorker.js");

export function matchHardTimeoutMs(maxTicks = DEFAULT_RULES.maxTicks): number {
  return Math.max(30_000, maxTicks * 45);
}

export function matchAbortedError(): Error {
  return new DOMException("Match was cancelled before it started.", "AbortError");
}

interface QueuedTask {
  id: number;
  strategies: StrategyRecord[];
  seed: number;
  maxTicks: number;
  resolve: (res: { replay: MatchReplay; durationMs: number }) => void;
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
  ): Promise<{ replay: MatchReplay; durationMs: number }> {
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

    const hardTimeoutMs = matchHardTimeoutMs(task.maxTicks);
    slot.timer = setTimeout(() => {
      const timedOutTask = slot!.currentTask;
      this.recycleSlot(slot!);
      timedOutTask?.reject(new Error(`Match worker exceeded hard timeout (${hardTimeoutMs}ms).`));
      this.dispatch();
    }, hardTimeoutMs);

    slot.worker.postMessage({
      id: task.id,
      strategies: task.strategies,
      seed: task.seed,
      maxTicks: task.maxTicks
    });
  }

  private spawnSlot(): WorkerSlot {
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
      (msg: { id: number; ok: boolean; replay?: MatchReplay; durationMs?: number; error?: string }) => {
        const task = slot.currentTask;
        if (!task || msg.id !== task.id) return;
        if (slot.timer) {
          clearTimeout(slot.timer);
          slot.timer = null;
        }
        slot.busy = false;
        slot.currentTask = null;

        if (msg.ok && msg.replay) {
          task.resolve({ replay: msg.replay, durationMs: msg.durationMs ?? 0 });
        } else {
          task.reject(new Error(msg.error || "Match execution failed in worker."));
        }
        this.dispatch();
      }
    );

    worker.on("error", (err) => {
      const task = slot.currentTask;
      this.recycleSlot(slot);
      task?.reject(err instanceof Error ? err : new Error(String(err)));
      this.dispatch();
    });

    worker.on("exit", (code) => {
      if (slot.currentTask && !this.closed) {
        const task = slot.currentTask;
        this.recycleSlot(slot);
        task.reject(new Error(`Match worker exited unexpectedly with code ${code}.`));
        this.dispatch();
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

export function getSharedMatchPool(minSlots = Math.max(2, os.cpus().length)): MatchWorkerPool {
  if (!sharedPool) {
    sharedPool = new MatchWorkerPool(minSlots);
  }
  return sharedPool;
}

export async function shutdownSharedMatchPool(): Promise<void> {
  if (sharedPool) {
    const p = sharedPool;
    sharedPool = null;
    await p.close();
  }
}
