import crypto from "node:crypto";
import type { SparringJob, SparringOutcome } from "../sandbox/sparring.js";

/** How long a worker's claim waits for a sparring request before it returns empty and re-polls. */
export const SPARRING_CLAIM_HOLD_MS = 25_000;
/** A worker running a request pings at this interval; the server gives up on it after a few missed pings. */
export const SPARRING_PING_INTERVAL_MS = 2_000;

export interface SparringRelayOptions {
  claimHoldMs?: number;
  lostAfterMs?: number;
  workerBusy?: (workerId: string) => boolean;
}

/** `elapsedMs` is the worker's own time for the batch; workers older than the job queue do not send it. */
export interface RemoteResult {
  outcome: SparringOutcome;
  elapsedMs?: number;
}

interface Waiter {
  workerId: string;
  take: (job: SparringJob | null) => void;
}

interface Dispatched {
  workerId: string;
  cancelled: boolean;
  timer: NodeJS.Timeout;
  cap: NodeJS.Timeout | null;
  settle: (result: RemoteResult | null) => void;
}

/**
 * Hands sparring batches to remote workers that are waiting in a long-poll claim. A batch whose worker
 * fails, sends a malformed outcome, stops pinging or overruns its cap resolves to null, and the caller runs it elsewhere.
 */
export class SparringRelay {
  private readonly claimHoldMs: number;
  private readonly lostAfterMs: number;
  private readonly workerBusy: (workerId: string) => boolean;
  private waiters: Waiter[] = [];
  private dispatched = new Map<string, Dispatched>();
  /** Called whenever a worker starts waiting, so queued work can be handed to it. */
  onIdle: (() => void) | null = null;

  constructor(options: SparringRelayOptions = {}) {
    this.claimHoldMs = options.claimHoldMs ?? SPARRING_CLAIM_HOLD_MS;
    this.lostAfterMs = options.lostAfterMs ?? SPARRING_PING_INTERVAL_MS * 3;
    this.workerBusy = options.workerBusy ?? (() => false);
  }

  /** True when a waiting worker is not running a tournament, whose games would delay the batch. */
  hasIdle(): boolean {
    return this.waiters.some((w) => !this.workerBusy(w.workerId));
  }

  /** Null when no worker is idle; otherwise resolves to the worker's result, or null when it failed. */
  dispatch(job: Omit<SparringJob, "id">, signal?: AbortSignal, maxMs?: number): Promise<RemoteResult | null> | null {
    const idx = this.waiters.findIndex((w) => !this.workerBusy(w.workerId));
    if (idx < 0) return null;
    const [waiter] = this.waiters.splice(idx, 1);
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      const onAbort = () => { entry.cancelled = true; };
      const entry: Dispatched = {
        workerId: waiter.workerId,
        cancelled: Boolean(signal?.aborted),
        timer: setTimeout(() => entry.settle(null), this.lostAfterMs),
        // A worker that keeps pinging but never finishes is given up as well.
        cap: maxMs === undefined ? null : setTimeout(() => entry.settle(null), maxMs),
        settle: (result) => {
          clearTimeout(entry.timer);
          if (entry.cap) clearTimeout(entry.cap);
          signal?.removeEventListener("abort", onAbort);
          this.dispatched.delete(id);
          resolve(result);
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.dispatched.set(id, entry);
      waiter.take({ ...job, id });
    });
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
      this.onIdle?.();
    });
  }

  /** Returns whether the caller dropped the request, or null when the job is not this worker's. */
  ping(jobId: string, workerId: string): { cancel: boolean } | null {
    const job = this.dispatched.get(jobId);
    if (!job || job.workerId !== workerId) return null;
    job.timer.refresh();
    return { cancel: job.cancelled };
  }

  /** An error or malformed outcome hands the batch back. */
  complete(jobId: string, workerId: string, outcome: unknown, error?: string, elapsedMs?: unknown): boolean {
    const job = this.dispatched.get(jobId);
    if (!job || job.workerId !== workerId) return false;
    const elapsed = typeof elapsedMs === "number" && Number.isFinite(elapsedMs) && elapsedMs >= 0 ? elapsedMs : undefined;
    job.settle(!error && isOutcome(outcome) ? { outcome, elapsedMs: elapsed } : null);
    return true;
  }

  /** Waiting workers that are running a tournament are not idle. */
  status(): { idleRemoteSlots: number; busyRemoteSlots: number } {
    return {
      idleRemoteSlots: this.waiters.filter((w) => !this.workerBusy(w.workerId)).length,
      busyRemoteSlots: this.dispatched.size
    };
  }

  close(): void {
    this.onIdle = null;
    for (const waiter of this.waiters.splice(0)) waiter.take(null);
    for (const job of [...this.dispatched.values()]) job.settle(null);
  }
}

function isOutcome(value: unknown): value is SparringOutcome {
  const v = value as Partial<{ ok: boolean; report: unknown; validation: unknown }> | null;
  if (!v || typeof v !== "object") return false;
  return v.ok === true ? Boolean(v.report && typeof v.report === "object")
    : v.ok === false && Boolean(v.validation && typeof v.validation === "object");
}
