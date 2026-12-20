import crypto from "node:crypto";
import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import type { EvalExperimentRecord, EvalFinalResults, StrategyRecord, TournamentSummary } from "../shared/types.js";
import { DEFAULT_FINAL_SEED_COUNT, finalEvalSizeIssue, tournamentGames } from "../shared/evaluation.js";
import type { TournamentCoordinator } from "./compute.js";
import type { ArenaDatabase } from "./db.js";
import { scoreFinalEvaluation, type FinalEntrant } from "./scoring.js";

/** Runs per final evaluation: a tournament that ends failed reruns under a new ID on the same seeds. */
const MAX_FINAL_EVAL_RUNS = 3;
const FINAL_TOURNAMENT_PREFIX = "tour-final-";

/** One scoring request; the worker reads the tournament's games from the database itself. */
export interface ScoringJob {
  dbPath: string;
  tournamentId: string;
  entrants: FinalEntrant[];
  lastRound: number;
}

export type FinalScorer = (job: ScoringJob) => Promise<Omit<EvalFinalResults, "computedAt">>;

/** Final tournaments are told apart by their ID; every other tournament of an experiment is feedback. */
export function evalRole(t: Pick<TournamentSummary, "id">, exp: EvalExperimentRecord | null) {
  return t.id.startsWith(FINAL_TOURNAMENT_PREFIX) ? "final" : exp ? "feedback" : undefined;
}

/** Every strategy submitted in any round that still exists. */
function submittedStrategyIds(db: ArenaDatabase, exp: EvalExperimentRecord): string[] {
  return [...new Set(exp.rounds.flatMap((r) =>
    r.tasks.flatMap((t) => (t.status === "submitted" && t.strategyId ? [t.strategyId] : []))))]
    .filter((id) => db.getStrategy(id, exp.envId));
}

/** Why a final evaluation of this experiment cannot start now, or null. */
export function finalEvaluationIssue(db: ArenaDatabase, exp: EvalExperimentRecord): string | null {
  const entrants = submittedStrategyIds(db, exp).length;
  if (entrants < 2) return "The final evaluation needs at least 2 submitted strategies.";
  return finalEvalSizeIssue(tournamentGames(entrants, exp.finalSeedCount ?? DEFAULT_FINAL_SEED_COUNT, true, "1v1"));
}

/** The run to score: each submission with its round, lineage (competitor) and harness (cli / model @ effort). */
export function finalScoringJob(db: ArenaDatabase, exp: EvalExperimentRecord, dbPath: string): ScoringJob {
  const ids = new Set(exp.finalEvaluation!.strategyIds);
  const entrants = exp.competitors.flatMap((c) => exp.rounds.flatMap((r): FinalEntrant[] => {
    const task = r.tasks.find((t) => t.competitorKey === c.key);
    if (!task?.strategyId || !ids.has(task.strategyId)) return [];
    return [{
      id: task.strategyId,
      name: db.getStrategy(task.strategyId, exp.envId)?.name ?? task.strategyName,
      round: r.round,
      lineage: c.key,
      harness: `${task.cli} / ${task.model} @ ${task.reasoningEffort}`,
      parentId: task.parentStrategyId
    }];
  }));
  return { dbPath, tournamentId: exp.finalEvaluation!.tournamentId, entrants, lastRound: exp.totalRounds };
}

/** Distinct crypto-random seeds that no tournament of the environment has used. */
function freshSeeds(count: number, used: number[]): number[] {
  const taken = new Set(used);
  const seeds: number[] = [];
  while (seeds.length < count) {
    const seed = crypto.randomInt(1, 2 ** 31);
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
      key: job.tournamentId, entrants: job.entrants, games: db.listTournamentGames(job.tournamentId), lastRound: job.lastRound
    }));
}

/**
 * The server owns the final evaluation: it needs no LLM work, so it must not depend on a Runner.
 * It polls the stored tournament. A restart resumes an unfinished tournament from its recorded games,
 * which this keeps waiting for; only a tournament that ends failed is rerun, so the two never share one.
 */
