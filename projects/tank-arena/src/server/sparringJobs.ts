import crypto from "node:crypto";
import os from "node:os";
import type {
  GameVariant,
  SparringJobStatus,
  SparringJobView,
  SparringMatchDiagnostic,
  SparringRelayStatus,
  SparringReport,
  StrategyRecord,
  ValidationReport
} from "../shared/types.js";
import {
  planSparring,
  playSparringGame,
  sparringRecord,
  summarizeSparring,
  validateSparringCode,
  type SparringTask
} from "../sandbox/sparring.js";
import { matchHardTimeoutMs } from "../sandbox/matchPool.js";
import { MAX_CONCURRENT_VALIDATIONS, ValidationCancelledError, ValidationQueueFullError } from "../sandbox/validator.js";
import type { RemoteResult, SparringRelay } from "./sparringRelay.js";

export const MAX_JOB_SEEDS = 20;
export const MAX_JOB_OPPONENTS = 16;
export const MAX_JOB_GAMES = 400;
/** Match time per job: CPU time of games played here, elapsed time of games a remote worker played. */
export const JOB_BUDGET_MS = 10 * 60_000;
/** Long-poll cap, well inside the proxy's 60 s timeout. */
export const MAX_JOB_WAIT_MS = 25_000;
export const JOBS_PER_PRINCIPAL = 3;
export const ASYNC_JOBS_PER_ENV = 24;
export const MAX_ASYNC_JOBS = 48;
/** Blocking requests get capacity of their own, so jobs never crowd them out. */
export const MAX_SYNC_JOBS = 16;
export const SYNC_JOBS_PER_PRINCIPAL = 4;
export const FINISHED_JOB_TTL_MS = 30 * 60_000;
export const MAX_FINISHED_JOBS = 512;
export const FINISHED_JOBS_PER_PRINCIPAL = 16;
const SESSION_RETRY_SEC = 10;
const BUSY_RETRY_SEC = 15;
/** Assumed cost of a game before a job has played one. */
const DEFAULT_GAME_MS = 2_000;
const MAX_REMOTE_SUMMARY = 200;

export interface SparringJobInput {
  envId: string;
  /** Sessions are served round-robin, each session's jobs in order. */
  principal: string;
  /** Whose turn its validations take in the shared validation queue; the session when absent. */
  validationPrincipal?: string;
  code: string;
  variant: GameVariant;
  /** Opponents chosen by ID; inline ones are added once validated. */
  opponents: StrategyRecord[];
  baselineCode: string;
  selfPlay: boolean;
  seeds: number[];
  swapSeats: boolean;
  maxTicks: number;
}

export type SparringJobFailure =
  | { kind: "baseline" | "candidate"; validation: ValidationReport }
  | { kind: "validation_cancelled" }
  | { kind: "validation_queue_full"; message: string; retryAfterSec: number }
  | { kind: "error"; message: string };

export type JobMode = { kind: "async" } | { kind: "sync"; deadlineMs: number; signal: AbortSignal };
type Lane = JobMode["kind"];

export interface SparringSchedulerOptions {
  /** Games played on this server at once. */
  localSlots?: number;
  jobsPerPrincipal?: number;
  syncJobsPerPrincipal?: number;
  asyncJobsPerEnv?: number;
  maxAsyncJobs?: number;
  maxSyncJobs?: number;
  budgetMs?: number;
  finishedTtlMs?: number;
  maxFinishedJobs?: number;
  finishedJobsPerPrincipal?: number;
  validate?: typeof validateSparringCode;
  playGame?: typeof playSparringGame;
}

/** Both seats of one seed against one opponent; a remote worker plays it whole, this server one game at a time. */
interface Batch {
  tasks: number[];
  /** A remote worker failed it, or it is the rest of a batch already started here. */
  localOnly: boolean;
}

