import type { HeadToHeadCell, MatchSummary, RatingEntry, StrategyRecord } from "../shared/types.js";

type RatedMatchInput = Pick<MatchSummary, "participants" | "outcome" | "winnerStrategyId">;

/** Legacy self-play (a strategy ID in two seats) stays watchable but never counts toward ratings or analysis. */
export function isRatedMatch(m: Pick<MatchSummary, "participants">): boolean {
  return new Set(m.participants.map((p) => p.strategyId)).size === m.participants.length;
}

/**
 * Head-to-head results: a winner beats each other participant and every pair draws in a draw.
 * Non-winners of a decided free-for-all are not compared with each other.
 */
export function pairwiseResults(m: RatedMatchInput): Array<{ a: string; b: string; scoreA: 0 | 0.5 | 1 }> {
  const out: Array<{ a: string; b: string; scoreA: 0 | 0.5 | 1 }> = [];
  const winner = m.outcome === "win" ? m.winnerStrategyId : null;
  for (let i = 0; i < m.participants.length; i++) {
    for (let j = i + 1; j < m.participants.length; j++) {
      const a = m.participants[i].strategyId;
      const b = m.participants[j].strategyId;
      if (!winner) {
        out.push({ a, b, scoreA: 0.5 }, { a: b, b: a, scoreA: 0.5 });
      } else if (a === winner || b === winner) {
        out.push({ a, b, scoreA: a === winner ? 1 : 0 }, { a: b, b: a, scoreA: b === winner ? 1 : 0 });
      }
    }
  }
  return out;
}

/**
 * Across differing schedules, a leaderboard ranks an entry from this many games, a full pairing of a 10-seed
 * tournament; fewer leave its rating near the prior.
 */
export const LEADERBOARD_MIN_GAMES = 20;

/** Virtual games against an anchor at strength 1 (half won, half lost) keep unbeaten and winless entries finite. */
export const BT_PRIOR_GAMES = 0.25;
export const BT_TOLERANCE = 1e-9;
/** Newton steps: each solves the whole system, so a fit needs a handful even when an entry never loses. */
export const BT_MAX_STEPS = 100;
/** Steps per live progress write; each write starts from the last fit, so successive writes converge. */
export const BT_LIVE_STEPS = 3;

/** Entries' total scores (win 1, draw ½) and the games of each unordered pair that met. */
export interface BradleyTerryData {
  wins: ArrayLike<number>;
  pairI: ArrayLike<number>;
  pairJ: ArrayLike<number>;
  pairGames: ArrayLike<number>;
}

const sigmoid = (x: number) => (x >= 0 ? 1 / (1 + Math.exp(-x)) : Math.exp(x) / (1 + Math.exp(x)));
// log(e^a + e^b) without overflow.
const logAddExp = (a: number, b: number) => Math.max(a, b) + Math.log1p(Math.exp(-Math.abs(a - b)));

/**
 * Bradley-Terry log-strengths θ that maximize
 *   Σ_i (W_i + p/2)·θ_i − Σ_pairs g_ij·log(e^θi + e^θj) − p·Σ_i log(e^θi + 1),
 * where W_i is entry i's total score, g_ij the games of a pair and p = BT_PRIOR_GAMES: every entry also
 * plays p virtual games against an anchor at θ = 0 and wins half of them. Newton steps with backtracking
 * stop once no θ moves by more than the tolerance. Without a start, each entry begins at the log-odds of
 * its smoothed score. `strength` is e^θ scaled to geometric mean 1 over the entries with games.
 */
