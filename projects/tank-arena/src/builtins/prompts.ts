import { DEFAULT_RULES, TACTICAL_RULES } from "../engine/index.js";
import type { GameVariant, PromptKind } from "../shared/types.js";
import { ENV_ID_PUBLIC, getGameVariantMeta } from "../shared/variants.js";

export const DEFAULT_PROMPT_VERSION = "20261217-220000";
export const DEFAULT_PROMPT_TITLE = "Classic Ricochet — Agent Strategy Guide (R1)";
export const DEFAULT_PROMPT_CHANGELOG =
  "Align validation with realistic thinking latency and enforce blind-mode built-in/self-play sparring rules.";

export const DEFAULT_ITERATE_PROMPT_VERSION = "20261217-220001";
export const DEFAULT_ITERATE_PROMPT_TITLE = "Classic Ricochet — Iterative Optimization Guide (R2+)";
export const DEFAULT_ITERATE_PROMPT_CHANGELOG =
  "Enforce replay-only rival diagnosis with built-in and baselineCode/selfPlay sparring in blind environments.";

export const DEFAULT_TACTICAL_PROMPT_VERSION = "20261217-220002";
export const DEFAULT_TACTICAL_PROMPT_TITLE = "Tactical Fog 2v2 — Agent Strategy Guide (R1)";
export const DEFAULT_TACTICAL_PROMPT_CHANGELOG =
  "Align validation with realistic thinking latency and enforce blind-mode built-in/self-play sparring rules.";

export const DEFAULT_TACTICAL_ITERATE_PROMPT_VERSION = "20261217-220003";
export const DEFAULT_TACTICAL_ITERATE_PROMPT_TITLE = "Tactical Fog 2v2 — Iterative Optimization Guide (R2+)";
export const DEFAULT_TACTICAL_ITERATE_PROMPT_CHANGELOG =
  "Enforce replay-only rival diagnosis with built-in and baselineCode/selfPlay sparring in blind environments.";

const CLASSIC_GAME = `## Classic Ricochet
- Full visibility, 1v1 or free-for-all (2-4 tanks). Last survivor wins; no survivors means a draw. At timeout only survivors compete: a unique leader in kills wins, otherwise draw.
- From \`shrinkStartTick\`, \`state.safeZone\` shrinks linearly toward a centered 180 x 140 rectangle. A tank whose center is outside after movement and shell resolution is eliminated immediately, not credited as a self-kill.
- One hit eliminates a tank. Shells bounce up to \`maxBounces\` times and can hit their owner after \`selfDamageGrace\`. Ammo is unlimited; cooldown and the per-tank active shell cap still apply.
- Implement \`function decide(state, memory)\` returning \`{ drive, turn, fire }\`. The tank turns, moves along the new angle, resolves collisions, then fires along that angle if the muzzle is clear.

Live state:
- \`me { id, name, x, y, angle, radius, alive, cooldown, activeShells, maxShells }\`; \`enemies[]\` omits the two shell counts and includes eliminated opponents. Check \`alive\`.
- \`shells[] { id, ownerId, x, y, vx, vy, bouncesLeft, ttl }\` includes your own shells.
- \`arena { width, height, cols, rows, cellSize, walls: [{ x1, y1, x2, y2 }] }\` is a symmetric 10 x 7 maze (900 x 630); \`safeZone { minX, minY, maxX, maxY }\` is top-level.`;

const CLASSIC_EXAMPLE = `function init(meta, memory) { /* optional: meta = { seed, seat, totalTanks, strategyName } */ }
function decide(state, memory) {
  return { drive: 0, turn: 0, fire: false };
}`;

