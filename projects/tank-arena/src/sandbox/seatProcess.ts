import { fork, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { MatchPlan, MatchRun } from "./genericDriver.js";
import {
  HARNESS_TIMEOUT_MS,
  MAX_DECISION_OUTPUT_BYTES,
  OUTPUT_TOO_LARGE,
  wallLimitMs,
  type SeatBootResult,
  type SeatBootSpec,
  type SeatDecision,
  type SeatReply,
  type SeatRequest
} from "./seatRuntime.js";

/**
 * Old-generation heap of a seat's process: what a whole match worker, all its seats and the simulation together had
 * before each seat got a process, so no strategy that ran then has less now.
 */
export const SEAT_HEAP_MB = 128;
/** How long past a call's own wall-clock limit a seat may stay silent before its process is killed: a GC pause, a busy host. */
export const SEAT_KILL_SLACK_MS = 1_000;
/** A seat process not serving by then fails its match or validation: the host, not the strategy, is at fault. */
export const SEAT_START_TIMEOUT_MS = 30_000;
/** Matches a seat process serves before it is replaced, which bounds what its heap and compile cache accumulate. */
const SEAT_MAX_MATCHES = 50;
/** Heap a seat process may end a match with, dead objects included, and still serve the next one. */
const SEAT_KEEP_HEAP_BYTES = 32 * 1024 * 1024;
/** A seat process idle this long is ended, so an idle host keeps no strategy processes. */
const SEAT_IDLE_MS = 60_000;
const MAX_REASON_CHARS = 500;
const EXIT_STATUS_GRACE_MS = 200;
// V8 reports running out of heap ahead of a long native stack trace.
const STDERR_KEPT_CHARS = 8_192;
const OUT_OF_MEMORY = /Last few GCs|heap out of memory|Reached heap limit/;

// Compiled, the host sits beside this file; under Vitest Node runs its TypeScript source.
const HOST_PATH = ["seatHost.js", "seatHost.ts"]
  .map((file) => fileURLToPath(new URL(file, import.meta.url)))
  .find((file) => fs.existsSync(file));

/** Longest a boot may take: two harness scripts, then loading and `init` at their wall-clock limits. */
function bootKillMs(initCapMs: number): number {
  return 2 * HARNESS_TIMEOUT_MS + 2 * wallLimitMs(initCapMs) + SEAT_KILL_SLACK_MS;
}

const unresponsive = (killMs: number) =>
  `No answer from the strategy's process within ${Math.round(killMs)} ms: it hung or the host stalled, and it was killed.`;
const MALFORMED = "Strategy's process sent a malformed reply and was killed.";

type Answer = { ok: true; value: unknown } | { ok: false; lost: string };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isMs = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/**
 * A process that runs one strategy at a time with its own V8 heap of `SEAT_HEAP_MB`, so running out of memory,
 * crashing or hanging costs only that seat. Every wait on it has a deadline; replies are checked before use.
 */
export class SeatProcess {
  /** Matches this process has served. */
  matches = 0;
  private readonly child: ChildProcess;
  private lostReason: string | null = null;
  private stderr = "";
  private waiter: ((answer: Answer) => void) | null = null;
  private timer: NodeJS.Timeout | null = null;
  private decideKillMs = wallLimitMs(0) + SEAT_KILL_SLACK_MS;

  private constructor() {
    if (!HOST_PATH) throw new Error("The strategy seat host is missing.");
    this.child = fork(HOST_PATH, [], {
      execArgv: [`--max-old-space-size=${SEAT_HEAP_MB}`],
      // Strategies read Date in UTC wherever they run; no other part of the server's environment reaches a seat.
      env: { TZ: "UTC" },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      serialization: "advanced",
      windowsHide: true
    });
    this.child.stderr?.on("data", (chunk: Buffer) => {
      if (this.stderr.length < STDERR_KEPT_CHARS) this.stderr += chunk.toString("utf8").slice(0, STDERR_KEPT_CHARS - this.stderr.length);
    });
    this.child.on("message", (message) => this.settle({ ok: true, value: message }));
    // A failed spawn, kill or send.
    this.child.on("error", () => this.failSoon());
    this.child.on("close", (code, signal) => this.lose(this.exitReason(code, signal)));
    // Calls in flight keep the event loop alive with their deadlines; an idle seat does not.
    this.child.unref();
    this.child.channel?.unref();
  }

  /** Forks a seat process and waits until it serves; throws if it cannot, which fails the caller, not the strategy. */
  static async start(): Promise<SeatProcess> {
    const seat = new SeatProcess();
    const answer = await seat.exchange(undefined, SEAT_START_TIMEOUT_MS);
    if (answer.ok && isRecord(answer.value) && answer.value.ready === true) return seat;
    seat.kill();
    throw new Error(`A strategy seat process failed to start: ${answer.ok ? "unexpected reply" : answer.lost}`);
  }

  /** Why the process is gone, or null while it serves. */
  get lost(): string | null {
    return this.lostReason;
  }

  request(req: SeatRequest): Promise<SeatReply> {
    return req.op === "boot" ? this.boot(req.spec) : this.decide(req.json);
  }

  async boot(spec: SeatBootSpec): Promise<SeatBootResult> {
    this.decideKillMs = wallLimitMs(spec.decideCapMs) + SEAT_KILL_SLACK_MS;
    const answer = await this.exchange({ op: "boot", spec }, bootKillMs(spec.initCapMs));
    const reply = answer.ok ? this.checked(bootReply(answer.value)) : null;
    return reply ?? { ok: false, stage: "load", error: this.lostReason ?? MALFORMED, lost: true };
  }

  async decide(stateJson: string): Promise<SeatDecision> {
    const answer = await this.exchange({ op: "decide", json: stateJson }, this.decideKillMs);
    const reply = answer.ok ? this.checked(decisionReply(answer.value)) : null;
    return reply ?? { cpuMs: 0, wallMs: 0, lost: this.lostReason ?? MALFORMED };
  }

  /**
   * Drops the strategy's sandbox. Resolves with the CPU time (µs) the process spent since its last release and its
   * heap, dead objects included, or null if it is lost.
   */
  async release(): Promise<{ cpuUs: number; heapUsedBytes: number } | null> {
    const answer = await this.exchange({ op: "release" }, HARNESS_TIMEOUT_MS + SEAT_KILL_SLACK_MS);
    if (!answer.ok) return null;
    const v = answer.value;
    return isRecord(v) && isMs(v.cpuUs) && isMs(v.heapUsedBytes) ? { cpuUs: v.cpuUs, heapUsedBytes: v.heapUsedBytes } : this.checked(null);
  }

  /** Ends the process; resolves with the CPU time (µs) it spent since its last release, or null if it was lost. */
  async end(): Promise<number | null> {
    const report = this.lostReason === null ? await this.release() : null;
    this.kill("Seat ended.");
    return report?.cpuUs ?? null;
  }

  /** Kills the process; the seat is lost from then on, and a pending call resolves as lost at once. */
  kill(reason = "Seat closed."): void {
    this.lose(reason);
    this.child.kill("SIGKILL");
  }

  /** Sends `message` (if any) and waits for the next reply, killing the process if none comes within `killMs`. */
  private exchange(message: unknown, killMs: number): Promise<Answer> {
    if (this.lostReason !== null) return Promise.resolve({ ok: false, lost: this.lostReason });
    return new Promise((resolve) => {
      this.waiter = resolve;
      this.timer = setTimeout(() => this.kill(unresponsive(killMs)), killMs);
      if (message !== undefined) {
        this.child.send(message as object, (err) => {
          if (err) this.failSoon();
        });
      }
    });
  }

  /** Kills the process shortly, so a dead one's exit status, which comes with 'close', can name the cause first. */
  private failSoon(): void {
    setTimeout(() => this.kill(this.exitReason(this.child.exitCode, this.child.signalCode)), EXIT_STATUS_GRACE_MS).unref();
  }

  private checked<T>(reply: T | null): T | null {
    if (reply === null) this.kill(MALFORMED);
    return reply;
  }

  private settle(answer: Answer): void {
    const waiter = this.waiter;
    if (!waiter) return;
    this.waiter = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    waiter(answer);
  }

  private lose(reason: string): void {
    this.lostReason ??= reason;
    this.settle({ ok: false, lost: this.lostReason });
  }

  private exitReason(code: number | null, signal: NodeJS.Signals | null): string {
    if (OUT_OF_MEMORY.test(this.stderr)) return `Strategy exhausted its ${SEAT_HEAP_MB} MB heap.`;
    const how = signal ? `signal ${signal}` : code !== null ? `exit code ${code}` : "no exit status";
    return `Strategy's process crashed (${how}).`;
  }
}

function bootReply(v: unknown): SeatBootResult | null {
  if (!isRecord(v)) return null;
  if (v.ok === true) return { ok: true, hasInit: v.hasInit === true };
  if (v.ok !== false || (v.stage !== "load" && v.stage !== "init") || typeof v.error !== "string") return null;
  return { ok: false, stage: v.stage, error: v.error.slice(0, MAX_REASON_CHARS), missingEntry: v.missingEntry === true, hasInit: v.hasInit === true };
}

function decisionReply(v: unknown): SeatDecision | null {
  if (!isRecord(v) || !isMs(v.cpuMs) || !isMs(v.wallMs)) return null;
  const decision: SeatDecision = { cpuMs: v.cpuMs, wallMs: v.wallMs };
  if (v.error !== undefined) {
    if (typeof v.error !== "string") return null;
    return { ...decision, error: v.error.slice(0, MAX_REASON_CHARS), timedOut: v.timedOut === true };
  }
  if (v.json === undefined) return decision;
  if (typeof v.json !== "string") return null;
  // The seat enforces the cap; this keeps the host from ever parsing more.
  return v.json.length > MAX_DECISION_OUTPUT_BYTES ? { ...decision, error: OUTPUT_TOO_LARGE } : { ...decision, json: v.json };
}

/**
 * The seat processes of one match thread, kept between its matches: each match boots a fresh sandbox in every seat.
 * A seat is ended instead of kept when its strategy faulted, when its heap ends the match above `SEAT_KEEP_HEAP_BYTES`
 * (so no strategy's garbage is collected on another's time) or when it has served `SEAT_MAX_MATCHES`.
 */
export class SeatProcessPool {
  private readonly idle = new Map<SeatProcess, NodeJS.Timeout>();
  private closed = false;

  async acquire(): Promise<SeatProcess> {
    for (const [seat, timer] of this.idle) {
      this.idle.delete(seat);
      clearTimeout(timer);
      if (seat.lost === null) return seat;
    }
    return SeatProcess.start();
  }

  /** Takes a seat back after a match; resolves with the CPU time (µs) it spent on that match, or null if it was lost. */
  async release(seat: SeatProcess, faulted: boolean): Promise<number | null> {
    if (faulted || this.closed || ++seat.matches >= SEAT_MAX_MATCHES) return seat.end();
    const report = await seat.release();
    if (report && report.heapUsedBytes <= SEAT_KEEP_HEAP_BYTES && !this.closed) {
      this.idle.set(seat, setTimeout(() => this.retire(seat), SEAT_IDLE_MS).unref());
    } else {
      seat.kill();
    }
    return report?.cpuUs ?? null;
  }

  close(): void {
    this.closed = true;
    for (const seat of [...this.idle.keys()]) this.retire(seat);
  }

  private retire(seat: SeatProcess): void {
    clearTimeout(this.idle.get(seat));
    this.idle.delete(seat);
    void seat.end();
  }
}

/**
 * Plays a match with each seat in a process of its own: taken from `pool` and returned to it after the match, or else
 * forked for this match and ended with it. `seatCpuUs` is what the seat processes spent on the match.
 */
export async function playInSeatProcesses<TFrame, TResult>(
  plan: MatchPlan<TFrame, TResult>,
  pool?: SeatProcessPool
): Promise<{ result: TResult; seatCpuUs: number }> {
  const seats: Array<Promise<SeatProcess>> = [];
  let run: MatchRun<TFrame> | null = null;
  let seatCpuUs = 0;
  try {
    let step = plan.steps.next();
    while (!step.done) {
      const replies = await Promise.all(step.value.map(async ({ seat, request }) => {
        const started = (seats[seat] ??= pool ? pool.acquire() : SeatProcess.start());
        return (await started).request(request);
      }));
      step = plan.steps.next(replies);
    }
    run = step.value;
  } finally {
    const done = run;
    const used = await Promise.all(seats.map((started, i) => started.then(
      (seat) => (pool && done ? pool.release(seat, done.metrics[i].faults > 0) : seat.end()),
      () => null
    )));
    for (const cpuUs of used) seatCpuUs += cpuUs ?? 0;
  }
  return { result: plan.finish(run), seatCpuUs };
}
