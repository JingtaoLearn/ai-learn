import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { StrategyRecord, TournamentPlanItem } from "../shared/types.js";
import { runMatch } from "../sandbox/runner.js";
import { runSparring, type SparringJob } from "../sandbox/sparring.js";
import { shutdownSharedMatchPool } from "../sandbox/matchPool.js";
import { compactReplayForStorage } from "../engine/hydrateReplay.js";
import { extractMatchHighlights } from "../engine/matchHighlights.js";
import { chooseDynamicConcurrency, estimateTournamentCost, runTournamentSlots } from "../server/scheduler.js";
import { SPARRING_CLAIM_HOLD_MS, SPARRING_PING_INTERVAL_MS } from "../server/sparringRelay.js";

export interface RemoteWorkerConfig {
  serverUrl: string;
  workerId: string;
  token?: string;
  concurrency?: number;
  /** Sparring requests served at once; 0 leaves all sparring on the server. */
  sparringSlots?: number;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
}

interface ClaimedJob {
  tournamentId: string;
  name: string;
  strategies: StrategyRecord[];
  remainingItems: TournamentPlanItem[];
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
  private activeJobId: string | null = null;
  private running = true;
  private halt = new AbortController();

  constructor(config: RemoteWorkerConfig) {
    this.baseUrl = config.serverUrl.replace(/\/+$/, "");
    this.workerId = config.workerId;
    this.token = config.token;
    this.overrideConcurrency = config.concurrency;
    this.sparringSlots = Math.max(0, Math.floor(config.sparringSlots ?? 2));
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
        activeJobId: this.activeJobId
      },
      this.token
    );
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
        const { replay, durationMs } = await runMatch(participants, item.seed);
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
    const send = (body: { outcome?: unknown; error?: string }) =>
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

    let result: { outcome?: unknown; error?: string };
    try {
      const { budgetMs, ...options } = job.options;
      const outcome = await runSparring(job.code, job.opponents, {
        ...options,
        signal: stop.signal,
        deadlineMs: budgetMs === undefined ? undefined : Date.now() + budgetMs
      });
      result = { outcome };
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
    console.log(
      `[worker:${this.workerId}] Starting Tank Arena remote compute worker -> ${this.baseUrl} (cores=${os.cpus().length}, sparringSlots=${this.sparringSlots}, mode=dynamic-warm-pool)`
    );
    const lanes = Array.from({ length: this.sparringSlots }, () => this.sparringLane(pollIntervalMs));

    const hbTimer = setInterval(() => {
      this.sendHeartbeat().catch((err) => {
        console.warn(`[worker:${this.workerId}] Heartbeat failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, heartbeatIntervalMs);

    try {
      await this.sendHeartbeat().catch(() => {});
      while (this.running) {
        try {
          const worked = await this.pollAndExecuteOnce();
          if (!worked) {
            await new Promise((r) => setTimeout(r, pollIntervalMs));
          }
        } catch (err) {
          console.warn(`[worker:${this.workerId}] Poll error: ${err instanceof Error ? err.message : String(err)}`);
          await new Promise((r) => setTimeout(r, pollIntervalMs));
        }
      }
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
  const worker = new RemoteComputeWorker({
    serverUrl: process.env.TANK_ARENA_URL || "https://tank.ai.jingtao.fun",
    workerId: process.env.WORKER_ID || "feng-learn",
    token: process.env.COMPUTE_WORKER_TOKEN || undefined,
    concurrency: process.env.WORKER_CONCURRENCY ? Number(process.env.WORKER_CONCURRENCY) : undefined,
    sparringSlots: process.env.WORKER_SPARRING_SLOTS ? Number(process.env.WORKER_SPARRING_SLOTS) : undefined
  });

  process.on("SIGINT", () => worker.stop());
  process.on("SIGTERM", () => worker.stop());

  await worker.startLoop();
}
