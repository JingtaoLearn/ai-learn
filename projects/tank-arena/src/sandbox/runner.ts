import type { StrategyRecord } from "../shared/types.js";
import { DEFAULT_RULES } from "../engine/index.js";
import { getSharedMatchPool, matchAbortedError, type MatchResult } from "./matchPool.js";
import { hostThreadBudget, type ThreadClass } from "./threadBudget.js";

/**
 * Runs a single deterministic match via the persistent warm MatchWorkerPool, once the host's thread budget
 * has a thread for it; an aborted signal cancels the match only while it still waits.
 */
export async function runMatch(
  strategies: StrategyRecord[],
  seed: number,
  maxTicks = DEFAULT_RULES.maxTicks,
  signal?: AbortSignal,
  threadClass: ThreadClass = "match"
): Promise<MatchResult> {
  const release = await hostThreadBudget().acquire(threadClass, signal, matchAbortedError);
  try {
    return await getSharedMatchPool().runMatch(strategies, seed, maxTicks, signal);
  } finally {
    release();
  }
}
