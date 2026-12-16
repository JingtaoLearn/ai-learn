import type { GameVariant, TournamentSummary } from "../../src/shared/types";
import { ENV_ID_PUBLIC } from "../../src/shared/variants";
import { parseRoute } from "./router";

export interface ClientIterateTarget {
  id: string;
  envId?: string;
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
  const envId = target.envId || parseRoute(window.location.pathname, window.location.search).envId || ENV_ID_PUBLIC;
  const variant = target.gameVariant === "tactical-fog" ? "tactical-fog" : "classic";
  const envApi = `${base}/api/env/${envId}`;
  const guideUrl = `${envApi}/games/${variant}/llms-iterate.txt`;
  const authorPart = target.author ? ` · author: ${target.author}` : "";
  const scopeLine = tournament
    ? `Tournament "${tournament.name}" (basedOnTournamentId: ${tournament.id}${tournament.matchCount ? ` · ${tournament.matchCount} matches` : ""})`
    : `All recorded matches of "${target.name}" (${target.id})`;
  const analysisUrl = tournament
    ? `${envApi}/strategies/${target.id}/analysis?tournamentId=${tournament.id}`
    : `${envApi}/strategies/${target.id}/analysis`;
  const tournamentUrl = tournament ? `${envApi}/tournaments/${tournament.id}` : null;
  const submitTourArg = tournament ? `, basedOnTournamentId="${tournament.id}"` : "";

  return [
    `Read ${guideUrl} first.`,
    ``,
    `[Iteration Target]`,
    `- Environment: ${envId}`,
    `- Game Variant: ${variant === "tactical-fog" ? "tactical-fog (Tactical Fog 2v2)" : "classic (Classic Ricochet)"}`,
    `- Base Strategy: "${target.name}" (R${target.iterationRound} · version ${target.version} · model: ${target.model}${authorPart} · parentStrategyId: ${target.id})`,
    `- Allowed Match Scope: ${scopeLine}`,
    ...(tournamentUrl ? [`- Tournament Standings & Match List: ${tournamentUrl}`] : []),
    `- Analysis Endpoint: ${analysisUrl}`,
    ``,
    `[Instructions]`,
    `1. Work strictly inside your own isolated subfolder; never read sibling folders or rivals' source code.`,
    `2. Inspect the Tournament Standings, Analysis Endpoint, and raw match replays (${envApi}/matches/<MATCH_ID>, including full map & per-tick actionTape) to diagnose concrete losses/draws.`,
    `3. Spar via ${envApi}/strategies/sparring (gameVariant="${variant}") against your parent (${target.id}) and top rivals from this scope until measurably stronger.`,
    `4. Confirm name & model with me, then submit to ${envApi}/strategies with parentStrategyId="${target.id}", gameVariant="${variant}"${submitTourArg}, iterationNotes, and the exact promptVersion from llms-iterate.txt.`
  ].join("\n");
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
