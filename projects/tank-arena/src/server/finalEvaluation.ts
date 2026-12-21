import crypto from "node:crypto";
import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import type {
  EvalExperimentRecord, EvalFinalEvaluation, EvalFinalResults, EvalFinalStage, StrategyRecord, TournamentPair, TournamentSummary
} from "../shared/types.js";
import { DEFAULT_FINAL_SEED_COUNT, finalEvalSizeIssue, tournamentGames } from "../shared/evaluation.js";
import type { TournamentCoordinator } from "./compute.js";
import type { ArenaDatabase } from "./db.js";
import { scoreFinalEvaluation, type FinalEntrant } from "./scoring.js";

/** Runs per stage: a tournament that ends failed reruns under a new ID on the same pairs and seeds. */
const MAX_FINAL_EVAL_RUNS = 3;
const FINAL_TOURNAMENT_PREFIX = "tour-final-";
// Every other tournament seed stays below 1,001,700, so no feedback or manual game ever shows an official map.
const FINAL_SEED_FLOOR = 2 ** 21;
/** Experiment statuses before the last round ends, when stages run in the background. */
const DURING_ROUNDS = new Set<EvalExperimentRecord["status"]>([
  "queued", "running", "pausing", "paused", "awaiting_budget", "awaiting_provider"
]);

/** One scoring request; the worker reads the stages' games from the database itself. */
export interface ScoringJob {
  dbPath: string;
  /** Seeds the bootstrap: the stage tournament IDs. */
  key: string;
  tournamentIds: string[];
  entrants: FinalEntrant[];
  lastRound: number;
}

export type FinalScorer = (job: ScoringJob) => Promise<Omit<EvalFinalResults, "computedAt">>;

/** Final tournaments are told apart by their ID; every other tournament of an experiment is feedback. */
export function evalRole(t: Pick<TournamentSummary, "id">, exp: EvalExperimentRecord | null) {
  return t.id.startsWith(FINAL_TOURNAMENT_PREFIX) ? "final" : exp ? "feedback" : undefined;
}

/** Stages of an evaluation; one from before stages is its single tournament. */
export function finalStages(exp: Pick<EvalExperimentRecord, "totalRounds" | "finalEvaluation">): EvalFinalStage[] {
  const fe = exp.finalEvaluation;
  if (fe?.stages) return fe.stages;
  if (!fe?.tournamentId) return [];
  const n = fe.strategyIds.length;
  return [{
    round: exp.totalRounds, tournamentId: fe.tournamentId, pairs: n * (n - 1) / 2,
    status: fe.status, attempts: fe.attempts ?? 1
  }];
}

/** The completed stages' tournaments: each covers its pairs fully, so together they stay balanced. */
export function completedFinalTournaments(exp: Pick<EvalExperimentRecord, "totalRounds" | "finalEvaluation">): string[] {
  return finalStages(exp).filter((s) => s.status === "completed").map((s) => s.tournamentId);
}

/** Fresh seeds every pair plays, both seats. */
export function finalSeedsOf(exp: EvalExperimentRecord): number {
  return exp.finalSeedsPerPair ?? exp.finalSeedCount ?? DEFAULT_FINAL_SEED_COUNT;
}

const isSubmitted = (status: string) => status === "submitted";

/** Submissions of one round, or of every round, that still exist, in competitor order. */
function submitted(db: ArenaDatabase, exp: EvalExperimentRecord, round?: number): string[] {
  return [...new Set(exp.rounds.filter((r) => round === undefined || r.round === round).flatMap((r) =>
    r.tasks.flatMap((t) => (isSubmitted(t.status) && t.strategyId ? [t.strategyId] : []))))]
    .filter((id) => db.getStrategy(id, exp.envId));
}

const pairKey = (a: string, b: string) => (a < b ? `${a}\n${b}` : `${b}\n${a}`);

