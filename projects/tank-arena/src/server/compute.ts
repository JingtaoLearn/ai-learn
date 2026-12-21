import crypto from "node:crypto";
import os from "node:os";
import type {
  ComputeLease,
  ComputeMatchAck,
  ComputeStatusResponse,
  ComputeWorkerInfo,
  CpuCalibrationInfo,
  GameVariant,
  MatchHighlights,
  MatchReplay,
  MatchSummary,
  StrategyRecord,
  ThreadBudgetStatus,
  ThreadClass,
  TournamentPair,
  TournamentPlanItem,
  TournamentSummary
} from "../shared/types.js";
import { runMatch } from "../sandbox/runner.js";
import { matchHardTimeoutMs } from "../sandbox/matchPool.js";
import { SeatHostFaultError } from "../sandbox/seatProcess.js";
import { hostThreadBudget } from "../sandbox/threadBudget.js";
import { cpuCalibration, MAX_CPU_SCALE, MIN_CPU_SCALE } from "../sandbox/cpuCalibration.js";
import type { ArenaDatabase } from "./db.js";
import { BT_LIVE_STEPS, computeRatings, RatingAccumulator } from "./rating.js";
import { chooseDynamicConcurrency, estimateTournamentCost, runTournamentSlots } from "./scheduler.js";

/** Worker id recorded for tournament matches the server runs itself. */
export const LOCAL_WORKER_ID = "ailearn-local";
/** Matches leased per worker slot: enough to bridge a lease round trip, little to redo after a crash. */
export const CHUNK_MATCHES_PER_SLOT = 4;
// Pre-chunk workers neither prefetch nor fill slots at a chunk's tail, so they get longer chunks.
const LEGACY_CHUNK_MATCHES_PER_SLOT = 8;
const MAX_WORKER_SLOTS = 64;
/** A cup heavy only by its CPU estimate stays on the server when every remote slot is busy and it would finish here this fast. */
const LOCAL_SHORTCUT_SEC = 60;

/**
 * How long a chunk may go without a new result: a match's worst case, where every seat crashes the
 * match thread once and each forfeit rerun restarts the hard timeout, plus a minute for queueing and upload.
 */
export function chunkLeaseTimeoutMs(variant: GameVariant, seats: number): number {
  return (seats + 1) * matchHardTimeoutMs(undefined, seats, variant) + 60_000;
}

export interface CoordinatorOptions {
  heavyThreshold?: number;
  heavyCpuSecThreshold?: number;
  localConcurrency?: number;
  workerOnlineTtlMs?: number;
  /** Replaces the per-tournament `chunkLeaseTimeoutMs`; for tests. */
  remoteLeaseTimeoutMs?: number;
  watchdogIntervalMs?: number;
  /** How long a worker that failed or stalled on a tournament waits before leasing it again. */
  workerRetryDelayMs?: number;
  /** Lease chunks to workers on any platform or without CPU calibration; only for tests on non-Linux hosts. */
  allowUncalibratedWorkers?: boolean;
  /** Tournaments with more planned matches write their summary at most every `progressWriteMs`, plus on status changes. */
  largeTournamentMatches?: number;
  progressWriteMs?: number;
  /** Lend the server's idle slots to remote tournaments while every remote slot is leased (default true). */
  localAssist?: boolean;
}

interface InternalWorkerState {
  workerId: string;
  hostname: string;
  cores: number;
  memoryMb: number;
  freeMemMb: number;
  loadAvg1m: number;
  busy: boolean;
  activeJobId: string | null;
  lastSeenMs: number;
  protocol: 1 | 2;
  platform: string | null;
  cpuScale: number | null;
  cpuCalibration: CpuCalibrationInfo | null;
  slots: number | null;
  session: string | null;
  /** Last claim or lease request: a worker that stops asking is not taking work, even while it heartbeats. */
  lastPollMs: number;
  /** Last newly recorded result; it renews every chunk the worker holds. */
  lastProgressMs: number;
  stopping: boolean;
  matchesRecorded: number;
  threadBudget: ThreadBudgetStatus | null;
  /** False once the worker said `background: false` (`WORKER_BACKGROUND=0`); silent and older workers accept. */
  acceptsBackground: boolean;
}

interface Lease {
  id: string;
  workerId: string;
  /** 0 is the server itself, whose chunks never expire. */
  protocol: 0 | 1 | 2;
  slots: number;
  /** Plan indexes not yet recorded. */
  items: Set<number>;
  grantedMs: number;
}

interface Workload {
  maxBotAvgTickMs: number;
  maxTanksPerMatch: number;
}

interface JobRuntimeState {
  /** The persisted summary; replaced on every change, never mutated in place. */
  summary: TournamentSummary;
  plan: TournamentPlanItem[];
  remote: boolean;
  /** Leased only to workers that accept background work and have nothing else to run; never run by the server. */
  background: boolean;
  workload: Workload;
  /** Loaded from the database at first use, so a deleted strategy fails the tournament instead of a match. */
  strategies: StrategyRecord[] | null;
  ratings: RatingAccumulator;
  matchIds: string[];
  completedIndices: Set<number>;
  leases: Map<string, Lease>;
  leaseByIndex: Map<number, Lease>;
  /** Plan index -> workers that ever held it; only they may report its result. */
  holders: Map<number, Set<string>>;
  leaseTimeoutMs: number;
  /** Set once the final status is decided; nothing new starts while its write is retried. */
  ending: { status: "completed" | "failed"; errorMessage?: string } | null;
  workerMatches: Map<string, number>;
  uncalibrated: Set<string>;
  /** Worker -> time before which it may not lease this tournament again. */
  retryAfter: Map<string, number>;
  /** Fair-share tag: where its granted matches reach on the clock shared by all remote tournaments. */
  serviceTag: number;
  localRunning: boolean;
  /** After a restart the server cannot know who held chunks, so any worker may report. */
  resumed: boolean;
  /** The server takes no chunks before this, so workers can reconnect after a restart. */
  fallbackAfter: number;
  writeTimer: NodeJS.Timeout | null;
  lastWriteAt: number;
}

/** 404: the tournament is not running here; 409: this worker never held that match; 400: the result is invalid. */
export type RemoteMatchResult =
  | ({ ok: true } & ComputeMatchAck)
  | { ok: false; status: 400 | 404 | 409; error: string; completedMatches: number; totalMatches: number; done: false };

/** The engine's invariants; a report breaking them would skew standings differently in live and recomputed views. */
function resultProblem(replay: MatchReplay): string | null {
  const participants = replay.participants;
  if (replay.outcome !== "win" && replay.outcome !== "draw") return "Outcome must be win or draw.";
  const winner = Number.isInteger(replay.winnerSeat) ? participants[replay.winnerSeat as number] : undefined;
  const winnerOk = replay.outcome === "win"
    ? Boolean(winner) && winner!.strategyId === replay.winnerStrategyId
    : replay.winnerSeat === null && replay.winnerStrategyId === null;
  if (!winnerOk) return "The winner must be a participant, or absent in a draw.";
  const count = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0;
  if (!count(replay.totalTicks) || participants.some((p) => !count(p.kills) || !count(p.faults))) {
    return "Ticks, kills and faults must be finite non-negative numbers.";
  }
  return null;
}

function matchesPlanItem(
  item: TournamentPlanItem,
  mode: string,
  match: Pick<MatchReplay, "seed" | "participants">
): boolean {
  return (
    mode === item.mode &&
    match.seed === item.seed &&
    Array.isArray(match.participants) &&
    match.participants.length === item.strategyIds.length &&
    item.strategyIds.every((id, seat) => {
      const participant = match.participants[seat];
      return participant?.seat === seat && participant.strategyId === id;
    })
  );
}

