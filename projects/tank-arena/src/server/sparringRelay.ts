import crypto from "node:crypto";
import type { SparringRelayStatus, StrategyRecord } from "../shared/types.js";
import { runSparring, type SparringJob, type SparringOptions, type SparringOutcome } from "../sandbox/sparring.js";

/** How long a worker's claim waits for a sparring request before it returns empty and re-polls. */
export const SPARRING_CLAIM_HOLD_MS = 25_000;
/** A worker running a request pings at this interval; the server gives up on it after a few missed pings. */
export const SPARRING_PING_INTERVAL_MS = 2_000;

export interface SparringRelayOptions {
  claimHoldMs?: number;
  lostAfterMs?: number;
  runLocal?: typeof runSparring;
  workerBusy?: (workerId: string) => boolean;
}

interface Waiter {
  workerId: string;
  take: (job: SparringJob | null) => void;
}

interface Dispatched {
  workerId: string;
  cancelled: boolean;
  timer: NodeJS.Timeout;
  settle: (outcome: SparringOutcome | null) => void;
}

/**
 * Hands sparring requests to remote workers that are waiting in a long-poll claim, and runs a request
 * locally when no worker is idle or the worker that took it fails or stops pinging.
 */
export class SparringRelay {
  private readonly claimHoldMs: number;
  private readonly lostAfterMs: number;
  private readonly runLocal: typeof runSparring;
  private readonly workerBusy: (workerId: string) => boolean;
  private waiters: Waiter[] = [];
  private dispatched = new Map<string, Dispatched>();
  private counts = { remoteRuns: 0, localRuns: 0, remoteFallbacks: 0 };

  constructor(options: SparringRelayOptions = {}) {
    this.claimHoldMs = options.claimHoldMs ?? SPARRING_CLAIM_HOLD_MS;
    this.lostAfterMs = options.lostAfterMs ?? SPARRING_PING_INTERVAL_MS * 3;
    this.runLocal = options.runLocal ?? runSparring;
    this.workerBusy = options.workerBusy ?? (() => false);
  }

  async run(code: string, opponents: StrategyRecord[], options: SparringOptions): Promise<SparringOutcome> {
    // A caller that already left gets the local run, which returns without playing.
    const idx = options.signal?.aborted ? -1 : this.waiters.findIndex((w) => !this.workerBusy(w.workerId));
    if (idx >= 0) {
      const [waiter] = this.waiters.splice(idx, 1);
      const outcome = await this.dispatch(waiter, code, opponents, options);
      if (outcome) {
        this.counts.remoteRuns++;
        return outcome;
      }
      this.counts.remoteFallbacks++;
    }
    this.counts.localRuns++;
    return this.runLocal(code, opponents, options);
  }

  claim(workerId: string, gone: AbortSignal): Promise<SparringJob | null> {
    return new Promise((resolve) => {
      const leave = () => {
        clearTimeout(timer);
        gone.removeEventListener("abort", leave);
        this.waiters = this.waiters.filter((w) => w !== waiter);
        resolve(null);
      };
      const waiter: Waiter = {
        workerId,
        take: (job) => {
          clearTimeout(timer);
          gone.removeEventListener("abort", leave);
          resolve(job);
        }
      };
      const timer = setTimeout(leave, this.claimHoldMs);
      if (gone.aborted) return leave();
      gone.addEventListener("abort", leave, { once: true });
      this.waiters.push(waiter);
    });
  }

  /** Returns whether the caller dropped the request, or null when the job is not this worker's. */
  ping(jobId: string, workerId: string): { cancel: boolean } | null {
    const job = this.dispatched.get(jobId);
    if (!job || job.workerId !== workerId) return null;
    job.timer.refresh();
    return { cancel: job.cancelled };
  }

  /** An error or malformed outcome reruns the request locally. */
  complete(jobId: string, workerId: string, outcome: unknown, error?: string): boolean {
    const job = this.dispatched.get(jobId);
    if (!job || job.workerId !== workerId) return false;
    job.settle(!error && isOutcome(outcome) ? outcome : null);
    return true;
  }

  status(): SparringRelayStatus {
    return { idleRemoteSlots: this.waiters.length, ...this.counts };
  }

  close(): void {
    for (const waiter of this.waiters.splice(0)) waiter.take(null);
    for (const job of [...this.dispatched.values()]) job.settle(null);
  }

  private dispatch(
    waiter: Waiter,
    code: string,
    opponents: StrategyRecord[],
    { variant, seeds, swapSeats, maxTicks, deadlineMs, signal }: SparringOptions
  ): Promise<SparringOutcome | null> {
    const id = crypto.randomUUID();
    // Clocks differ between hosts, so the worker gets the remaining budget rather than the deadline.
    const budgetMs = deadlineMs === undefined ? undefined : Math.max(0, deadlineMs - Date.now());
    return new Promise((resolve) => {
      const onAbort = () => { job.cancelled = true; };
      const job: Dispatched = {
        workerId: waiter.workerId,
        cancelled: Boolean(signal?.aborted),
        timer: setTimeout(() => job.settle(null), this.lostAfterMs),
        settle: (outcome) => {
          clearTimeout(job.timer);
          signal?.removeEventListener("abort", onAbort);
          this.dispatched.delete(id);
          resolve(outcome);
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.dispatched.set(id, job);
      waiter.take({ id, code, opponents, options: { variant, seeds, swapSeats, maxTicks, budgetMs } });
    });
  }
}

function isOutcome(value: unknown): value is SparringOutcome {
  const v = value as Partial<{ ok: boolean; report: unknown; validation: unknown }> | null;
  if (!v || typeof v !== "object") return false;
  return v.ok === true ? Boolean(v.report && typeof v.report === "object")
    : v.ok === false && Boolean(v.validation && typeof v.validation === "object");
}
