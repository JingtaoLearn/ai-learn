import type { GameVariant, TournamentSummary } from "../../src/shared/types";

export interface ClientIterateTarget {
  id: string;
  gameVariant?: GameVariant;
  name: string;
  version: string;
  iterationRound: number;
  model: string;
  author?: string;
}

export interface ClientIterateTournament {
  id: string;
  name: string;
  matchCount?: number;
}

export function buildClientIteratePrompt(
  target: ClientIterateTarget,
  tournament?: ClientIterateTournament | null
): string {
  const base = window.location.origin;
  const isTactical = target.gameVariant === "tactical-fog";
  const guidePath = isTactical ? "llms-tactical-iterate.txt" : "llms-iterate.txt";
  const variantArg = isTactical ? `, gameVariant="tactical-fog"` : "";
  const authorPart = target.author ? ` · author: ${target.author}` : "";
  const scopeLine = tournament
    ? `Tournament "${tournament.name}" (basedOnTournamentId: ${tournament.id}${tournament.matchCount ? ` · ${tournament.matchCount} matches` : ""})`
    : `All recorded matches of "${target.name}" (${target.id})`;
  const analysisUrl = tournament
    ? `${base}/api/strategies/${target.id}/analysis?tournamentId=${tournament.id}`
    : `${base}/api/strategies/${target.id}/analysis`;
  const submitTourArg = tournament ? `, basedOnTournamentId="${tournament.id}"` : "";

  return [
    `Read ${base}/${guidePath} first.`,
    ``,
    `[Iteration Target]`,
    `- Game Variant: ${isTactical ? "tactical-fog (Tactical Fog 2v2)" : "classic (Classic Ricochet)"}`,
    `- Base Strategy: "${target.name}" (R${target.iterationRound} · version ${target.version} · model: ${target.model}${authorPart} · parentStrategyId: ${target.id})`,
    `- Allowed Match Scope: ${scopeLine}`,
    `- Analysis Endpoint: ${analysisUrl}`,
    ``,
    `[Instructions]`,
    `1. Work strictly inside your own isolated subfolder; never read sibling folders or rivals' source code.`,
    `2. Fetch the Analysis Endpoint above (and inspect replay trajectories of matches inside this scope via /api/matches/:id) to diagnose concrete losses/draws.`,
    `3. Spar via /api/strategies/sparring${isTactical ? ` (with gameVariant="tactical-fog")` : ""} against your parent strategy (${target.id}) and top rivals from this scope until measurably stronger.`,
    `4. Confirm name & model with me, then submit with parentStrategyId="${target.id}"${variantArg}${submitTourArg}, iterationNotes, and the exact promptVersion from ${guidePath}.`
  ].join("\n");
}

/**
 * Returns only tournaments in which the given strategy actually participated,
 * enriched with its rank and W-D-L record in each tournament.
 */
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
