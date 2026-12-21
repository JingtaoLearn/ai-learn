import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type {
  EvalCompetitorSpec, EvalExperimentRecord, EvalFinalGroup, EvalFinalResults, RatingEntry, StrategyRecord, TournamentPair,
  TournamentSummary
} from "../src/shared/types";
import { createPrng } from "../src/engine/prng.js";
import { evalFinalMatches } from "../src/shared/evaluation";
import {
  BT_LIVE_STEPS, BT_PRIOR_GAMES, computeRatings, fitBradleyTerry, RatingAccumulator, type BradleyTerryData
} from "../src/server/rating.js";
import { scoreFinalEvaluation, type FinalEntrant, type FinalGame } from "../src/server/scoring.js";
import {
  completedFinalTournaments, createFinalEvaluator, finalEvaluationIssue, finalScoringJob, runScoringWorker, type FinalScorer
} from "../src/server/finalEvaluation.js";
import { ArenaDatabase } from "../src/server/db.js";
import { createServer } from "../src/server/index.js";
import { executeMatchInProcess } from "../src/sandbox/inProcessRunner.js";
import { hashCode } from "../src/sandbox/validator.js";
import { EvalConsole, EvalRoundStandings } from "../web/src/components/EvalTab";
import { EvalFinalSection } from "../web/src/components/FinalEvaluation";
import { rankLabels } from "../web/src/components/StandingBadges";

const entrant = (id: string, lineage: string, round = 1, parentId: string | null = null, harness = "pi / m"): FinalEntrant => {
  const [cli, model] = harness.split(" / ");
  return { id, name: id, round, lineage, harness, cli, model, parentId };
};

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

  it("adds model and CLI means for a crossed design without moving any other number", () => {
    // Three models by two CLIs, one lineage each, over two rounds.
    const lineages = ["A", "B", "C"].flatMap((model) => ["pi", "codex"].map((cli) => ({ key: `${cli}-${model}`, cli, model: `${model} @ high` })));
    const entrants = lineages.flatMap(({ key, cli, model }) => [1, 2].map((round): FinalEntrant => ({
      id: `${key}-R${round}`, name: `${key}-R${round}`, round, lineage: key, harness: `${cli} / ${model}`, cli, model,
      parentId: round > 1 ? `${key}-R${round - 1}` : null
    })));
    const ids = entrants.map((e) => e.id);
    const games = ids.flatMap((a, i) => ids.slice(i + 1).flatMap((b, j) =>
      duel(a, b, bySeed(3, (seed) => ((i * 5 + j * 3 + seed) % 7 < 4 ? 1 : (i + seed) % 3 ? 0 : 0.5)))));
    const crossed = scoreFinalEvaluation({ key: "tour-final-cross", entrants, games, lastRound: 2, replicates: 300 });
    expect(crossed.models!.map((g) => [g.label, g.lineages])).toEqual([["A @ high", 2], ["B @ high", 2], ["C @ high", 2]]);
    expect(crossed.clis!.map((g) => [g.label, g.lineages])).toEqual([["pi", 3], ["codex", 3]]);
    const lineage = (key: string) => crossed.lineages.find((l) => l.lineage === key)!;
    expect(crossed.models![0].mean.value).toBeCloseTo((lineage("pi-A").mean.value + lineage("codex-A").mean.value) / 2, 3);
    expect(crossed.clis![1].final!.value)
      .toBeCloseTo(["A", "B", "C"].reduce((sum, m) => sum + lineage(`codex-${m}`).final!.value, 0) / 3, 3);
    expect(crossed.clis![1].gain!.value)
      .toBeCloseTo(["A", "B", "C"].reduce((sum, m) => sum + lineage(`codex-${m}`).final!.value - lineage(`codex-${m}`).r1!.value, 0) / 3, 3);
    for (const g of [...crossed.models!, ...crossed.clis!]) expect(g.mean.lo).toBeLessThan(g.mean.hi);
    // The same games without the cross: no groups, and every other number exactly as before.
    const flat = scoreFinalEvaluation({
      key: "tour-final-cross", entrants: entrants.map((e) => ({ ...e, cli: "pi", model: "A @ high" })), games, lastRound: 2, replicates: 300
    });
    expect([flat.models, flat.clis]).toEqual([undefined, undefined]);
    expect([flat.strategies, flat.lineages, flat.harnesses]).toEqual([crossed.strategies, crossed.lineages, crossed.harnesses]);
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

  it("lists entries without games last and unranked instead of at their prior's rating", () => {
    // C lost every game, so N and M, rated by the prior alone, would rank above it.
    const standings = computeRatings(["N", "A", "M", "C"].map(strategy), [match("A", "C", "A"), match("C", "A", "A")]).standings;
    expect(standings.map((s) => [s.strategyId, s.rank, s.games])).toEqual([
      ["A", 1, 2], ["C", 2, 2], ["N", undefined, 0], ["M", undefined, 0]
    ]);
    expect(standings[1].rating).toBeLessThan(standings[2].rating);
    expect(rankLabels(standings)).toEqual(["#1", "#2", "—", "—"]);
    // Nor do they move the scale: the played entries rate exactly as they would alone.
    const alone = computeRatings(["A", "C"].map(strategy), [match("A", "C", "A"), match("C", "A", "A")]).standings;
    expect(standings.slice(0, 2).map((s) => s.rating)).toEqual(alone.map((s) => s.rating));
  });

  it("leaves entries with fewer games than a leaderboard ranks from provisional, after the ranked ones", () => {
    // P's one loss, to the strongest entry, leaves its rating near the prior and above C's.
    const games = [...Array(10)].flatMap(() => [match("A", "C", "A"), match("C", "A", "A")]);
    const input = [...games, match("A", "P", "A")];
    const board = computeRatings(["P", "A", "C"].map(strategy), input, { minRankedGames: 20 }).standings;
    expect(board.map((s) => [s.strategyId, s.rank, s.provisional ?? false, s.games])).toEqual([
      ["A", 1, false, 21], ["C", 2, false, 20], ["P", undefined, true, 1]
    ]);
    expect(board[2].rating).toBeGreaterThan(board[1].rating);
    expect(rankLabels(board)).toEqual(["#1", "#2", "—"]);
    // A tournament ranks every entry that played.
    expect(computeRatings(["P", "A", "C"].map(strategy), input).standings.map((s) => [s.strategyId, s.rank]))
      .toEqual([["A", 1], ["P", 2], ["C", 3]]);
  });
});