export function fitBradleyTerry(
  data: BradleyTerryData,
  options: { start?: ArrayLike<number>; tolerance?: number; maxSteps?: number } = {}
): { logStrength: Float64Array; strength: Float64Array; iterations: number; converged: boolean } {
  const { wins, pairI, pairJ, pairGames } = data;
  const n = wins.length;
  const p = BT_PRIOR_GAMES;
  const tolerance = options.tolerance ?? BT_TOLERANCE;
  const maxSteps = options.maxSteps ?? BT_MAX_STEPS;
  const theta = options.start ? Float64Array.from(options.start) : new Float64Array(n);
  if (!options.start) {
    const games = new Float64Array(n);
    for (let e = 0; e < pairI.length; e++) {
      games[pairI[e]] += pairGames[e];
      games[pairJ[e]] += pairGames[e];
    }
    for (let i = 0; i < n; i++) theta[i] = Math.log((wins[i] + p / 2) / (games[i] - wins[i] + p / 2));
  }
  const objective = (t: Float64Array) => {
    let value = 0;
    for (let i = 0; i < n; i++) value += (wins[i] + p / 2) * t[i] - p * logAddExp(t[i], 0);
    for (let e = 0; e < pairI.length; e++) value -= pairGames[e] * logAddExp(t[pairI[e]], t[pairJ[e]]);
    return value;
  };
  const grad = new Float64Array(n);
  const hess = new Float64Array(n * n);
  const step = new Float64Array(n);
  const next = new Float64Array(n);
  let current = objective(theta);
  let converged = false;
  let iterations = 0;
  while (iterations < maxSteps && !converged) {
    iterations++;
    // The gradient and the negative Hessian, which the prior keeps strictly diagonally dominant.
    hess.fill(0);
    for (let i = 0; i < n; i++) {
      const s = sigmoid(theta[i]);
      grad[i] = wins[i] + p / 2 - p * s;
      hess[i * n + i] = p * s * (1 - s);
    }
    for (let e = 0; e < pairI.length; e++) {
      const i = pairI[e];
      const j = pairJ[e];
      const win = sigmoid(theta[i] - theta[j]);
      const w = pairGames[e] * win * (1 - win);
      grad[i] -= pairGames[e] * win;
      grad[j] -= pairGames[e] * (1 - win);
      hess[i * n + i] += w;
      hess[j * n + j] += w;
      hess[i * n + j] -= w;
      hess[j * n + i] -= w;
    }
    // Cholesky factor in place, then solve for the Newton step.
    for (let j = 0; j < n; j++) {
      let d = hess[j * n + j];
      for (let k = 0; k < j; k++) d -= hess[j * n + k] * hess[j * n + k];
      d = Math.sqrt(Math.max(d, 1e-300));
      hess[j * n + j] = d;
      for (let i = j + 1; i < n; i++) {
        let v = hess[i * n + j];
        for (let k = 0; k < j; k++) v -= hess[i * n + k] * hess[j * n + k];
        hess[i * n + j] = v / d;
      }
    }
    for (let i = 0; i < n; i++) {
      let v = grad[i];
      for (let k = 0; k < i; k++) v -= hess[i * n + k] * step[k];
      step[i] = v / hess[i * n + i];
    }
    let size = 0;
    for (let i = n - 1; i >= 0; i--) {
      let v = step[i];
      for (let k = i + 1; k < n; k++) v -= hess[k * n + i] * step[k];
      step[i] = v / hess[i * n + i];
      size = Math.max(size, Math.abs(step[i]));
    }
    // Halve a step that would not raise the objective; near the optimum the full step is taken.
    let slope = 0;
    for (let i = 0; i < n; i++) slope += grad[i] * step[i];
    let scale = 1;
    for (;;) {
      for (let i = 0; i < n; i++) next[i] = theta[i] + scale * step[i];
      const value = objective(next);
      if (size * scale < tolerance || value >= current + 1e-4 * scale * slope || scale < 1e-12) {
        current = value;
        break;
      }
      scale /= 2;
    }
    theta.set(next);
    converged = size < tolerance;
  }
  // An entry without games sits at the anchor; centering on it would shift everyone else's rating.
  const played = new Uint8Array(n);
  for (let e = 0; e < pairI.length; e++) if (pairGames[e] > 0) played[pairI[e]] = played[pairJ[e]] = 1;
  let sum = 0;
  let count = 0;
  for (let i = 0; i < n; i++) {
    if (played[i]) {
      sum += theta[i];
      count++;
    }
  }
  const mean = count ? sum / count : 0;
  return { logStrength: theta, strength: theta.map((t) => Math.exp(t - mean)), iterations, converged };
}

/** The Elo-like display scale: 1000 at the geometric mean strength, +400 per tenfold strength. */
export function btRating(strength: number): number {
  return 1000 + 400 * Math.log10(strength);
}

/**
 * Orders entries by value (descending). Entries within `epsilon` of each other are ordered by their
 * score in the games among them (head-to-head); entries still level share a rank and are marked tied.
 */
