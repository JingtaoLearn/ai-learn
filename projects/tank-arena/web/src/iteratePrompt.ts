export function buildClientIteratePrompt(
  strategyId: string,
  strategyName: string,
  tournamentId?: string
): string {
  const base = window.location.origin;
  const tourPart = tournamentId
    ? ` focusing on tournament ${tournamentId} (fetch ${base}/api/strategies/${strategyId}/analysis?tournamentId=${tournamentId})`
    : ` (fetch ${base}/api/strategies/${strategyId}/analysis)`;
  return `Read ${base}/llms-iterate.txt first. Iterate and improve strategy "${strategyName}" (parentStrategyId: ${strategyId})${tourPart} inside your own isolated subfolder. Diagnose losses, spar against your parent strategy and top rivals via /api/strategies/sparring until measurably stronger, confirm name/model with me, and submit with parentStrategyId="${strategyId}" and the exact promptVersion from llms-iterate.txt.`;
}
