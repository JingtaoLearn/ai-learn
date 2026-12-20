import os from "node:os";
import type { StrategyRecord, TournamentPlanItem } from "../shared/types.js";

export interface WorkloadEstimate {
  totalMatches: number;
  estTotalCpuSec: number;
  estAvgMatchMs: number;
  maxBotAvgTickMs: number;
  maxTanksPerMatch: number;
}

/** Stop assigning games at the first error, but let all in-flight results settle before returning. */
export async function runTournamentSlots(
  items: TournamentPlanItem[],
  strategies: StrategyRecord[],
  concurrency: number,
  run: (item: TournamentPlanItem, participants: StrategyRecord[]) => Promise<void>,
  shouldStop?: () => boolean
): Promise<void> {
  const byId = new Map(strategies.map((s) => [s.id, s]));
  let cursor = 0;
  let stopped = false;
  const runSlot = async () => {
    try {
      while (!stopped && cursor < items.length && !shouldStop?.()) {
        const item = items[cursor++];
        const participants = item.strategyIds.map((id) => {
          const strategy = byId.get(id);
          if (!strategy) throw new Error(`Missing tournament strategy: ${id}.`);
          return strategy;
        });
        await run(item, participants);
      }
    } catch (error) {
      stopped = true;
      throw error;
    }
  };

  const slots = Math.min(concurrency, items.length);
  const results = await Promise.allSettled(Array.from({ length: slots }, runSlot));
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
}

/**
 * Estimates total CPU cost of a tournament from each strategy's validated per-tick latency
 * and realistic expected match length (strong custom strategies survive longer than built-ins).
 */
export function estimateTournamentCost(
  plan: TournamentPlanItem[],
  strategies: StrategyRecord[]
): WorkloadEstimate {
  const byId = new Map<string, StrategyRecord>();
  for (const s of strategies) byId.set(s.id, s);

  let totalCpuMs = 0;
  let maxBotAvgTickMs = 0;
  let maxTanksPerMatch = 2;

  for (const item of plan) {
    if (item.strategyIds.length > maxTanksPerMatch) {
      maxTanksPerMatch = item.strategyIds.length;
    }
    let tickSumMs = 0;
    let allBuiltin = true;
    for (const id of item.strategyIds) {
      const s = byId.get(id);
      const botMs = Math.max(0.25, s?.validation?.metrics?.avgTickMs ?? 1.0);
      tickSumMs += botMs;
      if (botMs > maxBotAvgTickMs) maxBotAvgTickMs = botMs;
      if (s && !s.isBuiltin) allBuiltin = false;
    }
    // Custom AI duels average ~380 ticks (with 2400 cap); built-in duels average ~160 ticks
    const estTicks = allBuiltin ? 160 : item.strategyIds.length > 2 ? 420 : 380;
    totalCpuMs += tickSumMs * estTicks + 25; // +25ms fixed physics/serialization per match
  }

  const totalMatches = plan.length;
  return {
    totalMatches,
    estTotalCpuSec: Number((totalCpuMs / 1000).toFixed(2)),
    estAvgMatchMs: totalMatches > 0 ? Math.round(totalCpuMs / totalMatches) : 0,
    maxBotAvgTickMs: Number(maxBotAvgTickMs.toFixed(3)),
    maxTanksPerMatch
  };
}

export interface ConcurrencyInput {
  cores: number;
  loadAvg1m: number;
  maxBotAvgTickMs: number;
  tanksPerMatch: number;
  isPrimaryServer: boolean;
  overrideConcurrency?: number;
}

/**
 * Dynamically chooses optimal Match-Worker slot concurrency for a machine based on
 * CPU cores, real-time 1-minute load average, bot heaviness, and whether the machine
 * also serves primary HTTP/Web traffic (ailearn).
 */
export function chooseDynamicConcurrency(input: ConcurrencyInput): {
  concurrency: number;
  reason: string;
} {
  const cores = Math.max(1, Math.floor(input.cores || os.cpus().length));
  if (input.overrideConcurrency && input.overrideConcurrency >= 1) {
    // A dedicated worker may use every core it has; the web server stays capped.
    const cap = input.isPrimaryServer ? 8 : Math.max(8, cores);
    const c = Math.max(1, Math.min(cap, Math.floor(input.overrideConcurrency)));
    return { concurrency: c, reason: `manual override (${c} slots)` };
  }

  const load = Number.isFinite(input.loadAvg1m) ? Math.max(0, input.loadAvg1m) : 0;
  const heavyBot = input.maxBotAvgTickMs >= 1.3;
  const isFfa = input.tanksPerMatch >= 3;

  // Estimate spare logical core headroom accounting for baseline system load
  const headroom = Math.max(1, Math.round(cores - load * 0.55));

  if (input.isPrimaryServer) {
    // Protect always-on ailearn HTTP/UI responsiveness and avoid 25ms false timeouts
    if (load >= 1.4 || (heavyBot && cores <= 2)) {
      return {
        concurrency: 1,
        reason: `ailearn conservative 1 slot (load=${load.toFixed(2)}, bot=${input.maxBotAvgTickMs}ms)`
      };
    }
    const c = Math.min(2, headroom);
    return {
      concurrency: c,
      reason: `ailearn adaptive ${c} slots (cores=${cores}, load=${load.toFixed(2)})`
    };
  }

  // Dedicated elastic compute node (e.g. feng-learn: 4 HT / 2 physical Skylake cores)
  // With persistent in-process Match-Workers, 1 slot = 1 OS thread (no M*K oversubscription).
  const maxSafe = heavyBot || isFfa ? Math.max(2, cores - 1) : cores;
  const concurrency = Math.max(1, Math.min(maxSafe, Math.max(2, headroom)));
  return {
    concurrency,
    reason: `compute-node adaptive ${concurrency} slots (cores=${cores}, load=${load.toFixed(2)}, bot=${input.maxBotAvgTickMs}ms)`
  };
}
