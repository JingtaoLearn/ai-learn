import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type {
  EvalCompetitorSpec, EvalExperimentRecord, EvalFinalResults, RatingEntry, StrategyRecord, TournamentSummary
} from "../src/shared/types";
import { createPrng } from "../src/engine/prng.js";
import { evalFinalMatches } from "../src/shared/evaluation";
import {
  BT_LIVE_STEPS, BT_PRIOR_GAMES, computeRatings, fitBradleyTerry, RatingAccumulator, type BradleyTerryData
} from "../src/server/rating.js";
import { scoreFinalEvaluation, type FinalEntrant, type FinalGame } from "../src/server/scoring.js";
import {
  createFinalEvaluator, finalEvaluationIssue, finalScoringJob, runScoringWorker, type FinalScorer
} from "../src/server/finalEvaluation.js";
import { ArenaDatabase } from "../src/server/db.js";
import { createServer } from "../src/server/index.js";
import { hashCode } from "../src/sandbox/validator.js";
import { EvalConsole, EvalRoundStandings } from "../web/src/components/EvalTab";
import { EvalFinalSection } from "../web/src/components/FinalEvaluation";
import { rankLabels } from "../web/src/components/StandingBadges";

const entrant = (id: string, lineage: string, round = 1, parentId: string | null = null, harness = "pi / m"): FinalEntrant =>
  ({ id, name: id, round, lineage, harness, parentId });

/** Both seats of `a` against `b` on each seed, with a's result per seed. */
const duel = (a: string, b: string, results: Record<number, number>): FinalGame[] =>
  Object.entries(results).flatMap(([seed, scoreA]) => [
    { a, b, seed: Number(seed), scoreA },
    { a: b, b: a, seed: Number(seed), scoreA: 1 - scoreA }
  ]);

const bySeed = (n: number, f: (seed: number) => number) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [i + 1, f(i + 1)]));

describe("Final evaluation scoring", () => {
  it("scores the mean result with draws as half, ranks a level pair as tied and splits P(#1)", () => {
    const games = [
      ...duel("A", "B", bySeed(4, () => 1)),
      ...duel("A", "C", bySeed(4, () => 0.5)),
      ...duel("B", "C", bySeed(4, () => 0))
    ];
    const out = scoreFinalEvaluation({
      key: "tour-final-x", entrants: ["A", "B", "C"].map((id) => entrant(id, id)), games, lastRound: 1, replicates: 200
    });
    const byId = Object.fromEntries(out.strategies.map((s) => [s.strategyId, s]));
    expect(out).toMatchObject({ replicates: 200, seeds: 4, clusters: 12, games: 24, btConverged: true });
    expect(byId.A).toMatchObject({ rank: 1, tied: true, wins: 8, draws: 8, losses: 0, games: 16, score: { value: 0.75, lo: 0.75, hi: 0.75 } });
    expect(byId.C).toMatchObject({ rank: 1, tied: true, score: { value: 0.75 } });
    expect(byId.B).toMatchObject({ rank: 3, score: { value: 0, lo: 0, hi: 0 }, pFirst: 0 });
    expect(byId.B.tied).toBeUndefined();
    // A and C score the same on every seed, so every resample has two leaders.
    expect([byId.A.pFirst, byId.C.pFirst]).toEqual([0.5, 0.5]);
    expect(byId.A.bt.value).toBeGreaterThan(byId.B.bt.value);
    expect(byId.A.bt.value).toBe(byId.C.bt.value);
  });

  it("keeps intervals deterministic per tournament, covering each estimate", () => {
    const ids = ["P", "Q", "R", "S", "T", "U"];
    const games = ids.flatMap((a, i) => ids.slice(i + 1).flatMap((b, j) =>
      duel(a, b, bySeed(12, (seed) => [1, 0.5, 0, 1, 0][(seed * 7 + i * 3 + j * 5) % 5]))));
    const input = { entrants: ids.map((id) => entrant(id, id)), games, lastRound: 1, replicates: 400 };
    const first = scoreFinalEvaluation({ key: "tour-final-1", ...input });
    expect(scoreFinalEvaluation({ key: "tour-final-1", ...input })).toEqual(first);
    // The key seeds the resampling.
    expect(scoreFinalEvaluation({ key: "tour-final-2", ...input }).strategies).not.toEqual(first.strategies);
    for (const s of first.strategies) {
      expect(s.score.lo).toBeLessThanOrEqual(s.score.value);
      expect(s.score.hi).toBeGreaterThanOrEqual(s.score.value);
      expect(s.bt.lo).toBeLessThanOrEqual(s.bt.value);
      expect(s.bt.hi).toBeGreaterThanOrEqual(s.bt.value);
    }
    expect(first.strategies.some((s) => s.score.hi > s.score.lo)).toBe(true);
    expect(first.strategies.reduce((sum, s) => sum + s.pFirst, 0)).toBeCloseTo(1, 3);
    // Strategies are listed by score, best first.
    const values = first.strategies.map((s) => s.score.value);
    expect(values).toEqual([...values].sort((a, b) => b - a));
  });

  it("fits an unbeaten and a one-draw strategy to convergence, each interval around its point", () => {
    const field = ["X", "Y", "Z"];
    const games = [
      ...["D", ...field].flatMap((b) => duel("U", b, bySeed(8, () => 1))),
      // Apart from its losses to U, D's only result short of a win is one draw.
      ...duel("D", "X", bySeed(8, () => 1)).map((g, k) => (k === 0 ? { ...g, scoreA: 0.5 } : g)),
      ...["Y", "Z"].flatMap((b) => duel("D", b, bySeed(8, () => 1))),
      ...duel("X", "Y", bySeed(8, (seed) => seed % 2)),
      ...duel("X", "Z", bySeed(8, (seed) => (seed % 3 ? 1 : 0))),
      ...duel("Y", "Z", bySeed(8, (seed) => (seed % 4 ? 0 : 1)))
    ];
    const out = scoreFinalEvaluation({
      key: "tour-final-unbeaten", entrants: ["U", "D", ...field].map((id) => entrant(id, id)), games, lastRound: 1, replicates: 500
    });
    expect(out.btConverged).toBe(true);
    const byId = Object.fromEntries(out.strategies.map((s) => [s.strategyId, s]));
    expect(byId.U).toMatchObject({ rank: 1, wins: 64, draws: 0, losses: 0, score: { value: 1, lo: 1, hi: 1 }, pFirst: 1 });
    expect(byId.D).toMatchObject({ rank: 2, wins: 47, draws: 1, losses: 16 });
    for (const s of out.strategies) {
      expect(s.bt.lo).toBeLessThanOrEqual(s.bt.value);
      expect(s.bt.hi).toBeGreaterThanOrEqual(s.bt.value);
      expect(s.score.lo).toBeLessThanOrEqual(s.score.value);
      expect(s.score.hi).toBeGreaterThanOrEqual(s.score.value);
    }
    expect(byId.U.bt.lo).toBeGreaterThan(byId.D.bt.value);
  });

  it("takes a child's gain from the same resamples as its parent and averages harnesses over the lineages each column has", () => {
    // Parent and child both win every game on odd seeds and lose on even ones, but against X on clusters of their own.
    const games = [
      ...duel("P", "X", bySeed(6, (seed) => seed % 2)),
      ...duel("C", "X", bySeed(6, (seed) => seed % 2)),
      ...duel("C", "P", bySeed(6, () => 0.5)),
      ...duel("Y", "X", bySeed(6, () => 0.5)),
      ...duel("Y", "P", bySeed(6, () => 0.5)),
      ...duel("Y", "C", bySeed(6, () => 0.5))
    ];
    const out = scoreFinalEvaluation({
      key: "tour-final-gain",
      entrants: [
        entrant("P", "a1", 1, null, "pi / A @ high"), entrant("C", "a1", 2, "P", "pi / A @ high"),
        entrant("X", "a2", 1, null, "pi / A @ high"), entrant("Y", "b1", 1, null, "pi / B @ high")
      ],
      games,
      lastRound: 2,
      replicates: 500
    });
    const a1 = out.lineages.find((l) => l.lineage === "a1")!;
    const [{ round: gainRound, gain }] = a1.gains;
    expect([gainRound, gain!.value]).toEqual([2, 0]);
    expect(gain!.lo).toBeLessThan(0);
    expect(gain!.hi).toBeGreaterThan(0);
    expect(a1.r1!.hi - a1.r1!.lo).toBeGreaterThan(0.1);
    expect(a1.final).toEqual(out.strategies.find((s) => s.strategyId === "C")!.score);
    // a2 stopped after R1: no gain and no final-round score.
    expect(out.lineages.find((l) => l.lineage === "a2")).toMatchObject({ gains: [{ round: 2, gain: null }], final: null });
    expect(out.lineages.map((l) => l.lineage)).toEqual(["a1", "a2", "b1"]);
    // A single lineage of pi / B has no harness mean.
    expect(out.harnesses.map((h) => [h.harness, h.lineages])).toEqual([["pi / A @ high", 2]]);
    const [pi] = out.harnesses;
    expect(pi).toMatchObject({ mean: { n: 2 }, r1: { n: 2 }, final: { n: 1, value: a1.final!.value }, gain: { n: 1 } });
    expect(pi.gain!.value).toBeCloseTo(a1.final!.value - a1.r1!.value, 3);
    expect(pi.mean.value).toBeCloseTo((a1.mean.value + out.lineages[1].mean.value) / 2, 3);
    expect(pi.mean.lo).toBeLessThan(pi.mean.hi);
  });

  it("gives intervals whose width matches the score's true standard error, even with two seeds per pair", () => {
    // 40 strategies with known win probabilities; each game an independent draw, both seats of every seed.
    const n = 40;
    const ids = Array.from({ length: n }, (_, i) => `S${i}`);
    const strength = ids.map((_, i) => -1 + (2 * i) / (n - 1));
    const p = (i: number, j: number) => 1 / (1 + Math.exp(strength[j] - strength[i]));
    for (const k of [2, 4]) {
      const rng = createPrng(1000 + k);
      const games: FinalGame[] = [];
      let seed = 0;
      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
          for (let c = 0; c < k; c++) {
            seed++;
            games.push({ a: ids[i], b: ids[j], seed, scoreA: rng() < p(i, j) ? 1 : 0 });
            games.push({ a: ids[j], b: ids[i], seed, scoreA: rng() < p(j, i) ? 1 : 0 });
          }
        }
      }
      const out = scoreFinalEvaluation({ key: `se-${k}`, entrants: ids.map((id) => entrant(id, id)), games, lastRound: 1 });
      const ratios = out.strategies.map((s) => {
        const i = ids.indexOf(s.strategyId);
        // 2k games against each of the n − 1 others.
        const variance = ids.reduce((sum, _, j) => (j === i ? sum : sum + p(i, j) * (1 - p(i, j))), 0) / (2 * k * (n - 1) ** 2);
        return (s.score.hi - s.score.lo) / (2 * 1.959964) / Math.sqrt(variance);
      });
      const mean = ratios.reduce((sum, r) => sum + r, 0) / n;
      // Resampling without the correction would give sqrt((k − 1)/k): 0.71 at two seeds, 0.87 at four.
      expect(mean, `k = ${k}`).toBeGreaterThan(0.93);
      expect(mean, `k = ${k}`).toBeLessThan(1.07);
    }
  });
});

