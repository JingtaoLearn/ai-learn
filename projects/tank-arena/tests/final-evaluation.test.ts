import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { EvalExperimentRecord, EvalFinalResults, RatingEntry, StrategyRecord, TournamentSummary } from "../src/shared/types";
import { evalFinalMatches } from "../src/shared/evaluation";
import { computeRatings, fitBradleyTerry } from "../src/server/rating.js";
import { scoreFinalEvaluation, type FinalEntrant, type FinalGame } from "../src/server/scoring.js";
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

const seeds = (n: number, f: (seed: number) => number) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [i + 1, f(i + 1)]));

describe("Final evaluation scoring", () => {
  it("scores the mean result with draws as half, ranks a level pair as tied and splits P(#1)", () => {
    const games = [
      ...duel("A", "B", seeds(4, () => 1)),
      ...duel("A", "C", seeds(4, () => 0.5)),
      ...duel("B", "C", seeds(4, () => 0))
    ];
    const out = scoreFinalEvaluation({
      key: "tour-final-x", entrants: ["A", "B", "C"].map((id) => entrant(id, id)), games, lastRound: 1, replicates: 200
    });
    const byId = Object.fromEntries(out.strategies.map((s) => [s.strategyId, s]));
    expect(out).toMatchObject({ replicates: 200, seeds: 4, games: 24 });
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
    const ids = ["P", "Q", "R", "S"];
    const games = ids.flatMap((a, i) => ids.slice(i + 1).flatMap((b, j) =>
      duel(a, b, seeds(8, (seed) => [1, 0.5, 0][(seed * (i + 2) + j) % 3]))));
    const input = { entrants: ids.map((id) => entrant(id, id)), games, lastRound: 1, replicates: 400 };
    const first = scoreFinalEvaluation({ key: "tour-final-1", ...input });
    expect(scoreFinalEvaluation({ key: "tour-final-1", ...input })).toEqual(first);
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

  it("pairs a child's gain with its parent by seed and averages harnesses over at least two lineages", () => {
    // Parent and child both win every game on odd seeds and lose on even ones: their levels swing, their gap does not.
    const games = [
      ...duel("P", "X", seeds(6, (seed) => seed % 2)),
      ...duel("C", "X", seeds(6, (seed) => seed % 2)),
      ...duel("C", "P", seeds(6, () => 0.5)),
      ...duel("Y", "X", seeds(6, () => 0.5)),
      ...duel("Y", "P", seeds(6, () => 0.5)),
      ...duel("Y", "C", seeds(6, () => 0.5))
    ];
    const out = scoreFinalEvaluation({
      key: "tour-final-gain",
      entrants: [
        entrant("P", "a1", 1, null, "pi / A"), entrant("C", "a1", 2, "P", "pi / A"),
        entrant("X", "a2", 1, null, "pi / A"), entrant("Y", "b1", 1, null, "pi / B")
      ],
      games,
      lastRound: 2,
      replicates: 500
    });
    const a1 = out.lineages.find((l) => l.lineage === "a1")!;
    expect(a1.gains).toEqual([{ round: 2, gain: { value: 0, lo: 0, hi: 0 } }]);
    expect(a1.r1!.hi - a1.r1!.lo).toBeGreaterThan(0.1);
    expect(a1.final).toEqual(out.strategies.find((s) => s.strategyId === "C")!.score);
    // a2 stopped after R1: no gain and no final-round score.
    expect(out.lineages.find((l) => l.lineage === "a2")).toMatchObject({ gains: [{ round: 2, gain: null }], final: null });
    expect(out.lineages.map((l) => l.lineage)).toEqual(["a1", "a2", "b1"]);
    expect(out.harnesses.map((h) => [h.harness, h.lineages])).toEqual([["pi / A", 2]]);
    const [pi] = out.harnesses;
    expect(pi.mean.value).toBeCloseTo((a1.mean.value + out.lineages[1].mean.value) / 2, 3);
    expect(pi.mean.lo).toBeLessThan(pi.mean.hi);
  });
});

describe("Bradley-Terry ratings", () => {
  // A chain links each strategy only to its neighbours, like rounds joined by a few carried entries.
  const chain = (n: number) => {
    const wins = new Float64Array(n);
    const pairI: number[] = [];
    const pairJ: number[] = [];
    const pairGames: number[] = [];
    for (let i = 0; i + 1 < n; i++) {
      pairI.push(i);
      pairJ.push(i + 1);
      pairGames.push(4);
      wins[i] += 3;
      wins[i + 1] += 1;
    }
    return { wins, pairI, pairJ, pairGames };
  };

  it("iterates a sparse chain to tolerance where 80 iterations fall short", () => {
    const data = chain(16);
    const fit = fitBradleyTerry(data);
    expect(fit.converged).toBe(true);
    expect(fit.iterations).toBeGreaterThan(80);
    const rough = fitBradleyTerry(data, { maxIterations: 80 }).strength;
    const gap = (s: Float64Array) => 400 * Math.log10(s[0] / s[15]);
    expect(gap(fit.strength) - gap(rough)).toBeGreaterThan(5);
    expect([...fit.strength]).toEqual([...fit.strength].sort((a, b) => b - a));
    // Another sweep moves nothing by more than the tolerance.
    const again = fitBradleyTerry(data, { start: fit.strength, maxIterations: 1 }).strength;
    expect(Math.max(...again.map((s, i) => Math.abs(Math.log(s / fit.strength[i]))))).toBeLessThan(1e-9);
  });

  it("restarts a growing round-robin from the previous strengths", () => {
    const n = 24;
    const data = { wins: new Float64Array(n), pairI: [] as number[], pairJ: [] as number[], pairGames: [] as number[] };
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        data.pairI.push(i);
        data.pairJ.push(j);
        data.pairGames.push(4);
        const won = (i * 7 + j * 3) % 5 < 3 ? 3 : 1;
        data.wins[i] += won;
        data.wins[j] += 4 - won;
      }
    }
    const before = fitBradleyTerry(data);
    data.wins[0] += 1;
    data.pairGames[0] += 1;
    const warm = fitBradleyTerry(data, { start: before.strength });
    const cold = fitBradleyTerry(data);
    expect(warm.converged).toBe(true);
    expect(warm.iterations).toBeLessThan(cold.iterations);
    expect(Math.max(...warm.strength.map((s, i) => Math.abs(Math.log(s / cold.strength[i]))))).toBeLessThan(1e-7);
  });

  const strategy = (id: string): StrategyRecord => ({ id, name: id, version: "1", model: "m", promptVersion: "p",
    iterationRound: 1, parentStrategyId: null, isBuiltin: false } as StrategyRecord);
  const match = (a: string, b: string, winner: string | null, kills = [0, 0]) => ({
    participants: [a, b].map((strategyId, seat) => ({ strategyId, seat, kills: kills[seat], faults: 0 })),
    outcome: winner ? "win" as const : "draw" as const,
    winnerStrategyId: winner
  }) as Parameters<typeof computeRatings>[1] extends Iterable<infer M> ? M : never;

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

const portalToken = "c".repeat(64);
const workerSecret = "final-eval-worker";
const portal = `/api/console/${portalToken}`;
const worker = { authorization: `Bearer ${workerSecret}` };

async function arenaServer(dbPath = ":memory:", restartGraceMs = 0) {
  vi.stubEnv("EVAL_CONSOLE_TOKEN", portalToken);
  vi.stubEnv("COMPUTE_WORKER_TOKEN", workerSecret);
  try {
    return await createServer(dbPath, undefined, { finalEvaluation: { pollMs: 50, restartGraceMs } });
  } finally {
    vi.unstubAllEnvs();
  }
}

const CODES = [
  "function decide() { return { drive: 1, turn: 0, fire: true }; }",
  "function decide() { return { drive: 0, turn: 1, fire: true }; }",
  "function decide(s) { return { drive: 1, turn: 0.4, fire: s.tick % 2 === 0 }; }",
  "function decide() { return { drive: -1, turn: 0.2, fire: true }; }"
];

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
  return { envId: experiment.envId as string, reported: done.json().experiment as EvalExperimentRecord };
}

describe("Final evaluation lifecycle", () => {
  it("evaluates every round's submissions on fresh seeds once the last round ends, without the Runner", { timeout: 120_000 }, async () => {
    const arena = await arenaServer();
    onTestFinished(() => arena.close());
    const { envId, reported } = await finishRounds(arena, {
      totalRounds: 2, seedCount: 1, swapSeats: false, finalSeedCount: 2,
      competitors: [{ key: "a1", cli: "pi", model: "A" }, { key: "a2", cli: "pi", model: "A" }]
    });
    expect(reported.status).toBe("evaluating");
    const fe = reported.finalEvaluation!;
    expect(fe).toMatchObject({ status: "running", trigger: "auto", attempts: 1 });
    const submitted = reported.rounds.flatMap((r) => r.tasks.map((t) => t.strategyId));
    expect([...fe.strategyIds].sort()).toEqual([...submitted].sort());
    expect(new Set(fe.seeds).size).toBe(2);

    // No Runner call happens from here on.
    const { experiment, tournaments } = await untilStatus(arena, envId, "completed");
    const feedbackSeeds = tournaments.filter((t) => t.evalRole === "feedback").flatMap((t) => t.seeds);
    expect(feedbackSeeds).toHaveLength(2);
    expect(fe.seeds.filter((s) => feedbackSeeds.includes(s))).toEqual([]);
    const final = tournaments.find((t) => t.id === fe.tournamentId)!;
    expect(final).toMatchObject({ evalRole: "final", seeds: fe.seeds, swapSeats: true, totalMatches: evalFinalMatches(2, 2, 2) });

    const { results, ...rest } = experiment.finalEvaluation!;
    expect(rest).toMatchObject({ status: "completed", seeds: fe.seeds, errorMessage: null });
    expect(results).toMatchObject({ replicates: 2000, seeds: 2, games: 24 });
    expect(results!.strategies.map((s) => s.round).sort()).toEqual([1, 1, 2, 2]);
    for (const s of results!.strategies) expect(s.score.lo).toBeLessThanOrEqual(s.score.hi);
    expect(results!.lineages.map((l) => [l.lineage, l.gains.length])).toEqual([["a1", 1], ["a2", 1]]);
    expect(results!.harnesses).toMatchObject([{ harness: "pi / A", lineages: 2 }]);
    expect(experiment.finalSeedCount).toBe(2);
    expect((await arena.inject({ method: "POST", url: `/api/env/${envId}/eval/final-evaluation` })).statusCode).toBe(409);
  });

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

  it("keeps waiting while a restart resumes the final tournament from its recorded games", { timeout: 120_000 }, async () => {
    const { boot } = restartable("arena-resume-");
    const first = await boot();
    const { envId, reported } = await finishRounds(first, {
      totalRounds: 1, seedCount: 1, swapSeats: false, finalSeedCount: 2,
      competitors: ["A", "B", "C"].map((model) => ({ cli: "pi", model }))
    });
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
    expect(final.tournament).toMatchObject({ status: "completed", completedMatches: 12 });
    expect(final.matches.map((m: { id: string }) => m.id)).toContain(early);
    expect(experiment.finalEvaluation!.results!.games).toBe(12);
  });

  it("reruns only a final tournament that really failed, on the same seeds", { timeout: 120_000 }, async () => {
    const { dbPath, boot } = restartable("arena-rerun-");
    const first = await boot();
    const { envId, reported } = await finishRounds(first, {
      totalRounds: 1, seedCount: 1, swapSeats: false, finalSeedCount: 2,
      competitors: ["A", "B", "C"].map((model) => ({ cli: "pi", model }))
    });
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
      name: "Legacy", gameVariant: "classic", totalRounds: 2, seedCount: 1, swapSeats: true, concurrency: 1,
      sandboxCpus: 1, timeoutSec: 0, maxTotalCostUsd: 5, finalSeedCount: 2,
      competitors: [{ key: "x", cli: "pi", model: "A" }, { key: "y", cli: "codex", model: "B" }]
    });
    delete legacy.finalSeedCount;
    legacy.rounds.forEach((round, r) => round.tasks.forEach((task, i) => {
      const code = `${CODES[r * 2 + i]}\n// legacy ${task.strategyName}`;
      const parent = r ? legacy.rounds[0].tasks[i].strategyId : null;
      const { record } = db.createStrategy({
        envId: legacy.envId, gameVariant: "classic", name: task.strategyName, model: task.model, author: "AutoEval",
        agentHarness: task.cli, promptVersion: "manual", parentStrategyId: parent, description: "legacy", code,
        validation: { valid: true, codeHash: hashCode(code), byteLength: code.length, stages: [], metrics: { avgTickMs: 0.1 } } as never
      });
      Object.assign(task, { strategyId: record.id, parentStrategyId: parent, status: "submitted" });
    }));
    legacy.status = "completed";
    db.saveEvalExperiment(legacy);
    db.close();

    const arena = await arenaServer(dbPath);
    servers.push(arena);
    const start = () => arena.inject({ method: "POST", url: `/api/env/${legacy.envId}/eval/final-evaluation` });
    const started = await start();
    expect(started.statusCode).toBe(202);
    expect(started.json().experiment).toMatchObject({ status: "evaluating", finalEvaluation: { trigger: "manual", attempts: 1 } });
    // Old experiments use the default of 8 seeds per pair.
    expect(started.json().experiment.finalEvaluation.seeds).toHaveLength(8);
    expect((await start()).statusCode).toBe(409);
    const { experiment } = await untilStatus(arena, legacy.envId, "completed");
    expect(experiment.finalEvaluation!.results!.lineages.map((l) => l.lineage)).toEqual(["x", "y"]);
    expect(experiment.finalEvaluation!.results!.harnesses).toEqual([]);
    expect((await start()).json().error).toMatch(/already has its official final evaluation/);
    expect((await arena.inject({ method: "POST", url: `/api/env/${"0".repeat(64)}/eval/final-evaluation` })).statusCode).toBe(404);
  });
});

