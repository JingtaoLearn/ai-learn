import { createPrng } from "../engine/prng.js";
import type {
  EvalEstimate,
  EvalFinalHarness,
  EvalFinalLineage,
  EvalFinalResults,
  EvalFinalStrategy
} from "../shared/types.js";
import { btRating, fitBradleyTerry, rankEntries } from "./rating.js";

/*
 * Official Auto Eval scoring. After the last round, every strategy submitted in any round plays every
 * other one on fresh seeds in both seats. A strategy's score is its mean result (win 1, draw ½, loss 0)
 * against all of them. Intervals come from a bootstrap that resamples whole seeds: every game on a seed,
 * across all pairs and both seats, stays together. A lineage is one competitor's strategies across rounds:
 * its R1 score, each child's score minus its parent's, its last-round score and its mean. Harness means
 * average lineages of the same cli, model and effort and also resample those lineages.
 */

export const FINAL_BOOTSTRAP_REPLICATES = 2000;

/** One final-evaluation game; scoreA is seat a's result. */
export interface FinalGame {
  a: string;
  b: string;
  seed: number;
  scoreA: number;
}

export interface FinalEntrant {
  id: string;
  name: string;
  round: number;
  /** The competitor whose successive rounds form the lineage. */
  lineage: string;
  /** "cli / model @ effort". */
  harness: string;
  parentId: string | null;
}