describe("Bradley-Terry ratings", () => {
  /** The largest gradient entry of the fitted objective: zero at its maximum. */
  const gradient = (data: BradleyTerryData, theta: ArrayLike<number>) => {
    const g = Array.from(data.wins, (w, i) => w + BT_PRIOR_GAMES / 2 - BT_PRIOR_GAMES / (1 + Math.exp(-theta[i])));
    for (let e = 0; e < data.pairI.length; e++) {
      const [i, j] = [data.pairI[e], data.pairJ[e]];
      const win = 1 / (1 + Math.exp(theta[j] - theta[i]));
      g[i] -= data.pairGames[e] * win;
      g[j] -= data.pairGames[e] * (1 - win);
    }
    return Math.max(...g.map(Math.abs));
  };
  const design = (n: number, pairs: Array<[number, number, number, number]>): BradleyTerryData => {
    const wins = new Float64Array(n);
    for (const [i, j, games, won] of pairs) {
      wins[i] += won;
      wins[j] += games - won;
    }
    return { wins, pairI: pairs.map((p) => p[0]), pairJ: pairs.map((p) => p[1]), pairGames: pairs.map((p) => p[2]) };
  };

  it("solves a sparse chain and an unbeaten entry to the maximum in a few Newton steps", () => {
    // A chain links each strategy only to its neighbours, like rounds joined by a few carried entries.
    const chain = design(16, Array.from({ length: 15 }, (_, i) => [i, i + 1, 4, 3] as [number, number, number, number]));
    // Entry 0 wins every game; entry 1 loses only to 0 and draws once.
    const unbeaten = design(6, Array.from({ length: 6 }, (_, i) => Array.from({ length: 5 - i }, (_, k) => {
      const j = i + k + 1;
      return [i, j, 8, i === 0 ? 8 : i === 1 ? (j === 2 ? 7.5 : 8) : (i + j) % 2 ? 6 : 2] as [number, number, number, number];
    })).flat());
    for (const data of [chain, unbeaten]) {
      const fit = fitBradleyTerry(data);
      expect(fit.converged).toBe(true);
      expect(fit.iterations).toBeLessThanOrEqual(12);
      expect(gradient(data, fit.logStrength)).toBeLessThan(1e-6);
    }
    const strength = fitBradleyTerry(chain).strength;
    expect([...strength]).toEqual([...strength].sort((a, b) => b - a));
    const top = fitBradleyTerry(unbeaten).strength;
    expect(Number.isFinite(top[0]) && top[0] > top[1] && top[1] > Math.max(...top.slice(2))).toBe(true);
    // A capped fit reports that it stopped short.
    expect(fitBradleyTerry(unbeaten, { maxSteps: 1 }).converged).toBe(false);
  });

  const strategy = (id: string): StrategyRecord => ({ id, name: id, version: "1", model: "m", promptVersion: "p",
    iterationRound: 1, parentStrategyId: null, isBuiltin: false } as StrategyRecord);
  const match = (a: string, b: string, winner: string | null, kills = [0, 0]) => ({
    participants: [a, b].map((strategyId, seat) => ({ strategyId, seat, kills: kills[seat], faults: 0 })),
    outcome: winner ? "win" as const : "draw" as const,
    winnerStrategyId: winner
  }) as Parameters<typeof computeRatings>[1] extends Iterable<infer M> ? M : never;

  it("keeps capped live solves on the exact ratings by starting each from the last", () => {
    const ids = Array.from({ length: 12 }, (_, i) => `S${i}`);
    const games = ids.flatMap((a, i) => ids.slice(i + 1).flatMap((b, j) =>
      [0, 1, 2, 3].map((k) => match(a, b, k === 3 && (i + j) % 4 === 0 ? null : (i * 7 + j * 3 + k) % 5 < 3 ? a : b))));
    const live = new RatingAccumulator(ids.map(strategy));
    games.forEach((m, k) => {
      live.add(m);
      if (k % 25 === 24) live.result(undefined, { maxSteps: BT_LIVE_STEPS });
    });
    const exact = computeRatings(ids.map(strategy), games).standings;
    expect(live.result(undefined, { maxSteps: BT_LIVE_STEPS }).standings.map((s) => [s.strategyId, s.rating]))
      .toEqual(exact.map((s) => [s.strategyId, s.rating]));
  });

  it("breaks equal ratings by head-to-head, not kills, and marks level entries as tied", () => {
    // Every pair meets once: A and B both win twice, C and D once each.
    const decided = computeRatings(["A", "B", "C", "D"].map(strategy), [
      match("A", "B", "A", [0, 9]), match("A", "C", "C"), match("A", "D", "A"),
      match("B", "C", "B"), match("B", "D", "B"), match("C", "D", "D", [9, 0])
    ]).standings;
    expect(decided.map((s) => [s.strategyId, s.rank, s.tied ?? false])).toEqual([
      ["A", 1, false], ["B", 2, false], ["D", 3, false], ["C", 4, false]
    ]);
    expect(decided[0].rating).toBe(decided[1].rating);

    const level = computeRatings(["A", "B", "C"].map(strategy), [
      match("A", "B", null), match("A", "C", "A"), match("B", "C", "B", [0, 5])
    ]).standings;
    expect(level.map((s) => [s.strategyId, s.rank, s.tied ?? false])).toEqual([["A", 1, true], ["B", 1, true], ["C", 3, false]]);
    expect(level.map((s) => s.score)).toEqual([0.75, 0.75, 0]);
    expect(rankLabels(level)).toEqual(["=1", "=1", "#3"]);
    // A filtered list keeps a tie only between entries it still shows.
    expect(rankLabels([level[1], level[2]])).toEqual(["#1", "#2"]);
  });
});

