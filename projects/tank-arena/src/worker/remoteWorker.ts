import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ComputeLease,
  ComputeMatchAck,
  CpuCalibrationInfo,
  MatchReplay,
  StrategyRecord,
  TournamentPlanItem
} from "../shared/types.js";
import { runMatch } from "../sandbox/runner.js";
import { runSparring, type SparringJob } from "../sandbox/sparring.js";
import { shutdownSharedMatchPool } from "../sandbox/matchPool.js";
import { hostThreadBudget } from "../sandbox/threadBudget.js";
import { cpuCalibration } from "../sandbox/cpuCalibration.js";
import { compactReplayForStorage } from "../engine/hydrateReplay.js";
import { extractMatchHighlights } from "../engine/matchHighlights.js";
import { chooseDynamicConcurrency, estimateTournamentCost, runTournamentSlots } from "../server/scheduler.js";
import { SPARRING_CLAIM_HOLD_MS, SPARRING_PING_INTERVAL_MS } from "../server/sparringRelay.js";

export interface RemoteWorkerConfig {
  serverUrl: string;
  workerId: string;
  token?: string;
  concurrency?: number;
  /** Sparring batches served at once, each one game at a time (default: the core count); 0 leaves sparring on the server. */
  sparringSlots?: number;
  /** False keeps background tournament chunks off this host, for example beside AI sandboxes (default true). */
  background?: boolean;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
}

interface ClaimedJob {
  tournamentId: string;
  name: string;
  strategies: StrategyRecord[];
  remainingItems: TournamentPlanItem[];
}

/** A chunk this worker holds; `lost` once the server took it back, so its queued matches are skipped. */
interface HeldLease {
  id: string;
  tournamentId: string;
  remaining: number;
  lost: boolean;
  /** How long the server keeps the chunk without a result; finished results are retried for this long. */
  timeoutMs: number;
}

const LEASE_REQUEST_TIMEOUT_MS = 30_000;
const RESULT_REQUEST_TIMEOUT_MS = 60_000;

/** Thread-CPU calibration is only fine-grained on Linux; elsewhere the worker reports none. */
function hostCalibration(): CpuCalibrationInfo | null {
  const threadCpu = typeof (process as unknown as { threadCpuUsage?: unknown }).threadCpuUsage === "function";
  return process.platform === "linux" && threadCpu ? cpuCalibration() : null;
}

class HttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function postJson<T>(url: string, body: unknown, token?: string, signal?: AbortSignal): Promise<T> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new HttpError((data as { error?: string }).error || `HTTP ${res.status}`, res.status);
  }
  return data as T;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export class RemoteComputeWorker {
  private readonly baseUrl: string;
  private readonly workerId: string;
  private readonly token?: string;
  private readonly overrideConcurrency?: number;
  private readonly sparringSlots: number;
  private readonly background: boolean;
  private activeJobId: string | null = null;
  private running = true;
  private halt = new AbortController();
  private readonly session = crypto.randomUUID();
  /** Tournament slots while leasing, fixed per run so the worker's own load cannot shrink them. */
  private slots = 0;
  private queue: Array<{ lease: HeldLease; item: TournamentPlanItem }> = [];
  private held = new Map<string, HeldLease>();
  private rosters = new Map<string, Map<string, StrategyRecord>>();
  private legacyUntil = 0;

  constructor(config: RemoteWorkerConfig) {
    this.baseUrl = config.serverUrl.replace(/\/+$/, "");
    this.workerId = config.workerId;
    this.token = config.token;
    this.overrideConcurrency = config.concurrency;
    this.sparringSlots = Math.max(0, Math.floor(config.sparringSlots ?? Math.max(2, os.cpus().length)));
    this.background = config.background ?? true;
  }

  async sendHeartbeat(): Promise<void> {
    await postJson(
      `${this.baseUrl}/api/compute/heartbeat`,
      {
        workerId: this.workerId,
        hostname: os.hostname(),
        cores: os.cpus().length,
        memoryMb: Math.round(os.totalmem() / (1024 * 1024)),
        freeMemMb: Math.round(os.freemem() / (1024 * 1024)),
        loadAvg1m: Number((os.loadavg()[0] || 0).toFixed(2)),
        busy: Boolean(this.activeJobId),
        activeJobId: this.activeJobId,
        threadBudget: hostThreadBudget().status(),
        cpuCalibration: hostCalibration(),
        ...this.capabilities()
      },
      this.token
    );
  }

  /** Tells the server this worker leases chunks, and what it needs to decide whether it may. */
  private capabilities() {
    return {
      protocol: 2,
      session: this.session,
      platform: process.platform,
      cpuScale: hostCalibration()?.scale ?? null,
      slots: this.slots || this.chooseSlots(),
      background: this.background
    };
  }

  private chooseSlots(items: TournamentPlanItem[] = [], strategies: StrategyRecord[] = []): number {
    const est = estimateTournamentCost(items, strategies);
    return chooseDynamicConcurrency({
      cores: os.cpus().length,
      loadAvg1m: os.loadavg()[0] || 0,
      maxBotAvgTickMs: est.maxBotAvgTickMs,
      tanksPerMatch: est.maxTanksPerMatch,
      isPrimaryServer: false,
      overrideConcurrency: this.overrideConcurrency
    }).concurrency;
  }

  async pollAndExecuteOnce(): Promise<boolean> {
    if (!this.running) return false;
    const claimed = await postJson<{ job: ClaimedJob | null }>(
      `${this.baseUrl}/api/compute/claim`,
      { workerId: this.workerId },
      this.token
    );
    if (!claimed.job) return false;

    const job = claimed.job;
    this.activeJobId = job.tournamentId;

    const est = estimateTournamentCost(job.remainingItems, job.strategies);
    const chosen = chooseDynamicConcurrency({
      cores: os.cpus().length,
      loadAvg1m: os.loadavg()[0] || 0,
      maxBotAvgTickMs: est.maxBotAvgTickMs,
      tanksPerMatch: est.maxTanksPerMatch,
      isPrimaryServer: false,
      overrideConcurrency: this.overrideConcurrency
    });

    console.log(
      `[worker:${this.workerId}] Claimed tournament ${job.tournamentId} (${job.name}) — ${job.remainingItems.length} matches, estCpu=${est.estTotalCpuSec}s, ${chosen.reason}`
    );

    try {
      await runTournamentSlots(job.remainingItems, job.strategies, chosen.concurrency, async (item, participants) => {
        const { replay, durationMs } = await runMatch(participants, item.seed, undefined, undefined, "tournament");
        await postJson(
          `${this.baseUrl}/api/compute/jobs/${encodeURIComponent(job.tournamentId)}/match`,
          {
            workerId: this.workerId,
            planIndex: item.index,
            mode: item.mode,
            replay: compactReplayForStorage(replay),
            // The full replay is only here; the server would have to re-simulate the compact one.
            highlights: extractMatchHighlights(replay),
            durationMs
          },
          this.token
        );
      }, () => !this.running);

      await postJson(
        `${this.baseUrl}/api/compute/jobs/${encodeURIComponent(job.tournamentId)}/complete`,
        { workerId: this.workerId, errorMessage: this.running ? undefined : "Worker stopping; resume pending matches." },
        this.token
      );
      console.log(`[worker:${this.workerId}] ${this.running ? "Completed" : "Drained"} tournament ${job.tournamentId}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[worker:${this.workerId}] Failed tournament ${job.tournamentId}: ${msg}`);
      await postJson(
        `${this.baseUrl}/api/compute/jobs/${encodeURIComponent(job.tournamentId)}/complete`,
        { workerId: this.workerId, errorMessage: msg },
        this.token
      ).catch(() => {});
    } finally {
      this.activeJobId = null;
    }

    return true;
  }

  /** Leases tournament chunks and keeps every slot busy until none is left or the worker stops; false when none was free. */
  async leaseAndRunOnce(): Promise<boolean> {
    if (!this.running) return false;
    const first = await this.lease(this.chooseSlots());
    if (!first) return false;
    const roster = this.rosters.get(first.tournamentId);
    this.slots = this.chooseSlots(this.queue.map((q) => q.item), roster ? [...roster.values()] : []);
    console.log(`[worker:${this.workerId}] Leased a chunk of ${first.tournamentId}; running chunks on ${this.slots} slots`);

    const running = new Set<Promise<void>>();
    let fetching: Promise<void> | null = null;
    let exhausted = false;
    for (;;) {
      while (this.running && running.size < this.slots && this.queue.length) {
        const { lease, item } = this.queue.shift()!;
        if (lease.lost) {
          this.settle(lease);
          continue;
        }
        const task: Promise<void> = this.runLeased(lease, item).finally(() => {
          running.delete(task);
          exhausted = false;
        });
        running.add(task);
      }
      // Lease the next chunk while the slots still have a round of work, so they never wait on the server.
      if (this.running && !fetching && !exhausted && this.queue.length <= this.slots) {
        fetching = this.lease(this.slots)
          .then(
            (lease) => { exhausted = !lease; },
            (err) => {
              exhausted = true;
              console.warn(`[worker:${this.workerId}] Lease error: ${errorText(err)}`);
            }
          )
          .finally(() => { fetching = null; });
      }
      if (!running.size && !fetching && (!this.queue.length || !this.running)) break;
      await Promise.race(fetching ? [...running, fetching] : running);
    }

    // Only a stopping worker gets here with matches it never started.
    for (const lease of this.held.values()) {
      if (lease.remaining > 0) await this.giveBack(lease);
    }
    this.queue = [];
    this.held.clear();
    this.slots = 0;
    this.activeJobId = null;
    console.log(`[worker:${this.workerId}] ${this.running ? "No tournament chunks left" : "Returned unstarted tournament chunks"}`);
    return true;
  }

  private async lease(slots: number): Promise<HeldLease | null> {
    const { lease } = await postJson<{ lease: ComputeLease | null }>(
      `${this.baseUrl}/api/compute/v2/lease`,
      {
        workerId: this.workerId,
        ...this.capabilities(),
        slots,
        cachedTournamentIds: [...this.rosters.keys()],
        // Only one lease request is in flight, so the server returns any other chunk it holds for this worker.
        heldLeaseIds: [...this.held.values()].filter((l) => !l.lost).map((l) => l.id)
      },
      this.token,
      AbortSignal.timeout(LEASE_REQUEST_TIMEOUT_MS)
    );
    if (!lease) return null;
    if (lease.strategies) this.cacheRoster(lease.tournamentId, lease.strategies);
    const held: HeldLease = {
      id: lease.leaseId,
      tournamentId: lease.tournamentId,
      remaining: lease.items.length,
      lost: false,
      timeoutMs: lease.leaseTimeoutMs
    };
    this.held.set(held.id, held);
    this.activeJobId = lease.tournamentId;
    for (const item of lease.items) this.queue.push({ lease: held, item });
    return held;
  }

  /** Rosters are sent once per tournament; keep a few, never one a held chunk still needs. */
  private cacheRoster(tournamentId: string, strategies: StrategyRecord[]): void {
    this.rosters.delete(tournamentId);
    this.rosters.set(tournamentId, new Map(strategies.map((s) => [s.id, s])));
    const inUse = new Set([...this.held.values()].map((l) => l.tournamentId));
    for (const id of this.rosters.keys()) {
      if (this.rosters.size <= 4) break;
      if (id !== tournamentId && !inUse.has(id)) this.rosters.delete(id);
    }
  }

  private async runLeased(lease: HeldLease, item: TournamentPlanItem): Promise<void> {
    try {
      const roster = this.rosters.get(lease.tournamentId);
      const participants = item.strategyIds.map((id) => {
        const strategy = roster?.get(id);
        if (!strategy) throw new Error(`Missing tournament strategy: ${id}.`);
        return strategy;
      });
      const { replay, durationMs } = await runMatch(participants, item.seed, undefined, undefined, "tournament");
      const ack = await this.report(lease, item, replay, durationMs);
      // An ended tournament stops all its chunks here; a chunk the server moved on stops alone.
      if (ack === "ended" || (ack !== "refused" && ack.done)) this.dropTournament(lease.tournamentId);
      else if (ack === "refused" || !ack.leaseActive) lease.lost = true;
    } catch (err) {
      console.error(`[worker:${this.workerId}] Chunk of ${lease.tournamentId} failed: ${errorText(err)}`);
      await this.giveBack(lease, errorText(err));
    } finally {
      this.settle(lease);
    }
  }

  /** "ended" once the tournament is no longer running; "refused" when the server never gave this worker the match. */
  private async report(
    lease: HeldLease,
    item: TournamentPlanItem,
    replay: MatchReplay,
    durationMs: number
  ): Promise<ComputeMatchAck | "ended" | "refused"> {
    const url = `${this.baseUrl}/api/compute/v2/jobs/${encodeURIComponent(lease.tournamentId)}/match`;
    const body = {
      workerId: this.workerId,
      leaseId: lease.id,
      planIndex: item.index,
      mode: item.mode,
      replay: compactReplayForStorage(replay),
      // The full replay is only here; the server would have to re-simulate the compact one.
      highlights: extractMatchHighlights(replay),
      durationMs
    };
    // A finished match outlasts short outages such as a server restart, which still accepts it, for as long as its lease.
    const deadline = Date.now() + lease.timeoutMs;
    for (let delay = 1_000; ; delay = Math.min(delay * 2, 30_000)) {
      try {
        return await postJson<ComputeMatchAck>(url, body, this.token, AbortSignal.timeout(RESULT_REQUEST_TIMEOUT_MS));
      } catch (err) {
        const status = err instanceof HttpError ? err.status : 0;
        if (status === 404) return "ended";
        if (status === 409) return "refused";
        if ((status >= 400 && status < 500) || Date.now() + delay > deadline) throw err;
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  /** Hands a chunk's unstarted matches back; with an error the server keeps this worker off that tournament for a while. */
  private async giveBack(lease: HeldLease, error?: string): Promise<void> {
    if (lease.lost) return;
    lease.lost = true;
    await postJson(
      `${this.baseUrl}/api/compute/v2/jobs/${encodeURIComponent(lease.tournamentId)}/release`,
      { workerId: this.workerId, leaseId: lease.id, error, stopping: !this.running },
      this.token
    ).catch((err) => console.warn(`[worker:${this.workerId}] Could not return chunk ${lease.id}: ${errorText(err)}`));
  }

  private dropTournament(tournamentId: string): void {
    for (const lease of this.held.values()) {
      if (lease.tournamentId === tournamentId) lease.lost = true;
    }
  }

  /** A chunk is done once each of its matches ran or was skipped. */
  private settle(lease: HeldLease): void {
    if (--lease.remaining > 0) return;
    this.held.delete(lease.id);
    this.activeJobId = [...this.held.values()][0]?.tournamentId ?? null;
  }

  /** One round of tournament work: chunk leases, or whole-tournament claims while the server has no chunk leases. */
  private async tournamentStep(pollIntervalMs: number): Promise<void> {
    try {
      const worked = Date.now() < this.legacyUntil ? await this.pollAndExecuteOnce() : await this.leaseAndRunOnce();
      if (!worked) await this.pause(pollIntervalMs);
    } catch (err) {
      if (!this.running) return;
      const status = err instanceof HttpError ? err.status : 0;
      if (status === 404 && Date.now() >= this.legacyUntil) {
        // Only a server from before chunk leases lacks the route, for example after a rollback.
        this.legacyUntil = Date.now() + 5 * 60_000;
        console.warn(`[worker:${this.workerId}] Server has no chunk leases; claiming whole tournaments for 5 min`);
        return;
      }
      console.warn(`[worker:${this.workerId}] ${status === 403 ? "Tournament chunks refused" : "Poll error"}: ${errorText(err)}`);
      await this.pause(status === 403 ? 5 * 60_000 : pollIntervalMs);
    }
  }

  /** Waits for one sparring request, runs it here and posts the outcome; false when none arrived. */
  async serveSparringOnce(): Promise<boolean> {
    if (!this.running) return false;
    const { job } = await postJson<{ job: SparringJob | null }>(
      `${this.baseUrl}/api/compute/sparring/claim`,
      { workerId: this.workerId },
      this.token,
      AbortSignal.any([this.halt.signal, AbortSignal.timeout(SPARRING_CLAIM_HOLD_MS + 15_000)])
    );
    if (!job) return false;

    const jobUrl = `${this.baseUrl}/api/compute/sparring/${encodeURIComponent(job.id)}`;
    const stop = new AbortController();
    const send = (body: { outcome?: unknown; error?: string; elapsedMs?: number }) =>
      postJson(`${jobUrl}/result`, { workerId: this.workerId, ...body }, this.token);
    // A stopping worker hands the request back at once; in-flight games would otherwise delay the server's rerun.
    let handedBack: Promise<unknown> | null = null;
    const onHalt = () => {
      stop.abort();
      handedBack = send({ error: "Worker stopping." }).catch(() => {});
    };
    this.halt.signal.addEventListener("abort", onHalt, { once: true });
    const ping = () =>
      postJson<{ cancel: boolean }>(`${jobUrl}/ping`, { workerId: this.workerId }, this.token)
        .then((res) => { if (res.cancel) stop.abort(); })
        // A 404 means the server already gave up on this job; other errors are left to its timeout.
        .catch((err) => { if (err instanceof HttpError && err.status === 404) stop.abort(); });
    void ping();
    const pinger = setInterval(ping, SPARRING_PING_INTERVAL_MS);

    let result: { outcome?: unknown; error?: string; elapsedMs?: number };
    try {
      const { budgetMs, ...options } = job.options;
      const startedAt = Date.now();
      const outcome = await runSparring(job.code, job.opponents, {
        ...options,
        signal: stop.signal,
        deadlineMs: budgetMs === undefined ? undefined : startedAt + budgetMs
      });
      // The server charges the job this, not the time since it handed the batch out.
      result = { outcome, elapsedMs: Date.now() - startedAt };
    } catch (err) {
      result = { error: errorText(err) };
    } finally {
      this.halt.signal.removeEventListener("abort", onHalt);
    }
    if (handedBack) {
      clearInterval(pinger);
      await handedBack;
      return true;
    }
    try {
      // Keep pinging while the result is delivered so a slow or retried upload is not mistaken for a lost worker.
      for (let attempt = 1; ; attempt++) {
        try {
          await send(result);
          break;
        } catch (err) {
          if ((err instanceof HttpError && err.status === 404) || attempt >= 3) {
            console.warn(`[worker:${this.workerId}] Sparring result for ${job.id} not accepted: ${errorText(err)}`);
            break;
          }
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
    } finally {
      clearInterval(pinger);
    }
    return true;
  }

  private async sparringLane(retryMs: number): Promise<void> {
    while (this.running) {
      try {
        await this.serveSparringOnce();
      } catch (err) {
        if (!this.running) break;
        // An older server or one without a worker token has no relay; check again later rather than for good.
        const noRelay = err instanceof HttpError && err.status === 404;
        console.warn(`[worker:${this.workerId}] ${noRelay ? "Server has no sparring relay; retrying in 5 min" : `Sparring claim error: ${errorText(err)}`}`);
        await this.pause(noRelay ? 5 * 60_000 : retryMs);
      }
    }
  }

  /** Sleeps until the delay passes or stop() is called. */
  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.halt.signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.halt.signal.addEventListener("abort", done, { once: true });
    });
  }

  async startLoop(pollIntervalMs = 3000, heartbeatIntervalMs = 10_000): Promise<void> {
    this.running = true;
    if (this.halt.signal.aborted) this.halt = new AbortController();
    // Measured here, before the worker takes any work.
    const cal = hostCalibration();
    const scale = cal ? `${cal.scale} (${cal.source}${cal.spreadPct !== undefined ? `, spread ${cal.spreadPct}%` : ""})` : "none";
    console.log(
      `[worker:${this.workerId}] Starting Tank Arena remote compute worker -> ${this.baseUrl} (cores=${os.cpus().length}, threadBudget=${hostThreadBudget().size}, sparringSlots=${this.sparringSlots}, cpuScale=${scale}, background=${this.background ? "accepted" : "refused"}, mode=dynamic-warm-pool)`
    );
    const lanes = Array.from({ length: this.sparringSlots }, () => this.sparringLane(pollIntervalMs));

    const hbTimer = setInterval(() => {
      this.sendHeartbeat().catch((err) => {
        console.warn(`[worker:${this.workerId}] Heartbeat failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, heartbeatIntervalMs);

    try {
      await this.sendHeartbeat().catch(() => {});
      while (this.running) await this.tournamentStep(pollIntervalMs);
    } finally {
      clearInterval(hbTimer);
      await Promise.allSettled(lanes);
      await shutdownSharedMatchPool();
    }
  }

  stop(): void {
    this.running = false;
    this.halt.abort();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Strategies read Date; one time zone on every host keeps it from telling them where they run.
  process.env.TZ = "UTC";
  // Matches charge thinking latency in thread CPU time; without it they would fall back to the wall clock.
  if (typeof (process as unknown as { threadCpuUsage?: unknown }).threadCpuUsage !== "function") {
    console.error(
      `Tank Arena workers need process.threadCpuUsage, which Node ${process.version} lacks. ` +
      "Install a Node 22 or later release that has it (feng-learn runs 22.22.0)."
    );
    // EX_CONFIG, which the unit does not restart on.
    process.exit(78);
  }
  const worker = new RemoteComputeWorker({
    serverUrl: process.env.TANK_ARENA_URL || "https://tank.ai.jingtao.fun",
    // Every worker needs its own id; leases, retries and per-match records are keyed by it.
    workerId: process.env.WORKER_ID || os.hostname(),
    token: process.env.COMPUTE_WORKER_TOKEN || undefined,
    concurrency: process.env.WORKER_CONCURRENCY ? Number(process.env.WORKER_CONCURRENCY) : undefined,
    sparringSlots: process.env.WORKER_SPARRING_SLOTS ? Number(process.env.WORKER_SPARRING_SLOTS) : undefined,
    background: process.env.WORKER_BACKGROUND !== "0"
  });

  process.on("SIGINT", () => worker.stop());
  process.on("SIGTERM", () => worker.stop());

  await worker.startLoop();
}
