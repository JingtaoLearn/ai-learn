import { createPrng } from "../engine/prng.js";
import type {
  EvalEstimate,
  EvalFinalGroup,
  EvalFinalHarness,
  EvalFinalLineage,
  EvalFinalResults,
  EvalFinalStrategy
} from "../shared/types.js";
import { btRating, fitBradleyTerry, rankEntries } from "./rating.js";

/*
 * Official Auto Eval scoring. Every strategy submitted in any round plays every other one in both seats, each
 * pair on fresh seeds of its own. A strategy's score is its mean result (win 1, draw ½, loss 0) against all of
 * them. Intervals come from a bootstrap of (pair, seed) clusters, both seats of one seed: every replicate
 * resamples each pair's clusters with replacement. A lineage is one competitor's strategies across rounds: its
 * R1 score, each child's score minus its parent's, its last-round score and its mean. Harness means average
 * lineages of the same cli, model and effort and also resample those lineages. When competitors cross models with
 * CLIs, model means (across CLIs) and CLI means (across models) do the same, from a random stream of their own.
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
  /** The harness's parts, for crossed designs: the CLI and "model @ effort". */
  cli: string;
  model: string;
  parentId: string | null;
}

/** FNV-1a, so the same evaluation always gives the same intervals. */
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
  /** Seeds the bootstrap; the evaluation's tournament IDs. */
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

  // Clusters: the games of one pair (i < j) on one seed, holding i's total score, ordered by pair, then seed.
  const clusterAt = new Map<string, number>();
  const found: Array<{ i: number; j: number; seed: number; score: number; games: number }> = [];
  const h2hScore = new Float64Array(n * n);
  const h2hGames = new Float64Array(n * n);
  const record = entrants.map(() => ({ wins: 0, draws: 0, losses: 0 }));
  for (const g of games) {
    const a = index.get(g.a)!;
    const b = index.get(g.b)!;
    const [i, j] = a < b ? [a, b] : [b, a];
    const key = `${i},${j},${g.seed}`;
    let c = clusterAt.get(key);
    if (c === undefined) {
      c = found.length;
      clusterAt.set(key, c);
      found.push({ i, j, seed: g.seed, score: 0, games: 0 });
    }
    found[c].score += a < b ? g.scoreA : 1 - g.scoreA;
    found[c].games++;
    h2hScore[a * n + b] += g.scoreA;
    h2hScore[b * n + a] += 1 - g.scoreA;
    h2hGames[a * n + b]++;
    h2hGames[b * n + a]++;
    const [winner, loser] = g.scoreA === 1 ? [a, b] : g.scoreA === 0 ? [b, a] : [-1, -1];
    if (winner < 0) {
      record[a].draws++;
      record[b].draws++;
    } else {
      record[winner].wins++;
      record[loser].losses++;
    }
  }
  found.sort((x, y) => x.i - y.i || x.j - y.j || x.seed - y.seed);
  const C = found.length;
  const clusterScore = Float64Array.from(found, (c) => c.score);
  const clusterGames = Float64Array.from(found, (c) => c.games);
  // Each pair's clusters are consecutive: they form the Bradley-Terry design's edges.
  const pairI: number[] = [];
  const pairJ: number[] = [];
  const pairStart: number[] = [];
  const pairSize: number[] = [];
  found.forEach((c, k) => {
    const last = pairI.length - 1;
    if (last < 0 || pairI[last] !== c.i || pairJ[last] !== c.j) {
      pairI.push(c.i);
      pairJ.push(c.j);
      pairStart.push(k);
      pairSize.push(0);
    }
    pairSize[pairSize.length - 1]++;
  });
  const E = pairI.length;
  // Resampling k clusters shrinks the variance of a pair's mean by (k − 1)/k; stretching each count's
  // deviation from 1 by sqrt(k / (k − 1)) restores it. A pair with one cluster always keeps it.
  const stretch = pairSize.map((k) => (k > 1 ? Math.sqrt(k / (k - 1)) : 1));

  // Scores weigh cluster c by 1 + stretch·(m[c] − 1); Bradley-Terry takes the raw counts m, which stay non-negative.
  const scoreSum = new Float64Array(n);
  const gameSum = new Float64Array(n);
  const totals = new Float64Array(n);
  const pairGames = new Float64Array(E);
  const evaluate = (m: ArrayLike<number> | null, scores: Float64Array) => {
    scoreSum.fill(0);
    gameSum.fill(0);
    totals.fill(0);
    pairGames.fill(0);
    for (let e = 0; e < E; e++) {
      const i = pairI[e];
      const j = pairJ[e];
      for (let c = pairStart[e]; c < pairStart[e] + pairSize[e]; c++) {
        const count = m ? m[c] : 1;
        const w = 1 + stretch[e] * (count - 1);
        const s = clusterScore[c];
        const g = clusterGames[c];
        scoreSum[i] += w * s;
        scoreSum[j] += w * (g - s);
        gameSum[i] += w * g;
        gameSum[j] += w * g;
        totals[i] += count * s;
        totals[j] += count * (g - s);
        pairGames[e] += count * g;
      }
    }
    for (let i = 0; i < n; i++) scores[i] = gameSum[i] > 0 ? scoreSum[i] / gameSum[i] : NaN;
  };

  const pointScore = new Float64Array(n);
  evaluate(null, pointScore);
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
      cli: members[0].e.cli,
      model: members[0].e.model,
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
  type Lineage = (typeof lineages)[number];
  // Groups by one factor, only when some group spans two or more values of the other: otherwise they repeat the harnesses.
  const crossed = (factor: (l: Lineage) => string, other: (l: Lineage) => string) => {
    const groups = [...new Set(lineages.map(factor))].map((label) => {
      const members = lineages.flatMap((l, k) => (factor(l) === label ? [k] : []));
      const sets = Object.fromEntries(COLUMNS.map((c) =>
        [c, members.filter((k) => Number.isFinite(columnOf(pointLineages[k], c)))])) as Record<Column, number[]>;
      return { label, lineages: members.length, sets, spans: new Set(members.map((k) => other(lineages[k]))).size };
    });
    return groups.length >= 2 && groups.some((g) => g.spans >= 2) ? groups : [];
  };
  const modelGroups = crossed((l) => l.model, (l) => l.cli);
  const cliGroups = crossed((l) => l.cli, (l) => l.model);
  const groups = [...modelGroups, ...cliGroups];

  // Bootstrap: resample each pair's clusters; for each harness also resample its lineages.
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
  const columnDraws = () => Object.fromEntries(COLUMNS.map((c) => [c, new Float64Array(B)])) as Record<Column, Float64Array>;
  const harnessDraws = harnesses.map(columnDraws);
  const groupRng = createPrng(hashKey(`${input.key}|groups`));
  const groupDraws = groups.map(columnDraws);
  const m = new Float64Array(C);
  const scores = new Float64Array(n);
  for (let b = 0; b < B; b++) {
    m.fill(0);
    for (let e = 0; e < E; e++) {
      const k = pairSize[e];
      for (let t = 0; t < k; t++) m[pairStart[e] + Math.floor(rng() * k)]++;
    }
    evaluate(m, scores);
    let top = -Infinity;
    for (let i = 0; i < n; i++) if (scores[i] > top) top = scores[i];
    const leaders: number[] = [];
    for (let i = 0; i < n; i++) {
      scoreDraws[i][b] = scores[i];
      if (top - scores[i] <= 1e-12) leaders.push(i);
    }
    for (const i of leaders) firsts[i] += 1 / leaders.length;
    // Refit on the raw counts, without the stretch: this interval is slightly narrow.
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
    groups.forEach((g, k) => {
      for (const c of COLUMNS) {
        const set = g.sets[c];
        const picks = set.map(() => set[Math.floor(groupRng() * set.length)]);
        groupDraws[k][c][b] = columnMean(stats, picks, c);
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
  const cells = (sets: Record<Column, number[]>, draws: Record<Column, Float64Array>) => {
    const cell = (c: Column) => {
      const e = optional(columnMean(pointLineages, sets[c], c), draws[c]);
      return e && { ...e, n: sets[c].length };
    };
    return { mean: cell("mean")!, r1: cell("r1"), gain: cell("gain"), final: cell("final") };
  };
  const harnessResults: EvalFinalHarness[] = harnesses.map((h, k) =>
    ({ harness: h.harness, lineages: h.lineages, ...cells(h.sets, harnessDraws[k]) }));
  const groupResults = groups.map((g, k): EvalFinalGroup => ({ label: g.label, lineages: g.lineages, ...cells(g.sets, groupDraws[k]) }));

  return {
    replicates: B,
    seeds: new Set(found.map((c) => c.seed)).size,
    clusters: C,
    games: games.length,
    btConverged,
    strategies,
    lineages: lineageResults,
    harnesses: harnessResults,
    ...(groups.length ? { models: groupResults.slice(0, modelGroups.length), clis: groupResults.slice(modelGroups.length) } : {})
  };
}