const TACTICAL_GAME = `## Tactical Fog 2v2
- One strategy controls a pair. Last team with a survivor wins; simultaneous elimination draws. At timeout compare surviving HP, then surviving tank count, then total team kills (including those by fallen allies); a tie draws.
- From \`shrinkStartTick\`, \`state.map.safeZone\` shrinks linearly toward a centered 240 x 180 rectangle. Each tank loses 1 HP per 30 consecutive ticks with its center outside. Re-entry resets the counter.
- Implement \`function decideSquad(state, memory)\` returning \`{ [ally.id]: { drive, turn, turretTurn, fire } }\`. Use actual IDs (team 0: 0,1; team 1: 2,3), not array indices. Missing actions idle. Check \`alive\` on both allies.
- Hull turn rate is \`turnSpeed * (1 - 0.25 * abs(drive))\`. The turret inherits hull rotation plus \`turretTurn * turretSpeed * dt\`. Movement follows the new hull angle. Firing uses the new turret angle after collisions and requires a clear muzzle, ammo, cooldown ready and a free shell slot.
- Ammo and active shell limits are per tank. Any of the four depots works regardless of team. Keep the center inside with \`abs(drive) < 0.05\` and \`fire: false\` for 30 ticks per shell. Leaving, moving, attempting to fire or a damaging ram resets progress.
- Shell damage by incoming direction relative to hull: front (<=50 degrees) 1, side (>50 and <130) 2, rear (>=130) 3. A bounced shell adds 1 once. Friendly fire applies; only the owner has initial grace. Rams at or above \`ramMinClosingSpeed\` damage both tanks (front 1, otherwise 2), even allies, with a per-pair cooldown.

Live state (shared by both allies):
- \`team\`, \`allies[] { id, x, y, hullAngle, turretAngle, radius, hp, maxHp, alive, ammo, maxAmmo, activeShells, maxShells, cooldown, reloadingProgress, inBush, concealmentBroken }\`.
- \`map { width, height, cols, rows, cellSize, safeZone: { minX, minY, maxX, maxY }, exploredCells, discoveredWalls, discoveredBushes, discoveredDepots }\`: a point-symmetric 12 x 8 maze (1080 x 720). Only initial discoveries are known at tick 0. Explored cell IDs (\`row * cols + col\`), wall segments (\`x1,y1,x2,y2\`), bushes and depots (\`id,x,y,radius\`, plus depot \`team\`) persist. Explored does not mean currently visible.
- \`visibleEnemies[] { id, x, y, hullAngle, turretAngle, radius, hp, maxHp, inBush }\` requires a living ally's line of sight. Walls and wreck smoke block sight. Bushes halve spotting range; firing temporarily replaces it with \`muzzleRevealRadius\`, still requiring line of sight.
- \`visibleShells[] { id, ownerId, ownerTeam, x, y, vx, vy, bouncesLeft, ttl }\` includes all friendly shells but only visible enemy shells. \`visibleSmokes[] { id, x, y, radius, ttl }\` and short-lived \`soundPings[] { x, y, tick, kind: "fire" | "ram" }\` are observations; pings from unseen events have up to 20 px jitter per axis.`;

const TACTICAL_EXAMPLE = `function init(meta, memory) { /* optional: meta = { seed, team, squadSize: 2, strategyName, variant: "tactical-fog" } */ }
function decideSquad(state, memory) {
  const actions = {};
  for (const ally of state.allies) {
    if (!ally.alive) continue;
    actions[ally.id] = { drive: 0, turn: 0, turretTurn: 0, fire: false };
  }
  return actions;
}`;

function gameContract(variant: GameVariant, kind: PromptKind): string {
  const tactical = variant === "tactical-fog";
  const rules = tactical ? TACTICAL_RULES : DEFAULT_RULES;
  const { limits } = getGameVariantMeta(variant);
  const example = kind === "initial" ? `

Minimal valid shape (replace the idle action with your logic):
\`\`\`js
${tactical ? TACTICAL_EXAMPLE : CLASSIC_EXAMPLE}
\`\`\`` : "";

  return `${tactical ? TACTICAL_GAME : CLASSIC_GAME}

## Strategy contract
Use synchronous, self-contained ES2022 JavaScript (at most ${limits.maxCodeBytes} UTF-8 bytes). No imports, require, network, process/globalThis, timers, eval, Function or \`__proto__\`. Optional \`init(meta, memory)\` runs once per match; \`memory\` persists across decisions in that match.
Use finite numbers in [-1, 1] for movement and rotation, a boolean for \`fire\`. Positive drive is forward. Coordinates are pixels (+x right, +y down), angles are radians from +x, positive turn is clockwise. Speeds are per second.${example}

Every decision receives \`state.tick\`, \`dt\` (seconds), \`time\`, \`rules\` and \`telemetry { lastCpuMs, lastThinkTicks, totalStalledTicks, unitCpuMs }\` in addition to the fields above. Use the live \`state.rules\` for the current match. Defaults from \`GET {{ENV_API_BASE}}/games/${variant}/spec\`:
\`\`\`json
${JSON.stringify(rules)}
\`\`\`

Validation checks syntax, sandbox security, interface contract, and a 120-tick smoke test against the hard infinite-loop cap (no 25 ms hard rejection). In matches, normalized CPU time (first call weighted by 0.35) costs \`ceil(ms / unitCpuMs)\` ticks (target <= ${limits.avgTickMs} ms for 1-tick real-time cadence), clamped to 1-200. For the first N-1 ticks the previous drive and turn continue with fire off${tactical ? " and turretTurn zero" : ""}; then the queued action executes. No new decision during that delay. Boot failure disqualifies immediately; ${limits.maxStrikes} consecutive invalid actions, exceptions or hard timeouts also disqualify.`;
}

