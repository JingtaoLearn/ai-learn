import { buildIterateBootstrapInstruction } from "../../src/builtins/bootstrap";
import type { StrategyRecord, TournamentSummary } from "../../src/shared/types";
import { parseRoute } from "./router";
import { rankLabels } from "./components/StandingBadges";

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

/** `rank` is "#n", or "=n" when the strategy shares its place. */
export function getRelevantTournaments(
  tournaments: TournamentSummary[],
  strategyId: string
): Array<{ tournament: TournamentSummary; rank: string; wdl: string; games: number }> {
  const out: Array<{ tournament: TournamentSummary; rank: string; wdl: string; games: number }> = [];
  for (const t of tournaments) {
    const idx = t.standings.findIndex((r) => r.strategyId === strategyId);
    if (idx !== -1) {
      const r = t.standings[idx];
      out.push({
        tournament: t,
        rank: rankLabels(t.standings)[idx],
        wdl: `${r.wins}-${r.draws}-${r.losses}`,
        games: r.games
      });
    }
  }
  return out;
}
