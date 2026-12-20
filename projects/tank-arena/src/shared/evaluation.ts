import type { EvalCli, EvalCompetitorSpec, EvalRunnerMemory } from "./types.js";
import { ENV_ID_PUBLIC } from "./variants.js";

export const MAX_TOURNAMENT_STRATEGIES = 48;
export const MAX_PUBLIC_TOURNAMENT_STRATEGIES = 10;
export const MAX_PUBLIC_TOURNAMENT_GAMES = 2000;

/** Anyone can create public cups and private environments, so 48-entry fields need operator or Runner auth. */
export function tournamentLimits(envId: string, authorized: boolean): { maxStrategies: number; maxGames: number | null } {
  return envId !== ENV_ID_PUBLIC && authorized
    ? { maxStrategies: MAX_TOURNAMENT_STRATEGIES, maxGames: null }
    : { maxStrategies: MAX_PUBLIC_TOURNAMENT_STRATEGIES, maxGames: MAX_PUBLIC_TOURNAMENT_GAMES };
}

export function tournamentGames(entries: number, seeds: number, swapSeats: boolean, mode: "1v1" | "ffa"): number {
  return mode === "ffa"
    ? seeds * (swapSeats ? entries : 1)
    : (entries * (entries - 1) / 2) * seeds * (swapSeats ? 2 : 1);
}
export const SANDBOX_CPU_OPTIONS = [0.25, 0.5, 0.75, 1, 1.5, 2];
export const DEFAULT_SANDBOX_CPUS = 1;
export const SANDBOX_MEMORY_GB_OPTIONS = [2, 3, 4, 6, 8, 12, 16];
/** Sandboxes use 0.2-0.5 GB, and 8 at 3 GB plus the reserve fit a 31 GB Runner. */
export const DEFAULT_SANDBOX_MEMORY_GB = 3;
/** The Runner's default `EVAL_MEMORY_RESERVE_GB`. */
export const DEFAULT_EVAL_MEMORY_RESERVE_GB = 2;

/** What a launch form should say about the sandboxes' memory on the target Runner's host, if anything. */
export function sandboxMemoryFit(
  memoryGb: number, concurrency: number, memory?: EvalRunnerMemory | null
): { level: "never" | "wait"; message: string } | null {
  if (!memory?.totalGb) return null;
  const reserveGb = memory.reserveGb ?? DEFAULT_EVAL_MEMORY_RESERVE_GB;
  const gb = (n: number) => Number(n.toFixed(1));
  if (memoryGb + reserveGb > memory.totalGb) {
    return {
      level: "never",
      message: `A ${memoryGb} GB sandbox plus the Runner's ${reserveGb} GB reserve never fits in its ${gb(memory.totalGb)} GB ` +
        "of memory: launches would wait forever. Choose a smaller limit or give the host more memory."
    };
  }
  if (memory.availableGb != null && memoryGb + reserveGb > memory.availableGb) {
    return {
      level: "wait",
      message: `The Runner has ${gb(memory.availableGb)} GB available now, less than one ${memoryGb} GB sandbox plus its ` +
        `${reserveGb} GB reserve: launches wait until memory frees up.`
    };
  }
  const neededGb = concurrency * memoryGb + reserveGb;
  if (neededGb > memory.totalGb) {
    return {
      level: "wait",
      message: `${concurrency} × ${memoryGb} GB + ${reserveGb} GB reserve is ${neededGb} GB, more than the Runner's ` +
        `${gb(memory.totalGb)} GB: a sandbox launches only while the running ones leave room for it.`
    };
  }
  return null;
}

/** Recovery requeues a silent Cloud experiment this often; after that it parks as paused for an operator. */
export const MAX_EVAL_AUTO_RESUMES = 2;
/** How long a running experiment may go unheard before the server recovers its claim. */
export const DEFAULT_EVAL_CLAIM_GRACE_MS = 10 * 60_000;
export const MAX_EVAL_BUDGET_USD = 500;
// A key names the competitor's workspace folder, so "." and ".." must never pass.
export const EVAL_COMPETITOR_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// The $500 limit is for fresh spend, not for covering an overrun already incurred.
export function evalTopUp(threshold: number, spent: number, additional: number) {
  const maximum = Number((Math.max(0, spent - threshold) + MAX_EVAL_BUDGET_USD).toFixed(8));
  const nextThreshold = Number.isFinite(additional) ? Number((threshold + additional).toFixed(8)) : threshold;
  const issue = !Number.isFinite(additional) || additional < 0.01 || additional > maximum
    ? `Add $0.01 to $${maximum}.`
    : nextThreshold <= spent ? "The new threshold must exceed known spending." : null;
  return { maximum, nextThreshold, issue };
}

// R2+ also seats every strategy from the previous round, doubling the entries.
export function maxEvalCompetitors(rounds: number): number {
  return rounds > 1 ? MAX_TOURNAMENT_STRATEGIES / 2 : MAX_TOURNAMENT_STRATEGIES;
}

export function evalRoundMatches(players: number, seeds: number, swapSeats: boolean, round: number): number {
  return tournamentGames(round > 1 ? players * 2 : players, seeds, swapSeats, "1v1");
}

export const DEFAULT_FINAL_SEED_COUNT = 8;
// Two seeds leave the bootstrap only three distinct resamples.
export const MIN_FINAL_SEED_COUNT = 4;
export const MAX_FINAL_SEED_COUNT = 32;
export const MAX_FINAL_EVAL_GAMES = 100_000;

/** The final evaluation seats every strategy of every round, on each seed in both seats. */
export function evalFinalMatches(players: number, rounds: number, seeds: number): number {
  return tournamentGames(players * rounds, seeds, true, "1v1");
}

export function finalEvalSizeIssue(games: number): string | null {
  return games > MAX_FINAL_EVAL_GAMES
    ? `The final evaluation would play ${games.toLocaleString("en-US")} games; the limit is ` +
      `${MAX_FINAL_EVAL_GAMES.toLocaleString("en-US")}. Choose fewer final seeds, rounds or competitors.`
    : null;
}

export function isEvalModelCompatible(cli: EvalCli, model: string, modelClis?: Record<string, EvalCli[]>): boolean {
  const name = model.toLowerCase();
  if (cli === "antigravity" && !name.includes("gemini")) return false;
  if (cli === "codex" && name.endsWith("-chat")) return false;
  if (!modelClis) return true;
  const supported = modelClis[model];
  return Array.isArray(supported) && supported.includes(cli);
}

export function evalProvidersReady(
  competitors: EvalCompetitorSpec[],
  runner: { models: string[]; clis: string[]; modelClis?: Record<string, EvalCli[]>; catalogAt?: number } | null,
  since?: string
): boolean {
  return !!runner?.modelClis && (!since || (runner.catalogAt ?? 0) >= Date.parse(since)) && competitors.every(({ model, cli }) =>
    runner.models.includes(model) && runner.clis.includes(cli) && isEvalModelCompatible(cli, model, runner.modelClis)
  );
}