/**
 * Builds a Wave-First tournament match plan so every pair plays Seed 1 (Wave 1)
 * before any pair repeats on Seed 2. This gives statistically meaningful interim
 * standings after only ~10-15% of the tournament has finished. With `pairs`, only
 * those pairs play, each on its own seeds: wave w plays every pair's w-th seed.
 */
export function buildTournamentPlan(
  mode: "1v1" | "ffa",
  strategyIds: string[],
  seeds: number[],
  swapSeats: boolean,
  pairs?: TournamentPair[] | null
): TournamentPlanItem[] {
  const items: TournamentPlanItem[] = [];
  let index = 0;

  if (pairs) {
    const passes = swapSeats ? [false, true] : [false];
    const waves = pairs.reduce((most, pair) => Math.max(most, pair.seeds.length), 0);
    for (let wave = 0; wave < waves; wave++) {
      for (const swapped of passes) {
        for (const { a, b, seeds: own } of pairs) {
          if (wave >= own.length) continue;
          items.push({ index: index++, seed: own[wave], mode: "1v1", strategyIds: swapped ? [b, a] : [a, b] });
        }
      }
    }
  } else if (mode === "1v1") {
    const passes = swapSeats ? [false, true] : [false];
    for (const seed of seeds) {
      for (const swapped of passes) {
        for (let i = 0; i < strategyIds.length; i++) {
          for (let j = i + 1; j < strategyIds.length; j++) {
            items.push({
              index: index++,
              seed,
              mode: "1v1",
              strategyIds: swapped ? [strategyIds[j], strategyIds[i]] : [strategyIds[i], strategyIds[j]]
            });
          }
        }
      }
    }
  } else {
    for (const seed of seeds) {
      const rotations = swapSeats ? strategyIds.length : 1;
      for (let rot = 0; rot < rotations; rot++) {
        const ordered = strategyIds.map((_, idx) => strategyIds[(idx + rot) % strategyIds.length]);
        items.push({
          index: index++,
          seed,
          mode: `ffa-${strategyIds.length}`,
          strategyIds: ordered
        });
      }
    }
  }

  return items;
}

/**
 * Pairs persisted rows (which carry no plan index) with plan items: each row takes one unused item
 * with its mode, seed and seat order. Null when any row fits none, such as a duplicate.
 */
function matchRowsToPlan(
  plan: TournamentPlanItem[],
  rows: MatchSummary[],
  gameVariant: string
): Map<number, MatchSummary> | null {
  const key = (mode: string, seed: number, ids: string[]) => JSON.stringify([mode, seed, ids]);
  const open = new Map<string, number[]>();
  for (const item of plan) {
    const k = key(item.mode, item.seed, item.strategyIds);
    const list = open.get(k);
    if (list) list.push(item.index);
    else open.set(k, [item.index]);
  }
  const matched = new Map<number, MatchSummary>();
  for (const row of rows) {
    if (row.gameVariant !== gameVariant || !Array.isArray(row.participants)) return null;
    if (row.participants.some((p, seat) => p?.seat !== seat)) return null;
    const index = open.get(key(row.mode, row.seed, row.participants.map((p) => p.strategyId)))?.shift();
    if (index === undefined) return null;
    matched.set(index, row);
  }
  return matched;
}

function coversPlan(t: TournamentSummary, plan: TournamentPlanItem[], rows: MatchSummary[]): boolean {
  return t.totalMatches === plan.length && rows.length === plan.length && matchRowsToPlan(plan, rows, t.gameVariant) !== null;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const cleanPlatform = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim().slice(0, 32) : null);
const cleanScale = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= MIN_CPU_SCALE && value <= MAX_CPU_SCALE ? value : null;
const cleanNumber = (value: unknown, max: number) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max ? value : undefined;

/** Numbers and the source only, so a worker cannot put anything else into the public status. */
function cleanCalibration(value: unknown): CpuCalibrationInfo | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const scale = cleanScale(raw.scale);
  if (scale === null || (raw.source !== "measured" && raw.source !== "pinned")) return null;
  const trials = cleanNumber(raw.trials, 100_000);
  const spreadPct = cleanNumber(raw.spreadPct, 10_000);
  return {
    scale,
    source: raw.source,
    ...(trials !== undefined ? { trials: Math.floor(trials) } : {}),
    ...(spreadPct !== undefined ? { spreadPct } : {})
  };
}
const cleanSlots = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.min(MAX_WORKER_SLOTS, Math.floor(value)) : null;
const cleanCount = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.min(1024, Math.floor(value)) : 0;

/** Counts only, so a worker cannot put anything else into the public status. */
function cleanBudget(value: unknown): ThreadBudgetStatus | null {
  if (!value || typeof value !== "object") return null;
  const budget = value as Record<string, unknown>;
  const size = cleanCount(budget.size);
  if (size < 1) return null;
  const perClass = (raw: unknown) => {
    const counts: Record<ThreadClass, number> = { tournament: 0, sparring: 0, validation: 0, match: 0 };
    if (raw && typeof raw === "object") {
      for (const key of Object.keys(counts) as ThreadClass[]) counts[key] = cleanCount((raw as Record<string, unknown>)[key]);
    }
    return counts;
  };
  return { size, inUse: cleanCount(budget.inUse), running: perClass(budget.running), waiting: perClass(budget.waiting) };
}

/**
 * Runs tournaments on the server or splits them into chunks that every eligible remote worker leases
 * at once. A chunk whose worker stops making progress goes back to the pool; the server runs the
 * remaining matches itself only while no remote worker can take them.
 */
export class TournamentCoordinator {
  readonly heavyThreshold: number;
  readonly heavyCpuSecThreshold: number;
  readonly localConcurrencyOverride?: number;
  readonly workerOnlineTtlMs: number;
  readonly remoteLeaseTimeoutMs?: number;
  readonly workerRetryDelayMs: number;
  readonly allowUncalibratedWorkers: boolean;
  readonly largeTournamentMatches: number;
  readonly progressWriteMs: number;
  readonly localAssist: boolean;

  private db: ArenaDatabase;
  private workers = new Map<string, InternalWorkerState>();
  private jobs = new Map<string, JobRuntimeState>();
  private localQueue: string[] = [];
  private localPumpActive = false;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private closed = false;
  /** Start tag of the latest grant; a tournament behind it (new, or one that had nothing to lease) rejoins here. */
  private fairClock = 0;
  /** The same for background tournaments, which never compete with the rest. */
  private backgroundClock = 0;
  /** Server slots the coordinator may lend to remote tournaments; the server keeps sparring's share out of it. */
  localAssistSlots: () => number = () => Number.POSITIVE_INFINITY;
  /** Leased matches left a worker, so sparring waiting for its free slots can be handed out. */
  onSlotsFreed: (() => void) | null = null;
  /** Other work a remote worker could take, such as queued sparring; background chunks wait while there is some. */
  foregroundDemand: () => boolean = () => false;

