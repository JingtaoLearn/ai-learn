import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { StrategyRecord, TournamentPlanItem } from "../shared/types.js";
import { runMatch } from "../sandbox/runner.js";
import { shutdownSharedMatchPool } from "../sandbox/matchPool.js";
import { compactReplayForStorage } from "../engine/hydrateReplay.js";
import { chooseDynamicConcurrency, estimateTournamentCost } from "../server/scheduler.js";

export interface RemoteWorkerConfig {
  serverUrl: string;
  workerId: string;
  token?: string;
  concurrency?: number;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
}

interface ClaimedJob {
  tournamentId: string;
  name: string;
  strategies: StrategyRecord[];
  remainingItems: TournamentPlanItem[];
}

async function postJson<T>(url: string, body: unknown, token?: string): Promise<T> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
  }
  return data as T;
}

export class RemoteComputeWorker {
  private readonly baseUrl: string;
  private readonly workerId: string;
  private readonly token?: string;
  private readonly overrideConcurrency?: number;
  private activeJobId: string | null = null;
  private running = false;

  constructor(config: RemoteWorkerConfig) {
    this.baseUrl = config.serverUrl.replace(/\/+$/, "");
    this.workerId = config.workerId;
    this.token = config.token;
    this.overrideConcurrency = config.concurrency;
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
      const byId = new Map<string, StrategyRecord>();
      for (const s of job.strategies) byId.set(s.id, s);

      let cursor = 0;
      const runSlot = async () => {
        while (true) {
          const idx = cursor++;
          if (idx >= job.remainingItems.length) break;
          const item = job.remainingItems[idx];
          const pair = item.strategyIds
            .map((id) => byId.get(id))
            .filter((s): s is StrategyRecord => Boolean(s));
          if (pair.length < 2) continue;

          const { replay, durationMs } = await runMatch(pair, item.seed);
          const compactReplay = compactReplayForStorage(replay);
          await postJson(
            `${this.baseUrl}/api/compute/jobs/${encodeURIComponent(job.tournamentId)}/match`,
            {
              workerId: this.workerId,
              planIndex: item.index,
              mode: item.mode,
              replay: compactReplay,
              durationMs
            },
            this.token
          );
        }
      };

      const slots = Math.min(chosen.concurrency, Math.max(1, job.remainingItems.length));
      await Promise.all(Array.from({ length: slots }, () => runSlot()));

      await postJson(
        `${this.baseUrl}/api/compute/jobs/${encodeURIComponent(job.tournamentId)}/complete`,
        { workerId: this.workerId },
        this.token
      );
      console.log(`[worker:${this.workerId}] Completed tournament ${job.tournamentId}`);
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

  async startLoop(pollIntervalMs = 3000, heartbeatIntervalMs = 10_000): Promise<void> {
    this.running = true;
    console.log(
      `[worker:${this.workerId}] Starting Tank Arena remote compute worker -> ${this.baseUrl} (cores=${os.cpus().length}, mode=dynamic-warm-pool)`
    );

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
      await shutdownSharedMatchPool();
    }
  }

  stop(): void {
    this.running = false;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const worker = new RemoteComputeWorker({
    serverUrl: process.env.TANK_ARENA_URL || "https://tank.ai.jingtao.fun",
    workerId: process.env.WORKER_ID || "feng-learn",
    token: process.env.COMPUTE_WORKER_TOKEN || undefined,
    concurrency: process.env.WORKER_CONCURRENCY ? Number(process.env.WORKER_CONCURRENCY) : undefined
  });

  process.on("SIGINT", () => worker.stop());
  process.on("SIGTERM", () => worker.stop());

  await worker.startLoop();
}
