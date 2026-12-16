import type {
  ComputeStatusResponse,
  ComputeWorkerInfo,
  MatchReplay,
  StrategyRecord,
  TournamentPlanItem,
  TournamentSummary
} from "../shared/types.js";
import { runMatch } from "../sandbox/runner.js";
import type { ArenaDatabase } from "./db.js";
import { computeRatings } from "./rating.js";

export interface CoordinatorOptions {
  heavyThreshold?: number;
  localConcurrency?: number;
  workerOnlineTtlMs?: number;
  remoteLeaseTimeoutMs?: number;
  watchdogIntervalMs?: number;
}

interface InternalWorkerState {
  workerId: string;
  hostname: string;
  cores: number;
  memoryMb: number;
  busy: boolean;
  activeJobId: string | null;
  lastSeenMs: number;
}

interface JobRuntimeState {
  plan: TournamentPlanItem[];
  completedIndices: Set<number>;
  lastProgressMs: number;
  claimedBy: string | null;
  localRunning: boolean;
}

export function buildTournamentPlan(
  mode: "1v1" | "ffa",
  strategyIds: string[],
  seeds: number[],
  swapSeats: boolean
): TournamentPlanItem[] {
  const items: TournamentPlanItem[] = [];
  let index = 0;

  if (mode === "1v1") {
    for (let i = 0; i < strategyIds.length; i++) {
      for (let j = i + 1; j < strategyIds.length; j++) {
        for (const seed of seeds) {
          items.push({
            index: index++,
            seed,
            mode: "1v1",
            strategyIds: [strategyIds[i], strategyIds[j]]
          });
          if (swapSeats) {
            items.push({
              index: index++,
              seed,
              mode: "1v1",
              strategyIds: [strategyIds[j], strategyIds[i]]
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
 * Coordinates asynchronous tournament execution across local `ailearn` workers
 * and optional remote `feng-learn` compute workers (for heavy jobs only).
 */
export class TournamentCoordinator {
  readonly heavyThreshold: number;
  readonly localConcurrency: number;
  readonly workerOnlineTtlMs: number;
  readonly remoteLeaseTimeoutMs: number;

  private db: ArenaDatabase;
  private workers = new Map<string, InternalWorkerState>();
  private jobs = new Map<string, JobRuntimeState>();
  private localQueue: string[] = [];
  private localPumpActive = false;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(db: ArenaDatabase, options: CoordinatorOptions = {}) {
    this.db = db;
    this.heavyThreshold = options.heavyThreshold ?? Number(process.env.HEAVY_TOURNAMENT_THRESHOLD || 8);
    this.localConcurrency = Math.max(1, options.localConcurrency ?? Number(process.env.LOCAL_TOURNAMENT_CONCURRENCY || 2));
    this.workerOnlineTtlMs = options.workerOnlineTtlMs ?? 35_000;
    this.remoteLeaseTimeoutMs = options.remoteLeaseTimeoutMs ?? 65_000;

    const watchdogMs = options.watchdogIntervalMs ?? 15_000;
    if (watchdogMs > 0) {
      this.watchdogTimer = setInterval(() => this.checkStaleRemoteJobs(), watchdogMs);
      this.watchdogTimer.unref();
    }
  }

  close(): void {
    this.closed = true;
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  /**
   * On startup, fail-safe any previously interrupted running/queued tournaments so
   * stale jobs never stay spinning indefinitely after container restarts.
   */
  recoverInterruptedJobs(): void {
    const recent = this.db.listTournaments(50);
    for (const t of recent) {
      if (t.status === "queued" || t.status === "running") {
        const matches = this.db.listMatchesByTournament(t.id);
        const strategies = t.strategyIds
          .map((id) => this.db.getStrategy(id))
          .filter((s): s is StrategyRecord => Boolean(s));
        const { standings, matrix } = computeRatings(strategies, matches);
        const completed = matches.length >= t.totalMatches && t.totalMatches > 0;
        this.db.updateTournament({
          ...t,
          status: completed ? "completed" : "failed",
          completedMatches: matches.length,
          matchIds: matches.map((m) => m.id),
          standings,
          matrix,
          errorMessage: completed ? null : "Interrupted by server restart before completion.",
          updatedAt: new Date().toISOString()
        });
      }
    }
  }

  // ---- Remote Worker Presence ----

  recordHeartbeat(input: {
    workerId: string;
    hostname: string;
    cores: number;
    memoryMb: number;
    busy: boolean;
    activeJobId?: string | null;
  }): ComputeWorkerInfo {
    const now = Date.now();
    const state: InternalWorkerState = {
      workerId: input.workerId.trim() || "feng-learn",
      hostname: input.hostname.trim() || "feng-learn",
      cores: Math.max(1, Math.floor(input.cores || 2)),
      memoryMb: Math.max(256, Math.floor(input.memoryMb || 4096)),
      busy: Boolean(input.busy),
      activeJobId: input.activeJobId ?? null,
      lastSeenMs: now
    };
    this.workers.set(state.workerId, state);

    // Refresh lease timestamp if this worker is actively running a tournament
    if (state.activeJobId) {
      const rt = this.jobs.get(state.activeJobId);
      if (rt && rt.claimedBy === state.workerId) {
        rt.lastProgressMs = now;
      }
    }

    return this.toWorkerInfo(state, now);
  }

  getComputeStatus(): ComputeStatusResponse {
    const now = Date.now();
    const list: ComputeWorkerInfo[] = [];
    for (const w of this.workers.values()) {
      const info = this.toWorkerInfo(w, now);
      if (now - w.lastSeenMs < 15 * 60_000) {
        list.push(info);
      }
    }
    const remoteOnline = list.some((w) => w.online);
    return {
      heavyThreshold: this.heavyThreshold,
      remoteOnline,
      workers: list.sort((a, b) => Number(b.online) - Number(a.online))
    };
  }

  hasOnlineRemoteWorker(): boolean {
    const now = Date.now();
    for (const w of this.workers.values()) {
      if (now - w.lastSeenMs <= this.workerOnlineTtlMs) return true;
    }
    return false;
  }

  // ---- Tournament Enqueue & Routing ----

  enqueueTournament(input: {
    id: string;
    name: string;
    mode: "1v1" | "ffa";
    strategies: StrategyRecord[];
    seeds: number[];
    swapSeats: boolean;
  }): TournamentSummary {
    const strategyIds = input.strategies.map((s) => s.id);
    const plan = buildTournamentPlan(input.mode, strategyIds, input.seeds, input.swapSeats);
    const isHeavy = plan.length > this.heavyThreshold;
    const computeTarget: "local" | "feng-learn" =
      isHeavy && this.hasOnlineRemoteWorker() ? "feng-learn" : "local";

    const nowIso = new Date().toISOString();
    const { standings, matrix } = computeRatings(input.strategies, []);

    const summary: TournamentSummary = {
      id: input.id,
      name: input.name,
      mode: input.mode,
      strategyIds,
      seeds: input.seeds,
      swapSeats: input.swapSeats,
      status: "queued",
      totalMatches: plan.length,
      completedMatches: 0,
      computeTarget,
      workerId: null,
      errorMessage: null,
      standings,
      matrix,
      matchIds: [],
      createdAt: nowIso,
      updatedAt: nowIso
    };

    this.db.saveTournament(summary);
    this.jobs.set(summary.id, {
      plan,
      completedIndices: new Set<number>(),
      lastProgressMs: Date.now(),
      claimedBy: null,
      localRunning: false
    });

    if (computeTarget === "local") {
      this.scheduleLocal(summary.id);
    }

    return summary;
  }

  // ---- Remote Worker Claim / Report Protocol ----

  claimRemoteJob(workerId: string): {
    job: {
      tournamentId: string;
      name: string;
      strategies: StrategyRecord[];
      remainingItems: TournamentPlanItem[];
    } | null;
  } {
    const now = Date.now();
    for (const [tourId, rt] of this.jobs.entries()) {
      if (rt.localRunning) continue;
      const t = this.db.getTournament(tourId);
      if (!t || t.computeTarget !== "feng-learn") continue;
      if (t.status !== "queued") continue;

      const remainingItems = rt.plan.filter((item) => !rt.completedIndices.has(item.index));
      if (remainingItems.length === 0) {
        this.finalizeTournament(tourId);
        continue;
      }

      const strategies = t.strategyIds
        .map((id) => this.db.getStrategy(id))
        .filter((s): s is StrategyRecord => Boolean(s));

      rt.claimedBy = workerId;
      rt.lastProgressMs = now;
      this.db.updateTournament({
        ...t,
        status: "running",
        workerId,
        updatedAt: new Date().toISOString()
      });

      return {
        job: {
          tournamentId: tourId,
          name: t.name,
          strategies,
          remainingItems
        }
      };
    }

    return { job: null };
  }

  recordRemoteMatch(
    tournamentId: string,
    input: {
      workerId: string;
      planIndex: number;
      mode: string;
      replay: MatchReplay;
      durationMs: number;
    }
  ): { ok: boolean; completedMatches: number; totalMatches: number; done: boolean; error?: string } {
    const t = this.db.getTournament(tournamentId);
    const rt = this.jobs.get(tournamentId);
    if (!t || !rt) {
      return { ok: false, completedMatches: 0, totalMatches: 0, done: false, error: "Tournament job not active." };
    }
    if (t.status === "completed" || t.status === "failed") {
      return { ok: true, completedMatches: t.completedMatches, totalMatches: t.totalMatches, done: true };
    }

    if (!rt.completedIndices.has(input.planIndex)) {
      rt.completedIndices.add(input.planIndex);
      rt.lastProgressMs = Date.now();
      this.db.saveMatch({
        tournamentId,
        mode: input.mode,
        replay: input.replay,
        durationMs: input.durationMs
      });
      this.refreshTournamentProgress(tournamentId, input.workerId);
    }

    const done = rt.completedIndices.size >= rt.plan.length;
    if (done) {
      this.finalizeTournament(tournamentId);
    }

    const updated = this.db.getTournament(tournamentId)!;
    return {
      ok: true,
      completedMatches: updated.completedMatches,
      totalMatches: updated.totalMatches,
      done
    };
  }

  completeRemoteJob(tournamentId: string, errorMessage?: string): TournamentSummary | null {
    const t = this.db.getTournament(tournamentId);
    if (!t) return null;
    if (errorMessage) {
      // Fall back to local for remaining matches instead of discarding progress
      const rt = this.jobs.get(tournamentId);
      if (rt && rt.completedIndices.size < rt.plan.length) {
        this.failoverToLocal(tournamentId, `Remote worker reported error (${errorMessage}); resuming locally.`);
        return this.db.getTournament(tournamentId);
      }
    }
    return this.finalizeTournament(tournamentId);
  }

  // ---- Stale-Lease Watchdog (handles Feng scheduled shutdowns seamlessly) ----

  checkStaleRemoteJobs(): void {
    if (this.closed) return;
    const now = Date.now();
    for (const [tourId, rt] of this.jobs.entries()) {
      if (rt.localRunning) continue;
      const t = this.db.getTournament(tourId);
      if (!t || t.computeTarget !== "feng-learn") continue;
      if (t.status !== "queued" && t.status !== "running") continue;

      const noRemoteOnline = !this.hasOnlineRemoteWorker();
      const stale = now - rt.lastProgressMs > this.remoteLeaseTimeoutMs;

      if ((t.status === "queued" && noRemoteOnline) || stale) {
        this.failoverToLocal(
          tourId,
          noRemoteOnline
            ? "feng-learn went offline; automatically finishing remaining matches locally."
            : "Remote worker lease timed out; automatically finishing remaining matches locally."
        );
      }
    }
  }

  private failoverToLocal(tournamentId: string, note: string): void {
    const t = this.db.getTournament(tournamentId);
    const rt = this.jobs.get(tournamentId);
    if (!t || !rt || rt.localRunning) return;
    rt.claimedBy = null;
    rt.lastProgressMs = Date.now();
    this.db.updateTournament({
      ...t,
      computeTarget: "local",
      workerId: null,
      status: "queued",
      errorMessage: note,
      updatedAt: new Date().toISOString()
    });
    this.scheduleLocal(tournamentId);
  }

  // ---- Local Async Worker Pool ----

  private scheduleLocal(tournamentId: string): void {
    if (!this.localQueue.includes(tournamentId)) {
      this.localQueue.push(tournamentId);
    }
    if (!this.localPumpActive) {
      this.localPumpActive = true;
      void this.pumpLocalQueue();
    }
  }

  private async pumpLocalQueue(): Promise<void> {
    try {
      while (!this.closed && this.localQueue.length > 0) {
        const tourId = this.localQueue.shift()!;
        await this.executeLocally(tourId);
      }
    } finally {
      this.localPumpActive = false;
    }
  }

  private async executeLocally(tournamentId: string): Promise<void> {
    const t = this.db.getTournament(tournamentId);
    const rt = this.jobs.get(tournamentId);
    if (!t || !rt || t.status === "completed" || t.status === "failed") return;

    rt.localRunning = true;
    try {
      this.db.updateTournament({
        ...t,
        status: "running",
        computeTarget: "local",
        workerId: "ailearn-local",
        updatedAt: new Date().toISOString()
      });

      const strategyMap = new Map<string, StrategyRecord>();
      for (const id of t.strategyIds) {
        const s = this.db.getStrategy(id);
        if (s) strategyMap.set(id, s);
      }

      const pending = rt.plan.filter((item) => !rt.completedIndices.has(item.index));
      let cursor = 0;

      const workerFn = async () => {
        while (!this.closed) {
          const idx = cursor++;
          if (idx >= pending.length) break;
          const item = pending[idx];
          const pair = item.strategyIds
            .map((id) => strategyMap.get(id))
            .filter((s): s is StrategyRecord => Boolean(s));
          if (pair.length < 2) continue;

          const { replay, durationMs } = await runMatch(pair, item.seed);
          if (this.closed) return;

          if (!rt.completedIndices.has(item.index)) {
            rt.completedIndices.add(item.index);
            rt.lastProgressMs = Date.now();
            this.db.saveMatch({
              tournamentId,
              mode: item.mode,
              replay,
              durationMs
            });
            this.refreshTournamentProgress(tournamentId, "ailearn-local");
          }
        }
      };

      const slots = Math.min(this.localConcurrency, Math.max(1, pending.length));
      await Promise.all(Array.from({ length: slots }, () => workerFn()));

      if (!this.closed) {
        this.finalizeTournament(tournamentId);
      }
    } catch (err) {
      if (!this.closed) {
        const cur = this.db.getTournament(tournamentId);
        if (cur) {
          this.db.updateTournament({
            ...cur,
            status: "failed",
            errorMessage: err instanceof Error ? err.message : String(err),
            updatedAt: new Date().toISOString()
          });
        }
      }
    } finally {
      rt.localRunning = false;
    }
  }

  private refreshTournamentProgress(tournamentId: string, workerId: string): void {
    const t = this.db.getTournament(tournamentId);
    if (!t) return;
    const matches = this.db.listMatchesByTournament(tournamentId);
    const strategies = t.strategyIds
      .map((id) => this.db.getStrategy(id))
      .filter((s): s is StrategyRecord => Boolean(s));
    const { standings, matrix } = computeRatings(strategies, matches);

    this.db.updateTournament({
      ...t,
      status: matches.length >= t.totalMatches ? "completed" : "running",
      completedMatches: matches.length,
      workerId,
      standings,
      matrix,
      matchIds: matches.map((m) => m.id),
      updatedAt: new Date().toISOString()
    });
  }

  private finalizeTournament(tournamentId: string): TournamentSummary | null {
    const t = this.db.getTournament(tournamentId);
    if (!t) return null;
    const matches = this.db.listMatchesByTournament(tournamentId);
    const strategies = t.strategyIds
      .map((id) => this.db.getStrategy(id))
      .filter((s): s is StrategyRecord => Boolean(s));
    const { standings, matrix } = computeRatings(strategies, matches);

    const updated: TournamentSummary = {
      ...t,
      status: "completed",
      completedMatches: matches.length,
      standings,
      matrix,
      matchIds: matches.map((m) => m.id),
      errorMessage: null,
      updatedAt: new Date().toISOString()
    };
    this.db.updateTournament(updated);
    this.jobs.delete(tournamentId);
    return updated;
  }

  private toWorkerInfo(w: InternalWorkerState, now: number): ComputeWorkerInfo {
    return {
      workerId: w.workerId,
      hostname: w.hostname,
      cores: w.cores,
      memoryMb: w.memoryMb,
      busy: w.busy,
      activeJobId: w.activeJobId,
      lastSeenAt: new Date(w.lastSeenMs).toISOString(),
      online: now - w.lastSeenMs <= this.workerOnlineTtlMs
    };
  }
}