  constructor(db: ArenaDatabase, options: CoordinatorOptions = {}) {
    this.db = db;
    this.heavyThreshold = options.heavyThreshold ?? Number(process.env.HEAVY_TOURNAMENT_THRESHOLD || 8);
    this.heavyCpuSecThreshold =
      options.heavyCpuSecThreshold ?? Number(process.env.HEAVY_CPU_SEC_THRESHOLD || 5);
    const localConcurrency = options.localConcurrency ?? Number(process.env.LOCAL_TOURNAMENT_CONCURRENCY);
    this.localConcurrencyOverride = Number.isFinite(localConcurrency) && localConcurrency >= 1
      ? localConcurrency
      : undefined;
    this.workerOnlineTtlMs = options.workerOnlineTtlMs ?? 35_000;
    this.remoteLeaseTimeoutMs = options.remoteLeaseTimeoutMs;
    this.workerRetryDelayMs = options.workerRetryDelayMs ?? 60_000;
    this.allowUncalibratedWorkers = options.allowUncalibratedWorkers ?? false;
    this.largeTournamentMatches = options.largeTournamentMatches ?? 400;
    this.progressWriteMs = options.progressWriteMs ?? 2_000;
    this.localAssist = options.localAssist ?? true;

    const watchdogMs = options.watchdogIntervalMs ?? 15_000;
    if (watchdogMs > 0) {
      this.watchdogTimer = setInterval(() => {
        try {
          this.checkStaleRemoteJobs();
        } catch (err) {
          console.error(`[compute] Lease watchdog failed: ${errorText(err)}`);
        }
      }, watchdogMs);
      this.watchdogTimer.unref();
    }
  }

  close(): void {
    this.closed = true;
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    for (const rt of this.jobs.values()) {
      if (rt.writeTimer) clearTimeout(rt.writeTimer);
      rt.writeTimer = null;
    }
  }

  /** Continues every queued or running tournament from its persisted matches after a server restart. */
  recoverInterruptedJobs(): void {
    // Oldest first, so leases and the local queue keep serving the earliest request first.
    const interrupted = this.db.listAllInterruptedTournaments()
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    for (const t of interrupted) this.resume(t);
  }

  /** A tournament's plan as it was enqueued, from its stored pair list when it has one. */
  private storedPlan(t: TournamentSummary): TournamentPlanItem[] {
    const pairs = t.pairCount === undefined ? null : this.db.getTournamentPairs(t.id) ?? [];
    return buildTournamentPlan(t.mode, t.strategyIds, t.seeds, t.swapSeats, pairs);
  }

  private resume(t: TournamentSummary): void {
    const strategies = this.loadParticipants(t);
    if (!strategies) return;
    const plan = this.storedPlan(t);
    const done = plan.length === t.totalMatches
      ? matchRowsToPlan(plan, this.db.listMatchesByTournament(t.id, t.envId), t.gameVariant)
      : null;
    if (!done) {
      this.finish(t.id, "failed", "Persisted matches do not match the tournament plan.");
      return;
    }
    const rt = this.newRuntime(t, plan, t.computeTarget === "remote", estimateTournamentCost(plan, strategies), strategies);
    rt.background = Boolean(t.background);
    rt.strategies = strategies;
    rt.resumed = true;
    rt.fallbackAfter = Date.now() + this.workerOnlineTtlMs;
    for (const [index, row] of done) {
      rt.completedIndices.add(index);
      rt.ratings.add(row);
      rt.matchIds.push(row.id);
      if (row.workerId) rt.workerMatches.set(row.workerId, (rt.workerMatches.get(row.workerId) ?? 0) + 1);
    }
    this.jobs.set(t.id, rt);
    if (rt.completedIndices.size === plan.length) {
      this.finish(t.id, "completed");
      return;
    }
    this.save(rt, {
      errorMessage: `Resumed after a server restart with ${rt.completedIndices.size} of ${plan.length} matches already recorded.`
    }, true);
    if (!rt.remote) this.scheduleLocal(t.id);
  }

  // ---- Remote Worker Presence ----

  recordHeartbeat(input: {
    workerId: string;
    hostname: string;
    cores: number;
    memoryMb: number;
    freeMemMb?: number;
    loadAvg1m?: number;
    busy: boolean;
    activeJobId?: string | null;
    protocol?: number;
    session?: string | null;
    platform?: string | null;
    cpuScale?: number | null;
    cpuCalibration?: unknown;
    slots?: number | null;
    threadBudget?: unknown;
    background?: unknown;
  }): ComputeWorkerInfo {
    const now = Date.now();
    const w = this.workerState(input.workerId.trim() || "feng-learn", now);
    // Each heartbeat states the worker's capabilities in full; a pre-chunk worker reports none.
    const chunked = input.protocol === 2;
    Object.assign(w, {
      hostname: input.hostname.trim() || w.workerId,
      cores: Math.max(1, Math.floor(input.cores || 2)),
      memoryMb: Math.max(256, Math.floor(input.memoryMb || 4096)),
      freeMemMb: Math.max(0, Math.floor(input.freeMemMb ?? input.memoryMb ?? 2048)),
      loadAvg1m: Number((input.loadAvg1m ?? 0).toFixed(2)),
      busy: Boolean(input.busy),
      activeJobId: input.activeJobId ?? null,
      lastSeenMs: now,
      protocol: chunked ? 2 : 1,
      platform: chunked ? cleanPlatform(input.platform) : null,
      cpuScale: chunked ? cleanScale(input.cpuScale) : null,
      cpuCalibration: chunked ? cleanCalibration(input.cpuCalibration) : null,
      slots: chunked ? cleanSlots(input.slots) : null,
      threadBudget: cleanBudget(input.threadBudget),
      acceptsBackground: input.background !== false
    });
    if (chunked) this.noteSession(w, input.session);
    return this.toWorkerInfo(w, now);
  }

  /** Tournament ids span private environments, so only `details` (worker or console auth) includes them. */
  getComputeStatus(details = false): ComputeStatusResponse {
    const now = Date.now();
    const list: ComputeWorkerInfo[] = [];
    for (const w of this.workers.values()) {
      if (now - w.lastSeenMs < 15 * 60_000) list.push(this.toWorkerInfo(w, now, details));
    }
    return {
      heavyThreshold: this.heavyThreshold,
      heavyCpuSecThreshold: this.heavyCpuSecThreshold,
      remoteOnline: list.some((w) => w.online && !w.ineligibleReason),
      local: {
        cores: os.cpus().length,
        loadAvg1m: Number((os.loadavg()[0] || 0).toFixed(2)),
        freeMemMb: Math.round(os.freemem() / (1024 * 1024)),
        threadBudget: hostThreadBudget().status(),
        cpuCalibration: cpuCalibration()
      },
      workers: list.sort((a, b) => Number(b.online) - Number(a.online))
    };
  }

  /** Busy for sparring only while every tournament slot of the worker holds a leased match; background matches leave it idle. */
  isRunningRemoteJob(workerId: string): boolean {
    let leased = 0;
    let slots = this.workers.get(workerId)?.slots ?? 0;
    for (const { tournamentId, lease } of this.leasesOf(workerId)) {
      if (this.jobs.get(tournamentId)?.background) continue;
      leased += lease.items.size;
      slots = Math.max(slots, lease.slots);
    }
    return leased > 0 && leased >= slots;
  }

  // ---- Tournament Enqueue & Dynamic Cost Routing ----