const CODES = [
  "function decide() { return { drive: 1, turn: 0, fire: true }; }",
  "function decide() { return { drive: 0, turn: 1, fire: true }; }",
  "function decide(s) { return { drive: 1, turn: 0.4, fire: s.tick % 2 === 0 }; }",
  "function decide() { return { drive: -1, turn: 0.2, fire: true }; }"
];

/** Registers each task's strategy as the Runner would have, skipping the `competitorKey-Rn` tasks in `skip`. */
function submitAll(db: ArenaDatabase, exp: EvalExperimentRecord, skip: string[] = []) {
  exp.rounds.forEach((round, r) => round.tasks.forEach((task, i) => {
    if (skip.includes(`${task.competitorKey}-R${round.round}`)) {
      task.status = "failed";
      return;
    }
    const code = `${CODES[(r * round.tasks.length + i) % CODES.length]}\n// ${task.strategyName}`;
    const parent = exp.rounds[r - 1]?.tasks.find((t) => t.competitorKey === task.competitorKey)?.strategyId ?? null;
    const { record } = db.createStrategy({
      envId: exp.envId, gameVariant: "classic", name: task.strategyName, model: task.model, author: "AutoEval",
      agentHarness: task.cli, promptVersion: "manual", parentStrategyId: parent, description: "fixture", code,
      validation: { valid: true, codeHash: hashCode(code), byteLength: code.length, stages: [], metrics: { avgTickMs: 0.1 } } as never
    });
    Object.assign(task, { strategyId: record.id, parentStrategyId: parent, status: "submitted" });
  }));
  exp.status = "completed";
  db.saveEvalExperiment(exp);
}

