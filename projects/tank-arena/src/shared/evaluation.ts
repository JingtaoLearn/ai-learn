import type { EvalCli } from "./types.js";

export const MAX_TOURNAMENT_STRATEGIES = 8;

// R2+ includes the previous champion as a separate reference entry.
export function maxEvalCompetitors(rounds: number): number {
  return MAX_TOURNAMENT_STRATEGIES - (rounds > 1 ? 1 : 0);
}

export function evalRoundMatches(players: number, seeds: number, swapSeats: boolean, round: number): number {
  const entries = players + (round > 1 ? 1 : 0);
  return (entries * (entries - 1) / 2) * seeds * (swapSeats ? 2 : 1);
}

export function isEvalModelCompatible(cli: EvalCli, model: string, modelClis?: Record<string, EvalCli[]>): boolean {
  const name = model.toLowerCase();
  if (cli === "antigravity" && !name.includes("gemini")) return false;
  if (cli === "codex" && name.endsWith("-chat")) return false;
  if (!modelClis) return true;
  const supported = modelClis[model];
  return Array.isArray(supported) && supported.includes(cli);
}
