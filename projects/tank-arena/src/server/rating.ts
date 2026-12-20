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

/** Virtual games against an anchor of strength 1 (half won, half lost) keep unbeaten and winless entries finite. */
export const BT_PRIOR_GAMES = 0.25;
export const BT_TOLERANCE = 1e-9;
export const BT_MAX_ITERATIONS = 10_000;

/** Entries' total scores (win 1, draw ½) and the games of each unordered pair that met. */
export interface BradleyTerryData {
  wins: ArrayLike<number>;
  pairI: ArrayLike<number>;
  pairJ: ArrayLike<number>;
  pairGames: ArrayLike<number>;
}

/**
 * Bradley-Terry strengths by MM iteration, normalized to geometric mean 1, until no log-strength
 * moves by more than the tolerance. Sparse schedules (rounds linked by a few carried entries) need
 * thousands of iterations; a round-robin needs far fewer.
 */
export function fitBradleyTerry(
  data: BradleyTerryData,
  options: { start?: ArrayLike<number>; tolerance?: number; maxIterations?: number } = {}
): { strength: Float64Array; iterations: number; converged: boolean } {
  const { wins, pairI, pairJ, pairGames } = data;
  const n = wins.length;
  const tolerance = options.tolerance ?? BT_TOLERANCE;
  const maxIterations = options.maxIterations ?? BT_MAX_ITERATIONS;
  const s = options.start ? Float64Array.from(options.start) : new Float64Array(n).fill(1);
  const denom = new Float64Array(n);
  const next = new Float64Array(n);
  for (let iteration = 1; iteration <= maxIterations; iteration++) {
    for (let i = 0; i < n; i++) denom[i] = BT_PRIOR_GAMES / (s[i] + 1);
    for (let e = 0; e < pairI.length; e++) {
      const i = pairI[e];
      const j = pairJ[e];
      const d = pairGames[e] / (s[i] + s[j]);
      denom[i] += d;
      denom[j] += d;
    }
    let logSum = 0;
    for (let i = 0; i < n; i++) {
      next[i] = Math.max(1e-4, (wins[i] + BT_PRIOR_GAMES * 0.5) / denom[i]);
      logSum += Math.log(next[i]);
    }
    const scale = Math.exp(logSum / Math.max(1, n));
    let delta = 0;
    for (let i = 0; i < n; i++) {
      const normalized = next[i] / scale;
      delta = Math.max(delta, Math.abs(Math.log(normalized / s[i])));
      s[i] = normalized;
    }
    if (delta < tolerance) return { strength: s, iterations: iteration, converged: true };
  }
  return { strength: s, iterations: maxIterations, converged: false };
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
  matches: Iterable<RatedMatchInput>
): {
  standings: RatingEntry[];
  matrix: Record<string, Record<string, HeadToHeadCell>>;
  totalMatches: number;
} {
  const ratings = new RatingAccumulator(strategies);
  for (const m of matches) ratings.add(m);
  return ratings.result();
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
  // Each solve starts from the previous one, so a growing tournament re-converges in fewer sweeps.
  private strength: Float64Array | undefined;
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

  /** `labels` supplies current names and versions; the matrix is the live one, so serialize it before adding more. */
  result(labels?: StrategyRecord[]): {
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
    const strength = fitBradleyTerry({ wins, pairI, pairJ, pairGames: games }, { start: this.strength }).strength;
    this.strength = strength;
    const ratingById = new Map(ids.map((id, k) => [id, Math.round(btRating(strength[k]))]));

    // Equal records give equal strengths only up to the solver's tolerance, which a warm start can leave behind.
    const standings: RatingEntry[] = rankEntries(
      strength.map(Math.log),
      (a, b) => cellScore(matrix[ids[a]][ids[b]]),
      1e-6
    ).map(({ index: k, rank, tied }) => {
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
        rank,
        ...(tied ? { tied } : {}),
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
