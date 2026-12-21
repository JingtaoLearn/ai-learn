import { fork, spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { MatchPlan, MatchRun } from "./genericDriver.js";
import {
  HARNESS_TIMEOUT_MS,
  MAX_DECISION_OUTPUT_BYTES,
  MAX_OUTSIDE_HEAP_BYTES,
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
/**
 * Linux data limit (RLIMIT_DATA) of a seat process, so one allocation beyond it throws a RangeError in the strategy
 * instead of growing the process. Node 26 needs about 563 MB of it to start (mostly V8's code range) and 749 MB with a
 * full heap and `MAX_OUTSIDE_HEAP_BYTES` of ArrayBuffers.
 */
export const SEAT_DATA_LIMIT_KB = 896 * 1024;
/** How long past a call's own wall-clock limit a seat may stay silent before its process is killed: a GC pause, a busy host. */
export const SEAT_KILL_SLACK_MS = 1_000;
/** A seat process not serving by then fails its match or validation: the host, not the strategy, is at fault. */
export const SEAT_START_TIMEOUT_MS = 30_000;
/** Matches a seat process serves before it is replaced, which bounds what its heap and compile cache accumulate. */
const SEAT_MAX_MATCHES = 50;
/** Memory a seat process may keep after a match, heap and ArrayBuffers after a collection, and still serve the next one. */
const SEAT_KEEP_HEAP_BYTES = 32 * 1024 * 1024;
/** A seat process idle this long is ended, so an idle host keeps no strategy processes. */
const SEAT_IDLE_MS = 60_000;
const MAX_REASON_CHARS = 500;
const EXIT_STATUS_GRACE_MS = 200;
// V8 reports running out of heap ahead of a long native stack trace.
const STDERR_KEPT_CHARS = 8_192;
const OUT_OF_MEMORY = /Last few GCs|out of memory|Reached heap limit/;
// Fatal errors of V8 and Node, which only code running in the process brings about.
const FATAL_ERROR = /FATAL ERROR|Fatal error in|Fatal JavaScript|Fatal process out of memory/;
const CRASH_SIGNALS = new Set<string>(["SIGSEGV", "SIGABRT", "SIGILL"]);
// Their Windows counterparts: access violation, illegal instruction, stack overflow, fail-fast and abort().
const WINDOWS_CRASH_CODES = new Set([0xc0000005, 0xc000001d, 0xc00000fd, 0xc0000409, 3, 134]);

// Compiled, the host sits beside this file; under Vitest Node runs its TypeScript source.
const HOST_PATH = ["seatHost.js", "seatHost.ts"]
  .map((file) => fileURLToPath(new URL(file, import.meta.url)))
  .find((file) => fs.existsSync(file));

// Off for good when the first seats cannot start under the limit, as on a Node that reserves more.
let dataLimit = process.platform === "linux" && fs.existsSync("/bin/sh");
let seatStarted = false;
/** How the seat wrapper exits when the shell refuses the data limit. */
const DATA_LIMIT_REFUSED = 97;

/** A seat lost to the host, not to its strategy: a kill it did not cause, or a process that could not start. */
export class SeatHostFaultError extends Error {
  readonly statusCode = 503;
  readonly retryAfterSec = 5;
  constructor(message: string) {
    super(message);
    this.name = "SeatHostFaultError";
  }
}

/** Longest a boot may take: two harness scripts, then loading and `init` at their wall-clock limits. */
function bootKillMs(initCapMs: number): number {
  return 2 * HARNESS_TIMEOUT_MS + 2 * wallLimitMs(initCapMs) + SEAT_KILL_SLACK_MS;
}

const unresponsive = (killMs: number) =>
  `No answer from the strategy's process within ${Math.round(killMs)} ms: it hung or the host stalled, and it was killed.`;
const MALFORMED = "Strategy's process sent a malformed reply and was killed.";
const outsideHeap = (bytes: number) =>
  `Strategy kept ${Math.round(bytes / 2 ** 20)} MB of ArrayBuffers after a call; the limit is ${MAX_OUTSIDE_HEAP_BYTES / 2 ** 20} MB.`;
const exitStatus = (code: number | null, signal: NodeJS.Signals | null) =>
  signal ? `signal ${signal}` : code !== null ? `exit code ${code}` : "no exit status";

type Answer = { ok: true; value: unknown } | { ok: false; lost: string; strategy: boolean };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isMs = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/**
 * A process that runs one strategy at a time with its own V8 heap of `SEAT_HEAP_MB`, so running out of memory,
 * crashing or hanging costs only that seat. Every wait on it has a deadline; replies are checked before use. A seat
 * lost to its strategy returns `lost`; one lost to the host throws `SeatHostFaultError`.
 */
export class SeatProcess {
  /** Matches this process has served. */
  matches = 0;
  private readonly child: ChildProcess;
  private readonly dataLimited: boolean;
  private lostReason: string | null = null;
  private lostToStrategy = false;
  private stderr = "";
  private waiter: ((answer: Answer) => void) | null = null;
  private timer: NodeJS.Timeout | null = null;
  private decideKillMs = wallLimitMs(0) + SEAT_KILL_SLACK_MS;

  private constructor(limitData: boolean) {
    if (!HOST_PATH) throw new SeatHostFaultError("The strategy seat host is missing.");
    const flags = [`--max-old-space-size=${SEAT_HEAP_MB}`];
    const options = {
      // Strategies read Date in UTC wherever they run; no other part of the server's environment reaches a seat.
      env: { TZ: "UTC" },
      stdio: ["ignore", "ignore", "pipe", "ipc"] as StdioOptions,
      serialization: "advanced" as const,
      windowsHide: true
    };
    this.dataLimited = limitData;
    this.child = limitData
      // No core dump: production hosts pipe them to apport, which would stream up to the whole seat.
      ? spawn("/bin/sh", ["-c", `ulimit -c 0; ulimit -d ${SEAT_DATA_LIMIT_KB} || exit ${DATA_LIMIT_REFUSED}; exec "$0" "$@"`, process.execPath, ...flags, HOST_PATH], options)
      : fork(HOST_PATH, [], { ...options, execArgv: flags });
    this.child.stderr?.on("data", (chunk: Buffer) => {
      if (this.stderr.length < STDERR_KEPT_CHARS) this.stderr += chunk.toString("utf8").slice(0, STDERR_KEPT_CHARS - this.stderr.length);
    });
    this.child.on("message", (message) => this.settle({ ok: true, value: message }));
    // A failed spawn, kill or send.
    this.child.on("error", () => this.failSoon());
    this.child.on("close", (code, signal) => this.lose(...this.cause(code, signal)));
    // Calls in flight keep the event loop alive with their deadlines; an idle seat does not.
    this.child.unref();
    this.child.channel?.unref();
  }

  /** Forks a seat process and waits until it serves; throws `SeatHostFaultError` if it cannot. */
  static async start(): Promise<SeatProcess> {
    const seat = new SeatProcess(dataLimit);
    const answer = await seat.exchange(undefined, SEAT_START_TIMEOUT_MS);
    if (answer.ok && isRecord(answer.value) && answer.value.ready === true) {
      seatStarted = true;
      return seat;
    }
    const detail = answer.ok ? "unexpected reply" : seat.child.exitCode !== null || seat.child.signalCode !== null
      ? exitStatus(seat.child.exitCode, seat.child.signalCode)
      : `no answer within ${SEAT_START_TIMEOUT_MS / 1000} s`;
    seat.kill("Seat failed to start.");
    if (seat.dataLimited && !seatStarted) {
      // Whatever the cause, a limit no seat has ever started under is dropped rather than failing every match.
      if (dataLimit) {
        dataLimit = false;
        console.warn(seat.child.exitCode === DATA_LIMIT_REFUSED
          ? `[seat] The shell refused a ${SEAT_DATA_LIMIT_KB} KB data limit; seats now run without one.`
          : `[seat] No seat started under a ${SEAT_DATA_LIMIT_KB} KB data limit with Node ${process.version} (${detail}); seats now run without one.`);
      }
      return SeatProcess.start();
    }
    throw new SeatHostFaultError(`A strategy seat process failed to start (${detail}).`);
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
    const reply = this.reply(await this.exchange({ op: "boot", spec }, bootKillMs(spec.initCapMs)), bootReply);
    return reply ?? { ok: false, stage: "load", error: this.lostReason!, lost: true };
  }

  async decide(stateJson: string): Promise<SeatDecision> {
    const reply = this.reply(await this.exchange({ op: "decide", json: stateJson }, this.decideKillMs), decisionReply);
    return reply ?? { cpuMs: 0, wallMs: 0, lost: this.lostReason! };
  }

  /**
   * Drops the strategy's sandbox and collects garbage. Resolves with the thread CPU time (µs) the seat spent since its
   * last release, its heap and its ArrayBuffers, or null if it is lost.
   */
  async release(): Promise<{ cpuUs: number; heapUsedBytes: number; outsideHeapBytes: number } | null> {
    const answer = await this.exchange({ op: "release" }, HARNESS_TIMEOUT_MS + SEAT_KILL_SLACK_MS);
    if (!answer.ok) return null;
    const v = answer.value;
    if (isRecord(v) && isMs(v.cpuUs) && isMs(v.heapUsedBytes) && isMs(v.outsideHeapBytes)) {
      return { cpuUs: v.cpuUs, heapUsedBytes: v.heapUsedBytes, outsideHeapBytes: v.outsideHeapBytes };
    }
    this.kill(MALFORMED, true);
    return null;
  }

  /** Ends the process; resolves with the thread CPU time (µs) it spent since its last release, or null if it was lost or busy. */
  async end(): Promise<number | null> {
    const report = this.lostReason === null && this.waiter === null ? await this.release() : null;
    this.kill("Seat ended.");
    return report?.cpuUs ?? null;
  }

  /** Kills the process; the seat is lost from then on, to its strategy if `strategy`, and a pending call ends at once. */
  kill(reason = "Seat closed.", strategy = false): void {
    this.lose(reason, strategy);
    this.child.kill("SIGKILL");
  }

  /** Sends `message` (if any) and waits for the next reply, killing the process if none comes within `killMs`. */
  private exchange(message: unknown, killMs: number): Promise<Answer> {
    if (this.lostReason !== null) return Promise.resolve(this.lostAnswer());
    return new Promise((resolve) => {
      this.waiter = resolve;
      if (this.timer) clearTimeout(this.timer);
      // The strategy's call ran past its limits.
      this.timer = setTimeout(() => this.kill(unresponsive(killMs), true), killMs);
      if (message !== undefined) {
        this.child.send(message as object, (err) => {
          if (err) this.failSoon();
        });
      }
    });
  }

  /** The checked reply; null once the seat is lost to its strategy. Throws if the host ended it. */
  private reply<T>(answer: Answer, parse: (v: unknown) => T | null): T | null {
    if (answer.ok) {
      const v = answer.value;
      if (isRecord(v) && isMs(v.outsideHeapBytes)) {
        this.kill(outsideHeap(v.outsideHeapBytes), true);
      } else {
        const parsed = parse(v);
        if (parsed !== null) return parsed;
        this.kill(MALFORMED, true);
      }
    }
    if (!this.lostToStrategy) throw new SeatHostFaultError(this.lostReason ?? "The strategy's process was lost.");
    return null;
  }

  /** Kills the process shortly, so a dead one's exit status, which comes with 'close', can name the cause first. */
  private failSoon(): void {
    setTimeout(() => this.kill(...this.cause(this.child.exitCode, this.child.signalCode)), EXIT_STATUS_GRACE_MS).unref();
  }

  private settle(answer: Answer): void {
    const waiter = this.waiter;
    if (!waiter) return;
    this.waiter = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    waiter(answer);
  }

  private lostAnswer(): Answer {
    return { ok: false, lost: this.lostReason ?? "The strategy's process was lost.", strategy: this.lostToStrategy };
  }

  private lose(reason: string, strategy: boolean): void {
    if (this.lostReason === null) {
      this.lostReason = reason;
      this.lostToStrategy = strategy;
    }
    this.settle(this.lostAnswer());
  }

  /** Why the process ended, and whether its strategy caused it: only causes the strategy can bring about count. */
  private cause(code: number | null, signal: NodeJS.Signals | null): [reason: string, strategy: boolean] {
    if (OUT_OF_MEMORY.test(this.stderr)) return [`Strategy exhausted its ${SEAT_HEAP_MB} MB heap.`, true];
    const how = exitStatus(code, signal);
    const crashed = FATAL_ERROR.test(this.stderr) || (signal !== null && CRASH_SIGNALS.has(signal)) ||
      (process.platform === "win32" && code !== null && WINDOWS_CRASH_CODES.has(code));
    return crashed ? [`Strategy's process crashed (${how}).`, true] : [`The host ended the strategy's process (${how}).`, false];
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
  const oversize = v.json.length > MAX_DECISION_OUTPUT_BYTES || Buffer.byteLength(v.json, "utf8") > MAX_DECISION_OUTPUT_BYTES;
  return oversize ? { ...decision, error: OUTPUT_TOO_LARGE } : { ...decision, json: v.json };
}

/**
 * The seat processes of one match thread, kept between its matches: each match boots a fresh sandbox in every seat.
 * A seat is ended instead of kept when its strategy faulted, when it keeps more than `SEAT_KEEP_HEAP_BYTES` after a
 * collection, or when it has served `SEAT_MAX_MATCHES`.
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

  /** Takes a seat back after a match; resolves with the thread CPU time (µs) it spent on that match, or null if it was lost. */
  async release(seat: SeatProcess, faulted: boolean): Promise<number | null> {
    if (faulted || this.closed || ++seat.matches >= SEAT_MAX_MATCHES) return seat.end();
    const report = await seat.release();
    if (report && report.heapUsedBytes + report.outsideHeapBytes <= SEAT_KEEP_HEAP_BYTES && !this.closed) {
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
 * forked for this match and ended with it. `seatCpuUs` is the seats' thread CPU time on the match. Rejects with
 * `SeatHostFaultError` when the host, not a strategy, lost a seat, so the match can be played again.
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