describe("Final evaluator", () => {
  const scored: Omit<EvalFinalResults, "computedAt"> = {
    replicates: 1, seeds: 4, games: 0, btConverged: true, strategies: [], lineages: [], harnesses: []
  };

  /** A completed two-round experiment whose final tournaments a fake coordinator records; tests set their outcome. */
  function fixture(options: { competitors?: EvalCompetitorSpec[]; skip?: string[]; score?: FinalScorer } = {}) {
    const db = new ArenaDatabase(":memory:");
    const exp = db.createEvalExperiment({
      name: "Unit", gameVariant: "classic", totalRounds: 2, seedCount: 1, swapSeats: true, concurrency: 1,
      sandboxCpus: 1, timeoutSec: 0, maxTotalCostUsd: 5, finalSeedCount: 4,
      competitors: options.competitors ?? [{ key: "x", cli: "pi", model: "A" }, { key: "y", cli: "pi", model: "A" }]
    });
    submitAll(db, exp, options.skip);
    const setTournament = (id: string, status: TournamentSummary["status"], errorMessage: string | null = null) =>
      db.updateTournament({ ...db.getTournament(id)!, status, errorMessage });
    const coordinator = {
      enqueued: [] as Array<{ id: string; seeds: number[]; strategies: number }>,
      cancelled: [] as string[],
      enqueueTournament(input: { id: string; envId?: string; name: string; seeds: number[]; strategies: StrategyRecord[] }) {
        const now = new Date().toISOString();
        const summary = {
          id: input.id, envId: input.envId, gameVariant: "classic", name: input.name, mode: "1v1",
          strategyIds: input.strategies.map((s) => s.id), seeds: input.seeds, swapSeats: true, status: "queued",
          totalMatches: 0, completedMatches: 0, errorMessage: null, standings: [], matrix: {}, matchIds: [], createdAt: now, updatedAt: now
        } as unknown as TournamentSummary;
        db.saveTournament(summary);
        coordinator.enqueued.push({ id: input.id, seeds: input.seeds, strategies: input.strategies.length });
        return summary;
      },
      cancelTournament(id: string, reason: string) {
        coordinator.cancelled.push(id);
        setTournament(id, "failed", reason);
        return null;
      }
    };
    // Polls stay out of the way: each test advances the experiment itself.
    const evaluator = createFinalEvaluator(db, coordinator, {
      pollMs: 3_600_000, restartGraceMs: 0, score: options.score ?? (() => Promise.resolve(scored))
    });
    onTestFinished(() => {
      evaluator.close();
      db.close();
    });
    return { db, exp, coordinator, evaluator, setTournament, current: () => db.getEvalExperiment(exp.id)! };
  }

  it("reruns a failed final on its seeds at most three times, and a manual run starts over", async () => {
    const { exp, coordinator, evaluator, setTournament, current } = fixture();
    const started = evaluator.start(exp, "auto");
    expect(started).toMatchObject({ status: "evaluating", finalEvaluation: { status: "running", trigger: "auto", attempts: 1 } });
    const { seeds } = started.finalEvaluation!;
    expect(new Set(seeds).size).toBe(4);
    for (const attempt of [2, 3]) {
      setTournament(current().finalEvaluation!.tournamentId, "failed", "Worker lost");
      expect(evaluator.advance(current()).finalEvaluation).toMatchObject({ status: "running", attempts: attempt, seeds });
    }
    expect(new Set(coordinator.enqueued.map((t) => t.id)).size).toBe(3);
    expect(coordinator.enqueued.map((t) => [t.seeds, t.strategies])).toEqual(Array(3).fill([seeds, 4]));
    setTournament(current().finalEvaluation!.tournamentId, "failed", "Disk full");
    expect(evaluator.advance(current())).toMatchObject({
      status: "completed",
      finalEvaluation: { status: "failed", attempts: 3, errorMessage: "The final evaluation tournament failed 3 times: Disk full" }
    });
    expect(coordinator.enqueued).toHaveLength(3);

    const retried = evaluator.start(current(), "manual");
    expect(retried.finalEvaluation).toMatchObject({ status: "running", trigger: "manual", attempts: 1, errorMessage: null });
    expect(retried.finalEvaluation!.seeds.filter((s) => seeds.includes(s))).toEqual([]);
    setTournament(retried.finalEvaluation!.tournamentId, "completed");
    evaluator.advance(current());
    await vi.waitFor(() => expect(current().status).toBe("completed"));
    expect(current().finalEvaluation).toMatchObject({ status: "completed", attempts: 1, results: scored });
  });

  it("records a scoring failure once and leaves the experiment ready for a new run", async () => {
    const score = vi.fn<FinalScorer>(() => Promise.reject(new Error("worker crashed")));
    const { exp, evaluator, setTournament, current } = fixture({ score });
    evaluator.start(exp, "auto");
    setTournament(current().finalEvaluation!.tournamentId, "completed");
    evaluator.advance(current());
    // A poll while scoring runs does not score again.
    evaluator.advance(current());
    await vi.waitFor(() => expect(current().status).toBe("completed"));
    expect(current().finalEvaluation).toMatchObject({ status: "failed", errorMessage: "Scoring failed: worker crashed" });
    expect(current().finalEvaluation!.results).toBeUndefined();
    expect(score).toHaveBeenCalledTimes(1);
  });

  it("is passed by when claims are recovered", () => {
    const { db, exp, evaluator, current } = fixture();
    evaluator.start(exp, "auto");
    expect(db.recoverInterruptedEvalExperiments(0)).toBe(0);
    expect(current()).toMatchObject({ status: "evaluating", finalEvaluation: { status: "running" } });
  });

  it("does not start a final with fewer than two strategies", () => {
    const { db, exp, coordinator, evaluator } = fixture({ skip: ["y-R1", "x-R2", "y-R2"] });
    const issue = "The final evaluation needs at least 2 submitted strategies.";
    expect(finalEvaluationIssue(db, exp)).toBe(issue);
    expect(evaluator.start(exp, "auto")).toMatchObject({ status: "completed", finalEvaluation: { status: "failed", errorMessage: issue } });
    expect(coordinator.enqueued).toEqual([]);
  });

  it("cancels a running final for good and gives an evaluating experiment without one a run", () => {
    const { coordinator, evaluator, exp, current } = fixture();
    const { tournamentId } = evaluator.start(exp, "auto").finalEvaluation!;
    expect(evaluator.cancel(current())).toMatchObject({
      status: "completed", finalEvaluation: { status: "cancelled", errorMessage: "Cancelled by the operator." }
    });
    expect(coordinator.cancelled).toEqual([tournamentId]);
    evaluator.advance(current());
    expect(coordinator.enqueued).toHaveLength(1);

    const broken = current();
    broken.status = "evaluating";
    delete broken.finalEvaluation;
    expect(evaluator.advance(broken)).toMatchObject({ status: "evaluating", finalEvaluation: { status: "running", attempts: 1 } });
    expect(coordinator.enqueued).toHaveLength(2);
  });

  it("keys harnesses by cli, model and effort, and averages each column over the lineages that have it", () => {
    const { db, exp, evaluator, current } = fixture({
      competitors: [
        { key: "x", cli: "pi", model: "A", reasoningEffort: "high" },
        { key: "y", cli: "pi", model: "A", reasoningEffort: "high" },
        { key: "z", cli: "pi", model: "A", reasoningEffort: "low" }
      ],
      // y's lineage breaks after R1.
      skip: ["y-R2"]
    });
    evaluator.start(exp, "auto");
    const job = finalScoringJob(db, current(), ":memory:");
    expect(job.entrants.map((e) => [e.lineage, e.round, e.harness])).toEqual([
      ["x", 1, "pi / A @ high"], ["x", 2, "pi / A @ high"], ["y", 1, "pi / A @ high"], ["z", 1, "pi / A @ low"], ["z", 2, "pi / A @ low"]
    ]);
    const games = job.entrants.flatMap((a, i) => job.entrants.slice(i + 1).flatMap((b, j) =>
      duel(a.id, b.id, bySeed(4, (seed) => [1, 0.5, 0][(seed + i + 2 * j) % 3]))));
    const out = scoreFinalEvaluation({ key: job.tournamentId, entrants: job.entrants, games, lastRound: job.lastRound, replicates: 200 });
    const x = out.lineages.find((l) => l.lineage === "x")!;
    expect(out.lineages.find((l) => l.lineage === "y")).toMatchObject({ final: null, gains: [{ round: 2, gain: null }] });
    // One lineage at low effort has no harness mean of its own, and is not pooled with high.
    expect(out.harnesses.map((h) => [h.harness, h.lineages])).toEqual([["pi / A @ high", 2]]);
    const [high] = out.harnesses;
    expect(high).toMatchObject({ mean: { n: 2 }, r1: { n: 2 }, final: { n: 1, value: x.final!.value }, gain: { n: 1 } });
    expect(high.gain!.value).toBeCloseTo(x.final!.value - x.r1!.value, 3);
  });
});