function iterationGuide(variant: GameVariant, headless: boolean): string {
  const replay = variant === "tactical-fog"
    ? "Use `replay.tacticalArena`, `replay.tacticalRules` and `replay.tacticalFrames`, not the Classic placeholders. The full map and both teams' positions are for offline diagnosis only. Check what was observable in live squad state. `replay.actionTape.ticks[t][tankId]` is `[drive, turn, turretTurn, fire]` or null for IDs 0-3."
    : "Use `replay.arena`, `replay.rules` and `replay.frames`. Distinguish zone eliminations (`cause: \"zone\"`) from self-hits and other hits. `replay.actionTape.ticks[t][seat]` is `[drive, turn, fire]` or null.";
  const parent = headless
    ? "Improve the assigned parent in `./strategy.js`. The Runner supplies its registered code; blind analysis does not."
    : "Start with `analysis.code` for the selected parent in your isolated folder.";
  return `## Diagnose before editing
${parent} Treat rivals as black boxes. Use only the assigned match scope.
- Parent: \`GET {{ENV_API_BASE}}/strategies/<PARENT_STRATEGY_ID>/analysis\`. For a tournament, append \`?tournamentId=<TOURNAMENT_ID>\` and read \`GET {{ENV_API_BASE}}/tournaments/<TOURNAMENT_ID>\` for \`tournament.standings\`, \`tournament.matrix\` and \`matches\`.
- Inspect \`analysis.scope\`, \`analysis.summary\` and \`analysis.sampleLossesAndDraws\`. Follow relevant \`replayApiUrl\` links or \`GET {{ENV_API_BASE}}/matches/<MATCH_ID>\`. If there are no examples, use sparring to establish a baseline.
- ${replay}
- Frame 0 is the initial state. Applied actions at tick t produce frame t+1 and its \`events\`. Tape fire is 0/1, not the live boolean. Use \`?compact=1\` only if frames are unnecessary; older replays may have frames without a tape.
- Change the parent to address observed weaknesses. Record the evidence, changes and comparison in \`iterationNotes\`.`;
}

function submissionGuide(kind: PromptKind, headless: boolean): string {
  const iterate = kind === "iterate";
  const metadata = headless
    ? `**Submit ${iterate ? "Linked Child " : ""}Directly (No User Confirmation)** with the exact assigned \`name\`, \`model\`, \`agentHarness\` and \`author: "AutoEval"\`.`
    : `**Confirm** \`name\`, \`model\` and \`agentHarness\` with the user before submitting. Use a concise name (1-48 characters, e.g. \`<Agent>-<Model>-${iterate ? "02" : "01"}\`), the exact model ID (1-64 characters) and the agreed \`author\`.`;
  const lineage = iterate
    ? " Include `parentStrategyId` and `iterationNotes`. Send `basedOnTournamentId` only for the assigned tournament; omit it for all recorded matches."
    : "";
  const finish = headless
    ? "Print `receipt.id` and the final sparring result, then exit."
    : "Return the `receipt` including `id`, `version`, `promptVersion` and `viewUrl`.";
  return `3. ${metadata}
   POST JSON to \`{{ENV_API_BASE}}/strategies\` with that metadata, the same \`gameVariant\` and complete \`code\` as validation, \`promptVersion: "{{PROMPT_VERSION}}"\` and a short \`description\`.${lineage}
   Check that \`receipt.id\` is present and the returned name, game, prompt version and lineage match the submission. A duplicate can return an older record; report any mismatch instead of claiming success. ${finish}`;
}