export function rankEntries(
  values: ArrayLike<number>,
  headToHead: (a: number, b: number) => { score: number; games: number } | undefined,
  epsilon: number
): Array<{ index: number; rank: number; tied: boolean }> {
  const order = Array.from({ length: values.length }, (_, i) => i).sort((a, b) => values[b] - values[a] || a - b);
  const out: Array<{ index: number; rank: number; tied: boolean }> = [];
  for (let start = 0; start < order.length;) {
    let end = start + 1;
    while (end < order.length && values[order[start]] - values[order[end]] <= epsilon) end++;
    const group = order.slice(start, end);
    const league = new Map(group.map((a) => {
      let score = 0;
      let games = 0;
      for (const b of group) {
        const cell = a === b ? undefined : headToHead(a, b);
        if (cell) {
          score += cell.score;
          games += cell.games;
        }
      }
      return [a, games > 0 ? score / games : 0.5];
    }));
    group.sort((a, b) => league.get(b)! - league.get(a)! || a - b);
    const level = (x: number, y: number) => Math.abs(league.get(group[x])! - league.get(group[y])!) <= 1e-12;
    for (let k = 0; k < group.length; k++) {
      let first = k;
      while (first > 0 && level(first - 1, k)) first--;
      out.push({
        index: group[k],
        rank: start + first + 1,
        tied: (k > 0 && level(k - 1, k)) || (k + 1 < group.length && level(k, k + 1))
      });
    }
    start = end;
  }
  return out;
}

const cellScore = (cell: HeadToHeadCell | undefined) =>
  cell && cell.games > 0 ? { score: cell.wins + cell.draws * 0.5, games: cell.games } : undefined;

/**
 * Computes Bradley-Terry ratings (Elo-scaled, centered at 1000) and a head-to-head matrix
 * from completed matches.
 */
export function computeRatings(
  strategies: StrategyRecord[],
  matches: Iterable<RatedMatchInput>,
  options: { minRankedGames?: number } = {}
): {
  standings: RatingEntry[];
  matrix: Record<string, Record<string, HeadToHeadCell>>;
  totalMatches: number;
} {
  const ratings = new RatingAccumulator(strategies);
  for (const m of matches) ratings.add(m);
  return ratings.result(undefined, options);
}

/** Running totals behind `computeRatings`: adding a match is O(seats²), and only `result()` solves the ratings. */
export class RatingAccumulator {
  private readonly byId = new Map<string, StrategyRecord>();
  private readonly stats = new Map<
    string,
    { wins: number; draws: number; losses: number; games: number; kills: number; faults: number }
  >();
  private readonly matrix: Record<string, Record<string, HeadToHeadCell>> = {};
  // Pairwise scores: pairWins[a][b] = effective wins of a over b (1 for win, 0.5 for draw)
  private readonly pairWins = new Map<string, Map<string, number>>();
  private readonly pairGames = new Map<string, Map<string, number>>();
  // Each solve starts from the previous one, so a growing tournament re-converges in a step or two.
  private logStrength: Float64Array | undefined;
  private totalMatches = 0;

  constructor(strategies: StrategyRecord[]) {
    for (const s of strategies) this.byId.set(s.id, s);
    for (const s of strategies) {
      if (!this.stats.has(s.id)) {
        this.stats.set(s.id, { wins: 0, draws: 0, losses: 0, games: 0, kills: 0, faults: 0 });
      }
      if (!this.matrix[s.id]) this.matrix[s.id] = {};
    }
  }

  add(m: RatedMatchInput): void {
    if (!isRatedMatch(m)) return;
    this.totalMatches++;
    for (const p of m.participants) {
      const st = this.stats.get(p.strategyId);
      if (!st) continue;
      st.games++;
      st.kills += p.kills;
      st.faults += p.faults;
      if (m.outcome === "draw") {
        st.draws++;
      } else if (m.winnerStrategyId === p.strategyId) {
        st.wins++;
      } else {
        st.losses++;
      }
    }

    for (const { a, b, scoreA } of pairwiseResults(m)) this.addPair(a, b, scoreA);
  }

