import type { StrategyRecord } from "../shared/types.js";
import { DEFAULT_RULES } from "../engine/index.js";
import { getSharedMatchPool, matchAbortedError, type MatchResult } from "./matchPool.js";
import { SeatHostFaultError } from "./seatProcess.js";
import { hostThreadBudget, type ThreadClass } from "./threadBudget.js";

/** Plays of one match when the host, not a strategy, loses a seat; a match plays the same every time. */
const MATCH_HOST_FAULT_PLAYS = 3;

/**
 * Runs a single deterministic match via the persistent warm MatchWorkerPool, once the host's thread budget
 * has a thread for it; an aborted signal cancels the match only while it still waits. A match whose seat the host
 * lost is played again rather than recorded with that seat disqualified.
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
    for (let play = 1; ; play++) {
      try {
        return await getSharedMatchPool().runMatch(strategies, seed, maxTicks, signal);
      } catch (err) {
        if (!(err instanceof SeatHostFaultError) || play >= MATCH_HOST_FAULT_PLAYS) throw err;
        console.warn(`[match] Seed ${seed}: ${err.message} Playing it again.`);
      }
    }
  } finally {
    release();
  }
}
