/** Thrown instead of queueing work: 503 when the server is busy, 429 when one session asked for too much. */
export class ServerBusyError extends Error {
  constructor(readonly retryAfterSec: number, message: string, readonly statusCode: 429 | 503 = 503) {
    super(message);
    this.name = "ServerBusyError";
  }
}

export interface WorkQueueOptions {
  concurrency: number;
  maxQueued: number;
  /** Refuse new work when the estimated wait exceeds this. */
  maxWaitMs: number;
  /** Duration assumed before any task has finished. */
  estimateMs: number;
  /** Runs one session may have queued or running; joining an identical run is free. */
  perOwner: number;
  /** Completes "The server is busy …" in the 503 message. */
  busyText: string;
  /** Names the work in the 429 message, e.g. "replay renders". */
  workText: string;
}

interface Caller<T> {
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface Entry<T> {
  key: string;
  owner: string;
  task: () => Promise<T>;
  callers: Set<Caller<T>>;
  started: boolean;
}

/**
 * Runs keyed tasks a few at a time. Identical requests share one run, a queued run that every caller
 * abandoned is dropped, and no session holds more than its share, so retries and one busy client cannot pile up work.
 */
export class WorkQueue<T> {
  private running = 0;
  private queue: Entry<T>[] = [];
  private entries = new Map<string, Entry<T>>();
  private owned = new Map<string, number>();
  private avgMs: number;

  constructor(private readonly options: WorkQueueOptions) {
    this.avgMs = options.estimateMs;
  }

  run(key: string, task: () => Promise<T>, owner: string, signal?: AbortSignal): Promise<T> {
    let entry = this.entries.get(key);
    if (!entry) {
      const waitMs = this.avgMs * Math.ceil((this.queue.length + 1) / this.options.concurrency);
      const retryAfterSec = Math.min(60, Math.max(1, Math.ceil(waitMs / 1000)));
      if ((this.owned.get(owner) ?? 0) >= this.options.perOwner) {
        return Promise.reject(new ServerBusyError(
          retryAfterSec, `This session already has ${this.options.perOwner} ${this.options.workText} waiting. Retry in ${retryAfterSec} s.`, 429
        ));
      }
      if (this.running >= this.options.concurrency &&
          (this.queue.length >= this.options.maxQueued || waitMs > this.options.maxWaitMs)) {
        return Promise.reject(new ServerBusyError(retryAfterSec, `The server is busy ${this.options.busyText}. Retry in ${retryAfterSec} s.`));
      }
      entry = { key, owner, task, callers: new Set(), started: false };
      this.entries.set(key, entry);
      this.queue.push(entry);
      this.owned.set(owner, (this.owned.get(owner) ?? 0) + 1);
    }
    const shared = entry;
    const result = new Promise<T>((resolve, reject) => {
      const caller: Caller<T> = { resolve, reject, signal };
      shared.callers.add(caller);
      if (!signal) return;
      caller.onAbort = () => {
        if (!shared.callers.delete(caller)) return;
        reject(signal.reason);
        if (!shared.started && shared.callers.size === 0) {
          this.queue.splice(this.queue.indexOf(shared), 1);
          this.release(shared);
        }
      };
      if (signal.aborted) caller.onAbort();
      else signal.addEventListener("abort", caller.onAbort, { once: true });
    });
    this.drain();
    return result;
  }

  status(): { running: number; queued: number } {
    return { running: this.running, queued: this.queue.length };
  }

  private release(entry: Entry<T>): void {
    this.entries.delete(entry.key);
    const left = (this.owned.get(entry.owner) ?? 1) - 1;
    if (left > 0) this.owned.set(entry.owner, left);
    else this.owned.delete(entry.owner);
  }

  private drain(): void {
    while (this.running < this.options.concurrency && this.queue.length > 0) {
      const entry = this.queue.shift()!;
      entry.started = true;
      this.running++;
      const startedAt = performance.now();
      const settle = (fn: (caller: Caller<T>) => void) => {
        this.avgMs = 0.8 * this.avgMs + 0.2 * (performance.now() - startedAt);
        this.running--;
        this.release(entry);
        for (const caller of entry.callers) {
          if (caller.onAbort) caller.signal?.removeEventListener("abort", caller.onAbort);
          fn(caller);
        }
        this.drain();
      };
      Promise.resolve()
        .then(entry.task)
        .then((value) => settle((c) => c.resolve(value)), (err) => settle((c) => c.reject(err)));
    }
  }
}