  enqueueTournament(input: {
    id: string;
    envId?: string;
    gameVariant: "classic" | "tactical-fog";
    name: string;
    mode: "1v1" | "ffa";
    strategies: StrategyRecord[];
    seeds: number[];
    swapSeats: boolean;
    /** Only these pairs play, each on its own seeds; `seeds` is then unused. */
    pairs?: TournamentPair[];
    background?: boolean;
  }): TournamentSummary {
    const strategyIds = input.strategies.map((s) => s.id);
    const pairs = input.pairs ?? null;
    const plan = buildTournamentPlan(input.mode, strategyIds, input.seeds, input.swapSeats, pairs);
    const workload = estimateTournamentCost(plan, input.strategies);
    const heavyByCount = plan.length > this.heavyThreshold;
    const isHeavy = heavyByCount || workload.estTotalCpuSec >= this.heavyCpuSecThreshold;
    const background = Boolean(input.background);
    const now = Date.now();
    // Only the size decides: light cups stay local however many workers are online.
    const pool = isHeavy || background
      ? [...this.workers.values()]
          .filter((w) => this.isOnline(w, now) && !w.stopping && !this.ineligibleReason(w) && (!background || w.acceptsBackground))
          .map((w) => ({ id: w.workerId, slots: this.workerSlots(w, workload) }))
      : [];
    const local = this.localConcurrency(workload);
    const localSec = Math.ceil(workload.estTotalCpuSec / local.concurrency);
    // A few games would only wait behind other tournaments' chunks, while the server could finish them at once.
    const shortcut = !background && pool.length > 0 && !heavyByCount && localSec <= LOCAL_SHORTCUT_SEC && this.remoteSaturated(now);
    // Background work never runs on the server, so it waits for a worker even while none is online.
    const remote = background || (pool.length > 0 && !shortcut);
    const size = `${plan.length} games, est ${workload.estTotalCpuSec}s CPU`;
    const routingReason = background
      ? `Background work (${size}) -> remote workers that accept it, only while they have nothing else to run` +
        (pool.length ? `: ${pool.map((w) => w.id).join(", ")}` : "; none online now")
      : remote
      ? `Heavy workload (${size}) -> remote workers ${pool.map((w) => `${w.id} (${w.slots} slots)`).join(", ")}`
      : shortcut
        ? `Heavy workload (${size}) -> local, about ${localSec}s here (every remote slot is busy; ${local.reason})`
        : isHeavy
          ? `Heavy workload (${size}) -> local async (no remote worker online; ${local.reason})`
          : `Light workload (${size}) -> local (${local.reason})`;

    const nowIso = new Date(now).toISOString();
    const { standings, matrix } = computeRatings(input.strategies, []);

    const summary: TournamentSummary = {
      id: input.id,
      envId: input.envId || "public",
      gameVariant: input.gameVariant,
      name: input.name,
      mode: input.mode,
      strategyIds,
      seeds: pairs ? [] : input.seeds,
      swapSeats: input.swapSeats,
      ...(pairs ? { pairCount: pairs.length } : {}),
      ...(background ? { background } : {}),
      status: "queued",
      totalMatches: plan.length,
      completedMatches: 0,
      computeTarget: remote ? "remote" : "local",
      workerId: null,
      workerMatches: {},
      activeWorkers: [],
      estTotalCpuSec: workload.estTotalCpuSec,
      effectiveConcurrency: remote ? pool.reduce((sum, w) => sum + w.slots, 0) : local.concurrency,
      routingReason,
      errorMessage: null,
      standings,
      matrix,
      matchIds: [],
      createdAt: nowIso,
      updatedAt: nowIso
    };

    this.db.saveTournament(summary, pairs);
    const rt = this.newRuntime(summary, plan, remote, workload, input.strategies);
    rt.background = background;
    this.jobs.set(summary.id, rt);

    if (remote) this.kickLocal();
    else this.scheduleLocal(summary.id);

    return summary;
  }

  /** Makes a background tournament ordinary remote work: shared fairly with the rest, and run here when no worker can. */
  promote(tournamentId: string): void {
    const rt = this.jobs.get(tournamentId);
    if (!rt?.background || rt.ending) return;
    rt.background = false;
    // It joins the foreground share clock where that clock stands now.
    rt.serviceTag = 0;
    this.save(rt, { background: false, routingReason: `${rt.summary.routingReason ?? ""} Now ordinary remote work.`.trim() }, true);
    this.fallBackWhereNeeded();
    this.kickLocal();
  }

  private newRuntime(
    summary: TournamentSummary,
    plan: TournamentPlanItem[],
    remote: boolean,
    workload: Workload,
    strategies: StrategyRecord[]
  ): JobRuntimeState {
    return {
      summary,
      plan,
      remote,
      background: false,
      workload,
      strategies: null,
      ratings: new RatingAccumulator(strategies),
      matchIds: [],
      completedIndices: new Set(),
      leases: new Map(),
      leaseByIndex: new Map(),
      holders: new Map(),
      // Every item of a plan seats the same number of strategies.
      leaseTimeoutMs: this.remoteLeaseTimeoutMs ?? chunkLeaseTimeoutMs(summary.gameVariant, plan[0]?.strategyIds.length ?? 2),
      ending: null,
      workerMatches: new Map(),
      uncalibrated: new Set(summary.uncalibratedWorkers ?? []),
      retryAfter: new Map(),
      serviceTag: 0,
      localRunning: false,
      resumed: false,
      fallbackAfter: 0,
      writeTimer: null,
      lastWriteAt: -Infinity
    };
  }

  // ---- Chunk Leases (protocol 2) ----

  leaseChunk(input: {
    workerId: string;
    session?: unknown;
    slots?: unknown;
    platform?: unknown;
    cpuScale?: unknown;
    background?: unknown;
    cachedTournamentIds?: string[];
    /** Chunks the worker is still running; with one lease request in flight, any other chunk of it was lost. */
    heldLeaseIds?: string[];
  }): { lease: ComputeLease | null } | { refused: string } {
    const now = Date.now();
    const w = this.workerState(input.workerId, now);
    w.protocol = 2;
    if (input.platform !== undefined) w.platform = cleanPlatform(input.platform);
    if (input.cpuScale !== undefined) w.cpuScale = cleanScale(input.cpuScale);
    w.acceptsBackground = input.background !== false;
    w.slots = cleanSlots(input.slots) ?? w.slots ?? 1;
    this.noteSession(w, input.session);
    this.notePoll(w, now);
    if (input.heldLeaseIds) {
      const held = new Set(input.heldLeaseIds);
      // A lost reply or failed release would otherwise pin these matches while the worker's other results keep the lease alive.
      for (const { tournamentId, lease } of this.leasesOf(w.workerId)) {
        const rt = this.jobs.get(tournamentId);
        if (rt && lease.protocol === 2 && !held.has(lease.id) && this.returnLease(rt, lease)) this.save(rt);
      }
    }
    const refused = this.ineligibleReason(w);
    if (refused) return { refused };

    const chunk = w.slots * CHUNK_MATCHES_PER_SLOT;
    // A worker keeps about one chunk queued behind its slots; more would starve the other workers.
    if (this.leasedCount(w.workerId) >= 2 * chunk) return { lease: null };
    // One background match per slot, so foreground work that arrives reaches the worker within about a match.
    const granted = this.grant(
      { workerId: w.workerId, uncalibrated: w.cpuScale === null, background: w.acceptsBackground }, 2,
      (rt) => ({ slots: w.slots!, size: rt.background ? w.slots! : chunk }), now
    );
    if (!granted) return { lease: null };
    const { rt, lease, strategies } = granted;
    const cached = input.cachedTournamentIds?.includes(rt.summary.id);
    return {
      lease: {
        leaseId: lease.id,
        tournamentId: rt.summary.id,
        name: rt.summary.name,
        items: [...lease.items].map((index) => rt.plan[index]),
        ...(cached ? {} : { strategies }),
        leaseTimeoutMs: rt.leaseTimeoutMs
      }
    };
  }

  /** Returns a chunk's unfinished matches to the pool; an error also keeps the worker off this tournament for a while. */
  releaseLease(
    tournamentId: string,
    input: { workerId: string; leaseId: string; error?: string; stopping?: boolean }
  ): { returned: number } {
    const w = this.workers.get(input.workerId);
    if (w && input.stopping) w.stopping = true;
    const rt = this.jobs.get(tournamentId);
    const lease = rt?.leases.get(input.leaseId);
    let returned = 0;
    if (rt && lease && lease.workerId === input.workerId && lease.protocol === 2) {
      returned = this.returnLease(rt, lease);
      this.afterReturn(rt, input.workerId, input.error);
    }
    if (input.stopping) this.fallBackWhereNeeded();
    return { returned };
  }

