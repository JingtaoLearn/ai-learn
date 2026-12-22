import type { EvalCli, EvalCompetitorSpec, EvalPiCatalog, EvalPiProfile, EvalRunnerMemory, EvalSkillPin } from "./types.js";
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
/** Per-round agent time limits (`timeoutSec`); 0 is none. The API still accepts any value in the min-max range. */
export const EVAL_TIME_LIMIT_OPTIONS_SEC = [3600, 7200, 10800, 14400, 0];
export const DEFAULT_EVAL_TIME_LIMIT_SEC = 7200;
export const MIN_EVAL_TIME_LIMIT_SEC = 180;
export const MAX_EVAL_TIME_LIMIT_SEC = 14400;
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

export const DEFAULT_FEEDBACK_GAMES_PER_STRATEGY = 60;
export const MIN_FEEDBACK_GAMES_PER_STRATEGY = 10;
export const MAX_FEEDBACK_GAMES_PER_STRATEGY = 200;
export const FEEDBACK_GAMES_OPTIONS = [20, 40, 60, 100, 160];
export const DEFAULT_FINAL_GAMES_PER_STRATEGY = 240;
export const MIN_FINAL_GAMES_PER_STRATEGY = 10;
export const MAX_FINAL_GAMES_PER_STRATEGY = 2000;
export const FINAL_GAMES_OPTIONS = [120, 240, 480, 960];
/** The most seeds a feedback tournament can need: two entries at the largest target. */
export const MAX_FEEDBACK_SEED_COUNT = Math.ceil(MAX_FEEDBACK_GAMES_PER_STRATEGY / 2);

/** Shared seeds of a feedback tournament of `entries` strategies, each seed in both seats. */
export function feedbackSeedCount(gamesPerStrategy: number, entries: number): number {
  return Math.max(1, Math.ceil(gamesPerStrategy / (2 * Math.max(1, entries - 1))));
}

/** Fresh seeds per pair in the final evaluation; at least 2, so each pair's game noise can be estimated. */
export function finalSeedsPerPair(gamesPerStrategy: number, strategies: number): number {
  return Math.max(2, Math.ceil(gamesPerStrategy / (2 * Math.max(1, strategies - 1))));
}

/** Entries of round `round`'s feedback tournament: R2+ also seats the previous round. */
export function feedbackEntries(players: number, round: number): number {
  return round > 1 ? players * 2 : players;
}

/** Planned games of a round's feedback tournament; the last round has none. */
export function evalFeedbackGames(
  exp: { players: number; totalRounds: number; swapSeats: boolean; feedbackGamesPerStrategy?: number; seedCount?: number },
  round: number
): number {
  if (exp.feedbackGamesPerStrategy === undefined) return evalRoundMatches(exp.players, exp.seedCount ?? 1, exp.swapSeats, round);
  if (round >= exp.totalRounds) return 0;
  const entries = feedbackEntries(exp.players, round);
  return tournamentGames(entries, feedbackSeedCount(exp.feedbackGamesPerStrategy, entries), exp.swapSeats, "1v1");
}

export const DEFAULT_FINAL_SEED_COUNT = 8;
export const MAX_FINAL_EVAL_GAMES = 100_000;

/** The final evaluation seats every strategy of every round, on each seed in both seats. */
export function evalFinalMatches(players: number, rounds: number, seeds: number): number {
  return tournamentGames(players * rounds, seeds, true, "1v1");
}

/**
 * Games of the final evaluation's stages: rounds before the last pair their submissions with each other and with
 * every earlier round's, and play while later rounds code; the last round's stage plays the rest after it ends.
 */
export function evalFinalStageGames(players: number, rounds: number, seedsPerPair: number): { during: number; after: number } {
  const pairs = (round: number) => players * (players - 1) / 2 + players * players * (round - 1);
  let during = 0;
  for (let r = 1; r < rounds; r++) during += pairs(r);
  return { during: during * seedsPerPair * 2, after: pairs(rounds) * seedsPerPair * 2 };
}

export function finalEvalSizeIssue(games: number): string | null {
  return games > MAX_FINAL_EVAL_GAMES
    ? `The final evaluation would play ${games.toLocaleString("en-US")} games; the limit is ` +
      `${MAX_FINAL_EVAL_GAMES.toLocaleString("en-US")}. Choose fewer final games per strategy, rounds or competitors.`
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

const PI_PROFILES: Record<EvalPiProfile, string> = {
  "bare-v1": "Bare v1",
  "magic-memory-v1": "Magic Memory v1",
  "magic-astra-v1": "Magic Astra v1"
};

export function piProfileLabel(profile: EvalPiProfile): string {
  return PI_PROFILES[profile];
}

export function canonicalPiProfiles(ids: unknown[]): EvalPiProfile[] {
  return (Object.keys(PI_PROFILES) as EvalPiProfile[]).filter(id => ids.includes(id));
}

export function allowedPiProfiles(cli: EvalCli, model: string, catalog?: EvalPiCatalog): EvalPiProfile[] {
  if (cli !== "pi" || !catalog) return [];
  return catalog.profiles.filter(id => Object.hasOwn(PI_PROFILES, id) &&
    (id !== "magic-astra-v1" || model === "gpt-6.3-astra"));
}

/** The ai-sandbox skill name rule: a skill id is also its mount folder. */
export const EVAL_SKILL_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export const MAX_EVAL_SKILLS = 16;

/** The CLI factor of a seat: its harness, a Pi profile and its skills are one treatment. */
export function evalCliLabel(cli: EvalCli, harnessProfile?: EvalPiProfile, skills?: EvalSkillPin[]): string {
  const base = cli === "pi" && harnessProfile ? `pi [${harnessProfile}]` : cli;
  return [base, ...(skills ?? []).map(s => `+${s.id}`)].join(" ");
}

export function evalProvidersReady(
  competitors: EvalCompetitorSpec[],
  runner: {
    models: string[]; clis: string[]; modelClis?: Record<string, EvalCli[]>; catalogAt?: number; piCatalog?: EvalPiCatalog;
    skillClis?: EvalCli[];
  } | null,
  since?: string,
  pinned?: EvalPiCatalog
): boolean {
  if (!runner?.modelClis || (since && (runner.catalogAt ?? 0) < Date.parse(since))) return false;
  if (pinned && JSON.stringify(pinned) !== JSON.stringify(runner.piCatalog)) return false;
  return competitors.every(({ model, cli, harnessProfile, skills }) =>
    runner.models.includes(model) && runner.clis.includes(cli) && isEvalModelCompatible(cli, model, runner.modelClis) &&
    (!harnessProfile || allowedPiProfiles(cli, model, runner.piCatalog).includes(harnessProfile)) &&
    (!skills?.length || Boolean(runner.skillClis?.includes(cli))));
}