export function createFinalEvaluator(
  db: ArenaDatabase,
  coordinator: Pick<TournamentCoordinator, "enqueueTournament" | "cancelTournament">,
  options: { dbPath?: string; pollMs?: number; restartGraceMs?: number; score?: FinalScorer } = {}
) {
  const bootedAt = Date.now();
  const dbPath = options.dbPath ?? ":memory:";
  const score = options.score ?? defaultScorer(db);
  // Workers reconnect within a heartbeat; enqueueing a rerun earlier would pin it to this host.
  const restartGraceMs = options.restartGraceMs ?? 20_000;
  const scoring = new Set<string>();
  let closed = false;

  const enqueue = (exp: EvalExperimentRecord) => {
    const fe = exp.finalEvaluation!;
    const strategies = fe.strategyIds.map((id) => db.getStrategy(id, exp.envId));
    if (strategies.some((s) => !s)) throw new Error("A submitted strategy is no longer available.");
    coordinator.enqueueTournament({
      id: fe.tournamentId,
      envId: exp.envId,
      gameVariant: exp.gameVariant,
      name: `${exp.name} — Final evaluation`,
      mode: "1v1",
      strategies: strategies as StrategyRecord[],
      seeds: fe.seeds,
      swapSeats: true
    });
  };

  const end = (exp: EvalExperimentRecord, status: "failed" | "cancelled", message: string) => {
    exp.finalEvaluation = { ...exp.finalEvaluation!, status, errorMessage: message, finishedAt: new Date().toISOString() };
    exp.status = "completed";
    db.saveEvalExperiment(exp);
    return exp;
  };

  /** Starts the official evaluation of every strategy submitted in any round. */
  const start = (exp: EvalExperimentRecord, trigger: "auto" | "manual"): EvalExperimentRecord => {
    const strategyIds = submittedStrategyIds(db, exp);
    exp.finalEvaluation = {
      status: "running",
      trigger,
      seeds: freshSeeds(exp.finalSeedCount ?? DEFAULT_FINAL_SEED_COUNT, db.listTournamentSeeds(exp.envId)),
      strategyIds,
      tournamentId: `${FINAL_TOURNAMENT_PREFIX}${crypto.randomUUID()}`,
      attempts: 1,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      errorMessage: null
    };
    const issue = finalEvaluationIssue(db, exp);
    if (issue) return end(exp, "failed", issue);
    exp.status = "evaluating";
    // Saved before enqueueing: if this process dies in between, advance() enqueues the same run.
    db.saveEvalExperiment(exp);
    try {
      enqueue(exp);
    } catch (err) {
      return end(exp, "failed", `Could not start the final evaluation: ${err instanceof Error ? err.message : String(err)}`);
    }
    return exp;
  };

  /** Stops the tournament and leaves the experiment completed without official results, ready for a new run. */
  const cancel = (exp: EvalExperimentRecord): EvalExperimentRecord => {
    if (exp.status !== "evaluating") return exp;
    if (!exp.finalEvaluation) {
      exp.status = "completed";
      db.saveEvalExperiment(exp);
      return exp;
    }
    coordinator.cancelTournament(exp.finalEvaluation.tournamentId, "Final evaluation cancelled by the operator.");
    return end(exp, "cancelled", "Cancelled by the operator.");
  };

  const finish = (exp: EvalExperimentRecord) => {
    const { tournamentId } = exp.finalEvaluation!;
    scoring.add(exp.id);
    score(finalScoringJob(db, exp, dbPath))
      .then((results) => {
        const current = closed ? null : db.getEvalExperiment(exp.id);
        if (current?.status !== "evaluating" || current.finalEvaluation?.tournamentId !== tournamentId) return;
        const now = new Date().toISOString();
        current.finalEvaluation = { ...current.finalEvaluation, status: "completed", finishedAt: now, results: { computedAt: now, ...results } };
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

  /** Scores a finished run, waits for a queued, running or resumed one, and reruns a failed or never enqueued one. */
  const advance = (exp: EvalExperimentRecord): EvalExperimentRecord => {
    if (closed || exp.status !== "evaluating" || scoring.has(exp.id)) return exp;
    const fe = exp.finalEvaluation;
    // An evaluating experiment always has one; repair a record that lost it.
    if (!fe) return start(exp, "auto");
    const t = db.getTournamentStatus(fe.tournamentId);
    if (t?.status === "completed") {
      finish(exp);
      return exp;
    }
    if (t && t.status !== "failed") return exp;
    if (Date.now() - bootedAt < restartGraceMs) return exp;
    if (t) {
      if (fe.attempts >= MAX_FINAL_EVAL_RUNS) {
        return end(exp, "failed", `The final evaluation tournament failed ${fe.attempts} times: ${t.errorMessage || "unknown error"}`);
      }
      fe.attempts++;
      fe.tournamentId = `${FINAL_TOURNAMENT_PREFIX}${crypto.randomUUID()}`;
      db.saveEvalExperiment(exp);
    }
    try {
      enqueue(exp);
    } catch (err) {
      return end(exp, "failed", `Could not rerun the final evaluation: ${err instanceof Error ? err.message : String(err)}`);
    }
    return exp;
  };

  const advanceAll = () => {
    for (const exp of db.listEvalExperimentsByStatus("evaluating")) {
      try {
        advance(exp);
      } catch (err) {
        console.error(`[final-eval] ${exp.id}:`, err instanceof Error ? err.message : err);
      }
    }
  };

  advanceAll();
  const timer = setInterval(advanceAll, options.pollMs ?? 5_000);
  timer.unref();

  return {
    start,
    advance,
    cancel,
    close() {
      closed = true;
      clearInterval(timer);
    }
  };
}