  // ---- Whole-Tournament Claims (protocol 1, served as chunks) ----

  claimRemoteJob(workerId: string): {
    job: {
      tournamentId: string;
      name: string;
      strategies: StrategyRecord[];
      remainingItems: TournamentPlanItem[];
    } | null;
  } {
    const now = Date.now();
    const w = this.workerState(workerId, now);
    this.notePoll(w, now);
    // A pre-chunk worker claims only when idle, so a chunk it still holds is left over from a restart.
    this.returnWorkerLeases(workerId, 1);
    if (this.ineligibleReason(w)) return { job: null };

    const granted = this.grant({ workerId: w.workerId, uncalibrated: w.cpuScale === null, background: w.acceptsBackground }, 1, (rt) => {
      const slots = this.workerSlots(w, rt.workload);
      return { slots, size: rt.background ? slots : slots * LEGACY_CHUNK_MATCHES_PER_SLOT };
    }, now);
    if (!granted) return { job: null };
    const remainingItems = [...granted.lease.items].map((index) => granted.rt.plan[index]);
    const seated = new Set(remainingItems.flatMap((item) => item.strategyIds));
    return {
      job: {
        tournamentId: granted.rt.summary.id,
        name: granted.rt.summary.name,
        strategies: granted.strategies.filter((s) => seated.has(s.id)),
        remainingItems
      }
    };
  }

  /**
   * Records the first valid result for a plan index, including a late one from a worker whose chunk
   * moved on; later results for that index are acknowledged and ignored.
   */
  recordRemoteMatch(
    tournamentId: string,
    input: {
      workerId: string;
      planIndex: number;
      mode: string;
      replay: MatchReplay;
      durationMs: number;
      highlights?: MatchHighlights | null;
      leaseId?: string;
    }
  ): RemoteMatchResult {
    const rt = this.jobs.get(tournamentId);
    if (!rt || rt.ending) {
      return { ok: false, status: 404, error: "Tournament job not active.", completedMatches: 0, totalMatches: 0, done: false };
    }
    const reject = (status: 400 | 409, error: string): RemoteMatchResult =>
      ({ ok: false, status, error, completedMatches: rt.completedIndices.size, totalMatches: rt.plan.length, done: false });
    const item = rt.plan[input.planIndex];
    if (
      !item || item.index !== input.planIndex ||
      (input.replay.variant ?? "classic") !== rt.summary.gameVariant ||
      !matchesPlanItem(item, input.mode, input.replay)
    ) {
      return reject(400, "Match does not match the tournament plan.");
    }
    const holders = rt.holders.get(item.index);
    // After a restart nobody is known to hold a match until it is leased again; until then a late result still counts.
    if (!(holders ? holders.has(input.workerId) : rt.resumed)) return reject(409, "This worker never held that match.");
    const problem = resultProblem(input.replay);
    if (problem) return reject(400, problem);

    const recorded = this.record(rt, input.workerId, item, input.replay, input.durationMs, input.highlights ?? null);
    const done = rt.completedIndices.size === rt.plan.length;
    const leaseActive = !done && (input.leaseId
      ? rt.leases.has(input.leaseId)
      : this.leasesOf(input.workerId).some((held) => held.tournamentId === tournamentId && held.lease.protocol === 1));
    return { ok: true, recorded, leaseActive, done, completedMatches: rt.completedIndices.size, totalMatches: rt.plan.length };
  }

  /** Ends a tournament as failed: no game starts after this, local slots stop after their current game and late results are refused. */
  cancelTournament(tournamentId: string, reason: string): TournamentSummary | null {
    return this.finish(tournamentId, "failed", reason);
  }

  /** A pre-chunk worker finished or abandoned its chunk; unfinished matches go back to the pool. */
  completeRemoteJob(tournamentId: string, errorMessage?: string, workerId?: string): TournamentSummary | null {
    const rt = this.jobs.get(tournamentId);
    const held = workerId
      ? this.leasesOf(workerId).find((l) => l.tournamentId === tournamentId && l.lease.protocol === 1)
      : undefined;
    if (rt && held) {
      this.returnLease(rt, held.lease);
      this.afterReturn(rt, workerId!, errorMessage);
    }
    return this.db.getTournament(tournamentId);
  }

  // ---- Lease Watchdog ----

  checkStaleRemoteJobs(): void {
    if (this.closed) return;
    const now = Date.now();
    this.expireStaleLeases(now);
    this.fallBackWhereNeeded(now);
    this.kickLocal();
  }

  /**
   * A chunk expires when its worker has been offline for the presence window, or has recorded nothing
   * for the plan's lease timeout; a late result still counts, because the worker stays a holder.
   */
  private expireStaleLeases(now: number): void {
    for (const rt of this.jobs.values()) {
      for (const lease of [...rt.leases.values()]) {
        if (lease.protocol === 0) continue;
        const w = this.workers.get(lease.workerId);
        const offline = !w || !this.isOnline(w, now);
        const progressMs = Math.max(lease.grantedMs, w?.lastProgressMs ?? 0);
        if (!offline && now - progressMs < rt.leaseTimeoutMs) continue;
        const returned = this.returnLease(rt, lease);
        rt.retryAfter.set(lease.workerId, now + this.workerRetryDelayMs);
        const cause = offline
          ? `went offline`
          : `made no progress for ${Math.round(rt.leaseTimeoutMs / 1000)} s`;
        this.save(rt, {
          errorMessage: `${lease.workerId} ${cause}; its ${returned} unfinished matches went back to the pool.`
        }, true);
      }
    }
  }

  private afterReturn(rt: JobRuntimeState, workerId: string, error?: string): void {
    if (error) {
      rt.retryAfter.set(workerId, Date.now() + this.workerRetryDelayMs);
      this.save(rt, { errorMessage: `${workerId} reported an error (${error}); its unfinished matches went back to the pool.` }, true);
    } else {
      this.save(rt);
    }
    this.maybeFallBack(rt, Date.now());
  }

  private fallBackWhereNeeded(now = Date.now()): void {
    for (const rt of this.jobs.values()) this.maybeFallBack(rt, now);
  }

  /** The server takes chunks of a remote tournament only while no remote worker can. */
  private maybeFallBack(rt: JobRuntimeState, now: number): void {
    const id = rt.summary.id;
    if (this.closed || !rt.remote || rt.background || rt.ending || rt.localRunning || this.localQueue.includes(id) ||
        now < rt.fallbackAfter) return;
    if (!this.hasFreeItems(rt) || this.remoteCanServe(rt, now)) return;
    const previous = rt.summary.errorMessage;
    const note = "No remote worker can take it now; the server runs the remaining matches until one can.";
    this.save(rt, { errorMessage: !previous ? note : previous.endsWith(note) ? previous : `${previous} ${note}` }, true);
    this.scheduleLocal(id);
  }

  // ---- Local Async Worker Pool ----

  private loadParticipants(t: TournamentSummary): StrategyRecord[] | null {
    const strategies: StrategyRecord[] = [];
    for (const id of t.strategyIds) {
      const strategy = this.db.getStrategy(id, t.envId);
      if (!strategy) {
        this.finish(t.id, "failed", `Missing tournament strategy: ${id}.`);
        return null;
      }
      strategies.push(strategy);
    }
    return strategies;
  }