export interface SparringJobRecord {
  readonly id: string;
  readonly kind: Lane;
  readonly principal: string;
  input: SparringJobInput;
  status: SparringJobStatus;
  failure: SparringJobFailure | null;
  /** Final once the job has finished. */
  report: SparringReport | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  readonly gamesTotal: number;
  readonly opponentIds: string[];
  validation: ValidationReport | null;
  opponents: StrategyRecord[];
  candidate: StrategyRecord | null;
  tasks: SparringTask[];
  diags: Array<SparringMatchDiagnostic | undefined>;
  /** Null until the sources are validated. */
  batches: Batch[] | null;
  validating: boolean;
  /** Batches out on a slot, and the games in them. */
  inFlight: number;
  inFlightGames: number;
  usedMs: number;
  chargedGames: number;
  readonly budgetMs: number;
  readonly deadlineMs: number | null;
  stopReason: SparringReport["stopReason"];
  readonly stop: AbortController;
  timer: NodeJS.Timeout | null;
  detach: (() => void) | null;
  readonly waiters: Set<() => void>;
  readonly done: Promise<void>;
  resolveDone: () => void;
}

export type SubmitResult =
  | { ok: true; job: SparringJobRecord }
  | { ok: false; status: 429 | 503; error: string; retryAfterSec: number };

const isFinished = (job: SparringJobRecord) =>
  job.status === "succeeded" || job.status === "failed" || job.status === "cancelled";
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

function failureText(failure: SparringJobFailure): string {
  switch (failure.kind) {
    case "baseline": return "baselineCode failed validation before sparring.";
    case "candidate": return "Strategy failed validation before sparring.";
    case "validation_cancelled": return "Validation was cancelled before it finished.";
    case "validation_queue_full": return failure.message;
    case "error": return failure.message;
  }
}

function defaultLocalSlots(): number {
  const configured = Number(process.env.LOCAL_SPARRING_SLOTS);
  if (Number.isInteger(configured) && configured >= 1) return configured;
  // Keep a core for HTTP, validation and replay workers.
  return Math.max(1, Math.min(8, os.cpus().length - 1));
}

/** Plan indices of each batch; the plan is seed-major, then seat, then opponent. */
function batchesFor(seedCount: number, seatCount: number, oppCount: number): Batch[] {
  const batches: Batch[] = [];
  for (let s = 0; s < seedCount; s++) {
    for (let o = 0; o < oppCount; o++) {
      batches.push({ tasks: Array.from({ length: seatCount }, (_, seat) => (s * seatCount + seat) * oppCount + o), localOnly: false });
    }
  }
  return batches;
}

/** A remote worker's game, rebuilt from the task with only whitelisted, coerced fields. */
function remoteDiag(raw: unknown, task: SparringTask): SparringMatchDiagnostic | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as Record<string, unknown>;
  if (d.candidateSeat !== task.candidateSeat || d.opponentId !== task.opp.id || d.seed !== task.seed) return null;
  if (d.outcome !== "win" && d.outcome !== "loss" && d.outcome !== "draw") return null;
  const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
  const ms = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  return {
    opponentId: task.opp.id,
    opponentName: task.opp.name,
    seed: task.seed,
    candidateSeat: task.candidateSeat,
    outcome: d.outcome,
    ticks: count(d.ticks),
    kills: count(d.kills),
    selfKilled: d.selfKilled === true,
    ricochetKills: count(d.ricochetKills),
    bouncesTriggered: count(d.bouncesTriggered),
    shotsFired: count(d.shotsFired),
    faults: count(d.faults),
    avgTickMs: ms(d.avgTickMs),
    maxTickMs: ms(d.maxTickMs),
    summary: typeof d.summary === "string" ? d.summary.slice(0, MAX_REMOTE_SUMMARY) : ""
  };
}

/**
 * Runs sparring jobs on this server's slots and on idle remote worker slots (preferred). Blocking requests are
 * validated and dispatched ahead of jobs; within each lane, sessions take turns one batch at a time.
 */
