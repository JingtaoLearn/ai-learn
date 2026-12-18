import { buildIterateBootstrapInstruction } from "../../src/builtins/bootstrap";
import type { StrategyRecord, TournamentSummary } from "../../src/shared/types";
import { parseRoute } from "./router";

export function buildClientIteratePrompt(
  target: StrategyRecord,
  scope?: { tournament: TournamentSummary; games: number }
): string {
  const { envId, variant } = parseRoute(window.location.pathname, window.location.search);
  if (target.isBuiltin || target.envId !== envId || target.gameVariant !== variant) return "";
  const tour = scope?.tournament;
  if (tour && (tour.envId !== envId || tour.gameVariant !== variant)) return "";
  return buildIterateBootstrapInstruction(
    window.location.origin,
    target,
    tour && { id: tour.id, name: tour.name, matchCount: scope.games }
  );
}

export function getRelevantTournaments(
  tournaments: TournamentSummary[],
  strategyId: string
): Array<{ tournament: TournamentSummary; rank: number; wdl: string; games: number }> {
  const out: Array<{ tournament: TournamentSummary; rank: number; wdl: string; games: number }> = [];
  for (const t of tournaments) {
    const idx = t.standings.findIndex((r) => r.strategyId === strategyId);
    if (idx !== -1) {
      const r = t.standings[idx];
      out.push({
        tournament: t,
        rank: idx + 1,
        wdl: `${r.wins}-${r.draws}-${r.losses}`,
        games: r.games
      });
    }
  }
  return out;
}