  private participants(rt: JobRuntimeState): StrategyRecord[] | null {
    rt.strategies ??= this.loadParticipants(rt.summary);
    return rt.strategies;
  }

  private scheduleLocal(tournamentId: string): void {
    if (!this.localQueue.includes(tournamentId)) {
      this.localQueue.push(tournamentId);
    }
    this.kickLocal();
  }

  private kickLocal(): void {
    if (this.closed || this.localPumpActive) return;
    this.localPumpActive = true;
    void this.pumpLocalQueue();
  }

  /**
   * The server's own runs go one at a time: queued tournaments first, then chunks lent to saturated remote
   * workers. It only waits while something runs, so work queued meanwhile is picked up as soon as it can be.
   */
  private async pumpLocalQueue(): Promise<void> {
    try {
      while (!this.closed) {
        const tourId = this.localQueue.shift();
        if (tourId) {
          // A failed write must not stop the queue or surface as an unhandled rejection.
          await this.executeLocally(tourId).catch((err) => console.error(`[compute] Local run of ${tourId} failed: ${errorText(err)}`));
          continue;
        }
        const assist = this.startAssist();
        if (!assist) break;
        await assist;
      }
    } finally {
      this.localPumpActive = false;
    }
  }

  /** Leases one chunk to the server while every remote slot is leased and runs it; null when there is nothing to help with. */
  private startAssist(): Promise<void> | null {
    const now = Date.now();
    if (!this.localAssist || !this.remoteSaturated(now)) return null;
    const cap = Math.floor(this.localAssistSlots());
    if (cap < 1) return null;
    const granted = this.grant({ workerId: LOCAL_WORKER_ID, uncalibrated: false, background: false }, 0, (rt) => {
      const slots = Math.min(this.localConcurrency(rt.workload).concurrency, cap);
      return { slots, size: slots * CHUNK_MATCHES_PER_SLOT };
    }, now);
    if (!granted) return null;
    const { rt, lease, strategies } = granted;
    return runTournamentSlots(
      [...lease.items].map((index) => rt.plan[index]),
      strategies,
      lease.slots,
      async (item, participants) => {
        const { replay, durationMs } = await runMatch(participants, item.seed, undefined, undefined, "tournament");
        if (this.closed || this.jobs.get(rt.summary.id) !== rt) return;
        this.record(rt, LOCAL_WORKER_ID, item, replay, durationMs, null);
      },
      // The server's own queue comes first: a lent chunk stops at the next match and hands the rest back.
      () => this.closed || rt.ending !== null || this.localQueue.length > 0
    ).catch((err) => {
      // Remote workers can still finish it, so the server only stops helping with this tournament for a while.
      rt.retryAfter.set(LOCAL_WORKER_ID, Date.now() + this.workerRetryDelayMs);
      console.error(`[compute] Server chunk of ${rt.summary.id} failed: ${errorText(err)}`);
    }).finally(() => {
      this.returnLease(rt, lease);
    });
  }