  /**
   * `labels` supplies current names and versions; the matrix is the live one, so serialize it before adding more.
   * `maxSteps` bounds the solve for live progress; final standings use the default and converge.
   * `minRankedGames` leaves entries with fewer games unranked and `provisional`, after the ranked ones.
   */
  result(labels?: StrategyRecord[], options: { maxSteps?: number; minRankedGames?: number } = {}): {
    standings: RatingEntry[];
    matrix: Record<string, Record<string, HeadToHeadCell>>;
    totalMatches: number;
  } {
    const { stats, matrix, pairWins, pairGames } = this;
    const byId = labels ? new Map([...this.byId, ...labels.map((s) => [s.id, s] as const)]) : this.byId;
    const ids = Array.from(stats.keys());
    const index = new Map(ids.map((id, k) => [id, k]));
    // The Bradley-Terry design: each entry's total score and the games of each unordered pair.
    const wins = new Float64Array(ids.length);
    const pairI: number[] = [];
    const pairJ: number[] = [];
    const games: number[] = [];
    for (const [a, row] of pairGames) {
      const i = index.get(a)!;
      for (const [b, g] of row) {
        wins[i] += pairWins.get(a)?.get(b) ?? 0;
        const j = index.get(b)!;
        if (i < j) {
          pairI.push(i);
          pairJ.push(j);
          games.push(g);
        }
      }
    }
    const fit = fitBradleyTerry({ wins, pairI, pairJ, pairGames: games }, { start: this.logStrength, maxSteps: options.maxSteps });
    this.logStrength = fit.logStrength;
    const { strength } = fit;
    const ratingById = new Map(ids.map((id, k) => [id, Math.round(btRating(strength[k]))]));

    // Equal records give equal strengths only up to the solver's tolerance, which a warm start can leave behind.
    // An entry without games has nothing to rank by, so it follows every ranked entry, unranked; one with too few
    // games for its rating to leave the prior follows them too, by rating.
    const all = ids.map((_, k) => k);
    const gamesOf = (k: number) => stats.get(ids[k])!.games;
    const minGames = Math.max(1, options.minRankedGames ?? 1);
    const ranked = all.filter((k) => gamesOf(k) >= minGames);
    const order: Array<{ k: number; rank?: number; tied: boolean; provisional?: boolean }> = [
      ...rankEntries(
        ranked.map((k) => Math.log(strength[k])),
        (a, b) => cellScore(matrix[ids[ranked[a]]][ids[ranked[b]]]),
        1e-6
      ).map(({ index, rank, tied }) => ({ k: ranked[index], rank, tied })),
      ...all.filter((k) => gamesOf(k) > 0 && gamesOf(k) < minGames)
        .sort((a, b) => strength[b] - strength[a] || a - b)
        .map((k) => ({ k, tied: false, provisional: true })),
      ...all.filter((k) => gamesOf(k) === 0).map((k) => ({ k, tied: false }))
    ];
    const standings: RatingEntry[] = order.map(({ k, rank, tied, provisional }) => {
      const id = ids[k];
      const rec = byId.get(id)!;
      const st = stats.get(id)!;
      const rating = ratingById.get(id) ?? 1000;
      const parentId = rec?.parentStrategyId ?? null;
      const parentStats = parentId ? stats.get(parentId) : undefined;
      const parentRating = parentId ? ratingById.get(parentId) : undefined;
      const ratingDelta =
        parentId && parentRating !== undefined && parentStats && parentStats.games > 0 && st.games > 0
          ? rating - parentRating
          : null;
      const score = st.games > 0 ? (st.wins + st.draws * 0.5) / st.games : 0;

      return {
        strategyId: id,
        name: rec.name,
        version: rec.version,
        model: rec.model,
        promptVersion: rec.promptVersion,
        iterationRound: rec.iterationRound,
        parentStrategyId: parentId,
        ratingDelta,
        isBuiltin: rec.isBuiltin,
        rating,
        ...(rank === undefined ? {} : { rank }),
        ...(tied ? { tied } : {}),
        ...(provisional ? { provisional } : {}),
        wins: st.wins,
        draws: st.draws,
        losses: st.losses,
        games: st.games,
        score: Number(score.toFixed(4)),
        winRate: Number((score * 100).toFixed(1)),
        kills: st.kills,
        faults: st.faults
      };
    });

    return { standings, matrix, totalMatches: this.totalMatches };
  }

  private addPair(a: string, b: string, scoreA: number): void {
    if (a === b || !this.byId.has(a) || !this.byId.has(b)) return;
    if (!this.pairWins.has(a)) this.pairWins.set(a, new Map());
    if (!this.pairGames.has(a)) this.pairGames.set(a, new Map());
    this.pairWins.get(a)!.set(b, (this.pairWins.get(a)!.get(b) ?? 0) + scoreA);
    this.pairGames.get(a)!.set(b, (this.pairGames.get(a)!.get(b) ?? 0) + 1);

    const row = this.matrix[a];
    if (!row[b]) row[b] = { wins: 0, draws: 0, losses: 0, games: 0 };
    row[b].games++;
    if (scoreA === 1) row[b].wins++;
    else if (scoreA === 0.5) row[b].draws++;
    else row[b].losses++;
  }
}
