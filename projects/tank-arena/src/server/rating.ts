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
 * Computes Bradley-Terry ratings (Elo-scaled, centered at 1000) and a head-to-head matrix
 * from completed matches. Uses mild Laplace smoothing (prior = 0.25) so undefeated or
 * zero-win strategies receive finite, well-ordered ratings.
 */
export function computeRatings(
  strategies: StrategyRecord[],
  matches: Iterable<RatedMatchInput>
): {
  standings: RatingEntry[];
  matrix: Record<string, Record<string, HeadToHeadCell>>;
  totalMatches: number;
} {
  const byId = new Map<string, StrategyRecord>();
  for (const s of strategies) byId.set(s.id, s);

  const stats = new Map<
    string,
    { wins: number; draws: number; losses: number; games: number; kills: number; faults: number }
  >();
  const matrix: Record<string, Record<string, HeadToHeadCell>> = {};

  const ensure = (id: string) => {
    if (!stats.has(id)) {
      stats.set(id, { wins: 0, draws: 0, losses: 0, games: 0, kills: 0, faults: 0 });
    }
    if (!matrix[id]) matrix[id] = {};
  };

  for (const s of strategies) ensure(s.id);

  // Pairwise scores: pairWins[a][b] = effective wins of a over b (1 for win, 0.5 for draw)
  const pairWins = new Map<string, Map<string, number>>();
  const pairGames = new Map<string, Map<string, number>>();

  const addPair = (a: string, b: string, scoreA: number) => {
    if (a === b || !byId.has(a) || !byId.has(b)) return;
    if (!pairWins.has(a)) pairWins.set(a, new Map());
    if (!pairGames.has(a)) pairGames.set(a, new Map());
    pairWins.get(a)!.set(b, (pairWins.get(a)!.get(b) ?? 0) + scoreA);
    pairGames.get(a)!.set(b, (pairGames.get(a)!.get(b) ?? 0) + 1);

    if (!matrix[a][b]) matrix[a][b] = { wins: 0, draws: 0, losses: 0, games: 0 };
    matrix[a][b].games++;
    if (scoreA === 1) matrix[a][b].wins++;
    else if (scoreA === 0.5) matrix[a][b].draws++;
    else matrix[a][b].losses++;
  };

  let totalMatches = 0;
  for (const m of matches) {
    if (!isRatedMatch(m)) continue;
    totalMatches++;
    for (const p of m.participants) {
      const st = stats.get(p.strategyId);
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

    for (const { a, b, scoreA } of pairwiseResults(m)) addPair(a, b, scoreA);
  }

  const ids = Array.from(stats.keys());
  const strength = new Map<string, number>();
  for (const id of ids) strength.set(id, 1.0);

  // Iterative MM Bradley-Terry solver with small virtual anchor opponent (strength = 1.0)
  const prior = 0.25;
  for (let iter = 0; iter < 80; iter++) {
    const next = new Map<string, number>();
    for (const i of ids) {
      const wMap = pairWins.get(i);
      const gMap = pairGames.get(i);
      let winsTotal = prior * 0.5;
      let denom = prior / ((strength.get(i) ?? 1) + 1.0);

      if (wMap && gMap) {
        for (const [j, g] of gMap.entries()) {
          winsTotal += wMap.get(j) ?? 0;
          denom += g / ((strength.get(i) ?? 1) + (strength.get(j) ?? 1));
        }
      }
      next.set(i, denom > 0 ? Math.max(1e-4, winsTotal / denom) : 1.0);
    }

    // Normalize geometric mean to 1.0
    const logMean =
      ids.reduce((acc, id) => acc + Math.log(next.get(id) ?? 1), 0) / Math.max(1, ids.length);
    const scale = Math.exp(logMean);
    for (const id of ids) {
      strength.set(id, (next.get(id) ?? 1) / scale);
    }
  }

  const ratingById = new Map<string, number>();
  for (const id of ids) {
    const sVal = strength.get(id) ?? 1.0;
    ratingById.set(id, Math.round(1000 + 400 * Math.log10(sVal)));
  }

  const standings: RatingEntry[] = ids
    .map((id) => {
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
        wins: st.wins,
        draws: st.draws,
        losses: st.losses,
        games: st.games,
        winRate: st.games > 0 ? Number((((st.wins + st.draws * 0.5) / st.games) * 100).toFixed(1)) : 0,
        kills: st.kills,
        faults: st.faults
      };
    })
    .sort((a, b) => b.rating - a.rating || b.winRate - a.winRate || b.kills - a.kills);

  return { standings, matrix, totalMatches };
}