const CODES = [
  "function decide() { return { drive: 1, turn: 0, fire: true }; }",
  "function decide() { return { drive: 0, turn: 1, fire: true }; }",
  "function decide(s) { return { drive: 1, turn: 0.4, fire: s.tick % 2 === 0 }; }",
  "function decide() { return { drive: -1, turn: 0.2, fire: true }; }"
];

/** Registers one round's strategies as the Runner would have, skipping the `competitorKey-Rn` tasks in `skip`. */
function submitRound(db: ArenaDatabase, exp: EvalExperimentRecord, round: number, skip: string[] = []) {
  const r = round - 1;
  const rd = exp.rounds[r];
  rd.tasks.forEach((task, i) => {
    if (skip.includes(`${task.competitorKey}-R${rd.round}`)) {
      task.status = "failed";
      return;
    }
    const code = `${CODES[(r * rd.tasks.length + i) % CODES.length]}\n// ${task.strategyName}`;
    const parent = exp.rounds[r - 1]?.tasks.find((t) => t.competitorKey === task.competitorKey)?.strategyId ?? null;
    const { record } = db.createStrategy({
      envId: exp.envId, gameVariant: "classic", name: task.strategyName, model: task.model, author: "AutoEval",
      agentHarness: task.cli, promptVersion: "manual", parentStrategyId: parent, description: "fixture", code,
      validation: { valid: true, codeHash: hashCode(code), byteLength: code.length, stages: [], metrics: { avgTickMs: 0.1 } } as never
    });
    Object.assign(task, { strategyId: record.id, parentStrategyId: parent, status: "submitted" });
  });
  // Submissions are final: a round before the last moves on to its feedback tournament.
  rd.status = rd.round < exp.totalRounds ? "tournament" : "completed";
  db.saveEvalExperiment(exp);
}

/** Every round submitted and the experiment reported complete. */
function submitAll(db: ArenaDatabase, exp: EvalExperimentRecord, skip: string[] = []) {
  for (const rd of exp.rounds) submitRound(db, exp, rd.round, skip);
  exp.rounds.forEach((rd) => { rd.status = "completed"; });
  exp.status = "completed";
  db.saveEvalExperiment(exp);
}

const pairIds = (pairs: TournamentPair[]) => pairs.map(({ a, b }) => [a, b].sort().join(" "));

