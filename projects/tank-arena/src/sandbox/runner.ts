import type { MatchReplay, StrategyRecord } from "../shared/types.js";
import { DEFAULT_RULES } from "../engine/index.js";
import { getSharedMatchPool } from "./matchPool.js";

/**
 * Runs a single deterministic match via the persistent warm MatchWorkerPool.
 */
export async function runMatch(
  strategies: StrategyRecord[],
  seed: number,
  maxTicks = DEFAULT_RULES.maxTicks,
  signal?: AbortSignal
): Promise<{ replay: MatchReplay; durationMs: number }> {
  return getSharedMatchPool().runMatch(strategies, seed, maxTicks, signal);
}