describe("Final evaluation UI", () => {
  const estimate = (value: number, lo: number, hi: number) => ({ value, lo, hi });
  const results: EvalFinalResults = {
    computedAt: "2026-12-20T00:00:00.000Z", replicates: 2000, seeds: 8, games: 48,
    strategies: [
      { strategyId: "s2", name: "Pi-A-R2", round: 2, lineage: "a1", harness: "pi / A", rank: 1, wins: 20, draws: 2, losses: 2, games: 24,
        score: estimate(0.8542, 0.8, 0.9), pFirst: 0.875, bt: estimate(1424.4, 1382.2, 1477.9) },
      { strategyId: "s1", name: "Pi-A-R1", round: 1, lineage: "a1", harness: "pi / A", rank: 2, wins: 4, draws: 0, losses: 20, games: 24,
        score: estimate(0.1667, 0.1, 0.2), pFirst: 0.0004, bt: estimate(600, 541, 653) }
    ],
    lineages: [{ lineage: "a1", harness: "pi / A", r1: estimate(0.1667, 0.1, 0.2), gains: [{ round: 2, gain: estimate(0.6875, 0.6, 0.75) }],
      final: estimate(0.8542, 0.8, 0.9), mean: estimate(0.5104, 0.45, 0.55) }],
    harnesses: []
  };
  const experiment = {
    id: "eval-1", envId: "e".repeat(64), gameVariant: "classic", status: "completed", totalRounds: 2, finalSeedCount: 8,
    rounds: [1, 2].map((round) => ({ round, tasks: [{ strategyId: `s${round}`, status: "submitted" }] }))
  } as unknown as EvalExperimentRecord;

  it("shows official scores with intervals, lineage gains and the harness rule", () => {
    const html = renderToStaticMarkup(createElement(EvalFinalSection, {
      experiment: { ...experiment, finalEvaluation: { status: "completed", trigger: "auto", seeds: [1, 2], strategyIds: ["s1", "s2"],
        tournamentId: "tour-final-1", attempts: 1, startedAt: "", finishedAt: "", errorMessage: null, results } }
    }));
    expect(html).toContain("Final evaluation");
    expect(html).toContain("OFFICIAL");
    expect(html).toMatch(/<strong>0\.854<\/strong> <span[^>]*>\[0\.800, 0\.900\]/);
    expect(html).toContain("87.5%");
    expect(html).toContain("&lt;0.1%");
    expect(html).toMatch(/<strong>1424<\/strong> <span[^>]*>\[1382, 1478\]/);
    expect(html).toMatch(/Gain R2<\/th>/);
    expect(html).toMatch(/<strong>\+0\.688<\/strong> <span[^>]*>\[\+0\.600, \+0\.750\]/);
    expect(html).toContain("Harness means need at least two lineages");
    expect(html).not.toContain("Run final evaluation");
  });

  it("shows evaluation progress and offers a run only for a completed experiment without official scores", () => {
    const running = renderToStaticMarkup(createElement(EvalFinalSection, {
      experiment: { ...experiment, status: "evaluating", finalEvaluation: { status: "running", trigger: "auto", seeds: [1, 2],
        strategyIds: ["s1", "s2"], tournamentId: "tour-final-1", attempts: 2, startedAt: "", finishedAt: null, errorMessage: null } },
      tournament: { completedMatches: 3, totalMatches: 4 } as TournamentSummary
    }));
    expect(running).toContain("EVALUATING");
    expect(running).toContain("3 of 4 games (75%) · run 2, same seeds");
    expect(running).not.toContain("Run final evaluation");
    const legacy = renderToStaticMarkup(createElement(EvalFinalSection, { experiment, onRun: () => undefined }));
    expect(legacy).toContain("2 strategies, 16 games");
    expect(legacy).toMatch(/<button[^>]*>Run final evaluation<\/button>/);
    expect(renderToStaticMarkup(createElement(EvalFinalSection, { experiment: { ...experiment, status: "running" } }))).toBe("");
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