export class SparringScheduler {
  readonly localSlots: number;
  private readonly jobsPerPrincipal: number;
  private readonly syncJobsPerPrincipal: number;
  private readonly asyncJobsPerEnv: number;
  private readonly maxAsyncJobs: number;
  private readonly maxSyncJobs: number;
  private readonly budgetMs: number;
  private readonly finishedTtlMs: number;
  private readonly maxFinishedJobs: number;
  private readonly finishedJobsPerPrincipal: number;
  private readonly validate: typeof validateSparringCode;
  private readonly playGame: typeof playSparringGame;
  /** Unfinished jobs per principal and lane, oldest first. */
  private lanes = new Map<string, Record<Lane, SparringJobRecord[]>>();
  private ring: string[] = [];
  private cursors = { sync: 0, async: 0, validateSync: 0, validateAsync: 0 };
  private active = new Map<string, SparringJobRecord>();
  /** Finished async jobs, oldest first, overall and per principal. */
  private finished = new Map<string, SparringJobRecord>();
  private finishedByPrincipal = new Map<string, string[]>();
  /** Includes batches of jobs that already finished, which still hold their slot. */
  private inFlightByPrincipal = new Map<string, number>();
  private localBusy = 0;
  private validating = 0;
  private validatingAsync = 0;
  private counts = { remoteRuns: 0, localRuns: 0, remoteFallbacks: 0 };
  private pumping = false;
  private repump = false;
  private kicked = false;
  private closed = false;

  constructor(private readonly relay: SparringRelay, options: SparringSchedulerOptions = {}) {
    this.localSlots = Math.max(1, Math.floor(options.localSlots ?? defaultLocalSlots()));
    this.jobsPerPrincipal = options.jobsPerPrincipal ?? JOBS_PER_PRINCIPAL;
    this.syncJobsPerPrincipal = options.syncJobsPerPrincipal ?? SYNC_JOBS_PER_PRINCIPAL;
    this.asyncJobsPerEnv = options.asyncJobsPerEnv ?? ASYNC_JOBS_PER_ENV;
    this.maxAsyncJobs = options.maxAsyncJobs ?? MAX_ASYNC_JOBS;
    this.maxSyncJobs = options.maxSyncJobs ?? MAX_SYNC_JOBS;
    this.budgetMs = options.budgetMs ?? JOB_BUDGET_MS;
    this.finishedTtlMs = options.finishedTtlMs ?? FINISHED_JOB_TTL_MS;
    this.maxFinishedJobs = options.maxFinishedJobs ?? MAX_FINISHED_JOBS;
    this.finishedJobsPerPrincipal = options.finishedJobsPerPrincipal ?? FINISHED_JOBS_PER_PRINCIPAL;
    this.validate = options.validate ?? validateSparringCode;
    this.playGame = options.playGame ?? playSparringGame;
    relay.onIdle = () => this.pump();
  }