describe("Final evaluator", () => {
  const scored: Omit<EvalFinalResults, "computedAt"> = {
    replicates: 1, seeds: 4, games: 0, btConverged: true, strategies: [], lineages: [], harnesses: []
  };

  /** An experiment whose stage tournaments a fake coordinator records; tests set their outcome. */
  function fixture(options: {
    competitors?: EvalCompetitorSpec[]; skip?: string[]; score?: FinalScorer; rounds?: number; submit?: boolean
  } = {}) {
    const db = new ArenaDatabase(":memory:");
    const exp = db.createEvalExperiment({
      name: "Unit", gameVariant: "classic", totalRounds: options.rounds ?? 2, feedbackGamesPerStrategy: 10,
      finalGamesPerStrategy: 10, finalSeedsPerPair: 2, swapSeats: true, concurrency: 1, sandboxCpus: 1, sandboxMemoryGb: 3,
      timeoutSec: 0, maxTotalCostUsd: 5,
      competitors: options.competitors ?? [{ key: "x", cli: "pi", model: "A" }, { key: "y", cli: "pi", model: "A" }]
    });
    if (options.submit !== false) submitAll(db, exp, options.skip);
    const setTournament = (id: string, status: TournamentSummary["status"], errorMessage: string | null = null) =>
      db.updateTournament({ ...db.getTournament(id)!, status, errorMessage });
    const coordinator = {
      enqueued: [] as Array<{ id: string; pairs: TournamentPair[]; background: boolean }>,
      cancelled: [] as string[],
      promoted: [] as string[],
      enqueueTournament(input: { id: string; envId?: string; name: string; strategies: StrategyRecord[]; pairs?: TournamentPair[]; background?: boolean }) {
        const now = new Date().toISOString();
        const summary = {
          id: input.id, envId: input.envId, gameVariant: "classic", name: input.name, mode: "1v1",
          strategyIds: input.strategies.map((s) => s.id), seeds: [], swapSeats: true, pairCount: input.pairs?.length,
          background: input.background, status: "queued", totalMatches: 0, completedMatches: 0, errorMessage: null,
          standings: [], matrix: {}, matchIds: [], createdAt: now, updatedAt: now
        } as unknown as TournamentSummary;
        db.saveTournament(summary, input.pairs ?? null);
        coordinator.enqueued.push({ id: input.id, pairs: input.pairs ?? [], background: Boolean(input.background) });
        return summary;
      },
      cancelTournament(id: string, reason: string) {
        coordinator.cancelled.push(id);
        if (db.getTournament(id)) setTournament(id, "failed", reason);
        return null;
      },
      promote(id: string) {
        coordinator.promoted.push(id);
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
    const current = () => db.getEvalExperiment(exp.id)!;
    const stages = () => current().finalEvaluation?.stages ?? [];
    return { db, exp, coordinator, evaluator, setTournament, current, stages };
  }

  it("reruns a failed stage on its pairs and seeds at most three times, and a manual run starts over", async () => {
    const { db, exp, coordinator, evaluator, setTournament, current, stages } = fixture();
    // The environment used seeds 11 and 12 in a feedback tournament and 13 in a manual match.
    const now = new Date().toISOString();
    db.saveTournament({
      id: "tour-feedback", envId: exp.envId, gameVariant: "classic", name: "Feedback", mode: "1v1", strategyIds: [], seeds: [11, 12],
      swapSeats: true, status: "completed", totalMatches: 0, completedMatches: 0, errorMessage: null, standings: [], matrix: {},
      matchIds: [], createdAt: now, updatedAt: now
    } as unknown as TournamentSummary);
    const idle = ["a", "b"].map((id) => ({ id, name: id, code: "function decide(){return {drive:0,turn:0,fire:false}}", codeHash: "idle" }) as StrategyRecord);
    db.saveMatch({ envId: exp.envId, gameVariant: "classic", mode: "1v1", replay: executeMatchInProcess(idle, 13, 2).replay, durationMs: 1 });
    // The draw offers those seeds first, so drawing one again would show.
    const offered = [11, 12, 13, ...Array.from({ length: 12 }, (_, i) => 100 + i)];
    const draw = vi.spyOn(crypto, "randomInt").mockImplementation((() => offered.shift()) as typeof crypto.randomInt);
    let started: EvalExperimentRecord;
    try {
      started = evaluator.finalize(exp);
    } finally {
      draw.mockRestore();
    }
    expect(started).toMatchObject({
      status: "evaluating", finalEvaluation: { status: "running", trigger: "auto", stages: [{ round: 2, pairs: 6, attempts: 1 }] }
    });
    const [{ pairs }] = coordinator.enqueued;
    const seeds = pairs.flatMap((pair) => pair.seeds);
    // Two fresh seeds of its own per pair, none of them a seed the environment already used.
    expect(pairs.map((pair) => pair.seeds.length)).toEqual(Array(6).fill(2));
    expect(seeds).toEqual(Array.from({ length: 12 }, (_, i) => 100 + i));
    for (const attempt of [2, 3]) {
      setTournament(stages()[0].tournamentId, "failed", "Worker lost");
      expect(evaluator.advance(current()).finalEvaluation!.stages).toMatchObject([{ status: "running", attempts: attempt }]);
    }
    expect(new Set(coordinator.enqueued.map((t) => t.id)).size).toBe(3);
    expect(coordinator.enqueued.map((t) => t.pairs)).toEqual(Array(3).fill(pairs));
    setTournament(stages()[0].tournamentId, "failed", "Disk full");
    expect(evaluator.advance(current())).toMatchObject({
      status: "completed",
      finalEvaluation: {
        status: "failed", errorMessage: "The final evaluation tournament failed 3 times: Disk full", stages: [{ status: "failed", attempts: 3 }]
      }
    });
    expect(coordinator.enqueued).toHaveLength(3);

    const retried = evaluator.start(current(), "manual");
    expect(retried.finalEvaluation).toMatchObject({ status: "running", trigger: "manual", errorMessage: null, stages: [{ pairs: 6, attempts: 1 }] });
    expect(coordinator.enqueued[3].pairs.flatMap((pair) => pair.seeds).filter((seed) => seeds.includes(seed))).toEqual([]);
    setTournament(stages()[0].tournamentId, "completed");
    evaluator.advance(current());
    await vi.waitFor(() => expect(current().status).toBe("completed"));
    expect(current().finalEvaluation).toMatchObject({ status: "completed", results: scored, stages: [{ status: "completed", attempts: 1 }] });
  });

  it("plays each round's new pairs in the background once its submissions are final, and the rest after the last round", async () => {
    const score = vi.fn<FinalScorer>(() => Promise.resolve(scored));
    const { db, exp, coordinator, evaluator, setTournament, current, stages } = fixture({ rounds: 3, submit: false, score });
    expect(evaluator.sync(current()).finalEvaluation).toBeUndefined();
    submitRound(db, exp, 1);
    expect(evaluator.sync(current()).finalEvaluation).toMatchObject({ status: "running", trigger: "auto", stages: [{ round: 1, pairs: 1 }] });
    // Repeating it, as every Runner report and poll does, adds nothing.
    evaluator.sync(current());
    expect(coordinator.enqueued).toHaveLength(1);
    // A round still coding adds nothing either.
    const coding = current();
    coding.rounds[1].status = "coding";
    evaluator.sync(coding);
    expect(coordinator.enqueued).toHaveLength(1);
    submitRound(db, current(), 2);
    evaluator.sync(current());
    // R2 against itself and against both R1 strategies.
    expect(stages().map((s) => [s.round, s.pairs])).toEqual([[1, 1], [2, 5]]);
    const [r1, r2] = current().rounds.map((rd) => rd.tasks.map((t) => t.strategyId!));
    expect(pairIds(coordinator.enqueued[1].pairs).sort()).toEqual(
      [[r2[0], r2[1]], ...r2.flatMap((a) => r1.map((b) => [a, b]))].map((p) => p.sort().join(" ")).sort()
    );
    expect(coordinator.enqueued.map((t) => t.background)).toEqual([true, true]);
    expect(current().finalEvaluation!.strategyIds).toHaveLength(4);

    submitRound(db, current(), 3);
    const done = current();
    done.status = "completed";
    const finished = evaluator.finalize(done);
    expect(finished).toMatchObject({ status: "evaluating" });
    expect(stages().map((s) => [s.round, s.pairs])).toEqual([[1, 1], [2, 5], [3, 9]]);
    expect(coordinator.enqueued.map((t) => t.background)).toEqual([true, true, false]);
    expect(coordinator.promoted).toEqual(coordinator.enqueued.map((t) => t.id));
    // Every pair exactly once, each on two seeds of its own.
    const all = coordinator.enqueued.flatMap((t) => t.pairs);
    expect(new Set(pairIds(all)).size).toBe(15);
    expect(all).toHaveLength(15);
    const seeds = all.flatMap((pair) => pair.seeds);
    expect(new Set(seeds).size).toBe(30);
    expect(current().finalEvaluation!.strategyIds).toHaveLength(6);

    // Scoring waits for every stage, then reads all of them.
    for (const stage of stages().slice(0, 2)) setTournament(stage.tournamentId, "completed");
    evaluator.advance(current());
    expect(score).not.toHaveBeenCalled();
    expect(stages().map((s) => s.status)).toEqual(["completed", "completed", "running"]);
    setTournament(stages()[2].tournamentId, "completed");
    evaluator.advance(current());
    await vi.waitFor(() => expect(current().status).toBe("completed"));
    expect(score).toHaveBeenCalledTimes(1);
    expect(score.mock.calls[0][0]).toMatchObject({ tournamentIds: coordinator.enqueued.map((t) => t.id), lastRound: 3 });
  });

  it("reruns a failed background stage on its seeds, recreates one that was never enqueued and lets the last stage cover a lost one", () => {
    const { db, exp, coordinator, evaluator, setTournament, current, stages } = fixture({ rounds: 2, submit: false });
    submitRound(db, exp, 1);
    evaluator.sync(current());
    const [first] = coordinator.enqueued;
    setTournament(first.id, "failed", "Strategy crashed the pool");
    evaluator.sync(current());
    expect(stages()).toMatchObject([{ round: 1, status: "running", attempts: 2 }]);
    expect(coordinator.enqueued[1]).toMatchObject({ pairs: first.pairs, background: true });

    // A stage recorded just before a crash has no tournament: it is created again on fresh seeds.
    const lost = current();
    lost.finalEvaluation!.stages![0].tournamentId = "tour-final-lost";
    db.saveEvalExperiment(lost);
    evaluator.sync(current());
    expect(coordinator.enqueued[2]).toMatchObject({ id: "tour-final-lost", background: true });
    expect(pairIds(coordinator.enqueued[2].pairs)).toEqual(pairIds(first.pairs));

    // At the last round a stage still without a tournament is dropped; the last stage plays its pair too.
    const gone = current();
    gone.finalEvaluation!.stages![0].tournamentId = "tour-final-gone";
    submitRound(db, gone, 2);
    const done = current();
    done.status = "completed";
    evaluator.finalize(done);
    expect(stages().map((s) => [s.round, s.pairs])).toEqual([[2, 6]]);
  });

  it("stops the stages of an experiment that fails or is cancelled before its last round", () => {
    for (const status of ["failed", "cancelled"] as const) {
      const { db, exp, coordinator, evaluator, current } = fixture({ rounds: 3, submit: false });
      submitRound(db, exp, 1);
      evaluator.sync(current());
      const ended = current();
      ended.status = status;
      db.saveEvalExperiment(ended);
      const stopped = status === "failed" ? evaluator.refresh(current()) : evaluator.cancel(current());
      expect(stopped).toMatchObject({
        status,
        finalEvaluation: {
          status: "cancelled", stages: [{ status: "cancelled" }],
          errorMessage: status === "failed" ? "The experiment failed before its last round ended." : "The experiment was cancelled."
        }
      });
      expect(coordinator.cancelled).toEqual(coordinator.enqueued.map((t) => t.id));
      expect(evaluator.sync(current()).finalEvaluation!.stages).toHaveLength(1);
    }
  });

  it("records a scoring failure once and leaves the experiment ready for a new run", async () => {
    const score = vi.fn<FinalScorer>(() => Promise.reject(new Error("worker crashed")));
    const { exp, evaluator, setTournament, current, stages } = fixture({ score });
    evaluator.finalize(exp);
    setTournament(stages()[0].tournamentId, "completed");
    evaluator.advance(current());
    // A poll while scoring runs does not score again.
    evaluator.advance(current());
    await vi.waitFor(() => expect(current().status).toBe("completed"));
    expect(current().finalEvaluation).toMatchObject({ status: "failed", errorMessage: "Scoring failed: worker crashed" });
    expect(current().finalEvaluation!.results).toBeUndefined();
    expect(score).toHaveBeenCalledTimes(1);
  });

  it("scores a completed evaluation again only from cluster results, once at a time, keeping them when scoring fails", async () => {
    let fail = false;
    const score = vi.fn<FinalScorer>(() => (fail ? Promise.reject(new Error("worker crashed")) : Promise.resolve({ ...scored, clusters: 4 })));
    const { exp, evaluator, setTournament, current, stages } = fixture({ score });
    evaluator.finalize(exp);
    expect(await evaluator.rescore(current())).toEqual({ error: "Only a completed final evaluation can be scored again.", status: 409 });
    setTournament(stages()[0].tournamentId, "completed");
    evaluator.advance(current());
    await vi.waitFor(() => expect(current().status).toBe("completed"));
    const first = current().finalEvaluation!.results!;
    const [again, busy] = await Promise.all([evaluator.rescore(current()), evaluator.rescore(current())]);
    expect(busy).toEqual({ error: "This evaluation is being scored.", status: 409 });
    expect("experiment" in again && again.experiment.finalEvaluation!.results).toMatchObject({ ...scored, clusters: 4 });
    expect(score).toHaveBeenCalledTimes(2);
    fail = true;
    expect(await evaluator.rescore(current()))
      .toEqual({ error: "Scoring failed; the stored results are unchanged: worker crashed", status: 500 });
    expect(current().finalEvaluation!.results).toMatchObject({ clusters: 4 });
    // Results from before (pair, seed) clusters keep their numbers.
    const legacy = { ...current(), finalEvaluation: { ...current().finalEvaluation!, results: { ...first, clusters: undefined } } };
    expect(await evaluator.rescore(legacy)).toMatchObject({ status: 409, error: expect.stringMatching(/whole seeds/) });
    expect(score).toHaveBeenCalledTimes(3);
  });

  it("is passed by when claims are recovered", () => {
    const { db, exp, evaluator, current } = fixture();
    evaluator.finalize(exp);
    expect(db.recoverInterruptedEvalExperiments(0)).toBe(0);
    expect(current()).toMatchObject({ status: "evaluating", finalEvaluation: { status: "running" } });
  });

  it("lets leaderboards rate only completed stages, whose pairs are all fully played", () => {
    const record = (fe: Record<string, unknown>) =>
      ({ totalRounds: 2, finalEvaluation: { status: "running", strategyIds: ["a", "b", "c"], ...fe } }) as unknown as EvalExperimentRecord;
    const stage = (round: number, status: string) => ({ round, tournamentId: `tour-final-${round}`, pairs: 1, status, attempts: 1 });
    expect(completedFinalTournaments(record({ stages: [stage(1, "completed"), stage(2, "running")] }))).toEqual(["tour-final-1"]);
    expect(completedFinalTournaments(record({ status: "cancelled", stages: [stage(1, "completed"), stage(2, "cancelled")] })))
      .toEqual(["tour-final-1"]);
    // An evaluation from before stages counts once its single tournament completed.
    expect(completedFinalTournaments(record({ tournamentId: "tour-final-x" }))).toEqual([]);
    expect(completedFinalTournaments(record({ status: "completed", tournamentId: "tour-final-x" }))).toEqual(["tour-final-x"]);
    expect(completedFinalTournaments({ totalRounds: 2 } as EvalExperimentRecord)).toEqual([]);
  });

  it("does not start a final with fewer than two strategies", () => {
    const { db, exp, coordinator, evaluator } = fixture({ skip: ["y-R1", "x-R2", "y-R2"] });
    const issue = "The final evaluation needs at least 2 submitted strategies.";
    expect(finalEvaluationIssue(db, exp)).toBe(issue);
    expect(evaluator.finalize(exp)).toMatchObject({ status: "completed", finalEvaluation: { status: "failed", errorMessage: issue } });
    expect(coordinator.enqueued).toEqual([]);
  });

  it("cancels a running final for good and gives an evaluating experiment without one a run", () => {
    const { coordinator, evaluator, exp, current } = fixture();
    const [{ tournamentId }] = evaluator.finalize(exp).finalEvaluation!.stages!;
    expect(evaluator.cancel(current())).toMatchObject({
      status: "completed",
      finalEvaluation: { status: "cancelled", errorMessage: "Cancelled by the operator.", stages: [{ status: "cancelled" }] }
    });
    expect(coordinator.cancelled).toEqual([tournamentId]);
    evaluator.advance(current());
    expect(coordinator.enqueued).toHaveLength(1);

    const broken = current();
    broken.status = "evaluating";
    delete broken.finalEvaluation;
    expect(evaluator.advance(broken)).toMatchObject({ status: "evaluating", finalEvaluation: { status: "running", stages: [{ attempts: 1 }] } });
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
    evaluator.finalize(exp);
    const job = finalScoringJob(db, current(), ":memory:");
    expect(job.entrants.map((e) => [e.lineage, e.round, e.harness, e.cli, e.model])).toEqual([
      ["x", 1, "pi / A @ high", "pi", "A @ high"], ["x", 2, "pi / A @ high", "pi", "A @ high"], ["y", 1, "pi / A @ high", "pi", "A @ high"],
      ["z", 1, "pi / A @ low", "pi", "A @ low"], ["z", 2, "pi / A @ low", "pi", "A @ low"]
    ]);
    const games = job.entrants.flatMap((a, i) => job.entrants.slice(i + 1).flatMap((b, j) =>
      duel(a.id, b.id, bySeed(4, (seed) => [1, 0.5, 0][(seed + i + 2 * j) % 3]))));
    const out = scoreFinalEvaluation({ key: job.key, entrants: job.entrants, games, lastRound: job.lastRound, replicates: 200 });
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

/** Matches of tournaments, as the owner reads them. */
async function matchesOf(arena: FastifyInstance, envId: string, ids: string[]) {
  const pages = await Promise.all(ids.map((id) => arena.inject(`/api/env/${envId}/tournaments/${id}`)));
  return pages.flatMap((page) => page.json().matches as Array<{ seed: number; participants: Array<{ strategyId: string }> }>);
}

/** Plays every round through the Runner API as the Runner does: only rounds before the last get feedback. */
async function finishRounds(arena: FastifyInstance, payload: Record<string, unknown>) {
  const { experiment } = (await arena.inject({ method: "POST", url: `${portal}/experiments`, payload })).json();
  const claimed: EvalExperimentRecord = (await arena.inject({
    method: "POST", url: "/api/eval/runner/claim", headers: worker, payload: { runnerId: "fixture" }
  })).json().experiment;
  const report = () => arena.inject({
    method: "POST", url: `/api/eval/runner/${experiment.id}/state`, headers: worker, payload: { experiment: claimed }
  });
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
    const last = round.round === claimed.totalRounds;
    round.status = last ? "completed" : "tournament";
    await report();
    if (last) break;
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
  Object.assign(claimed, {
    status: "completed", finalSeedsPerPair: 32, finalGamesPerStrategy: 2000, finalEvaluation: { status: "completed" }
  });
  const done = await report();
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

// 10 final games per strategy against 2 others: 3 seeds per pair, 18 games in all.
const threeModels = { totalRounds: 1, swapSeats: false, feedbackGamesPerStrategy: 10, finalGamesPerStrategy: 10,
  competitors: ["A", "B", "C"].map((model) => ({ cli: "pi", model })) };

describe("Final evaluation lifecycle", () => {
  it("plays round stages during later rounds and the rest after the last, each pair on fresh seeds of its own", { timeout: 120_000 }, async () => {
    const arena = await arenaServer();
    onTestFinished(() => arena.close());
    const { envId, experimentId, claimed, reported } = await finishRounds(arena, {
      totalRounds: 2, swapSeats: false, feedbackGamesPerStrategy: 10, finalGamesPerStrategy: 10,
      competitors: [{ key: "a1", cli: "pi", model: "A" }, { key: "a2", cli: "pi", model: "A" }]
    });
    // 10 games against 3 others: the minimum of 2 seeds per pair.
    expect(reported).toMatchObject({ status: "evaluating", finalSeedsPerPair: 2, finalGamesPerStrategy: 10 });
    const fe = reported.finalEvaluation!;
    expect(fe).toMatchObject({ status: "running", trigger: "auto" });
    // R1's pair ran in the background during R2; the last stage holds the five pairs R2 added.
    expect(fe.stages!.map((s) => [s.round, s.pairs, s.attempts])).toEqual([[1, 1, 1], [2, 5, 1]]);
    // A replayed last report and a Runner's release on shutdown leave the evaluation running.
    for (const route of ["state", "release"]) {
      const res = await arena.inject({
        method: "POST", url: `/api/eval/runner/${experimentId}/${route}`, headers: worker, payload: { experiment: claimed }
      });
      expect(res.json().experiment).toMatchObject({ status: "evaluating", finalEvaluation: { stages: fe.stages } });
    }
    const submitted = reported.rounds.flatMap((r) => r.tasks.map((t) => t.strategyId));
    expect([...fe.strategyIds].sort()).toEqual([...submitted].sort());

    // Only the server's own poll moves it on: the Console list never advances an experiment.
    await vi.waitFor(async () => {
      const { experiments } = (await arena.inject(`${portal}/status`)).json() as { experiments: EvalExperimentRecord[] };
      expect(experiments.find((e) => e.id === experimentId)).toMatchObject({ status: "completed", finalEvaluation: { status: "completed" } });
    }, { timeout: 90_000, interval: 100 });
    const { experiment, tournaments } = await view(arena, envId);
    // Feedback only after R1: 10 games against one rival is 5 seeds, one seat each.
    const feedback = tournaments.filter((t) => t.evalRole === "feedback");
    expect(feedback.map((t) => t.seeds.length)).toEqual([5]);
    const stageIds = fe.stages!.map((s) => s.tournamentId);
    expect(tournaments.filter((t) => t.evalRole === "final").map((t) => [t.id, t.pairCount, t.totalMatches, t.swapSeats]).sort())
      .toEqual([[stageIds[0], 1, 4, true], [stageIds[1], 5, 20, true]].sort());
    const seedsByPair = new Map<string, Set<number>>();
    for (const m of await matchesOf(arena, envId, stageIds)) {
      const key = m.participants.map((p) => p.strategyId).sort().join(" ");
      seedsByPair.set(key, (seedsByPair.get(key) ?? new Set()).add(m.seed));
    }
    expect(seedsByPair.size).toBe(6);
    const finalSeeds = [...seedsByPair.values()].flatMap((seeds) => [...seeds]);
    expect([...seedsByPair.values()].map((seeds) => seeds.size)).toEqual(Array(6).fill(2));
    expect(new Set(finalSeeds).size).toBe(12);
    expect(finalSeeds.filter((seed) => feedback[0].seeds.includes(seed))).toEqual([]);

    const { results, ...rest } = experiment.finalEvaluation!;
    expect(rest).toMatchObject({ status: "completed", errorMessage: null, stages: fe.stages!.map((s) => ({ ...s, status: "completed" })) });
    expect(results).toMatchObject({ replicates: 2000, seeds: 12, clusters: 12, games: 24, btConverged: true });
    expect(results!.strategies.map((s) => [s.round, s.harness]).sort()).toEqual([
      [1, "pi / A @ high"], [1, "pi / A @ high"], [2, "pi / A @ high"], [2, "pi / A @ high"]
    ]);
    for (const s of results!.strategies) expect(s.score.lo).toBeLessThanOrEqual(s.score.hi);
    expect(results!.lineages.map((l) => [l.lineage, l.gains.length])).toEqual([["a1", 1], ["a2", 1]]);
    expect(results!.harnesses).toMatchObject([{ harness: "pi / A @ high", lineages: 2 }]);
    // Only an operator may ask again, and this experiment already has its score.
    expect((await startFinal(arena, envId, {})).statusCode).toBe(403);
    expect((await startFinal(arena, envId)).json()).toMatchObject({ error: "This experiment already has its official final evaluation." });

    // The leaderboard rates the final evaluation alone by default and, like a tournament, ranks all who played it.
    const board = async (query = "") => (await arena.inject(`/api/env/${envId}/games/classic/leaderboard${query}`)).json() as {
      scope: string; scopes: string[]; minRankedGames: number; totalMatches: number; standings: RatingEntry[];
    };
    const final = await board();
    expect(final).toMatchObject({ scope: "final", scopes: ["final", "all"], minRankedGames: 1, totalMatches: 24 });
    const ranked = final.standings.filter((r) => r.rank !== undefined);
    expect(ranked.map((r) => r.strategyId).sort()).toEqual([...submitted].sort());
    // Every pair played alike, so Bradley-Terry keeps the official ranks, ties included.
    const ranks = (rows: Array<{ strategyId: string; rank?: number; tied?: boolean }>) =>
      rows.map((r) => `${r.strategyId} ${r.rank} ${r.tied ?? false}`).sort();
    expect(ranks(ranked)).toEqual(ranks(results!.strategies));
    // Every game adds the feedback tournament, where nobody here reaches the games a rank needs.
    const all = await board("?games=all");
    expect(all).toMatchObject({ scope: "all", scopes: ["final", "all"], minRankedGames: 20 });
    expect(all.totalMatches).toBeGreaterThan(24);
    expect(all.standings.filter((r) => r.games > 0).every((r) => r.provisional && r.rank === undefined)).toBe(true);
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

    // Neither a progress report nor handing the claim back can size or record the official evaluation.
    const forged = { finalSeedsPerPair: 32, finalGamesPerStrategy: 2000, feedbackGamesPerStrategy: 200, finalEvaluation: { status: "completed" } };
    const reported = await arena.inject({
      method: "POST", url: `/api/eval/runner/${experiment.id}/state`, headers: worker, payload: { experiment: { ...claimed, ...forged } }
    });
    expect(reported.json().experiment).toMatchObject({ status: "running", finalSeedsPerPair: 3, feedbackGamesPerStrategy: 10 });
    const released = await arena.inject({
      method: "POST", url: `/api/eval/runner/${experiment.id}/release`, headers: worker, payload: { experiment: { ...claimed, ...forged } }
    });
    expect(released.json().experiment).toMatchObject({ status: "queued", finalSeedsPerPair: 3, finalGamesPerStrategy: 10 });
    expect((await view(arena, experiment.envId)).experiment).toMatchObject({ status: "queued", finalSeedsPerPair: 3 });
    expect((await view(arena, experiment.envId)).experiment.finalEvaluation).toBeUndefined();
  });

  it("refuses game targets outside their ranges and a final of more games than the limit", async () => {
    const arena = await arenaServer();
    onTestFinished(() => arena.close());
    const create = (payload: Record<string, unknown>) => arena.inject({ method: "POST", url: `${portal}/experiments`, payload });
    const competitors = Array.from({ length: 24 }, (_, i) => ({ key: `c${i}`, cli: "pi", model: "A" }));
    expect((await create({ ...threeModels, finalGamesPerStrategy: 5 })).json())
      .toMatchObject({ error: "Final games per strategy must be a whole number from 10 to 2000." });
    expect((await create({ ...threeModels, feedbackGamesPerStrategy: 60.5 })).json())
      .toMatchObject({ error: "Feedback games per strategy must be a whole number from 10 to 200." });
    // 120 strategies: 2000 games against 119 others is 9 seeds per pair, both seats.
    const big = await create({ totalRounds: 5, competitors, finalGamesPerStrategy: 2000 });
    expect(big.statusCode).toBe(400);
    expect(big.json().error).toBe(
      "The final evaluation would play 128,520 games; the limit is 100,000. Choose fewer final games per strategy, rounds or competitors."
    );
    // The default 240 needs only the minimum of 2 seeds per pair.
    const fits = await create({ totalRounds: 5, competitors });
    expect(fits.statusCode).toBe(201);
    expect(fits.json().experiment).toMatchObject({ feedbackGamesPerStrategy: 60, finalGamesPerStrategy: 240, finalSeedsPerPair: 2 });
  });

  it("refuses a pause, stops the final on cancel and runs it again on request", { timeout: 120_000 }, async () => {
    const arena = await arenaServer();
    onTestFinished(() => arena.close());
    const { envId, reported } = await finishRounds(arena, threeModels);
    // One round: no feedback tournament, and one stage with every pair.
    expect(reported.finalEvaluation!.stages).toMatchObject([{ round: 1, pairs: 3 }]);
    const cancelledId = reported.finalEvaluation!.stages![0].tournamentId;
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
    const rescore = (headers: Record<string, string> = owner) =>
      arena.inject({ method: "POST", url: `/api/env/${envId}/eval/final-evaluation/rescore`, headers });
    expect((await rescore()).json()).toEqual({ error: "Only a completed final evaluation can be scored again." });

    const restarted = await startFinal(arena, envId);
    expect(restarted.statusCode).toBe(202);
    const fe = restarted.json().experiment.finalEvaluation;
    expect(fe).toMatchObject({ status: "running", trigger: "manual", stages: [{ pairs: 3, attempts: 1 }] });
    expect(fe.stages[0].tournamentId).not.toBe(cancelledId);
    const { experiment, tournaments } = await untilStatus(arena, envId, "completed");
    expect(experiment.finalEvaluation).toMatchObject({ status: "completed", stages: [{ tournamentId: fe.stages[0].tournamentId }] });
    expect(experiment.finalEvaluation!.results!.games).toBe(18);
    expect(tournaments.filter((t) => t.evalRole === "feedback")).toEqual([]);
    // The rerun drew new seeds, and the cancelled tournament recorded nothing more.
    const before = new Set((await matchesOf(arena, envId, [cancelledId])).map((m) => m.seed));
    expect((await matchesOf(arena, envId, [fe.stages[0].tournamentId])).filter((m) => before.has(m.seed))).toEqual([]);
    expect((await tournament()).completedMatches).toBe(stopped.completedMatches);
    // Scoring again from the recorded games reproduces every number, and only an operator may ask.
    expect((await rescore({})).statusCode).toBe(403);
    const again = await rescore();
    expect(again.statusCode).toBe(200);
    const { computedAt, ...stored } = experiment.finalEvaluation!.results!;
    const { computedAt: rescoredAt, ...rescored } = again.json().experiment.finalEvaluation.results as EvalFinalResults;
    expect(rescored).toEqual(stored);
    expect(Date.parse(rescoredAt)).toBeGreaterThanOrEqual(Date.parse(computedAt));
    expect((await view(arena, envId)).experiment.finalEvaluation!.results!.computedAt).toBe(rescoredAt);
  });

  it("keeps waiting while a restart resumes the final tournament from its recorded games", { timeout: 120_000 }, async () => {
    const { boot } = restartable("arena-resume-");
    const first = await boot();
    const { envId, reported } = await finishRounds(first, threeModels);
    const finalId = reported.finalEvaluation!.stages![0].tournamentId;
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
    expect(experiment.finalEvaluation).toMatchObject({ status: "completed", stages: [{ attempts: 1, tournamentId: finalId }] });
    expect(tournaments.filter((t) => t.evalRole === "final").map((t) => t.id)).toEqual([finalId]);
    const final = (await second.inject(`/api/env/${envId}/tournaments/${finalId}`)).json();
    expect(final.tournament).toMatchObject({ status: "completed", completedMatches: 18, pairCount: 3 });
    expect(final.matches.map((m: { id: string }) => m.id)).toContain(early);
    expect(experiment.finalEvaluation!.results!.games).toBe(18);
  });

  it("reruns only a final tournament that really failed, on the same pairs and seeds", { timeout: 120_000 }, async () => {
    const { dbPath, boot } = restartable("arena-rerun-");
    const first = await boot();
    const { envId, reported } = await finishRounds(first, threeModels);
    const failedId = reported.finalEvaluation!.stages![0].tournamentId;
    await first.close();
    // The run failed before the restart, so the coordinator leaves it alone.
    const raw = new DatabaseSync(dbPath);
    raw.prepare(`UPDATE tournaments SET status = 'failed',
      summary_json = json_set(summary_json, '$.status', 'failed', '$.errorMessage', 'Disk full') WHERE id = ?`).run(failedId);
    raw.close();

    const waiting = await boot(60_000);
    // Remote workers get a grace period to reconnect before a rerun is routed.
    expect((await view(waiting, envId)).experiment.finalEvaluation)
      .toMatchObject({ status: "running", stages: [{ attempts: 1, status: "running", tournamentId: failedId }] });
    await waiting.close();

    const second = await boot();
    const { experiment, tournaments } = await untilStatus(second, envId, "completed");
    const [stage] = experiment.finalEvaluation!.stages!;
    expect(stage).toMatchObject({ status: "completed", attempts: 2 });
    expect(stage.tournamentId).not.toBe(failedId);
    expect(tournaments.find((t) => t.id === failedId)).toMatchObject({ status: "failed", evalRole: "final" });
    expect(experiment.finalEvaluation!.results!.strategies).toHaveLength(3);
    const stored = new ArenaDatabase(dbPath, { readOnly: true });
    try {
      expect(stored.getTournamentPairs(stage.tournamentId)).toEqual(stored.getTournamentPairs(failedId));
    } finally {
      stored.close();
    }
  });

  it("scores a stored final in the compiled worker exactly as the server did", { timeout: 120_000 }, async () => {
    const { dbPath, boot } = restartable("arena-worker-");
    const arena = await boot();
    const { envId } = await finishRounds(arena, { ...threeModels, totalRounds: 2 });
    const { experiment } = await untilStatus(arena, envId, "completed");
    expect(experiment.finalEvaluation!.stages).toHaveLength(2);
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
      name: "Legacy", gameVariant: "classic", totalRounds: 1, feedbackGamesPerStrategy: 10, finalGamesPerStrategy: 10,
      finalSeedsPerPair: 2, swapSeats: true, concurrency: 1, sandboxCpus: 1, sandboxMemoryGb: 3, timeoutSec: 0, maxTotalCostUsd: 5,
      competitors: [{ key: "x", cli: "pi", model: "A" }, { key: "y", cli: "codex", model: "B" }]
    });
    // Stored before game targets and final evaluations: a feedback seed count and nothing else.
    delete legacy.feedbackGamesPerStrategy;
    delete legacy.finalGamesPerStrategy;
    delete legacy.finalSeedsPerPair;
    legacy.seedCount = 1;
    submitAll(db, legacy);
    db.close();

    const arena = await arenaServer(dbPath);
    servers.push(arena);
    expect((await startFinal(arena, legacy.envId, {})).statusCode).toBe(403);
    const started = await startFinal(arena, legacy.envId);
    expect(started.statusCode).toBe(202);
    expect(started.json().experiment).toMatchObject({ status: "evaluating", finalEvaluation: { trigger: "manual", stages: [{ pairs: 1, attempts: 1 }] } });
    // Old experiments use the default of 8 seeds per pair.
    const stageId = started.json().experiment.finalEvaluation.stages[0].tournamentId;
    expect((await arena.inject(`/api/env/${legacy.envId}/tournaments/${stageId}?matches=0`)).json().tournament)
      .toMatchObject({ pairCount: 1, totalMatches: 16 });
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
    rounds: [1, 2].map((round) => ({
      round, tasks: [{ competitorKey: "a1", strategyId: `s${round}`, status: "submitted", durationSec: 3600, costUsd: 1.25 }]
    }))
  } as unknown as EvalExperimentRecord;
  const running = {
    status: "running", trigger: "auto", seeds: [1, 2, 3, 4, 5, 6, 7, 8], strategyIds: ["s1", "s2"], tournamentId: "tour-final-1",
    attempts: 2, startedAt: "", finishedAt: null, errorMessage: null
  } as const;
  const render = (props: Parameters<typeof EvalFinalSection>[0]) => renderToStaticMarkup(createElement(EvalFinalSection, props));

  it("leads with each competitor's start, gains, final, time and cost, then group means, then every strategy", () => {
    const group = (label: string, final: number): EvalFinalGroup => ({
      label, lineages: 2, mean: { ...estimate(final - 0.1, final - 0.2, final), n: 2 }, r1: null, gain: null,
      final: { ...estimate(final, final - 0.05, final + 0.05), n: 2 }
    });
    const grouped = { ...results, models: [group("B @ high", 0.4), group("A @ high", 0.7)], clis: [group("pi", 0.55), group("codex", 0.6)] };
    const html = render({ experiment: { ...experiment, finalEvaluation: { ...running, status: "completed", finishedAt: "", results: grouped } } });
    const order = ["Competitors", "By model", "By CLI", "By harness", "All 2 strategies"].map((title) => html.indexOf(title));
    expect(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1]))).toBe(true);
    expect(html).toMatch(/<details class="final-details"><summary>All 2 strategies/);
    // Time and cost add up the competitor's rounds.
    expect(html).toMatch(/<td class="mono">2h<\/td><td class="mono">\$(<!-- -->)?2\.50<\/td>/);
    // Group means come best final first.
    expect(html.indexOf(">A @ high<")).toBeLessThan(html.indexOf(">B @ high<"));
    expect(html.indexOf(">codex<")).toBeLessThan(html.indexOf(">pi<"));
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
    // Results scored before (pair, seed) clusters resampled whole seeds.
    expect(html).toContain("bootstrap resamples of whole seeds");
    expect(render({ experiment: { ...experiment, finalEvaluation: { ...running, status: "completed", finishedAt: "", results: { ...results, clusters: 16 } } } }))
      .toContain("bootstrap resamples of each pair&#x27;s seeds");
    const unsure = render({ experiment: { ...experiment, finalEvaluation: { ...running, status: "completed", finishedAt: "",
      results: { ...results, btConverged: false, harnesses: [] } } } });
    expect(unsure).toContain("Some Bradley-Terry fits did not converge");
    expect(unsure).not.toContain("By harness");
  });

  it("shows progress and scoring, and offers run and cancel only to operators", () => {
    const evaluating = { ...experiment, status: "evaluating", finalEvaluation: running } as EvalExperimentRecord;
    const tour = (status: TournamentSummary["status"], completedMatches: number) =>
      [{ id: "tour-final-1", status, completedMatches, totalMatches: 4 } as TournamentSummary];
    const html = render({ experiment: evaluating, tournaments: tour("running", 3) });
    expect(html).toContain("EVALUATING");
    expect(html).toContain("3 of 4 games (75%) · run 2, same seeds");
    expect(html).not.toContain("Cancel final evaluation");
    expect(render({ experiment: evaluating, onCancel: () => undefined })).toMatch(/<button[^>]*>Cancel final evaluation<\/button>/);
    const scoring = render({ experiment: evaluating, tournaments: tour("completed", 4) });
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
    expect(cancelled).toMatch(/<button[^>]*>Run final evaluation<\/button>/);
    expect(render({ experiment: { ...experiment, status: "running" } })).toBe("");
  });

  it("shows each stage's progress, in the background during rounds, and offers cancel only once the last round ended", () => {
    const stage = (round: number, tournamentId: string, pairs: number) => ({ round, tournamentId, pairs, status: "running" as const, attempts: 1 });
    const staged = {
      ...experiment, status: "running", competitors: [{ key: "a" }, { key: "b" }], finalSeedsPerPair: 2,
      finalEvaluation: { status: "running", trigger: "auto", strategyIds: ["s1"], stages: [stage(1, "tour-final-a", 1)], startedAt: "", finishedAt: null, errorMessage: null }
    } as unknown as EvalExperimentRecord;
    const a = { id: "tour-final-a", status: "running", background: true, completedMatches: 1, totalMatches: 4 } as TournamentSummary;
    const during = render({ experiment: staged, tournaments: [a], onCancel: () => undefined });
    expect(during).toContain("DURING ROUNDS");
    expect(during).toContain("Running in the background during later rounds: 1 of 4 games (25%).");
    // Two competitors over two rounds at 2 seeds per pair: R1's pair while R2 codes, R2's five pairs after it.
    expect(during).toContain("Planned: 4 games run in the background while later rounds code, 20 after the last round.");
    expect(during).toContain("each pair on 2 fresh seeds of its own (4 strategies, 24 games)");
    expect(during).not.toContain("Cancel final evaluation");

    const fe = { ...staged.finalEvaluation!, strategyIds: ["s1", "s2", "s3", "s4"], stages: [stage(1, "tour-final-a", 1), stage(2, "tour-final-b", 5)] };
    const b = { id: "tour-final-b", status: "running", completedMatches: 5, totalMatches: 20 } as TournamentSummary;
    const after = render({ experiment: { ...staged, status: "evaluating", finalEvaluation: fe }, tournaments: [{ ...a, background: false }, b], onCancel: () => undefined });
    expect(after).toContain("Running on the server, no Runner needed: 6 of 24 games (25%).");
    expect(after).toMatch(/<td><a[^>]*>R1 pairs<\/a><\/td><td class="mono">1<\/td><td class="mono">1\/4<\/td><td class="mono">running<\/td>/);
    expect(after).toMatch(/<td><a[^>]*>Remaining pairs<\/a><\/td><td class="mono">5<\/td><td class="mono">5\/20<\/td>/);
    expect(after).toMatch(/<button[^>]*>Cancel final evaluation<\/button>/);
  });

  it("labels round standings as feedback with the mean score", () => {
    const entry = { strategyId: "s1", name: "Pi-A-R1", iterationRound: 1, rating: 1012, ratingDelta: null, rank: 1,
      wins: 3, draws: 1, losses: 0, games: 4, winRate: 87.5, score: 0.875, isBuiltin: false } as RatingEntry;
    const tour = { id: "t1", envId: experiment.envId, standings: [entry], completedMatches: 4, totalMatches: 4, status: "completed" } as TournamentSummary;
    const html = renderToStaticMarkup(createElement(EvalRoundStandings, { round: 1, tour, rounds: experiment.rounds, strategies: [] }));
    expect(html).toContain("Round 1 feedback tournament — not official");
    expect(html).toContain(">0.875<");
  });

  it("counts final-evaluation games in the launch estimate", () => {
    const html = renderToStaticMarkup(createElement(EvalConsole, {
      status: null, executionTarget: "cloud", onTargetChange: () => undefined, onLaunch: async () => undefined
    }));
    // The default matrix: 5 competitors over 3 rounds, 240 final games against 14 others.
    expect(html).toContain(`Final: 9 fresh seeds per pair, ${evalFinalMatches(5, 3, 9)} games`);
    expect(html).toMatch(/<option[^>]*value="240"[^>]*selected[^>]*>240 games/);
  });
});