const portalToken = "c".repeat(64);
const workerSecret = "final-eval-worker-token-0123456789abcdef";
const portal = `/api/console/${portalToken}`;
const worker = { authorization: `Bearer ${workerSecret}` };
const owner = { "x-eval-console-token": portalToken };

async function arenaServer(dbPath = ":memory:", restartGraceMs = 0) {
  vi.stubEnv("EVAL_CONSOLE_TOKEN", portalToken);
  vi.stubEnv("COMPUTE_WORKER_TOKEN", workerSecret);
  try {
    return await createServer(dbPath, undefined, { finalEvaluation: { pollMs: 50, restartGraceMs } });
  } finally {
    vi.unstubAllEnvs();
  }
}

const view = async (arena: FastifyInstance, envId: string) => (await arena.inject(`/api/env/${envId}/eval`)).json() as {
  experiment: EvalExperimentRecord; tournaments: TournamentSummary[];
};

async function untilStatus(arena: FastifyInstance, envId: string, status: EvalExperimentRecord["status"]) {
  let last: Awaited<ReturnType<typeof view>> | undefined;
  await vi.waitFor(async () => {
    last = await view(arena, envId);
    expect(last.experiment.status).toBe(status);
  }, { timeout: 90_000, interval: 100 });
  return last!;
}

const startFinal = (arena: FastifyInstance, envId: string, headers: Record<string, string> = owner) =>
  arena.inject({ method: "POST", url: `/api/env/${envId}/eval/final-evaluation`, headers });

/** Plays every round through the Runner API, then reports the experiment complete as the Runner does. */
async function finishRounds(arena: FastifyInstance, payload: Record<string, unknown>) {
  const { experiment } = (await arena.inject({ method: "POST", url: `${portal}/experiments`, payload })).json();
  const claimed: EvalExperimentRecord = (await arena.inject({
    method: "POST", url: "/api/eval/runner/claim", headers: worker, payload: { runnerId: "fixture" }
  })).json().experiment;
  let n = 0;
  for (const round of claimed.rounds) {
    for (const task of round.tasks) {
      const parent = claimed.rounds[round.round - 2]?.tasks.find((t) => t.competitorKey === task.competitorKey);
      const res = await arena.inject({
        method: "POST", url: `/api/env/${experiment.envId}/strategies`,
        payload: {
          gameVariant: "classic", name: task.strategyName, model: task.model, agentHarness: task.cli,
          promptVersion: claimed.promptVersions![round.round === 1 ? "initial" : "iterate"],
          parentStrategyId: parent?.strategyId ?? undefined, description: "fixture",
          code: `${CODES[n++ % CODES.length]}\n// ${task.strategyName}`
        }
      });
      Object.assign(task, { strategyId: res.json().strategy.id, parentStrategyId: parent?.strategyId ?? null, status: "submitted" });
    }
    await arena.inject({
      method: "POST", url: `/api/eval/runner/${experiment.id}/state`, headers: worker, payload: { experiment: claimed }
    });
    const strategyIds = [round, claimed.rounds[round.round - 2]].flatMap((r) => r?.tasks.map((t) => t.strategyId!) ?? []);
    const tour = (await arena.inject({
      method: "POST", url: `/api/eval/runner/${experiment.id}/tournaments`, headers: worker,
      payload: { runnerId: "fixture", claimGeneration: claimed.claimGeneration, strategyIds, seedCount: 1, swapSeats: false }
    })).json().tournament as TournamentSummary;
    await vi.waitFor(async () => {
      const t = (await arena.inject(`/api/env/${experiment.envId}/tournaments/${tour.id}?matches=0`)).json().tournament;
      expect(t.status).toBe("completed");
    }, { timeout: 60_000, interval: 50 });
    Object.assign(round, { tournamentId: tour.id, status: "completed" });
  }
  // A Runner cannot size or forge the official evaluation.
  Object.assign(claimed, { status: "completed", finalSeedCount: 32, finalEvaluation: { status: "completed" } });
  const done = await arena.inject({
    method: "POST", url: `/api/eval/runner/${experiment.id}/state`, headers: worker, payload: { experiment: claimed }
  });
  return {
    envId: experiment.envId as string, experimentId: experiment.id as string, claimed, reported: done.json().experiment as EvalExperimentRecord
  };
}

/** A file-backed server whose restarts reuse one database; every instance closes before the folder goes. */
function restartable(name: string) {
  const root = mkdtempSync(join(tmpdir(), name));
  const servers: FastifyInstance[] = [];
  onTestFinished(async () => {
    await Promise.allSettled(servers.map((server) => server.close()));
    rmSync(root, { recursive: true, force: true });
  });
  const dbPath = join(root, "arena.db");
  return {
    dbPath,
    boot: async (restartGraceMs = 0) => {
      const server = await arenaServer(dbPath, restartGraceMs);
      servers.push(server);
      return server;
    }
  };
}

const threeModels = { totalRounds: 1, seedCount: 1, swapSeats: false, finalSeedCount: 4,
  competitors: ["A", "B", "C"].map((model) => ({ cli: "pi", model })) };