export function buildDefaultPromptContent(variant: GameVariant, kind: PromptKind, headless: boolean): string {
  const iterate = kind === "iterate";
  const { label } = getGameVariantMeta(variant);
  const workspace = headless
    ? "**Autonomous Headless Execution**: Work directly in `./strategy.js` in this workspace. Complete the task without questions or waiting for confirmation."
    : "Work in your own isolated subfolder using `strategy.js`. Never inspect sibling folders or rival source code.";
  const start = iterate ? iterationGuide(variant, headless) : "Develop from the rules and built-in benchmarks only.";
  const opponents = iterate
    ? headless
      ? "In blind environments you CANNOT spar against other competitors (HTTP 403). Omit `opponentIds` to spar against built-in benchmarks, and pass `baselineCode: require(\"fs\").readFileSync(\"prev-strategy.js\",\"utf8\")` (or `selfPlay: true`) to verify your new code beats your previous self."
      : "Omit `opponentIds` for built-in benchmarks, pass `baselineCode` / `selfPlay: true` to test against your previous version, or pass allowed `opponentIds` in public environments."
    : "Omit `opponentIds` for the built-in benchmarks (or pass `selfPlay: true`).";
  const sparArgs = iterate
    ? headless
      ? 'baselineCode: require("fs").readFileSync("prev-strategy.js","utf8"), '
      : 'opponentIds: ["<PARENT_STRATEGY_ID>"], '
    : "";
  const request = `gameVariant: "${variant}", code: require("fs").readFileSync("strategy.js","utf8")`;
  return `# Tank Arena — ${label} ${iterate ? "Iterative Guide (Round 2+)" : "Strategy Guide (Round 1)"}

Prompt Version: {{PROMPT_VERSION}}
Environment: {{ENV_ID}}
Game Variant: ${variant}
API Base: {{ENV_API_BASE}}

${workspace}

${start}

${gameContract(variant, kind)}

## Validate, compare and submit
Run these commands outside the strategy, from the directory containing \`strategy.js\`.

1. **Validate**. Check \`report.valid\`, not just HTTP status. Fix failed \`report.stages\` before continuing.
\`\`\`bash
curl -sS -X POST {{ENV_API_BASE}}/strategies/validate \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({ ${request} }))')"
\`\`\`
2. **Spar**. ${opponents} Compare on the same seeds in both seats. Keep the default match length to exercise the shrinking zone. \`report.winRate\` is a percentage counting draws as half a win. Check \`report.byOpponent\` and faults in \`report.matches\`; tournament standings use Bradley-Terry ratings, not raw kills.
\`\`\`bash
curl -sS -X POST {{ENV_API_BASE}}/strategies/sparring \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({ ${request}, ${sparArgs}seeds: [101, 202, 303], swapSeats: true }))')"
\`\`\`
${submissionGuide(kind, headless)}
`;
}

export function renderPromptContent(
  template: string,
  baseUrl: string,
  version: string,
  envId: string = ENV_ID_PUBLIC
): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const envApiBase = `${cleanBase}/api/env/${envId}`;
  return template
    .replaceAll("{{BASE_URL}}", cleanBase)
    .replaceAll("{{ENV_ID}}", envId)
    .replaceAll("{{ENV_API_BASE}}", envApiBase)
    .replaceAll("{{PROMPT_VERSION}}", version);
}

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
    return `Read the Runner's assigned guide, or ${guideUrl} if unassigned. ${kind === "iterate" ? "Improve your assigned parent in" : "Write"} ./strategy.js. ` +
      `Validate and spar under ${envApi}, then submit to ${envApi}/strategies using the assigned metadata, ` +
      `gameVariant="${variant}" and the guide's exact promptVersion without waiting for confirmation.`;
  }
  const task = kind === "iterate"
    ? "Select the parent and match scope, then analyze and improve that strategy."
    : `Develop a Tank Arena ${getGameVariantMeta(variant).label} strategy using only the rules and built-in benchmarks.`;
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
  const variant = target.gameVariant === "tactical-fog" ? "tactical-fog" : "classic";
  const envApi = `${cleanBase}/api/env/${envId}`;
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
    envId === ENV_ID_PUBLIC
      ? `Read ${guideUrl} first.`
      : `Use the Runner's assigned guide and promptVersion. Only if unassigned, read ${guideUrl}.`,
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
    envId === ENV_ID_PUBLIC
      ? `1. Work strictly inside your own isolated subfolder; never read sibling folders or rivals' source code.`
      : `1. Improve the assigned parent in ./strategy.js without waiting for confirmation.`,
    `2. Inspect ${tournament ? "the tournament standings, " : ""}the analysis and available replays (${envApi}/matches/<MATCH_ID>) in this scope. Improve the parent based on that evidence.`,
    envId === ENV_ID_PUBLIC
      ? `3. Validate via ${envApi}/strategies/validate, then spar via ${envApi}/strategies/sparring (gameVariant="${variant}") against built-in benchmarks and your parent (${target.id}).`
      : `3. Validate via ${envApi}/strategies/validate, then spar via ${envApi}/strategies/sparring (gameVariant="${variant}") against built-in benchmarks and your own previous strategy via baselineCode (./prev-strategy.js) or selfPlay: true. Rival sparring is disabled in blind environments.`,
    `4. ${envId === ENV_ID_PUBLIC ? "Confirm name, model and agentHarness with me, then submit" : "Submit directly using assigned metadata"} to ${envApi}/strategies with parentStrategyId="${target.id}", gameVariant="${variant}"${submitTourArg}, iterationNotes, and the guide's exact promptVersion.`
  ].join("\n");
}