/** Pairs new once `round`'s submissions are final: within the round, and the round against every earlier one. */
function roundPairs(db: ArenaDatabase, exp: EvalExperimentRecord, round: number): Array<[string, string]> {
  const fresh = submitted(db, exp, round);
  const earlier = exp.rounds.filter((r) => r.round < round).flatMap((r) => submitted(db, exp, r.round));
  return [
    ...fresh.flatMap((a, i) => fresh.slice(i + 1).map((b): [string, string] => [a, b])),
    ...fresh.flatMap((a) => earlier.filter((b) => b !== a).map((b): [string, string] => [a, b]))
  ];
}

/** Every pair among all submissions that `covered` does not hold yet. */
function remainingPairs(db: ArenaDatabase, exp: EvalExperimentRecord, covered: Set<string>): Array<[string, string]> {
  const all = submitted(db, exp);
  return all.flatMap((a, i) => all.slice(i + 1).flatMap((b): Array<[string, string]> => (covered.has(pairKey(a, b)) ? [] : [[a, b]])));
}

/** A round's submissions are final once every task ended and the round moved past coding. */
const submissionsFinal = (r: EvalExperimentRecord["rounds"][number]) =>
  (r.status === "tournament" || r.status === "completed") && r.tasks.every((t) => ["submitted", "failed", "cancelled"].includes(t.status));

/** Why a final evaluation of this experiment cannot start now, or null. */
export function finalEvaluationIssue(db: ArenaDatabase, exp: EvalExperimentRecord): string | null {
  const entrants = submitted(db, exp).length;
  if (entrants < 2) return "The final evaluation needs at least 2 submitted strategies.";
  return finalEvalSizeIssue(tournamentGames(entrants, finalSeedsOf(exp), true, "1v1"));
}

/** The run to score: each submission with its round, lineage (competitor) and harness (cli / model @ effort). */
export function finalScoringJob(db: ArenaDatabase, exp: EvalExperimentRecord, dbPath: string): ScoringJob {
  const ids = new Set(exp.finalEvaluation!.strategyIds);
  const entrants = exp.competitors.flatMap((c) => exp.rounds.flatMap((r): FinalEntrant[] => {
    const task = r.tasks.find((t) => t.competitorKey === c.key);
    if (!task?.strategyId || !ids.has(task.strategyId)) return [];
    // The versioned profile belongs to the CLI factor, never to the model or the seat's lineage.
    const profile = task.harnessProfile ?? c.harnessProfile;
    const cli = task.cli === "pi" && profile ? `pi [${profile}]` : task.cli;
    const model = `${task.model} @ ${task.reasoningEffort}`;
    return [{
      id: task.strategyId,
      name: db.getStrategy(task.strategyId, exp.envId)?.name ?? task.strategyName,
      round: r.round,
      lineage: c.key,
      harness: `${cli} / ${model}`,
      cli,
      model,
      parentId: task.parentStrategyId
    }];
  }));
  const tournamentIds = finalStages(exp).map((s) => s.tournamentId);
  return { dbPath, key: tournamentIds.join(","), tournamentIds, entrants, lastRound: exp.totalRounds };
}

/** `count` distinct crypto-random seeds that no tournament of the environment has used. */
function freshSeeds(count: number, used: number[]): number[] {
  const taken = new Set(used);
  const seeds: number[] = [];
  while (seeds.length < count) {
    const seed = crypto.randomInt(FINAL_SEED_FLOOR, 2 ** 31);
    if (taken.has(seed)) continue;
    taken.add(seed);
    seeds.push(seed);
  }
  return seeds;
}

export function runScoringWorker(workerUrl: URL, job: ScoringJob): ReturnType<FinalScorer> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerUrl, { workerData: job });
    // A shutdown discards the result, so the worker must not hold the process open.
    worker.unref();
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error(`Scoring worker exited without a result (${code}).`)));
  });
}