  /** Sync jobs back the blocking route: a lane of their own, bounded by their deadline. */
  submit(input: SparringJobInput, mode: JobMode): SubmitResult {
    this.prune();
    const lane = mode.kind;
    let inLane = 0;
    let inEnv = 0;
    for (const job of this.active.values()) {
      if (job.kind === lane) inLane++;
      if (job.kind === "async" && job.input.envId === input.envId) inEnv++;
    }
    if (this.closed || inLane >= (lane === "sync" ? this.maxSyncJobs : this.maxAsyncJobs)) {
      return {
        ok: false,
        status: 503,
        retryAfterSec: BUSY_RETRY_SEC,
        error: `The server is busy: ${inLane} sparring ${lane === "sync" ? "requests" : "jobs"} are queued or running. Retry later.`
      };
    }
    const mine = this.lanes.get(input.principal)?.[lane].length ?? 0;
    const perPrincipal = lane === "sync" ? this.syncJobsPerPrincipal : this.jobsPerPrincipal;
    if (mine >= perPrincipal || (lane === "async" && inEnv >= this.asyncJobsPerEnv)) {
      return {
        ok: false,
        status: 429,
        retryAfterSec: SESSION_RETRY_SEC,
        error: mine >= perPrincipal
          ? `This session already has ${perPrincipal} sparring ${lane === "sync" ? "requests" : "jobs"} queued or running. Wait for one to finish${lane === "async" ? " or cancel one" : ""}.`
          : `This environment already has ${this.asyncJobsPerEnv} sparring jobs queued or running. Retry later.`
      };
    }

    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    const inline = [...(input.baselineCode ? ["sparring-baseline"] : []), ...(input.selfPlay ? ["sparring-self"] : [])];
    const opponentIds = [...input.opponents.map((o) => o.id), ...inline];
    const job: SparringJobRecord = {
      id: `spar-${crypto.randomUUID()}`,
      kind: lane,
      principal: input.principal,
      input,
      status: "queued",
      failure: null,
      report: null,
      createdAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      gamesTotal: input.seeds.length * (input.swapSeats ? 2 : 1) * opponentIds.length,
      opponentIds,
      validation: null,
      opponents: [],
      candidate: null,
      tasks: [],
      diags: [],
      batches: null,
      validating: false,
      inFlight: 0,
      inFlightGames: 0,
      usedMs: 0,
      chargedGames: 0,
      budgetMs: this.budgetMs,
      deadlineMs: mode.kind === "sync" ? mode.deadlineMs : null,
      stopReason: undefined,
      stop: new AbortController(),
      timer: null,
      detach: null,
      waiters: new Set(),
      done,
      resolveDone
    };
    this.active.set(job.id, job);
    let lanes = this.lanes.get(input.principal);
    if (!lanes) {
      lanes = { sync: [], async: [] };
      this.lanes.set(input.principal, lanes);
      this.ring.push(input.principal);
    }
    lanes[lane].push(job);

    if (mode.kind === "sync") {
      job.timer = setTimeout(() => this.stopJob(job), Math.max(0, mode.deadlineMs - Date.now()));
      const onGone = () => this.cancel(job, "client_closed");
      mode.signal.addEventListener("abort", onGone, { once: true });
      job.detach = () => mode.signal.removeEventListener("abort", onGone);
      if (mode.signal.aborted) onGone();
      else if (Date.now() >= mode.deadlineMs) this.stopJob(job);
    }
    this.pump();
    return { ok: true, job };
  }

  /** A job is visible only to the session that submitted it, within its environment. */
  get(id: string, envId: string, principal: string): SparringJobRecord | null {
    this.prune();
    const job = this.active.get(id) ?? this.finished.get(id);
    return job && job.kind === "async" && job.input.envId === envId && job.principal === principal ? job : null;
  }