  private async executeLocally(tournamentId: string): Promise<void> {
    const rt = this.jobs.get(tournamentId);
    if (!rt || rt.localRunning || rt.background) return;

    rt.localRunning = true;
    let lease: Lease | null = null;
    try {
      const strategyList = this.participants(rt);
      if (!strategyList) return;
      const chosen = this.localConcurrency(rt.workload);
      while (!this.closed && !rt.ending && this.jobs.get(tournamentId) === rt) {
        // Hand a remote tournament back as soon as a worker can take it again.
        if (rt.remote && this.remoteCanServe(rt, Date.now())) break;
        const free = this.freeItems(rt, rt.remote ? chosen.concurrency * CHUNK_MATCHES_PER_SLOT : rt.plan.length);
        if (!free.length) break;
        lease = this.addLease(rt, LOCAL_WORKER_ID, 0, chosen.concurrency, free, Date.now());
        this.save(rt, { status: "running", workerId: LOCAL_WORKER_ID }, rt.summary.status !== "running");
        await runTournamentSlots(
          free.map((index) => rt.plan[index]),
          strategyList,
          chosen.concurrency,
          async (item, participants) => {
            const { replay, durationMs } = await runMatch(participants, item.seed, undefined, undefined, "tournament");
            if (this.closed || this.jobs.get(tournamentId) !== rt) return;
            this.record(rt, LOCAL_WORKER_ID, item, replay, durationMs, null);
          },
          () => this.closed || rt.ending !== null
        );
        this.returnLease(rt, lease);
        lease = null;
      }
    } catch (err) {
      if (err instanceof SeatHostFaultError && !this.closed) {
        // As for a lent chunk: the host, not a strategy, lost a seat, so the matches wait instead of failing the tournament.
        const retryAt = Date.now() + this.workerRetryDelayMs;
        rt.retryAfter.set(LOCAL_WORKER_ID, retryAt);
        rt.fallbackAfter = Math.max(rt.fallbackAfter, retryAt);
        console.error(`[compute] Local run of ${tournamentId} paused after a host fault: ${err.message}`);
        if (!rt.remote) {
          setTimeout(() => {
            if (!this.closed && !rt.ending && this.jobs.get(tournamentId) === rt) this.scheduleLocal(tournamentId);
          }, this.workerRetryDelayMs).unref();
        }
      } else if (!this.closed) {
        this.finish(tournamentId, "failed", err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (lease) this.returnLease(rt, lease);
      rt.localRunning = false;
    }
  }

  // ---- Lease Bookkeeping ----

  /**
   * Fair share (start-time fair queuing by matches): the next chunk goes to the tournament with the lowest tag,
   * counted from the clock for one that fell behind it, so a newly queued cup is served next and two large ones
   * split the matches evenly. Ties go to fewer matches left to hand out, then the older tournament.
   * Background tournaments keep a clock of their own and get a chunk only when nothing else is available.
   */
  private grant(
    lessee: { workerId: string; uncalibrated: boolean; background: boolean },
    protocol: 0 | 1 | 2,
    sizeFor: (rt: JobRuntimeState) => { slots: number; size: number },
    now: number
  ): { rt: JobRuntimeState; lease: Lease; strategies: StrategyRecord[] } | null {
    this.expireStaleLeases(now);
    const pick = (background: boolean) => {
      const clock = background ? this.backgroundClock : this.fairClock;
      let best: { rt: JobRuntimeState; tag: number } | null = null;
      for (const rt of this.jobs.values()) {
        if (rt.background !== background || !rt.remote || rt.ending || (rt.retryAfter.get(lessee.workerId) ?? 0) > now ||
            !this.hasFreeItems(rt)) continue;
        const tag = Math.max(rt.serviceTag, clock);
        if (!best || tag < best.tag || (tag === best.tag && this.freeCount(rt) < this.freeCount(best.rt))) best = { rt, tag };
      }
      return best;
    };
    for (;;) {
      const chosen = pick(false) ?? (lessee.background && !this.foregroundDemand() ? pick(true) : null);
      if (!chosen) return null;
      const { rt: best, tag: bestTag } = chosen;
      // A tournament whose strategy vanished fails here, and the next one is considered.
      const strategies = this.participants(best);
      if (!strategies) continue;
      const { slots, size } = sizeFor(best);
      const lease = this.addLease(best, lessee.workerId, protocol, slots, this.freeItems(best, size), now);
      if (best.background) this.backgroundClock = bestTag;
      else this.fairClock = bestTag;
      best.serviceTag = bestTag + lease.items.size;
      if (lessee.uncalibrated) best.uncalibrated.add(lessee.workerId);
      this.save(best, { status: "running", workerId: lessee.workerId }, best.summary.status !== "running");
      // A remote lease may have just filled the last remote slot; the server checks after this request.
      if (protocol !== 0) queueMicrotask(() => this.kickLocal());
      return { rt: best, lease, strategies };
    }
  }

  private freeCount(rt: JobRuntimeState): number {
    return rt.plan.length - rt.completedIndices.size - rt.leaseByIndex.size;
  }

  /** At least one remote worker can take work, and every such worker has all its slots leased. */
  private remoteSaturated(now: number): boolean {
    let serving = 0;
    for (const w of this.workers.values()) {
      if (!this.isOnline(w, now) || w.stopping || this.ineligibleReason(w)) continue;
      if (now - w.lastPollMs > this.workerOnlineTtlMs && this.leasesOf(w.workerId).length === 0) continue;
      serving++;
      if (!this.isRunningRemoteJob(w.workerId)) return false;
    }
    return serving > 0;
  }

  private addLease(rt: JobRuntimeState, workerId: string, protocol: 0 | 1 | 2, slots: number, indices: number[], now: number): Lease {
    const lease: Lease = { id: crypto.randomUUID(), workerId, protocol, slots, items: new Set(indices), grantedMs: now };
    rt.leases.set(lease.id, lease);
    for (const index of indices) {
      rt.leaseByIndex.set(index, lease);
      const holders = rt.holders.get(index);
      if (holders) holders.add(workerId);
      else rt.holders.set(index, new Set([workerId]));
    }
    return lease;
  }

  private returnLease(rt: JobRuntimeState, lease: Lease): number {
    if (rt.leases.get(lease.id) !== lease) return 0;
    rt.leases.delete(lease.id);
    for (const index of lease.items) {
      if (rt.leaseByIndex.get(index) === lease) rt.leaseByIndex.delete(index);
    }
    this.onSlotsFreed?.();
    return lease.items.size;
  }

  private returnWorkerLeases(workerId: string, protocol: 1 | 2): void {
    for (const { tournamentId, lease } of this.leasesOf(workerId)) {
      const rt = this.jobs.get(tournamentId);
      if (rt && lease.protocol === protocol && this.returnLease(rt, lease)) this.save(rt);
    }
  }

  /** Plan indexes in plan order, so returned chunks run before later waves. */
  private freeItems(rt: JobRuntimeState, limit: number): number[] {
    const free: number[] = [];
    for (const item of rt.plan) {
      if (free.length >= limit) break;
      if (!rt.completedIndices.has(item.index) && !rt.leaseByIndex.has(item.index)) free.push(item.index);
    }
    return free;
  }

  private hasFreeItems(rt: JobRuntimeState): boolean {
    return rt.completedIndices.size + rt.leaseByIndex.size < rt.plan.length;
  }

  private leasesOf(workerId: string): Array<{ tournamentId: string; lease: Lease }> {
    const out: Array<{ tournamentId: string; lease: Lease }> = [];
    for (const [tournamentId, rt] of this.jobs) {
      for (const lease of rt.leases.values()) {
        if (lease.workerId === workerId) out.push({ tournamentId, lease });
      }
    }
    return out;
  }

  private leasedCount(workerId: string): number {
    return this.leasesOf(workerId).reduce((sum, { lease }) => sum + lease.items.size, 0);
  }

  private record(
    rt: JobRuntimeState,
    workerId: string,
    item: TournamentPlanItem,
    replay: MatchReplay,
    durationMs: number,
    highlights: MatchHighlights | null
  ): boolean {
    if (rt.completedIndices.has(item.index)) return false;
    const saved = this.db.saveMatch({
      envId: rt.summary.envId,
      gameVariant: rt.summary.gameVariant,
      tournamentId: rt.summary.id,
      mode: item.mode,
      replay,
      durationMs,
      highlights,
      workerId
    });
    rt.completedIndices.add(item.index);
    rt.ratings.add(saved);
    rt.matchIds.push(saved.id);
    const holder = rt.leaseByIndex.get(item.index);
    if (holder) {
      holder.items.delete(item.index);
      rt.leaseByIndex.delete(item.index);
      if (!holder.items.size) rt.leases.delete(holder.id);
      this.onSlotsFreed?.();
    }
    rt.workerMatches.set(workerId, (rt.workerMatches.get(workerId) ?? 0) + 1);
    const w = this.workers.get(workerId);
    if (w) {
      w.lastProgressMs = Date.now();
      w.matchesRecorded++;
    }
    if (rt.completedIndices.size === rt.plan.length) this.finish(rt.summary.id, "completed");
    else this.save(rt);
    return true;
  }

  // ---- Worker Eligibility ----

  private workerState(workerId: string, now: number): InternalWorkerState {
    let w = this.workers.get(workerId);
    if (!w) {
      w = {
        workerId,
        hostname: workerId,
        cores: 1,
        memoryMb: 0,
        freeMemMb: 0,
        loadAvg1m: 0,
        busy: false,
        activeJobId: null,
        lastSeenMs: now,
        protocol: 1,
        platform: null,
        cpuScale: null,
        cpuCalibration: null,
        slots: null,
        session: null,
        lastPollMs: now,
        lastProgressMs: 0,
        stopping: false,
        matchesRecorded: 0,
        threadBudget: null,
        acceptsBackground: true
      };
      this.workers.set(workerId, w);
    }
    return w;
  }

  private notePoll(w: InternalWorkerState, now: number): void {
    w.lastPollMs = now;
    w.lastSeenMs = now;
    w.stopping = false;
  }

  /** A new process under the same worker id lost its chunks; return them now rather than at lease expiry. */
  private noteSession(w: InternalWorkerState, session: unknown): void {
    if (typeof session !== "string" || !session || session === w.session) return;
    if (w.session) this.returnWorkerLeases(w.workerId, 2);
    w.session = session.slice(0, 64);
    w.stopping = false;
  }

  /** Thread-CPU time is coarse off Linux, which makes thinking-latency outcomes depend on the host. */
  private ineligibleReason(w: InternalWorkerState): string | null {
    if (this.allowUncalibratedWorkers) return null;
    // Pre-chunk workers report neither field; they are served and flagged on the tournament instead.
    if (w.protocol === 1 && w.platform === null) return null;
    if (w.platform !== "linux") return `Tournament workers must run on Linux (this one reports ${w.platform ?? "no platform"}).`;
    if (w.cpuScale === null) return "Tournament workers must report their CPU calibration.";
    return null;
  }

  private isOnline(w: InternalWorkerState, now: number): boolean {
    return now - w.lastSeenMs <= this.workerOnlineTtlMs;
  }

  /** Online, eligible, not leaving, not waiting out a failure on this tournament, and still asking for work. */
  private remoteCanServe(rt: JobRuntimeState, now: number): boolean {
    for (const w of this.workers.values()) {
      if (!this.isOnline(w, now) || w.stopping || this.ineligibleReason(w) || (rt.background && !w.acceptsBackground)) continue;
      if ((rt.retryAfter.get(w.workerId) ?? 0) > now) continue;
      if (now - w.lastPollMs <= this.workerOnlineTtlMs || this.leasesOf(w.workerId).length > 0) return true;
    }
    return false;
  }

  private workerSlots(w: InternalWorkerState, workload: Workload): number {
    if (w.protocol === 2 && w.slots) return w.slots;
    return chooseDynamicConcurrency({
      cores: w.cores,
      loadAvg1m: w.loadAvg1m,
      maxBotAvgTickMs: workload.maxBotAvgTickMs,
      tanksPerMatch: workload.maxTanksPerMatch,
      isPrimaryServer: false
    }).concurrency;
  }

  private localConcurrency(workload: Workload) {
    return chooseDynamicConcurrency({
      cores: os.cpus().length,
      loadAvg1m: os.loadavg()[0] || 0,
      maxBotAvgTickMs: workload.maxBotAvgTickMs,
      tanksPerMatch: workload.maxTanksPerMatch,
      isPrimaryServer: true,
      overrideConcurrency: this.localConcurrencyOverride
    });
  }

  // ---- Progress Persistence ----

  private runtimeFields(rt: JobRuntimeState): Partial<TournamentSummary> {
    const active = new Map<string, number>();
    for (const lease of rt.leases.values()) {
      active.set(lease.workerId, Math.max(active.get(lease.workerId) ?? 0, lease.slots));
    }
    const slots = [...active.values()].reduce((sum, n) => sum + n, 0);
    return {
      completedMatches: rt.completedIndices.size,
      workerMatches: Object.fromEntries(rt.workerMatches),
      activeWorkers: [...active.keys()],
      ...(rt.uncalibrated.size ? { uncalibratedWorkers: [...rt.uncalibrated] } : {}),
      effectiveConcurrency: slots || rt.summary.effectiveConcurrency
    };
  }

  /**
   * Applies a change and persists it. A large tournament coalesces routine writes to one every
   * `progressWriteMs`, since each rewrites its whole summary; `urgent` changes are written at once.
   * A failed write is logged and retried, so it never fails the tournament or escapes a timer.
   */
  private save(rt: JobRuntimeState, patch: Partial<TournamentSummary> = {}, urgent = false): void {
    rt.summary = { ...rt.summary, ...patch };
    if (rt.ending) return;
    let wait = rt.lastWriteAt + this.progressWriteMs - performance.now();
    if (urgent || rt.plan.length <= this.largeTournamentMatches || wait <= 0) {
      try {
        return this.write(rt);
      } catch (err) {
        console.error(`[compute] Writing tournament ${rt.summary.id} failed; retrying: ${errorText(err)}`);
        wait = this.progressWriteMs;
      }
    }
    this.scheduleWrite(rt, wait, () => this.write(rt));
  }

  private scheduleWrite(rt: JobRuntimeState, delayMs: number, write: () => void): void {
    rt.writeTimer ??= setTimeout(() => {
      rt.writeTimer = null;
      if (this.closed || this.jobs.get(rt.summary.id) !== rt) return;
      try {
        write();
      } catch (err) {
        console.error(`[compute] Writing tournament ${rt.summary.id} failed; retrying: ${errorText(err)}`);
        this.scheduleWrite(rt, this.progressWriteMs, write);
      }
    }, delayMs);
    rt.writeTimer.unref();
  }

  private write(rt: JobRuntimeState): void {
    if (rt.writeTimer) clearTimeout(rt.writeTimer);
    rt.writeTimer = null;
    const { standings, matrix } = rt.ratings.result(undefined, { maxSteps: BT_LIVE_STEPS });
    rt.summary = {
      ...rt.summary,
      ...this.runtimeFields(rt),
      standings,
      matrix,
      matchIds: [...rt.matchIds],
      updatedAt: new Date().toISOString()
    };
    this.db.updateTournament(rt.summary);
    rt.lastWriteAt = performance.now();
  }

  private finish(tournamentId: string, status: "completed" | "failed", errorMessage?: string): TournamentSummary | null {
    const rt = this.jobs.get(tournamentId);
    if (!rt) return this.finishFromRows(tournamentId, status, errorMessage);
    if (rt.ending) return rt.summary;
    rt.ending = { status, errorMessage };
    if (rt.writeTimer) clearTimeout(rt.writeTimer);
    rt.writeTimer = null;
    try {
      this.writeFinal(rt);
    } catch (err) {
      // The runtime stays registered, so nothing new starts and the outcome is not lost.
      console.error(`[compute] Finishing tournament ${tournamentId} failed; retrying: ${errorText(err)}`);
      this.scheduleWrite(rt, this.progressWriteMs, () => this.writeFinal(rt));
    }
    return rt.summary;
  }

  private writeFinal(rt: JobRuntimeState): void {
    let { status, errorMessage } = rt.ending!;
    const id = rt.summary.id;
    // The one full read of a tournament's matches; it only checks that the persisted rows cover the plan.
    if (status === "completed" && !coversPlan(rt.summary, rt.plan, this.db.listMatchesByTournament(id, rt.summary.envId))) {
      status = "failed";
      errorMessage ??= "Persisted matches do not cover the tournament plan.";
    }
    // Current names and versions, as a full recompute from the database would show.
    const labels = rt.summary.strategyIds
      .map((strategyId) => this.db.getStrategy(strategyId, rt.summary.envId))
      .filter((s): s is StrategyRecord => Boolean(s));
    const { standings, matrix } = rt.ratings.result(labels);
    const final: TournamentSummary = {
      ...rt.summary,
      ...this.runtimeFields(rt),
      activeWorkers: [],
      status,
      standings,
      matrix,
      matchIds: [...rt.matchIds],
      errorMessage: status === "completed" ? null : errorMessage ?? rt.summary.errorMessage,
      updatedAt: new Date().toISOString()
    };
    this.db.updateTournament(final);
    rt.summary = final;
    this.jobs.delete(id);
    if (rt.leases.size > 0) this.onSlotsFreed?.();
  }

  /** Settles a tournament that has no runtime state, from its persisted matches. */
  private finishFromRows(
    tournamentId: string,
    status: "completed" | "failed",
    errorMessage?: string
  ): TournamentSummary | null {
    const t = this.db.getTournament(tournamentId);
    if (!t || t.status === "completed" || t.status === "failed") return t;
    const matches = this.db.listMatchesByTournament(tournamentId, t.envId);
    const strategies = t.strategyIds
      .map((id) => this.db.getStrategy(id, t.envId))
      .filter((s): s is StrategyRecord => Boolean(s));
    const { standings, matrix } = computeRatings(strategies, matches);
    if (status === "completed" && !coversPlan(t, this.storedPlan(t), matches)) {
      status = "failed";
      errorMessage ??= "Persisted matches do not cover the tournament plan.";
    }
    const updated: TournamentSummary = {
      ...t,
      status,
      completedMatches: matches.length,
      activeWorkers: [],
      standings,
      matrix,
      matchIds: matches.map((m) => m.id),
      errorMessage: status === "completed" ? null : errorMessage ?? t.errorMessage,
      updatedAt: new Date().toISOString()
    };
    this.db.updateTournament(updated);
    return updated;
  }

  private toWorkerInfo(w: InternalWorkerState, now: number, details = true): ComputeWorkerInfo {
    const held = this.leasesOf(w.workerId);
    const tournamentIds = [...new Set(held.map((l) => l.tournamentId))];
    return {
      workerId: w.workerId,
      hostname: w.hostname,
      cores: w.cores,
      memoryMb: w.memoryMb,
      freeMemMb: w.freeMemMb,
      loadAvg1m: w.loadAvg1m,
      busy: w.busy,
      activeJobId: details ? w.activeJobId : null,
      lastSeenAt: new Date(w.lastSeenMs).toISOString(),
      online: this.isOnline(w, now),
      protocol: w.protocol,
      platform: w.platform,
      cpuScale: w.cpuScale,
      cpuCalibration: w.cpuCalibration,
      slots: w.slots,
      ineligibleReason: this.ineligibleReason(w),
      leasedMatches: held.reduce((sum, { lease }) => sum + lease.items.size, 0),
      tournamentCount: tournamentIds.length,
      ...(details ? { tournamentIds } : {}),
      matchesRecorded: w.matchesRecorded,
      threadBudget: w.threadBudget,
      acceptsBackground: w.acceptsBackground
    };
  }
}