/** FNV-1a, so the same tournament always gives the same intervals. */
function hashKey(key: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Linear interpolation between order statistics. */
function quantile(sorted: Float64Array, q: number): number {
  if (!sorted.length) return NaN;
  const h = (sorted.length - 1) * q;
  const lo = Math.floor(h);
  return sorted[lo] + (h - lo) * (sorted[Math.min(lo + 1, sorted.length - 1)] - sorted[lo]);
}

const round = (value: number, digits: number) => Number(value.toFixed(digits));

function estimate(value: number, draws: Float64Array, digits: number): EvalEstimate {
  const sorted = draws.filter(Number.isFinite).sort();
  return {
    value: round(value, digits),
    lo: round(quantile(sorted, 0.025), digits),
    hi: round(quantile(sorted, 0.975), digits)
  };
}

const mean = (values: number[]) => values.reduce((sum, v) => sum + v, 0) / values.length;

export function scoreFinalEvaluation(input: {
  /** Seeds the bootstrap; the tournament ID. */
  key: string;
  entrants: FinalEntrant[];
  games: FinalGame[];
  lastRound: number;
  replicates?: number;
}): Omit<EvalFinalResults, "computedAt"> {
  const { entrants, lastRound } = input;
  const n = entrants.length;
  const index = new Map(entrants.map((e, i) => [e.id, i]));
  const games = input.games.filter((g) => index.has(g.a) && index.has(g.b) && g.a !== g.b);
  const seeds = [...new Set(games.map((g) => g.seed))].sort((x, y) => x - y);
  const K = seeds.length;
  const seedIndex = new Map(seeds.map((s, k) => [s, k]));

  // Per seed: each entrant's score total and games, and each pair's games (the Bradley-Terry design).
  const edgeOf = new Map<number, number>();
  const pairI: number[] = [];
  const pairJ: number[] = [];
  for (const g of games) {
    const [i, j] = [index.get(g.a)!, index.get(g.b)!].sort((x, y) => x - y);
    if (!edgeOf.has(i * n + j)) {
      edgeOf.set(i * n + j, pairI.length);
      pairI.push(i);
      pairJ.push(j);
    }
  }
  const E = pairI.length;
  const seedScore = new Float64Array(K * n);
  const seedGames = new Float64Array(K * n);
  const seedPairGames = new Float64Array(K * E);
  const h2hScore = new Float64Array(n * n);
  const h2hGames = new Float64Array(n * n);
  const record = entrants.map(() => ({ wins: 0, draws: 0, losses: 0 }));
  for (const g of games) {
    const i = index.get(g.a)!;
    const j = index.get(g.b)!;
    const k = seedIndex.get(g.seed)!;
    seedScore[k * n + i] += g.scoreA;
    seedScore[k * n + j] += 1 - g.scoreA;
    seedGames[k * n + i]++;
    seedGames[k * n + j]++;
    seedPairGames[k * E + edgeOf.get(Math.min(i, j) * n + Math.max(i, j))!]++;
    h2hScore[i * n + j] += g.scoreA;
    h2hScore[j * n + i] += 1 - g.scoreA;
    h2hGames[i * n + j]++;
    h2hGames[j * n + i]++;
    const [winner, loser] = g.scoreA === 1 ? [i, j] : g.scoreA === 0 ? [j, i] : [-1, -1];
    if (winner < 0) {
      record[i].draws++;
      record[j].draws++;
    } else {
      record[winner].wins++;
      record[loser].losses++;
    }
  }

  // Each entrant's score total and mean score, and each pair's games, counting seed k m[k] times.
  const totals = new Float64Array(n);
  const pairGames = new Float64Array(E);
  const evaluate = (m: ArrayLike<number>, scores: Float64Array) => {
    for (let i = 0; i < n; i++) {
      let score = 0;
      let played = 0;
      for (let k = 0; k < K; k++) {
        if (!m[k]) continue;
        score += m[k] * seedScore[k * n + i];
        played += m[k] * seedGames[k * n + i];
      }
      totals[i] = score;
      scores[i] = played > 0 ? score / played : NaN;
    }
    for (let e = 0; e < E; e++) {
      let played = 0;
      for (let k = 0; k < K; k++) if (m[k]) played += m[k] * seedPairGames[k * E + e];
      pairGames[e] = played;
    }
  };

  const all = new Float64Array(K).fill(1);
  const pointScore = new Float64Array(n);
  evaluate(all, pointScore);
  // The point fit and every replicate start the same way, from each entry's smoothed score.
  const pointFit = fitBradleyTerry({ wins: totals, pairI, pairJ, pairGames });
  let btConverged = pointFit.converged;

  // Lineages ordered by harness, then by first appearance.
  const harnessOrder = [...new Set(entrants.map((e) => e.harness))];
  const lineageKeys = [...new Set(entrants.map((e) => e.lineage))]
    .sort((x, y) => harnessOrder.indexOf(entrants.find((e) => e.lineage === x)!.harness) -
      harnessOrder.indexOf(entrants.find((e) => e.lineage === y)!.harness));
  const rounds = Array.from({ length: Math.max(0, lastRound - 1) }, (_, r) => r + 2);
  const lineages = lineageKeys.map((key) => {
    const members = entrants.map((e, i) => ({ e, i })).filter(({ e }) => e.lineage === key);
    const at = (r: number) => members.find(({ e }) => e.round === r)?.i ?? -1;
    return {
      key,
      harness: members[0].e.harness,
      members: members.map(({ i }) => i),
      r1: at(1),
      final: at(lastRound),
      gains: rounds.map((r) => {
        const child = at(r);
        const parent = child < 0 ? -1 : index.get(entrants[child].parentId ?? "") ?? -1;
        return { round: r, child, parent };
      })
    };
  });
  type LineageStats = { mean: number; r1: number; final: number; gains: number[] };
  const lineageStats = (scores: Float64Array): LineageStats[] => lineages.map((l) => ({
    mean: mean(l.members.map((i) => scores[i])),
    r1: l.r1 < 0 ? NaN : scores[l.r1],
    final: l.final < 0 ? NaN : scores[l.final],
    gains: l.gains.map(({ child, parent }) => (child < 0 || parent < 0 ? NaN : scores[child] - scores[parent]))
  }));
  const pointLineages = lineageStats(pointScore);
  // Each harness column averages the lineages that have it: all have R1 and a mean, only finished ones a final and a gain.
  type Column = "mean" | "r1" | "final" | "gain";
  const COLUMNS: Column[] = ["mean", "r1", "final", "gain"];
  const columnOf = (s: LineageStats, c: Column) => (c === "gain" ? s.final - s.r1 : s[c]);
  const harnesses = harnessOrder
    .map((harness) => {
      const members = lineages.flatMap((l, k) => (l.harness === harness ? [k] : []));
      const sets = Object.fromEntries(COLUMNS.map((c) =>
        [c, members.filter((k) => Number.isFinite(columnOf(pointLineages[k], c)))])) as Record<Column, number[]>;
      return { harness, lineages: members.length, sets };
    })
    .filter((h) => h.lineages >= 2);
  const columnMean = (stats: LineageStats[], picks: number[], c: Column) =>
    picks.length ? mean(picks.map((k) => columnOf(stats[k], c))) : NaN;

  // Bootstrap: resample seeds; for each harness also resample its lineages.
  const B = input.replicates ?? FINAL_BOOTSTRAP_REPLICATES;
  const rng = createPrng(hashKey(input.key));
  const scoreDraws = Array.from({ length: n }, () => new Float64Array(B));
  const btDraws = Array.from({ length: n }, () => new Float64Array(B));
  const firsts = new Float64Array(n);
  const lineageDraws = lineages.map((l) => ({
    mean: new Float64Array(B),
    r1: new Float64Array(B),
    final: new Float64Array(B),
    gains: l.gains.map(() => new Float64Array(B))
  }));
  const harnessDraws = harnesses.map(() =>
    Object.fromEntries(COLUMNS.map((c) => [c, new Float64Array(B)])) as Record<Column, Float64Array>);
  const m = new Float64Array(K);
  const scores = new Float64Array(n);
  for (let b = 0; b < B; b++) {
    m.fill(0);
    for (let k = 0; k < K; k++) m[Math.floor(rng() * K)]++;
    evaluate(m, scores);
    let top = -Infinity;
    for (let i = 0; i < n; i++) if (scores[i] > top) top = scores[i];
    const leaders: number[] = [];
    for (let i = 0; i < n; i++) {
      scoreDraws[i][b] = scores[i];
      if (top - scores[i] <= 1e-12) leaders.push(i);
    }
    for (const i of leaders) firsts[i] += 1 / leaders.length;
    const fit = fitBradleyTerry({ wins: totals, pairI, pairJ, pairGames });
    btConverged &&= fit.converged;
    for (let i = 0; i < n; i++) btDraws[i][b] = btRating(fit.strength[i]);
    const stats = lineageStats(scores);
    stats.forEach((s, k) => {
      lineageDraws[k].mean[b] = s.mean;
      lineageDraws[k].r1[b] = s.r1;
      lineageDraws[k].final[b] = s.final;
      s.gains.forEach((gain, r) => { lineageDraws[k].gains[r][b] = gain; });
    });
    harnesses.forEach((h, k) => {
      for (const c of COLUMNS) {
        const set = h.sets[c];
        const picks = set.map(() => set[Math.floor(rng() * set.length)]);
        harnessDraws[k][c][b] = columnMean(stats, picks, c);
      }
    });
  }

  const ranks = rankEntries(
    pointScore,
    (a, b) => (h2hGames[a * n + b] ? { score: h2hScore[a * n + b], games: h2hGames[a * n + b] } : undefined),
    1e-12
  );
  const strategies: EvalFinalStrategy[] = ranks.map(({ index: i, rank, tied }) => ({
    strategyId: entrants[i].id,
    name: entrants[i].name,
    round: entrants[i].round,
    lineage: entrants[i].lineage,
    harness: entrants[i].harness,
    rank,
    ...(tied ? { tied } : {}),
    ...record[i],
    games: record[i].wins + record[i].draws + record[i].losses,
    score: estimate(pointScore[i], scoreDraws[i], 4),
    pFirst: round(firsts[i] / B, 4),
    bt: estimate(btRating(pointFit.strength[i]), btDraws[i], 1)
  }));

  const optional = (value: number, draws: Float64Array) => (Number.isFinite(value) ? estimate(value, draws, 4) : null);
  const lineageResults: EvalFinalLineage[] = lineages.map((l, k) => ({
    lineage: l.key,
    harness: l.harness,
    r1: optional(pointLineages[k].r1, lineageDraws[k].r1),
    gains: l.gains.map(({ round: r }, g) => ({ round: r, gain: optional(pointLineages[k].gains[g], lineageDraws[k].gains[g]) })),
    final: optional(pointLineages[k].final, lineageDraws[k].final),
    mean: estimate(pointLineages[k].mean, lineageDraws[k].mean, 4)
  }));
  const harnessResults: EvalFinalHarness[] = harnesses.map((h, k) => {
    const cell = (c: Column) => {
      const e = optional(columnMean(pointLineages, h.sets[c], c), harnessDraws[k][c]);
      return e && { ...e, n: h.sets[c].length };
    };
    return { harness: h.harness, lineages: h.lineages, mean: cell("mean")!, r1: cell("r1"), gain: cell("gain"), final: cell("final") };
  });

  return {
    replicates: B,
    seeds: K,
    games: games.length,
    btConverged,
    strategies,
    lineages: lineageResults,
    harnesses: harnessResults
  };
}
