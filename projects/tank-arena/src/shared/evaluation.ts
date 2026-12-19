import type { EvalCli, EvalCompetitorSpec } from "./types.js";

export const MAX_TOURNAMENT_STRATEGIES = 10;
export const MAX_EVAL_BUDGET_USD = 500;

// The $500 limit is for fresh spend, not for covering an overrun already incurred.
export function evalTopUp(threshold: number, spent: number, additional: number) {
  const maximum = Number((Math.max(0, spent - threshold) + MAX_EVAL_BUDGET_USD).toFixed(8));
  const nextThreshold = Number.isFinite(additional) ? Number((threshold + additional).toFixed(8)) : threshold;
  const issue = !Number.isFinite(additional) || additional < 0.01 || additional > maximum
    ? `Add $0.01 to $${maximum}.`
    : nextThreshold <= spent ? "The new threshold must exceed known spending." : null;
  return { maximum, nextThreshold, issue };
}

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

export function evalProvidersReady(
  competitors: EvalCompetitorSpec[],
  runner: { models: string[]; clis: string[]; modelClis?: Record<string, EvalCli[]> } | null
): boolean {
  return !!runner?.modelClis && competitors.every(({ model, cli }) =>
    runner.models.includes(model) && runner.clis.includes(cli) && isEvalModelCompatible(cli, model, runner.modelClis)
  );
}