  /** Resolves when the job finishes, the wait elapses or the caller leaves. */
  waitFor(job: SparringJobRecord, ms: number, signal?: AbortSignal): Promise<void> {
    if (isFinished(job) || ms <= 0 || signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        job.waiters.delete(wake);
        signal?.removeEventListener("abort", wake);
        resolve();
      };
      const timer = setTimeout(wake, Math.min(ms, MAX_JOB_WAIT_MS));
      job.waiters.add(wake);
      signal?.addEventListener("abort", wake, { once: true });
    });
  }

  /** Games already running finish; their results are discarded. */
  cancel(job: SparringJobRecord, reason: "cancelled" | "client_closed" = "cancelled"): void {
    if (isFinished(job)) return;
    job.stopReason ??= reason;
    this.finish(job, "cancelled");
  }

  /** A session that ended, such as a revoked seat: every queued and running job is cancelled as by DELETE. */
  cancelPrincipal(principal: string): void {
    const lanes = this.lanes.get(principal);
    // Newest first, so cancelling a job never starts the session's next one.
    if (lanes) for (const job of [...lanes.sync, ...lanes.async].reverse()) this.cancel(job);
  }

  /** Something outside may have freed a slot; one deferred pass serves a burst of these, outside the caller's bookkeeping. */
  kick(): void {
    if (this.kicked) return;
    this.kicked = true;
    queueMicrotask(() => {
      this.kicked = false;
      this.pump();
    });
  }

  view(job: SparringJobRecord): SparringJobView {
    const failure = job.failure;
    return {
      id: job.id,
      status: job.status,
      queuePosition: job.status === "queued" ? Math.max(0, this.lanes.get(job.principal)?.[job.kind].indexOf(job) ?? 0) : 0,
      progress: { gamesDone: job.diags.filter(Boolean).length, gamesTotal: job.gamesTotal },
      usedMs: Math.round(job.usedMs),
      budgetMs: job.budgetMs,
      gameVariant: job.input.variant,
      seeds: job.input.seeds,
      swapSeats: job.input.swapSeats,
      maxTicks: job.input.maxTicks,
      opponentIds: job.opponentIds,
      report: job.report ?? (job.validation ? summarizeSparring(job.validation, job.opponents, job.input.seeds, job.diags) : null),
      error: failure && failureText(failure),
      validation: failure && "validation" in failure ? failure.validation : null,
      createdAt: iso(job.createdAt)!,
      startedAt: iso(job.startedAt),
      finishedAt: iso(job.finishedAt)
    };
  }

  /** A batch a remote worker could take as soon as one is idle. */
  hasRemoteBacklog(): boolean {
    const cap = this.inFlightCap();
    return this.ring.some((principal) => {
      if ((this.inFlightByPrincipal.get(principal) ?? 0) >= cap) return false;
      return [...this.lanes.get(principal)!.sync, this.nextAsync(principal)].some((job) =>
        job?.batches?.some((batch) => !batch.localOnly) && job.inFlight < cap && !this.projectedOver(job));
    });
  }

  status(): SparringRelayStatus {
    let queuedJobs = 0;
    let runningJobs = 0;
    let queueDepth = 0;
    for (const job of this.active.values()) {
      if (job.status === "queued") queuedJobs++;
      else runningJobs++;
      queueDepth += job.batches ? job.batches.reduce((n, b) => n + b.tasks.length, 0) : job.gamesTotal;
    }
    return {
      ...this.relay.status(),
      localSlots: this.localSlots,
      busyLocalSlots: this.localBusy,
      ...this.counts,
      queuedJobs,
      runningJobs,
      queueDepth,
      activePrincipals: this.lanes.size
    };
  }

  close(): void {
    this.closed = true;
    for (const job of [...this.active.values()]) this.cancel(job);
    this.finished.clear();
    this.finishedByPrincipal.clear();
  }

  private pump(): void {
    if (this.closed) return;
    if (this.pumping) {
      this.repump = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.repump = false;
        this.startValidations();
        this.dispatch();
      } while (this.repump);
    } finally {
      this.pumping = false;
    }
  }

  /** The session's first job with work left to hand out; later jobs wait for it (FIFO). */
  private nextAsync(principal: string): SparringJobRecord | undefined {
    return this.lanes.get(principal)?.async.find((job) => !job.batches || job.batches.length > 0);
  }

  /** Blocking requests validate first; jobs use at most one of the validation slots. */
  private startValidations(): void {
    while (this.validating < MAX_CONCURRENT_VALIDATIONS) {
      const job = this.nextToValidate("sync") ??
        (this.validatingAsync < Math.max(1, MAX_CONCURRENT_VALIDATIONS - 1) ? this.nextToValidate("async") : undefined);
      if (!job) return;
      void this.validateJob(job);
    }
  }

  private nextToValidate(lane: Lane): SparringJobRecord | undefined {
    const key = lane === "sync" ? "validateSync" : "validateAsync";
    for (let i = 0; i < this.ring.length; i++) {
      const idx = (this.cursors[key] + i) % this.ring.length;
      const principal = this.ring[idx];
      const job = lane === "sync"
        ? this.lanes.get(principal)!.sync.find((j) => !j.batches && !j.validating)
        : this.nextAsync(principal);
      if (job && !job.batches && !job.validating) {
        this.cursors[key] = (idx + 1) % this.ring.length;
        return job;
      }
    }
    return undefined;
  }

  private dispatch(): void {
    for (;;) {
      const remote = this.relay.hasIdle();
      const local = this.localBusy < this.localSlots;
      if (!remote && !local) return;
      const next = this.nextBatch("sync", remote, local) ?? this.nextBatch("async", remote, local);
      if (!next) return;
      if (next.remote) this.runRemote(next.job, next.batch);
      else void this.runLocal(next.job, next.batch);
    }
  }

  /** No job or session holds more than half of the slots, so others and its own budget keep room. */
  private inFlightCap(): number {
    const { idleRemoteSlots, busyRemoteSlots } = this.relay.status();
    return Math.max(1, Math.ceil((this.localSlots + idleRemoteSlots + busyRemoteSlots) / 2));
  }

  private avgGameMs(job: SparringJobRecord): number {
    return job.chargedGames > 0 ? job.usedMs / job.chargedGames : DEFAULT_GAME_MS;
  }

  /** Games in flight would likely use up the rest of the budget. */
  private projectedOver(job: SparringJobRecord): boolean {
    return job.deadlineMs === null && job.usedMs + job.inFlightGames * this.avgGameMs(job) >= job.budgetMs;
  }

  /** Round-robin over sessions within a lane, preferring an idle remote slot as the target. */
  private nextBatch(lane: Lane, remote: boolean, local: boolean) {
    const cap = this.inFlightCap();
    for (let i = 0; i < this.ring.length; i++) {
      const idx = (this.cursors[lane] + i) % this.ring.length;
      const principal = this.ring[idx];
      if ((this.inFlightByPrincipal.get(principal) ?? 0) >= cap) continue;
      const candidates = lane === "sync" ? this.lanes.get(principal)!.sync : [this.nextAsync(principal)];
      for (const job of candidates) {
        if (!job?.batches?.length || job.inFlight >= cap || this.projectedOver(job)) continue;
        const at = job.batches.findIndex((b) => local || !b.localOnly);
        if (at < 0) continue;
        let batch = job.batches[at];
        const toRemote = remote && !batch.localOnly;
        if (!toRemote && batch.tasks.length > 1) {
          // Here one game at a time, so a blocking request waits at most one game for a slot.
          job.batches[at] = { tasks: batch.tasks.slice(1), localOnly: true };
          batch = { tasks: batch.tasks.slice(0, 1), localOnly: true };
        } else {
          job.batches.splice(at, 1);
        }
        // The session's next job may validate while this one's last batch plays.
        if (job.batches.length === 0) this.repump = true;
        this.cursors[lane] = (idx + 1) % this.ring.length;
        return { job, batch, remote: toRemote };
      }
    }
    return null;
  }

  private track(job: SparringJobRecord, batches: number, games: number): void {
    job.inFlight += batches;
    job.inFlightGames += games;
    const held = (this.inFlightByPrincipal.get(job.principal) ?? 0) + batches;
    if (held > 0) this.inFlightByPrincipal.set(job.principal, held);
    else this.inFlightByPrincipal.delete(job.principal);
  }

  private charge(job: SparringJobRecord, ms: number, games: number): void {
    job.usedMs += ms;
    job.chargedGames += games;
  }

  private async validateJob(job: SparringJobRecord): Promise<void> {
    const lane = job.kind;
    this.validating++;
    if (lane === "async") this.validatingAsync++;
    job.validating = true;
    job.status = "running";
    job.startedAt = Date.now();
    const { code, variant, baselineCode, selfPlay, envId } = job.input;
    try {
      const inline: StrategyRecord[] = [];
      if (baselineCode) {
        const report = await this.validate(baselineCode, variant, job.stop.signal, job.input.validationPrincipal ?? job.principal);
        if (!report.valid) return this.fail(job, { kind: "baseline", validation: report });
        inline.push(sparringRecord("baseline", baselineCode, report, variant, envId));
      }
      const report = await this.validate(code, variant, job.stop.signal, job.input.validationPrincipal ?? job.principal);
      if (!report.valid) return this.fail(job, { kind: "candidate", validation: report });
      if (isFinished(job)) return;
      if (selfPlay) inline.push(sparringRecord("self", code, report, variant, envId));
      job.validation = report;
      job.opponents = [...job.input.opponents, ...inline];
      job.candidate = sparringRecord("candidate", code, report, variant, job.opponents[0]?.envId || "public");
      job.tasks = planSparring(job.input.seeds, job.input.swapSeats, job.opponents);
      job.diags = new Array(job.tasks.length);
      // A deadline that passed while the validation finished leaves no game to start.
      job.batches = job.stop.signal.aborted
        ? []
        : batchesFor(job.input.seeds.length, job.input.swapSeats ? 2 : 1, job.opponents.length);
    } catch (err) {
      if (isFinished(job)) return;
      this.fail(job, err instanceof ValidationCancelledError ? { kind: "validation_cancelled" }
        : err instanceof ValidationQueueFullError ? { kind: "validation_queue_full", message: err.message, retryAfterSec: err.retryAfterSec }
        : { kind: "error", message: errorText(err) });
    } finally {
      this.validating--;
      if (lane === "async") this.validatingAsync--;
      job.validating = false;
      this.settle(job);
      this.pump();
    }
  }

  private async runLocal(job: SparringJobRecord, batch: Batch): Promise<void> {
    const [t] = batch.tasks;
    this.localBusy++;
    this.track(job, 1, 1);
    try {
      if (job.stop.signal.aborted) return;
      if (this.exhausted(job)) return this.stopJob(job);
      let played: Awaited<ReturnType<typeof playSparringGame>>;
      try {
        played = await this.playGame(job.candidate!, job.tasks[t], job.input.maxTicks, job.stop.signal);
      } catch (err) {
        // Only a game cancelled while it waited for a match worker is skipped; any other failure is a real error.
        if (job.stop.signal.aborted && err instanceof Error && err.name === "AbortError") return;
        throw err;
      }
      this.counts.localRuns++;
      if (isFinished(job)) return;
      job.diags[t] = played.diag;
      this.charge(job, played.cpuMs ?? played.durationMs, 1);
    } catch (err) {
      this.fail(job, { kind: "error", message: errorText(err) });
    } finally {
      this.localBusy--;
      this.track(job, -1, -1);
      this.afterBatch(job);
    }
  }

  /** A bounded share of the rest of the budget, so one batch cannot spend all of it. */
  private remoteBudgetMs(job: SparringJobRecord, games: number, now: number): number {
    if (job.deadlineMs !== null) return Math.max(0, job.deadlineMs - now);
    const avg = this.avgGameMs(job);
    const left = job.budgetMs - job.usedMs - job.inFlightGames * avg;
    return Math.max(0, Math.min(left, Math.max(1_000, 2 * games * avg)));
  }

  private runRemote(job: SparringJobRecord, batch: Batch): void {
    const { opp, seed } = job.tasks[batch.tasks[0]];
    const startedAt = Date.now();
    const budgetMs = this.remoteBudgetMs(job, batch.tasks.length, startedAt);
    const pending = this.relay.dispatch({
      code: job.input.code,
      opponents: [opp],
      options: {
        variant: job.input.variant,
        seeds: [seed],
        swapSeats: batch.tasks.length > 1,
        maxTicks: job.input.maxTicks,
        budgetMs,
        // A worker that knows this field skips validating the code again; one game at a time keeps elapsed time a fair charge.
        validation: job.validation!,
        concurrency: 1
      }
    }, job.stop.signal, budgetMs + matchHardTimeoutMs(job.input.maxTicks, 2, job.input.variant));
    if (!pending) {
      job.batches!.unshift(batch);
      return;
    }
    this.track(job, 1, batch.tasks.length);
    void pending.then((result) => {
      this.track(job, -1, -batch.tasks.length);
      if (!isFinished(job)) this.mergeRemote(job, batch, result, Date.now() - startedAt);
      this.afterBatch(job);
    });
  }

  /** A failed batch, or games a worker skipped while the job still runs, are played here instead. */
  private mergeRemote(job: SparringJobRecord, batch: Batch, result: RemoteResult | null, measuredMs: number): void {
    const matches = result?.outcome.ok && Array.isArray(result.outcome.report.matches) ? result.outcome.report.matches : null;
    if (matches) {
      let played = 0;
      for (const raw of matches) {
        for (const t of batch.tasks) {
          const diag = job.diags[t] ? null : remoteDiag(raw, job.tasks[t]);
          if (!diag) continue;
          job.diags[t] = diag;
          played++;
          break;
        }
      }
      this.counts.remoteRuns += played;
      // The worker's own time leaves out the claim round trip; it can never exceed what passed here.
      this.charge(job, Math.min(result!.elapsedMs ?? measuredMs, measuredMs), played);
    }
    const missing = batch.tasks.filter((t) => !job.diags[t]);
    if (missing.length > 0 && !job.stop.signal.aborted) {
      this.counts.remoteFallbacks += missing.length;
      job.batches!.unshift({ tasks: missing, localOnly: true });
    }
  }

  private afterBatch(job: SparringJobRecord): void {
    if (!isFinished(job) && this.exhausted(job)) this.stopJob(job);
    this.settle(job);
    this.pump();
  }

  private exhausted(job: SparringJobRecord): boolean {
    return job.deadlineMs === null ? job.usedMs >= job.budgetMs : Date.now() >= job.deadlineMs;
  }

  /** The budget or deadline ran out: start no game; games already running finish and count. */
  private stopJob(job: SparringJobRecord): void {
    if (isFinished(job) || job.stop.signal.aborted) return;
    job.stopReason ??= "time_budget";
    job.stop.abort();
    if (job.batches) job.batches.length = 0;
    // A running validation sees the abort itself; one that never started fails here.
    else if (!job.validating) this.fail(job, { kind: "validation_cancelled" });
    this.settle(job);
  }

  private settle(job: SparringJobRecord): void {
    if (!isFinished(job) && job.batches?.length === 0 && job.inFlight === 0) this.finish(job, "succeeded");
  }

  private fail(job: SparringJobRecord, failure: SparringJobFailure): void {
    if (isFinished(job)) return;
    job.failure = failure;
    this.finish(job, "failed");
  }

  private finish(job: SparringJobRecord, status: "succeeded" | "failed" | "cancelled"): void {
    job.status = status;
    job.finishedAt = Date.now();
    job.stop.abort();
    if (job.timer) clearTimeout(job.timer);
    job.detach?.();
    if (job.batches) job.batches.length = 0;
    job.report = job.validation ? summarizeSparring(job.validation, job.opponents, job.input.seeds, job.diags, job.stopReason) : null;
    // The report keeps what a client reads; drop the sources.
    job.input = { ...job.input, code: "", baselineCode: "", opponents: [] };
    job.opponents = [];
    job.candidate = null;
    job.tasks = [];

    this.active.delete(job.id);
    const lanes = this.lanes.get(job.principal);
    const at = lanes ? lanes[job.kind].indexOf(job) : -1;
    if (lanes && at >= 0) {
      lanes[job.kind].splice(at, 1);
      if (lanes.sync.length === 0 && lanes.async.length === 0) this.dropPrincipal(job.principal);
    }
    if (job.kind === "async") this.retain(job);
    for (const wake of [...job.waiters]) wake();
    job.resolveDone();
    this.pump();
  }

  private dropPrincipal(principal: string): void {
    this.lanes.delete(principal);
    const idx = this.ring.indexOf(principal);
    this.ring.splice(idx, 1);
    for (const key of Object.keys(this.cursors) as Array<keyof typeof this.cursors>) {
      if (idx < this.cursors[key]) this.cursors[key]--;
      if (this.cursors[key] >= this.ring.length) this.cursors[key] = 0;
    }
  }

  /** Each session keeps only its own newest finished jobs, so it cannot push out anyone else's. */
  private retain(job: SparringJobRecord): void {
    this.finished.set(job.id, job);
    const mine = this.finishedByPrincipal.get(job.principal) ?? [];
    mine.push(job.id);
    this.finishedByPrincipal.set(job.principal, mine);
    while (mine.length > this.finishedJobsPerPrincipal) this.finished.delete(mine.shift()!);
    this.prune();
  }

  private prune(now = Date.now()): void {
    for (const [id, job] of this.finished) {
      if (this.finished.size <= this.maxFinishedJobs && now - job.finishedAt! < this.finishedTtlMs) break;
      this.finished.delete(id);
      const mine = this.finishedByPrincipal.get(job.principal) ?? [];
      const at = mine.indexOf(id);
      if (at >= 0) mine.splice(at, 1);
      if (mine.length === 0) this.finishedByPrincipal.delete(job.principal);
    }
  }
}