describe("Final evaluation lifecycle", () => {
  it("evaluates every round's submissions on fresh seeds after the last round, with no Runner or page view", { timeout: 120_000 }, async () => {
    const arena = await arenaServer();
    onTestFinished(() => arena.close());
    const { envId, experimentId, claimed, reported } = await finishRounds(arena, {
      totalRounds: 2, seedCount: 1, swapSeats: false, finalSeedCount: 4,
      competitors: [{ key: "a1", cli: "pi", model: "A" }, { key: "a2", cli: "pi", model: "A" }]
    });
    expect(reported).toMatchObject({ status: "evaluating", finalSeedCount: 4 });
    const fe = reported.finalEvaluation!;
    expect(fe).toMatchObject({ status: "running", trigger: "auto", attempts: 1 });
    // A replayed last report and a Runner's release on shutdown leave the evaluation running.
    for (const route of ["state", "release"]) {
      const res = await arena.inject({
        method: "POST", url: `/api/eval/runner/${experimentId}/${route}`, headers: worker, payload: { experiment: claimed }
      });
      expect(res.json().experiment).toMatchObject({ status: "evaluating", finalEvaluation: { tournamentId: fe.tournamentId, attempts: 1 } });
    }
    const submitted = reported.rounds.flatMap((r) => r.tasks.map((t) => t.strategyId));
    expect([...fe.strategyIds].sort()).toEqual([...submitted].sort());
    expect(new Set(fe.seeds).size).toBe(4);

    // Only the server's own poll moves it on: the Console list never advances an experiment.
    await vi.waitFor(async () => {
      const { experiments } = (await arena.inject(`${portal}/status`)).json() as { experiments: EvalExperimentRecord[] };
      expect(experiments.find((e) => e.id === experimentId)).toMatchObject({ status: "completed", finalEvaluation: { status: "completed" } });
    }, { timeout: 90_000, interval: 100 });
    const { experiment, tournaments } = await view(arena, envId);
    const feedbackSeeds = tournaments.filter((t) => t.evalRole === "feedback").flatMap((t) => t.seeds);
    expect(feedbackSeeds).toHaveLength(2);
    expect(fe.seeds.filter((s) => feedbackSeeds.includes(s))).toEqual([]);
    const final = tournaments.find((t) => t.id === fe.tournamentId)!;
    expect(final).toMatchObject({ evalRole: "final", seeds: fe.seeds, swapSeats: true, totalMatches: evalFinalMatches(2, 2, 4) });

    const { results, ...rest } = experiment.finalEvaluation!;
    expect(rest).toMatchObject({ status: "completed", seeds: fe.seeds, errorMessage: null });
    expect(results).toMatchObject({ replicates: 2000, seeds: 4, games: 48, btConverged: true });
    expect(results!.strategies.map((s) => [s.round, s.harness]).sort()).toEqual([
      [1, "pi / A @ high"], [1, "pi / A @ high"], [2, "pi / A @ high"], [2, "pi / A @ high"]
    ]);
    for (const s of results!.strategies) expect(s.score.lo).toBeLessThanOrEqual(s.score.hi);
    expect(results!.lineages.map((l) => [l.lineage, l.gains.length])).toEqual([["a1", 1], ["a2", 1]]);
    expect(results!.harnesses).toMatchObject([{ harness: "pi / A @ high", lineages: 2 }]);
    // Only an operator may ask again, and this experiment already has its score.
    expect((await startFinal(arena, envId, {})).statusCode).toBe(403);
    expect((await startFinal(arena, envId)).json()).toMatchObject({ error: "This experiment already has its official final evaluation." });
  });

  it("keeps the official evaluation out of Runner and seat hands", async () => {
    const arena = await arenaServer();
    onTestFinished(() => arena.close());
    const { experiment } = (await arena.inject({ method: "POST", url: `${portal}/experiments`, payload: threeModels })).json();
    const claimed: EvalExperimentRecord = (await arena.inject({
      method: "POST", url: "/api/eval/runner/claim", headers: worker, payload: { runnerId: "fixture" }
    })).json().experiment;
    for (const status of ["evaluating", "queued"]) {
      const res = await arena.inject({
        method: "POST", url: `/api/eval/runner/${experiment.id}/state`, headers: worker, payload: { experiment: { ...claimed, status } }
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe(`A Runner cannot report the status "${status}".`);
    }
    expect((await view(arena, experiment.envId)).experiment.status).toBe("running");

    const issued = await arena.inject({
      method: "POST", url: `/api/eval/runner/${experiment.id}/seats`, headers: worker,
      payload: { runnerId: "fixture", claimGeneration: claimed.claimGeneration, round: 1, competitorKey: claimed.rounds[0].tasks[0].competitorKey, attempt: 1 }
    });
    const seat = { authorization: `Bearer ${issued.json().key}` };
    // The key is live: it reads its guide, but neither starts nor stops the official evaluation.
    expect((await arena.inject({ url: `/api/env/${experiment.envId}/games/classic/spec`, headers: seat })).statusCode).toBe(200);
    for (const url of [`/api/env/${experiment.envId}/eval/final-evaluation`, `/api/env/${experiment.envId}/eval/cancel`]) {
      const res = await arena.inject({ method: "POST", url, headers: seat });
      expect([res.statusCode, res.json().error]).toEqual([403, "Outside this seat's scope."]);
    }
    expect((await startFinal(arena, experiment.envId, {})).statusCode).toBe(403);
    expect((await startFinal(arena, experiment.envId)).json())
      .toMatchObject({ error: "Only a completed experiment without a final evaluation can start one." });

    // Handing the claim back cannot size or record the official evaluation either.
    const released = await arena.inject({
      method: "POST", url: `/api/eval/runner/${experiment.id}/release`, headers: worker,
      payload: { experiment: { ...claimed, finalSeedCount: 32, finalEvaluation: { status: "completed" } } }
    });
    expect(released.json().experiment).toMatchObject({ status: "queued", finalSeedCount: 4 });
    expect((await view(arena, experiment.envId)).experiment).toMatchObject({ status: "queued", finalSeedCount: 4 });
    expect((await view(arena, experiment.envId)).experiment.finalEvaluation).toBeUndefined();
  });

  it("refuses a final evaluation with too few seeds or more games than the limit", async () => {
    const arena = await arenaServer();
    onTestFinished(() => arena.close());
    const create = (payload: Record<string, unknown>) => arena.inject({ method: "POST", url: `${portal}/experiments`, payload });
    const competitors = Array.from({ length: 24 }, (_, i) => ({ key: `c${i}`, cli: "pi", model: "A" }));
    expect((await create({ ...threeModels, finalSeedCount: 2 })).json())
      .toMatchObject({ error: "Final evaluation seeds must be a whole number from 4 to 32." });
    // 120 strategies on 8 seeds in both seats.
    const big = await create({ totalRounds: 5, seedCount: 1, competitors });
    expect(big.statusCode).toBe(400);
    expect(big.json().error).toBe(
      "The final evaluation would play 114,240 games; the limit is 100,000. Choose fewer final seeds, rounds or competitors."
    );
    expect((await create({ totalRounds: 5, seedCount: 1, competitors, finalSeedCount: 4 })).statusCode).toBe(201);
  });

  it("refuses a pause, stops the final on cancel and runs it again on request", { timeout: 120_000 }, async () => {
    const arena = await arenaServer();
    onTestFinished(() => arena.close());
    const { envId, reported } = await finishRounds(arena, threeModels);
    const cancelledId = reported.finalEvaluation!.tournamentId;
    const pause = await arena.inject({ method: "POST", url: `${portal}/env/${envId}/pause` });
    expect(pause.statusCode).toBe(409);
    expect(pause.json().error).toBe("The final evaluation spends no AI budget and has nothing to pause; cancel it to stop it.");

    const cancelled = (await arena.inject({ method: "POST", url: `${portal}/env/${envId}/cancel` })).json();
    expect(cancelled.experiment).toMatchObject({
      status: "completed", finalEvaluation: { status: "cancelled", errorMessage: "Cancelled by the operator." }
    });
    const tournament = async () => (await arena.inject(`/api/env/${envId}/tournaments/${cancelledId}?matches=0`)).json().tournament;
    const stopped = await tournament();
    expect(stopped).toMatchObject({ status: "failed", errorMessage: "Final evaluation cancelled by the operator." });

    const restarted = await startFinal(arena, envId);
    expect(restarted.statusCode).toBe(202);
    const fe = restarted.json().experiment.finalEvaluation;
    expect(fe).toMatchObject({ status: "running", trigger: "manual", attempts: 1 });
    expect(fe.tournamentId).not.toBe(cancelledId);
    expect(fe.seeds.filter((s: number) => reported.finalEvaluation!.seeds.includes(s))).toEqual([]);
    const { experiment } = await untilStatus(arena, envId, "completed");
    expect(experiment.finalEvaluation).toMatchObject({ status: "completed", tournamentId: fe.tournamentId });
    expect(experiment.finalEvaluation!.results!.games).toBe(24);
    // The cancelled tournament recorded nothing more.
    expect((await tournament()).completedMatches).toBe(stopped.completedMatches);
  });

  it("keeps waiting while a restart resumes the final tournament from its recorded games", { timeout: 120_000 }, async () => {
    const { boot } = restartable("arena-resume-");
    const first = await boot();
    const { envId, reported } = await finishRounds(first, threeModels);
    const finalId = reported.finalEvaluation!.tournamentId;
    let early = "";
    await vi.waitFor(async () => {
      const { matches } = (await first.inject(`/api/env/${envId}/tournaments/${finalId}`)).json();
      expect(matches.length).toBeGreaterThan(0);
      early = matches[0].id;
    }, { timeout: 60_000, interval: 20 });
    expect((await view(first, envId)).experiment.status).toBe("evaluating");
    await first.close();

    const second = await boot();
    const { experiment, tournaments } = await untilStatus(second, envId, "completed");
    // The same run continued: no rerun, the same tournament, and the game recorded before the restart counts.
    expect(experiment.finalEvaluation).toMatchObject({ status: "completed", attempts: 1, tournamentId: finalId });
    expect(tournaments.filter((t) => t.evalRole === "final").map((t) => t.id)).toEqual([finalId]);
    const final = (await second.inject(`/api/env/${envId}/tournaments/${finalId}`)).json();
    expect(final.tournament).toMatchObject({ status: "completed", completedMatches: 24 });
    expect(final.matches.map((m: { id: string }) => m.id)).toContain(early);
    expect(experiment.finalEvaluation!.results!.games).toBe(24);
  });

  it("reruns only a final tournament that really failed, on the same seeds", { timeout: 120_000 }, async () => {
    const { dbPath, boot } = restartable("arena-rerun-");
    const first = await boot();
    const { envId, reported } = await finishRounds(first, threeModels);
    const failedId = reported.finalEvaluation!.tournamentId;
    await first.close();
    // The run failed before the restart, so the coordinator leaves it alone.
    const raw = new DatabaseSync(dbPath);
    raw.prepare(`UPDATE tournaments SET status = 'failed',
      summary_json = json_set(summary_json, '$.status', 'failed', '$.errorMessage', 'Disk full') WHERE id = ?`).run(failedId);
    raw.close();

    const waiting = await boot(60_000);
    // Remote workers get a grace period to reconnect before a rerun is routed.
    expect((await view(waiting, envId)).experiment.finalEvaluation).toMatchObject({ attempts: 1, status: "running", tournamentId: failedId });
    await waiting.close();

    const second = await boot();
    const { experiment, tournaments } = await untilStatus(second, envId, "completed");
    expect(experiment.finalEvaluation).toMatchObject({ status: "completed", attempts: 2, seeds: reported.finalEvaluation!.seeds });
    expect(experiment.finalEvaluation!.tournamentId).not.toBe(failedId);
    expect(tournaments.find((t) => t.id === failedId)).toMatchObject({ status: "failed", evalRole: "final" });
    expect(experiment.finalEvaluation!.results!.strategies).toHaveLength(3);
  });

  it("scores a stored final in the compiled worker exactly as the server did", { timeout: 120_000 }, async () => {
    const { dbPath, boot } = restartable("arena-worker-");
    const arena = await boot();
    const { envId } = await finishRounds(arena, threeModels);
    const { experiment } = await untilStatus(arena, envId, "completed");
    const out = mkdtempSync(join(tmpdir(), "scoring-worker-"));
    onTestFinished(() => rmSync(out, { recursive: true, force: true }));
    // The server runs the compiled worker; Vitest cannot load TypeScript in a worker thread, so bundle it.
    const outfile = join(out, "scoringWorker.mjs");
    await build({
      entryPoints: [fileURLToPath(new URL("../src/server/scoringWorker.ts", import.meta.url))],
      outfile, bundle: true, platform: "node", format: "esm", logLevel: "silent"
    });
    const db = new ArenaDatabase(dbPath, { readOnly: true });
    try {
      const { computedAt, ...stored } = experiment.finalEvaluation!.results!;
      expect(computedAt).toBeTruthy();
      expect(await runScoringWorker(pathToFileURL(outfile), finalScoringJob(db, experiment, dbPath))).toEqual(stored);
    } finally {
      db.close();
    }
  });

  it("lets the environment owner evaluate an experiment that finished before final evaluations", { timeout: 120_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "arena-legacy-"));
    const dbPath = join(root, "arena.db");
    const servers: FastifyInstance[] = [];
    onTestFinished(async () => {
      await Promise.allSettled(servers.map((server) => server.close()));
      rmSync(root, { recursive: true, force: true });
    });
    const db = new ArenaDatabase(dbPath);
    await db.seedBuiltins();
    const legacy = db.createEvalExperiment({
      name: "Legacy", gameVariant: "classic", totalRounds: 1, seedCount: 1, swapSeats: true, concurrency: 1,
      sandboxCpus: 1, timeoutSec: 0, maxTotalCostUsd: 5, finalSeedCount: 4,
      competitors: [{ key: "x", cli: "pi", model: "A" }, { key: "y", cli: "codex", model: "B" }]
    });
    delete legacy.finalSeedCount;
    submitAll(db, legacy);
    db.close();

    const arena = await arenaServer(dbPath);
    servers.push(arena);
    expect((await startFinal(arena, legacy.envId, {})).statusCode).toBe(403);
    const started = await startFinal(arena, legacy.envId);
    expect(started.statusCode).toBe(202);
    expect(started.json().experiment).toMatchObject({ status: "evaluating", finalEvaluation: { trigger: "manual", attempts: 1 } });
    // Old experiments use the default of 8 seeds per pair.
    expect(started.json().experiment.finalEvaluation.seeds).toHaveLength(8);
    // A second click gets the run already under way.
    const again = await startFinal(arena, legacy.envId);
    expect(again.statusCode).toBe(409);
    expect(again.json().experiment).toMatchObject({ status: "evaluating", finalEvaluation: { status: "running" } });
    const { experiment } = await untilStatus(arena, legacy.envId, "completed");
    expect(experiment.finalEvaluation!.results!.lineages.map((l) => l.lineage)).toEqual(["x", "y"]);
    expect(experiment.finalEvaluation!.results!.harnesses).toEqual([]);
    expect((await startFinal(arena, legacy.envId)).json().error).toMatch(/already has its official final evaluation/);
    expect((await startFinal(arena, "0".repeat(64))).statusCode).toBe(404);
  });
});