// The bootstrap refits Bradley-Terry 2000 times, so a compiled server scores off the HTTP thread.
function defaultScorer(db: ArenaDatabase): FinalScorer {
  const workerUrl = new URL("./scoringWorker.js", import.meta.url);
  return (job) => job.dbPath !== ":memory:" && existsSync(workerUrl)
    ? runScoringWorker(workerUrl, job)
    : Promise.resolve().then(() => scoreFinalEvaluation({
      key: job.key, entrants: job.entrants, games: job.tournamentIds.flatMap((id) => db.listTournamentGames(id)), lastRound: job.lastRound
    }));
}

/**
 * The server owns the final evaluation: it needs no LLM work, so it must not depend on a Runner. Once a round's
 * submissions are final, a stage tournament plays the pairs that round adds, in the background while later rounds
 * code. When the last round ends, the last stage plays every pair still uncovered and every stage becomes ordinary
 * work; scoring waits for all of them. A restart resumes unfinished stage tournaments from their recorded games;
 * only a tournament that ends failed is rerun, so the two never share one.
 */
export function createFinalEvaluator(
  db: ArenaDatabase,
  coordinator: Pick<TournamentCoordinator, "enqueueTournament" | "cancelTournament" | "promote">,
  options: { dbPath?: string; pollMs?: number; restartGraceMs?: number; score?: FinalScorer } = {}
) {
  const bootedAt = Date.now();
  const dbPath = options.dbPath ?? ":memory:";
  const score = options.score ?? defaultScorer(db);
  // Workers reconnect within a heartbeat; enqueueing a rerun earlier would pin it to this host.
  const restartGraceMs = options.restartGraceMs ?? 20_000;
  const scoring = new Set<string>();
  let closed = false;

  const evaluation = (trigger: "auto" | "manual"): EvalFinalEvaluation => ({
    status: "running", trigger, strategyIds: [], stages: [], startedAt: new Date().toISOString(), finishedAt: null, errorMessage: null
  });

  /** The pairs a stage tournament plays: stored with it, or every pair on shared seeds for one from before pair lists. */
  const pairsOf = (tournamentId: string): TournamentPair[] | null => {
    const stored = db.getTournamentPairs(tournamentId);
    if (stored) return stored;
    const t = db.getTournament(tournamentId);
    return t ? t.strategyIds.flatMap((a, i) => t.strategyIds.slice(i + 1).map((b) => ({ a, b, seeds: t.seeds }))) : null;
  };

  const withSeeds = (exp: EvalExperimentRecord, pairs: Array<[string, string]>): TournamentPair[] => {
    const k = finalSeedsOf(exp);
    const seeds = freshSeeds(pairs.length * k, db.listTournamentSeeds(exp.envId));
    return pairs.map(([a, b], i) => ({ a, b, seeds: seeds.slice(i * k, (i + 1) * k) }));
  };

  const enqueue = (exp: EvalExperimentRecord, stage: EvalFinalStage, pairs: TournamentPair[], background: boolean) => {
    const ids = [...new Set(pairs.flatMap(({ a, b }) => [a, b]))];
    const strategies = ids.map((id) => db.getStrategy(id, exp.envId));
    if (strategies.some((s) => !s)) throw new Error("A submitted strategy is no longer available.");
    const part = stage.round < exp.totalRounds ? ` · R${stage.round} pairs` : finalStages(exp).length > 1 ? " · remaining pairs" : "";
    coordinator.enqueueTournament({
      id: stage.tournamentId,
      envId: exp.envId,
      gameVariant: exp.gameVariant,
      name: `${exp.name} — Final evaluation${part}`,
      mode: "1v1",
      strategies: strategies as StrategyRecord[],
      seeds: [],
      swapSeats: true,
      pairs,
      background
    });
  };

  /** Stops every unfinished stage and ends the evaluation; an evaluating experiment completes without official results. */
  const end = (exp: EvalExperimentRecord, status: "failed" | "cancelled", message: string, reason = message) => {
    const fe = exp.finalEvaluation!;
    for (const stage of fe.stages ?? []) {
      if (stage.status !== "running") continue;
      coordinator.cancelTournament(stage.tournamentId, reason);
      stage.status = "cancelled";
    }
    if (!fe.stages && fe.tournamentId && fe.status === "running") coordinator.cancelTournament(fe.tournamentId, reason);
    exp.finalEvaluation = { ...fe, status, errorMessage: message, finishedAt: new Date().toISOString() };
    if (exp.status === "evaluating") exp.status = "completed";
    db.saveEvalExperiment(exp);
    return exp;
  };

  /** Records a stage, then enqueues it: if this process dies in between, the stage is created again with fresh seeds. */
  const addStage = (exp: EvalExperimentRecord, round: number, pairs: Array<[string, string]>, background: boolean) => {
    const fe = exp.finalEvaluation!;
    const stage: EvalFinalStage = {
      round, tournamentId: `${FINAL_TOURNAMENT_PREFIX}${crypto.randomUUID()}`, pairs: pairs.length, status: "running", attempts: 1
    };
    fe.stages = [...(fe.stages ?? []), stage];
    fe.strategyIds = [...new Set([...fe.strategyIds, ...pairs.flat()])];
    db.saveEvalExperiment(exp);
    enqueue(exp, stage, withSeeds(exp, pairs), background);
  };

  /** Pairs of every stage but `except`, from their tournaments. */
  const coveredPairs = (exp: EvalExperimentRecord, except?: EvalFinalStage) => new Set(finalStages(exp)
    .filter((s) => s !== except)
    .flatMap((s) => (pairsOf(s.tournamentId) ?? []).map(({ a, b }) => pairKey(a, b))));

  /**
   * Notes completed stages, reruns a failed one on its pairs and seeds, and creates one that was recorded but never
   * enqueued. False once the evaluation has ended.
   */
  const checkStages = (exp: EvalExperimentRecord, background: boolean): boolean => {
    const fe = exp.finalEvaluation!;
    if (!fe.stages) fe.stages = finalStages(exp).map((s) => ({ ...s }));
    let changed = false;
    for (const stage of fe.stages) {
      if (stage.status !== "running") continue;
      const t = db.getTournamentStatus(stage.tournamentId);
      if (t?.status === "completed") {
        stage.status = "completed";
        changed = true;
        continue;
      }
      if ((t && t.status !== "failed") || Date.now() - bootedAt < restartGraceMs) continue;
      let pairs: TournamentPair[] | null;
      if (t) {
        if (stage.attempts >= MAX_FINAL_EVAL_RUNS) {
          stage.status = "failed";
          end(exp, "failed", `The final evaluation tournament failed ${stage.attempts} times: ${t.errorMessage || "unknown error"}`);
          return false;
        }
        pairs = pairsOf(stage.tournamentId);
        stage.attempts++;
        stage.tournamentId = `${FINAL_TOURNAMENT_PREFIX}${crypto.randomUUID()}`;
      } else {
        const fresh = stage.round < exp.totalRounds && fe.trigger === "auto"
          ? roundPairs(db, exp, stage.round)
          : remainingPairs(db, exp, coveredPairs(exp, stage));
        pairs = withSeeds(exp, fresh);
      }
      db.saveEvalExperiment(exp);
      changed = false;
      try {
        if (!pairs?.length) throw new Error("Its pairs are no longer available.");
        enqueue(exp, stage, pairs, background);
      } catch (err) {
        end(exp, "failed", `Could not ${t ? "rerun" : "start"} the final evaluation: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    }
    if (changed) db.saveEvalExperiment(exp);
    return true;
  };

  /** During rounds: adds a background stage for each round whose submissions are final, and keeps stages running. */
  const sync = (exp: EvalExperimentRecord): EvalExperimentRecord => {
    if (closed || !DURING_ROUNDS.has(exp.status)) return exp;
    if (exp.finalEvaluation && exp.finalEvaluation.status !== "running") return exp;
    for (const round of exp.rounds) {
      if (round.round >= exp.totalRounds || !submissionsFinal(round)) break;
      if (finalStages(exp).some((s) => s.round === round.round)) continue;
      const pairs = roundPairs(db, exp, round.round);
      if (!pairs.length) continue;
      exp.finalEvaluation ??= evaluation("auto");
      try {
        addStage(exp, round.round, pairs, true);
      } catch (err) {
        end(exp, "failed", `Could not start the final evaluation: ${err instanceof Error ? err.message : String(err)}`);
        return exp;
      }
    }
    if (exp.finalEvaluation?.status === "running") checkStages(exp, true);
    return exp;
  };

  const promoteAll = (exp: EvalExperimentRecord) => {
    for (const stage of finalStages(exp)) if (stage.status === "running") coordinator.promote(stage.tournamentId);
  };

  /** A fresh evaluation of every submission as one stage: the owner's rerun, or the repair of a lost record. */
  const start = (exp: EvalExperimentRecord, trigger: "auto" | "manual"): EvalExperimentRecord => {
    exp.finalEvaluation = { ...evaluation(trigger), strategyIds: submitted(db, exp) };
    const issue = finalEvaluationIssue(db, exp);
    if (issue) return end(exp, "failed", issue);
    exp.status = "evaluating";
    try {
      addStage(exp, exp.totalRounds, remainingPairs(db, exp, new Set()), false);
    } catch (err) {
      return end(exp, "failed", `Could not start the final evaluation: ${err instanceof Error ? err.message : String(err)}`);
    }
    return exp;
  };

  /**
   * The last round ended: the last stage plays every pair no earlier stage covers, which also repairs a missed stage,
   * and every stage becomes ordinary work. A staged evaluation that already failed starts over.
   */
  const finalize = (exp: EvalExperimentRecord): EvalExperimentRecord => {
    if (exp.finalEvaluation?.status !== "running") return start(exp, "auto");
    const fe = exp.finalEvaluation;
    const issue = finalEvaluationIssue(db, exp);
    exp.status = "evaluating";
    if (issue) return end(exp, "failed", issue);
    // A stage recorded but never enqueued leaves its pairs to this one.
    fe.stages = finalStages(exp).filter((s) => db.getTournamentStatus(s.tournamentId));
    fe.strategyIds = submitted(db, exp);
    try {
      const rest = remainingPairs(db, exp, coveredPairs(exp));
      if (rest.length) addStage(exp, exp.totalRounds, rest, false);
      else db.saveEvalExperiment(exp);
    } catch (err) {
      return end(exp, "failed", `Could not start the final evaluation: ${err instanceof Error ? err.message : String(err)}`);
    }
    promoteAll(exp);
    return exp;
  };

  /** Stops the stages and leaves an evaluating experiment completed without official results, ready for a new run. */
  const cancel = (exp: EvalExperimentRecord): EvalExperimentRecord => {
    if (exp.status === "evaluating" && !exp.finalEvaluation) {
      exp.status = "completed";
      db.saveEvalExperiment(exp);
      return exp;
    }
    if (exp.finalEvaluation?.status !== "running") return exp;
    if (exp.status === "evaluating") return end(exp, "cancelled", "Cancelled by the operator.", "Final evaluation cancelled by the operator.");
    return abandon(exp);
  };

  /** An experiment that failed or was cancelled before its last round ended takes its stages down with it. */
  const abandon = (exp: EvalExperimentRecord): EvalExperimentRecord => {
    if ((exp.status !== "failed" && exp.status !== "cancelled") || exp.finalEvaluation?.status !== "running") return exp;
    const why = exp.status === "failed" ? "The experiment failed before its last round ended." : "The experiment was cancelled.";
    return end(exp, "cancelled", why, `Final evaluation stopped: ${why}`);
  };

  const finish = (exp: EvalExperimentRecord) => {
    const job = finalScoringJob(db, exp, dbPath);
    scoring.add(exp.id);
    score(job)
      .then((results) => {
        const current = closed ? null : db.getEvalExperiment(exp.id);
        if (current?.status !== "evaluating" || finalScoringJob(db, current, dbPath).key !== job.key) return;
        const now = new Date().toISOString();
        current.finalEvaluation = { ...current.finalEvaluation!, status: "completed", finishedAt: now, results: { computedAt: now, ...results } };
        current.status = "completed";
        db.saveEvalExperiment(current);
      })
      .catch((err) => {
        const current = closed ? null : db.getEvalExperiment(exp.id);
        if (current?.status === "evaluating") end(current, "failed", `Scoring failed: ${err instanceof Error ? err.message : String(err)}`);
      })
      // A database error while recording the outcome must not become an unhandled rejection.
      .catch((err) => console.error(`[final-eval] ${exp.id}: could not record scoring:`, err instanceof Error ? err.message : err))
      .finally(() => scoring.delete(exp.id));
  };

  /**
   * Scores a completed evaluation again from its recorded games with the current scoring, e.g. to add results a newer
   * release computes. The bootstrap is seeded by the stage tournaments, so every number scored before comes out the same;
   * results from before (pair, seed) clusters would not, so they are left alone.
   */
  const rescore = async (exp: EvalExperimentRecord): Promise<{ experiment: EvalExperimentRecord } | { error: string; status: number }> => {
    const fe = exp.finalEvaluation;
    if (exp.status !== "completed" || fe?.status !== "completed") {
      return { error: "Only a completed final evaluation can be scored again.", status: 409 };
    }
    if (fe.results?.clusters === undefined) {
      return { error: "These results were scored on whole seeds; scoring them again would change their intervals.", status: 409 };
    }
    if (closed || scoring.has(exp.id)) return { error: "This evaluation is being scored.", status: 409 };
    const job = finalScoringJob(db, exp, dbPath);
    scoring.add(exp.id);
    try {
      let results: Awaited<ReturnType<FinalScorer>>;
      try {
        results = await score(job);
      } catch (err) {
        return { error: `Scoring failed; the stored results are unchanged: ${err instanceof Error ? err.message : String(err)}`, status: 500 };
      }
      const current = db.getEvalExperiment(exp.id);
      if (current?.status !== "completed" || current.finalEvaluation?.status !== "completed" ||
          finalScoringJob(db, current, dbPath).key !== job.key) {
        return { error: "The evaluation changed while it was scored; nothing was saved.", status: 409 };
      }
      current.finalEvaluation = { ...current.finalEvaluation, results: { computedAt: new Date().toISOString(), ...results } };
      db.saveEvalExperiment(current);
      return { experiment: current };
    } finally {
      scoring.delete(exp.id);
    }
  };

  /** Scores once every stage completed, waits for queued, running or resumed ones, and reruns failed or never enqueued ones. */
  const advance = (exp: EvalExperimentRecord): EvalExperimentRecord => {
    if (closed || exp.status !== "evaluating" || scoring.has(exp.id)) return exp;
    // An evaluating experiment always has one; repair a record that lost it.
    if (!exp.finalEvaluation) return start(exp, "auto");
    promoteAll(exp);
    if (!checkStages(exp, false)) return exp;
    const stages = finalStages(exp);
    if (stages.length && stages.every((s) => s.status === "completed")) finish(exp);
    return exp;
  };

  /** Whatever the experiment's state calls for; safe to repeat. */
  const refresh = (exp: EvalExperimentRecord): EvalExperimentRecord =>
    exp.status === "evaluating" ? advance(exp) : DURING_ROUNDS.has(exp.status) ? sync(exp) : abandon(exp);

  const refreshAll = () => {
    const experiments = [
      ...db.listEvalExperimentsByStatus("evaluating", ...DURING_ROUNDS),
      ...db.listEndedEvalExperimentsWithRunningFinal()
    ];
    for (const exp of experiments) {
      try {
        refresh(exp);
      } catch (err) {
        console.error(`[final-eval] ${exp.id}:`, err instanceof Error ? err.message : err);
      }
    }
  };

  refreshAll();
  const timer = setInterval(refreshAll, options.pollMs ?? 5_000);
  timer.unref();

  return {
    start,
    finalize,
    sync,
    advance,
    refresh,
    cancel,
    abandon,
    rescore,
    close() {
      closed = true;
      clearInterval(timer);
    }
  };
}
