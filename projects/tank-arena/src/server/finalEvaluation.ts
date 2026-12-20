import crypto from "node:crypto";
import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import type {
  EvalExperimentRecord,
  EvalFinalResults,
  StrategyRecord,
  TournamentSummary
} from "../shared/types.js";
import { DEFAULT_FINAL_SEED_COUNT } from "../shared/evaluation.js";
import type { TournamentCoordinator } from "./compute.js";
import type { ArenaDatabase } from "./db.js";
import { scoreFinalEvaluation, type FinalEntrant } from "./scoring.js";

/** Runs per final evaluation: a tournament that ends failed reruns under a new ID on the same seeds. */
const MAX_FINAL_EVAL_RUNS = 3;
const FINAL_TOURNAMENT_PREFIX = "tour-final-";

type ScoringInput = Parameters<typeof scoreFinalEvaluation>[0];

/** Final tournaments are told apart by their ID; every other tournament of an experiment is feedback. */
export function evalRole(t: Pick<TournamentSummary, "id">, exp: EvalExperimentRecord | null) {
  return t.id.startsWith(FINAL_TOURNAMENT_PREFIX) ? "final" : exp ? "feedback" : undefined;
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

// The bootstrap refits Bradley-Terry 2000 times, so compiled servers score off the HTTP thread.
function score(input: ScoringInput): Promise<Omit<EvalFinalResults, "computedAt">> {
  const workerUrl = new URL("./scoringWorker.js", import.meta.url);
  if (!existsSync(workerUrl)) return Promise.resolve().then(() => scoreFinalEvaluation(input));
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerUrl, { workerData: input });
    // A shutdown discards the result, so the worker must not hold the process open.
    worker.unref();
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error(`Scoring worker exited without a result (${code}).`)));
  });
}

/**
 * The server owns the final evaluation: it needs no LLM work, so it must not depend on a Runner.
 * It polls the stored tournament. A restart resumes an unfinished tournament from its recorded games,
 * which this keeps waiting for; only a tournament that ends failed is rerun, so the two never share one.
 */
export function createFinalEvaluator(
  db: ArenaDatabase,
  coordinator: Pick<TournamentCoordinator, "enqueueTournament">,
  options: { pollMs?: number; restartGraceMs?: number } = {}
) {
  const bootedAt = Date.now();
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

  const fail = (exp: EvalExperimentRecord, message: string) => {
    exp.finalEvaluation = { ...exp.finalEvaluation!, status: "failed", errorMessage: message, finishedAt: new Date().toISOString() };
    exp.status = "completed";
    db.saveEvalExperiment(exp);
    return exp;
  };

  /** Starts the official evaluation of every strategy submitted in any round. */
  const start = (exp: EvalExperimentRecord, trigger: "auto" | "manual"): EvalExperimentRecord => {
    const strategyIds = [...new Set(exp.rounds.flatMap((r) =>
      r.tasks.flatMap((t) => (t.status === "submitted" && t.strategyId ? [t.strategyId] : []))))]
      .filter((id) => db.getStrategy(id, exp.envId));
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
    if (strategyIds.length < 2) return fail(exp, "The final evaluation needs at least 2 submitted strategies.");
    exp.status = "evaluating";
    // Saved before enqueueing: if this process dies in between, advance() enqueues the same run.
    db.saveEvalExperiment(exp);
    try {
      enqueue(exp);
    } catch (err) {
      return fail(exp, `Could not start the final evaluation: ${err instanceof Error ? err.message : String(err)}`);
    }
    return exp;
  };

  const entrantsOf = (exp: EvalExperimentRecord): FinalEntrant[] => {
    const ids = new Set(exp.finalEvaluation!.strategyIds);
    return exp.competitors.flatMap((c) => exp.rounds.flatMap((r) => {
      const task = r.tasks.find((t) => t.competitorKey === c.key);
      if (!task?.strategyId || !ids.has(task.strategyId)) return [];
      return [{
        id: task.strategyId,
        name: db.getStrategy(task.strategyId, exp.envId)?.name ?? task.strategyName,
        round: r.round,
        lineage: c.key,
        harness: `${task.cli} / ${task.model}`,
        parentId: task.parentStrategyId
      }];
    }));
  };

  const finish = (exp: EvalExperimentRecord, t: TournamentSummary) => {
    const games = db.listTournamentDuels(t.id)
      .map(({ a, b, seed, winner }) => ({ a, b, seed, scoreA: winner === null ? 0.5 : winner === a ? 1 : 0 }));
    scoring.add(exp.id);
    score({ key: t.id, entrants: entrantsOf(exp), games, lastRound: exp.totalRounds })
      .then((results) => {
        const current = closed ? null : db.getEvalExperiment(exp.id);
        if (current?.status !== "evaluating" || current.finalEvaluation?.tournamentId !== t.id) return;
        const now = new Date().toISOString();
        current.finalEvaluation = { ...current.finalEvaluation, status: "completed", finishedAt: now, results: { computedAt: now, ...results } };
        current.status = "completed";
        db.saveEvalExperiment(current);
      })
      .catch((err) => {
        const current = closed ? null : db.getEvalExperiment(exp.id);
        if (current?.status === "evaluating") fail(current, `Scoring failed: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => scoring.delete(exp.id));
  };

  /** Scores a finished run, waits for a queued, running or resumed one, and reruns a failed or never enqueued one. */
  const advance = (exp: EvalExperimentRecord): EvalExperimentRecord => {
    const fe = exp.finalEvaluation;
    if (closed || exp.status !== "evaluating" || !fe || scoring.has(exp.id)) return exp;
    const t = db.getTournament(fe.tournamentId, exp.envId);
    if (t?.status === "completed") {
      finish(exp, t);
      return exp;
    }
    if (t && t.status !== "failed") return exp;
    if (Date.now() - bootedAt < restartGraceMs) return exp;
    if (t) {
      if (fe.attempts >= MAX_FINAL_EVAL_RUNS) {
        return fail(exp, `The final evaluation tournament failed ${fe.attempts} times: ${t.errorMessage || "unknown error"}`);
      }
      fe.attempts++;
      fe.tournamentId = `${FINAL_TOURNAMENT_PREFIX}${crypto.randomUUID()}`;
      db.saveEvalExperiment(exp);
    }
    try {
      enqueue(exp);
    } catch (err) {
      return fail(exp, `Could not rerun the final evaluation: ${err instanceof Error ? err.message : String(err)}`);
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
    close() {
      closed = true;
      clearInterval(timer);
    }
  };
}