describe("Final evaluation UI", () => {
  const estimate = (value: number, lo: number, hi: number) => ({ value, lo, hi });
  const results: EvalFinalResults = {
    computedAt: "2026-12-20T00:00:00.000Z", replicates: 2000, seeds: 8, games: 48, btConverged: true,
    strategies: [
      { strategyId: "s2", name: "Pi-A-R2", round: 2, lineage: "a1", harness: "pi / A @ high", rank: 1, wins: 20, draws: 2, losses: 2,
        games: 24, score: estimate(0.8542, 0.8, 0.9), pFirst: 0.875, bt: estimate(1424.4, 1382.2, 1477.9) },
      { strategyId: "s1", name: "Pi-A-R1", round: 1, lineage: "a1", harness: "pi / A @ high", rank: 2, wins: 4, draws: 0, losses: 20,
        games: 24, score: estimate(0.1667, 0.1, 0.2), pFirst: 0.0004, bt: estimate(600, 541, 653) }
    ],
    lineages: [{ lineage: "a1", harness: "pi / A @ high", r1: estimate(0.1667, 0.1, 0.2), gains: [{ round: 2, gain: estimate(0.6875, 0.6, 0.75) }],
      final: estimate(0.8542, 0.8, 0.9), mean: estimate(0.5104, 0.45, 0.55) }],
    harnesses: [{ harness: "pi / A @ high", lineages: 2, mean: { ...estimate(0.51, 0.45, 0.55), n: 2 },
      r1: { ...estimate(0.17, 0.1, 0.2), n: 2 }, gain: { ...estimate(0.69, 0.6, 0.75), n: 1 }, final: { ...estimate(0.85, 0.8, 0.9), n: 1 } }]
  };
  const experiment = {
    id: "eval-1", envId: "e".repeat(64), gameVariant: "classic", status: "completed", totalRounds: 2, finalSeedCount: 8,
    rounds: [1, 2].map((round) => ({ round, tasks: [{ strategyId: `s${round}`, status: "submitted" }] }))
  } as unknown as EvalExperimentRecord;
  const running = {
    status: "running", trigger: "auto", seeds: [1, 2, 3, 4, 5, 6, 7, 8], strategyIds: ["s1", "s2"], tournamentId: "tour-final-1",
    attempts: 2, startedAt: "", finishedAt: null, errorMessage: null
  } as const;
  const render = (props: Parameters<typeof EvalFinalSection>[0]) => renderToStaticMarkup(createElement(EvalFinalSection, props));

  it("shows official scores with intervals, lineage gains and each harness cell's lineage count", () => {
    const html = render({ experiment: { ...experiment, finalEvaluation: { ...running, status: "completed", finishedAt: "", results } } });
    expect(html).toContain("Final evaluation");
    expect(html).toContain("OFFICIAL");
    expect(html).toMatch(/<strong>0\.854<\/strong> <span[^>]*>\[0\.800, 0\.900\]/);
    expect(html).toContain("87.5%");
    expect(html).toContain("&lt;0.1%");
    expect(html).toMatch(/<strong>1424<\/strong> <span[^>]*>\[1382, 1478\]/);
    expect(html).toMatch(/Gain R2<\/th>/);
    expect(html).toMatch(/<strong>\+0\.688<\/strong> <span[^>]*>\[\+0\.600, \+0\.750\]/);
    expect(html).toMatch(/\[0\.450, 0\.550\] n=2/);
    expect(html).toMatch(/\[\+0\.600, \+0\.750\] n=1/);
    expect(html).not.toContain("did not converge");
    expect(html).not.toContain("Run final evaluation");
    const unsure = render({ experiment: { ...experiment, finalEvaluation: { ...running, status: "completed", finishedAt: "",
      results: { ...results, btConverged: false, harnesses: [] } } } });
    expect(unsure).toContain("Some Bradley-Terry fits did not converge");
    expect(unsure).toContain("Harness means need at least two lineages");
  });

  it("shows progress and scoring, and offers run and cancel only to operators", () => {
    const evaluating = { ...experiment, status: "evaluating", finalEvaluation: running } as EvalExperimentRecord;
    const html = render({ experiment: evaluating, tournament: { status: "running", completedMatches: 3, totalMatches: 4 } as TournamentSummary });
    expect(html).toContain("EVALUATING");
    expect(html).toContain("3 of 4 games (75%) · run 2, same seeds");
    expect(html).not.toContain("Cancel final evaluation");
    expect(render({ experiment: evaluating, onCancel: () => undefined })).toMatch(/<button[^>]*>Cancel final evaluation<\/button>/);
    const scoring = render({ experiment: evaluating, tournament: { status: "completed", completedMatches: 4, totalMatches: 4 } as TournamentSummary });
    expect(scoring).toContain("SCORING");
    expect(scoring).toContain("All games are played; scoring them…");

    const onRun = () => undefined;
    const legacy = render({ experiment, onRun });
    expect(legacy).toContain("2 strategies, 16 games");
    expect(legacy).toMatch(/<button[^>]*>Run final evaluation<\/button>/);
    expect(render({ experiment })).not.toContain("Run final evaluation");
    const cancelled = render({ experiment: { ...experiment, finalSeedCount: 4,
      finalEvaluation: { ...running, seeds: [1, 2, 3, 4], status: "cancelled", errorMessage: "Cancelled by the operator." } }, onRun });
    expect(cancelled).toContain("CANCELLED");
    expect(cancelled).toContain("Cancelled by the operator.");
    expect(cancelled).toContain("Fewer than 8 seeds give wide intervals.");
    expect(cancelled).toMatch(/<button[^>]*>Run final evaluation<\/button>/);
    expect(render({ experiment: { ...experiment, status: "running" } })).toBe("");
  });

  it("labels round standings as feedback with the mean score", () => {
    const entry = { strategyId: "s1", name: "Pi-A-R1", iterationRound: 1, rating: 1012, ratingDelta: null, rank: 1,
      wins: 3, draws: 1, losses: 0, winRate: 87.5, score: 0.875, isBuiltin: false } as RatingEntry;
    const tour = { id: "t1", envId: experiment.envId, standings: [entry], completedMatches: 4, totalMatches: 4, status: "completed" } as TournamentSummary;
    const html = renderToStaticMarkup(createElement(EvalRoundStandings, { round: 1, tour, rounds: experiment.rounds, strategies: [] }));
    expect(html).toContain("Round 1 feedback tournament — not official");
    expect(html).toContain(">0.875<");
  });

  it("counts final-evaluation matches in the launch estimate", () => {
    const html = renderToStaticMarkup(createElement(EvalConsole, {
      status: null, executionTarget: "cloud", onTargetChange: () => undefined, onLaunch: async () => undefined
    }));
    // The default matrix: 5 competitors, 3 rounds, 5 feedback seeds and 8 final seeds.
    expect(html).toContain(`Final: ${evalFinalMatches(5, 3, 8)} · Total: ${100 + 450 + 450 + evalFinalMatches(5, 3, 8)} matches`);
    expect(html).toMatch(/<option[^>]*value="8"[^>]*selected[^>]*>8 Seeds/);
  });
});
