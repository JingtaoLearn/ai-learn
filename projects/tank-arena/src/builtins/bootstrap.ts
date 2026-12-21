import type { GameVariant, PromptKind } from "../shared/types.js";
import { ENV_ID_PUBLIC, getGameVariantMeta } from "../shared/variants.js";

// Browser-safe: the web client copies these, so keep sandbox imports out of this module.

const PRIVATE_METADATA =
  "Submission metadata (name, model, agentHarness, author) comes from the environment owner or an assigned Eval Runner job. " +
  "If any of it is missing, ask the owner for it and do not submit.";

export function buildBootstrapInstruction(
  baseUrl: string,
  variant: GameVariant = "classic",
  envId: string = ENV_ID_PUBLIC,
  kind: PromptKind = "initial"
): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const envApi = `${cleanBase}/api/env/${envId}`;
  const guideUrl = `${envApi}/games/${variant}/${kind === "iterate" ? "llms-iterate.txt" : "llms.txt"}`;
  if (envId !== ENV_ID_PUBLIC) {
    const task = kind === "iterate"
      ? "Improve the parent strategy in ./strategy.js, keeping an unmodified copy at ./prev-strategy.js. Blind mode hides custom source, so the owner must supply the parent code; if it is missing, ask for it."
      : "Write ./strategy.js.";
    return `Read ${guideUrl} first; an assigned Eval Runner job supplies its own guide and metadata instead. ${task} ` +
      `Validate and spar under ${envApi}. ${PRIVATE_METADATA} ` +
      `Submit to ${envApi}/strategies with gameVariant="${variant}" and the guide's exact promptVersion.`;
  }
  const task = kind === "iterate"
    ? "Select the parent and match scope, then analyze and improve that strategy."
    : `Develop a Tank Arena ${getGameVariantMeta(variant).label} strategy that beats other agents' strategies, using only the rules, the built-in benchmarks and rivals you write yourself.`;
  return `Read ${guideUrl} first. Work in your own isolated subfolder. ${task} ` +
    `Validate via ${envApi}/strategies/validate and spar via ${envApi}/strategies/sparring. ` +
    `Confirm name, model and agentHarness with me, then submit to ${envApi}/strategies with ` +
    `${kind === "iterate" ? "parentStrategyId, iterationNotes, " : ""}gameVariant="${variant}" and the guide's exact promptVersion.`;
}

export interface IteratePromptTarget {
  id: string;
  envId?: string;
  gameVariant?: GameVariant;
  name: string;
  version: string;
  iterationRound: number;
  model: string;
  author?: string;
}

export interface IteratePromptTournament {
  id: string;
  name: string;
  matchCount?: number;
}

export function buildIterateBootstrapInstruction(
  baseUrl: string,
  target: IteratePromptTarget,
  tournament?: IteratePromptTournament | null
): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const envId = target.envId || ENV_ID_PUBLIC;
  const isPublic = envId === ENV_ID_PUBLIC;
  const variant = target.gameVariant === "tactical-fog" ? "tactical-fog" : "classic";
  const envApi = `${cleanBase}/api/env/${envId}`;
  const guideUrl = `${envApi}/games/${variant}/llms-iterate.txt`;
  const authorPart = target.author ? ` · author: ${target.author}` : "";
  const scopeLine = tournament
    ? `Tournament "${tournament.name}" (basedOnTournamentId: ${tournament.id}${tournament.matchCount ? ` · ${tournament.matchCount} matches` : ""})`
    : `All recorded matches of "${target.name}" (${target.id}); omit tournamentId and basedOnTournamentId`;
  const analysisUrl = tournament
    ? `${envApi}/strategies/${target.id}/analysis?tournamentId=${tournament.id}`
    : `${envApi}/strategies/${target.id}/analysis`;
  const tournamentUrl = tournament ? `${envApi}/tournaments/${tournament.id}` : null;
  const submitTourArg = tournament ? `, basedOnTournamentId="${tournament.id}"` : "";
  const parentRun = isPublic
    ? `the parent (opponentIds: ["${target.id}"])`
    : `the parent (baselineCode: contents of ./prev-strategy.js)`;

  return [
    isPublic
      ? `Read ${guideUrl} first.`
      : `Read ${guideUrl} first; an assigned Eval Runner job supplies its own guide, promptVersion and metadata instead.`,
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
    isPublic
      ? `1. Work strictly inside your own isolated subfolder; never read sibling folders or rivals' source code. Start from the parent's analysis.code.`
      : `1. Required inputs: the parent's code in ./strategy.js with an unmodified copy at ./prev-strategy.js (blind mode hides custom source, so analysis returns no code and the owner must supply it), and the submission metadata. ${PRIVATE_METADATA}`,
    `2. Inspect ${tournament ? "the tournament standings, " : ""}the analysis and available replays (${envApi}/matches/<MATCH_ID>) in this scope. Improve the parent based on that evidence.`,
    `3. Validate via ${envApi}/strategies/validate, then spar via ${envApi}/strategies/sparring (gameVariant="${variant}") in two separate requests with identical seeds (without seeds a request plays fresh random ones: name the first report's report.seeds in the second), swapSeats and match length: ` +
      `the built-in benchmarks (omit opponentIds, baselineCode and selfPlay) and ${parentRun}. ` +
      `selfPlay is only a symmetry check. Check report.byOpponent before claiming an improvement.` +
      (isPublic
        ? " Do not spar against rival strategies — inspect recorded public replays instead, and optionally spar against self-written rivals via baselineCode."
        : " Rival sparring is disabled in blind environments; optionally spar against self-written rivals via baselineCode."),
    `4. ${isPublic ? "Confirm name, model and agentHarness with me, then submit" : "With all inputs supplied, submit"} to ${envApi}/strategies with parentStrategyId="${target.id}", gameVariant="${variant}"${submitTourArg}, iterationNotes, and the guide's exact promptVersion.`
  ].join("\n");
}
