import os from "node:os";
import type { ThreadBudgetStatus, ThreadClass } from "../shared/types.js";

export type { ThreadBudgetStatus, ThreadClass } from "../shared/types.js";

const CLASSES: readonly ThreadClass[] = ["tournament", "sparring", "validation", "match"];

const perClass = (): Record<ThreadClass, number> => ({ tournament: 0, sparring: 0, validation: 0, match: 0 });

interface Waiter {
  threadClass: ThreadClass;
  grant: () => void;
}

/**
 * The host's CPU-bound threads (match workers and validations) share one budget, so the work that shares a
 * host cannot together run more threads than it has cores. A freed thread goes to the waiting class that runs
 * the fewest, so neither tournaments nor sparring starve the other; each class is served in request order.
 */
export class ThreadBudget {
  readonly size: number;
  private readonly running = perClass();
  private waiters: Waiter[] = [];

  constructor(size: number) {
    this.size = Math.max(1, Math.floor(size) || 1);
  }

  /** Resolves with the thread's release once one is free; an abort while waiting rejects with `abortError()`. */
  acquire(
    threadClass: ThreadClass,
    signal?: AbortSignal,
    abortError: () => Error = () => new DOMException("Cancelled while waiting for a thread.", "AbortError")
  ): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(abortError());
    if (!this.waiters.length && this.inUse() < this.size) return Promise.resolve(this.take(threadClass));
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(abortError());
      };
      const waiter: Waiter = {
        threadClass,
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve(this.take(threadClass));
        }
      };
      this.waiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  status(): ThreadBudgetStatus {
    const waiting = perClass();
    for (const w of this.waiters) waiting[w.threadClass]++;
    return { size: this.size, inUse: this.inUse(), running: { ...this.running }, waiting };
  }

  private inUse(): number {
    return CLASSES.reduce((sum, c) => sum + this.running[c], 0);
  }

  private take(threadClass: ThreadClass): () => void {
    this.running[threadClass]++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.running[threadClass]--;
      this.grantWaiting();
    };
  }

  private grantWaiting(): void {
    while (this.waiters.length && this.inUse() < this.size) {
      // The first waiter of the class running the fewest threads; ties go to the longest wait.
      let next = 0;
      for (let i = 1; i < this.waiters.length; i++) {
        if (this.running[this.waiters[i].threadClass] < this.running[this.waiters[next].threadClass]) next = i;
      }
      this.waiters.splice(next, 1)[0].grant();
    }
  }
}

/** `MATCH_THREAD_BUDGET` overrides the default, the cores this process may use. */
export function defaultThreadBudgetSize(): number {
  const configured = Number(process.env.MATCH_THREAD_BUDGET);
  return Number.isInteger(configured) && configured >= 1 ? configured : os.availableParallelism();
}

let hostBudget: ThreadBudget | null = null;

/** The process-wide budget that every match and validation thread counts against. */
export function hostThreadBudget(): ThreadBudget {
  hostBudget ??= new ThreadBudget(defaultThreadBudgetSize());
  return hostBudget;
}
