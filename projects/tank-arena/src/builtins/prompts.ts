import { DEFAULT_RULES, TACTICAL_RULES } from "../engine/index.js";
import {
  actorDecisionBudgetMs,
  CLASSIC_THINKING_CONFIG,
  FIRST_CALL_CPU_WEIGHT,
  INIT_TIMEOUT_MS,
  TACTICAL_THINKING_CONFIG
} from "../sandbox/genericDriver.js";
import { MAX_SPARRING_SEEDS, SPARRING_TIME_BUDGET_MS } from "../sandbox/sparring.js";
import { MAX_STRATEGY_BYTES, VALIDATION_DECISION_BUDGET_MS } from "../sandbox/validator.js";
import type { GameVariant, PromptKind } from "../shared/types.js";
import { ENV_ID_PUBLIC, getGameVariantMeta } from "../shared/variants.js";

export {
  buildBootstrapInstruction,
  buildIterateBootstrapInstruction,
  type IteratePromptTarget,
  type IteratePromptTournament
} from "./bootstrap.js";

export const DEFAULT_PROMPT_VERSION = "20261219-220000";
export const DEFAULT_PROMPT_TITLE = "Classic Ricochet — Agent Strategy Guide (R1)";
export const DEFAULT_PROMPT_CHANGELOG =
  "State the match time budget, the validation decision budget and that crashing the match process forfeits.";

export const DEFAULT_ITERATE_PROMPT_VERSION = "20261220-130001";
export const DEFAULT_ITERATE_PROMPT_TITLE = "Classic Ricochet — Iterative Optimization Guide (R2+)";
export const DEFAULT_ITERATE_PROMPT_CHANGELOG =
  "Auto Eval R2+ tournaments seat the other agents' new strategies plus every previous-round strategy, including your parent.";

export const DEFAULT_TACTICAL_PROMPT_VERSION = "20261219-220002";
export const DEFAULT_TACTICAL_PROMPT_TITLE = "Tactical Fog 2v2 — Agent Strategy Guide (R1)";
export const DEFAULT_TACTICAL_PROMPT_CHANGELOG =
  "State the match time budget, the validation decision budget and that crashing the match process forfeits.";

export const DEFAULT_TACTICAL_ITERATE_PROMPT_VERSION = "20261220-130003";
export const DEFAULT_TACTICAL_ITERATE_PROMPT_TITLE = "Tactical Fog 2v2 — Iterative Optimization Guide (R2+)";
export const DEFAULT_TACTICAL_ITERATE_PROMPT_CHANGELOG =
  "Auto Eval R2+ tournaments seat the other agents' new strategies plus every previous-round strategy, including your parent.";

export interface StrategyLimits {
  maxCodeBytes: number;
  /** Normalized CPU ms charged as one game tick. */
  thinkingUnitMs: number;
  /** Wall-clock cap for one decision; exceeding it is a fault. */
  decisionHardCapMs: number;
  maxThinkingTicks: number;
  maxConsecutiveFaults: number;
  initTimeoutMs: number;
  /** Normalized thinking CPU all decisions of one strategy may use in a full-length match; more disqualifies. */
  matchDecisionCpuBudgetMs: number;
  /** Wall-clock the validation smoke test's decisions may take in total. */
  validationDecisionBudgetMs: number;
}

export function strategyLimits(variant: GameVariant): StrategyLimits {
  const cfg = variant === "tactical-fog" ? TACTICAL_THINKING_CONFIG : CLASSIC_THINKING_CONFIG;
  const rules = variant === "tactical-fog" ? TACTICAL_RULES : DEFAULT_RULES;
  return {
    maxCodeBytes: MAX_STRATEGY_BYTES,
    thinkingUnitMs: cfg.unitCpuMs,
    decisionHardCapMs: cfg.hardTimeoutMs,
    maxThinkingTicks: cfg.maxStallTicks,
    maxConsecutiveFaults: cfg.maxConsecutiveFaults,
    initTimeoutMs: INIT_TIMEOUT_MS,
    matchDecisionCpuBudgetMs: actorDecisionBudgetMs(rules.maxTicks, cfg),
    validationDecisionBudgetMs: VALIDATION_DECISION_BUDGET_MS
  };
}

function classicGame(): string {
  const r = DEFAULT_RULES;
  return `## Classic Ricochet
- Full visibility, 1v1 or free-for-all (2-4 tanks). Last survivor wins; no survivors means a draw. At timeout only survivors compete: a unique leader in kills wins, otherwise draw.
- Safe zone: a match lasts up to ${r.maxTicks} ticks. From tick ${r.shrinkStartTick} (\`rules.shrinkStartTick\`), \`state.safeZone\` shrinks linearly to a centered 180 x 140 rectangle at tick ${r.maxTicks}. A tank whose center is outside after movement and shell resolution is eliminated immediately (\`cause: "zone"\`), not credited as a self-kill.
- One hit eliminates a tank. Shells bounce up to \`maxBounces\` times and can hit their owner after \`selfDamageGrace\`. Ammo is unlimited; cooldown and the per-tank active shell cap still apply.
- Implement \`function decide(state, memory)\` returning \`{ drive, turn, fire }\`. The tank turns, moves along the new angle, resolves collisions, then fires along that angle if the muzzle is clear.

Live state:
- \`me { id, name, x, y, angle, radius, alive, cooldown, activeShells, maxShells }\`; \`enemies[]\` omits the two shell counts and includes eliminated opponents. Check \`alive\`.
- \`shells[] { id, ownerId, x, y, vx, vy, bouncesLeft, ttl }\` includes your own shells.
- \`arena { width, height, cols, rows, cellSize, walls: [{ x1, y1, x2, y2 }] }\` is a symmetric 10 x 7 maze (900 x 630); \`safeZone { minX, minY, maxX, maxY }\` is top-level.`;
}

const CLASSIC_EXAMPLE = `function init(meta, memory) { /* optional: meta = { seed, seat, totalTanks, strategyName } */ }
function decide(state, memory) {
  return { drive: 0, turn: 0, fire: false };
}`;

function tacticalGame(): string {
  const r = TACTICAL_RULES;
  return `## Tactical Fog 2v2
- One strategy controls a pair. Last team with a survivor wins; simultaneous elimination draws. At timeout compare surviving HP, then surviving tank count, then total team kills (including those by fallen allies); a tie draws.
- Safe zone: a match lasts up to ${r.maxTicks} ticks. From tick ${r.shrinkStartTick} (\`rules.shrinkStartTick\`), \`state.map.safeZone\` shrinks linearly to a centered 240 x 180 rectangle at tick ${r.maxTicks}. Each tank loses 1 HP per 30 consecutive ticks with its center outside. Re-entry resets the counter.
- Implement \`function decideSquad(state, memory)\` returning \`{ [ally.id]: { drive, turn, turretTurn, fire } }\`. Use actual IDs (team 0: 0,1; team 1: 2,3), not array indices. Missing actions idle. Check \`alive\` on both allies.
- Hull turn rate is \`turnSpeed * (1 - 0.25 * abs(drive))\`. The turret inherits hull rotation plus \`turretTurn * turretSpeed * dt\`. Movement follows the new hull angle. Firing uses the new turret angle after collisions and requires a clear muzzle, ammo, cooldown ready and a free shell slot.
- Ammo and active shell limits are per tank. Any of the four depots works regardless of team. Keep the center inside with \`abs(drive) < 0.05\` and \`fire: false\` for 30 ticks per shell; turning the hull and turret is allowed. Leaving, moving, attempting to fire or a damaging ram resets progress.
- Shell damage by incoming direction relative to hull: front (<=50 degrees) 1, side (>50 and <130) 2, rear (>=130) 3. A bounced shell adds 1 once. Friendly fire applies; only the owner has initial grace. Rams at or above \`ramMinClosingSpeed\` damage both tanks (front 1, otherwise 2), even allies, with a per-pair cooldown.

Live state (shared by both allies):
- \`team\`, \`allies[] { id, x, y, hullAngle, turretAngle, radius, hp, maxHp, alive, ammo, maxAmmo, activeShells, maxShells, cooldown, reloadingProgress, inBush, concealmentBroken }\`.
- \`map { width, height, cols, rows, cellSize, safeZone: { minX, minY, maxX, maxY }, exploredCells, discoveredWalls, discoveredBushes, discoveredDepots }\`: a point-symmetric 12 x 8 maze (1080 x 720). Only initial discoveries are known at tick 0. Explored cell IDs (\`row * cols + col\`), wall segments (\`x1,y1,x2,y2\`), bushes and depots (\`id,x,y,radius\`, plus depot \`team\`) persist. Explored does not mean currently visible.
- \`visibleEnemies[] { id, x, y, hullAngle, turretAngle, radius, hp, maxHp, inBush }\` lists living enemies (there is no \`alive\` field) within \`visionRadius\` and line of sight of a living ally. An enemy in a bush is spotted only at half that range; for \`muzzleRevealSeconds\` after firing it is spotted within \`muzzleRevealRadius\` instead, still requiring line of sight. No field reports how many enemies remain alive.
- Sight lines are blocked by walls and by any wreck smoke disk they cross (\`wreckSmokeRadius\`, \`wreckSmokeDuration\`), including a cloud that contains the observer or the target, so smoke blocks both directions alike. Smoke blocks sight only; shells pass through it.
- \`visibleSmokes[] { id, x, y, radius, ttl }\` lists every cloud any part of which is within a living ally's vision range and not behind walls; smoke never hides itself. Short-lived \`soundPings[] { x, y, tick, kind: "fire" | "ram" }\` from unseen events have up to 20 px jitter per axis.
- \`visibleShells[] { id, ownerId, ownerTeam, x, y, vx, vy, bouncesLeft, ttl }\` includes all friendly shells but only visible enemy shells.`;
}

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
  const limits = strategyLimits(variant);
  const example = kind === "initial" ? `

Minimal valid shape (replace the idle action with your logic):
\`\`\`js
${tactical ? TACTICAL_EXAMPLE : CLASSIC_EXAMPLE}
\`\`\`` : "";

  return `${tactical ? tacticalGame() : classicGame()}

## Strategy contract
Use synchronous, self-contained ES2022 JavaScript (at most ${limits.maxCodeBytes} UTF-8 bytes). No imports, require, network (fetch, WebSocket, XMLHttpRequest), process/globalThis, timers, eval, Function or \`__proto__\`. The security scan matches these names anywhere outside comments, including your own identifiers and strings. \`Atomics.wait\`, \`Atomics.waitAsync\` and \`FinalizationRegistry\` do not exist. Optional \`init(meta, memory)\` runs once per match; \`memory\` persists across decisions in that match.
Use finite numbers in [-1, 1] for movement and rotation, a boolean for \`fire\`. Positive drive is forward. Coordinates are pixels (+x right, +y down), angles are radians from +x, positive turn is clockwise. Speeds are per second.${example}

Every decision receives \`state.tick\`, \`dt\` (seconds), \`time\`, \`rules\` and \`telemetry { lastCpuMs, lastThinkTicks, totalStalledTicks, unitCpuMs }\` in addition to the fields above. Use the live \`state.rules\` for the current match. Defaults from \`GET {{ENV_API_BASE}}/games/${variant}/spec\`:
\`\`\`json
${JSON.stringify(rules)}
\`\`\`

## Thinking time and faults
Values below are also in \`limits\` of the spec.
- Thinking unit ${limits.thinkingUnitMs} ms: each decision's normalized CPU time (first call weighted by ${FIRST_CALL_CPU_WEIGHT}) costs \`ceil(ms / ${limits.thinkingUnitMs})\` ticks, at least 1 and at most ${limits.maxThinkingTicks}. A slower decision stalls the tank: for the first N-1 ticks the previous drive and turn continue with fire off${tactical ? " and turretTurn zero" : ""}, then the queued action executes, with no new decision meanwhile. Every slow decision costs ticks, so keep each one, not just the average, under the unit; \`telemetry.totalStalledTicks\` counts the loss.
- Hard cap ${limits.decisionHardCapMs} ms: a decision still running then is interrupted and counts as a fault; the tank coasts while it restarts. An exception or invalid action is also a fault. A single fault is not fatal; ${limits.maxConsecutiveFaults} consecutive faults disqualify the strategy.
- Init timeout ${limits.initTimeoutMs} ms: loading the code and running \`init\` happen once at boot. A boot failure (missing entry function, exception or timeout) disqualifies immediately.
- Match CPU budget ${limits.matchDecisionCpuBudgetMs / 1000} s: once a strategy's decisions have used that much normalized CPU time (as charged above) in one ${rules.maxTicks}-tick match (proportionally less in shorter matches), it is disqualified. Thinking latency charges at most half of it; only repeated slow faults (exceptions, invalid actions or hard-cap timeouts) can reach it. Code that crashes or exhausts the memory of the shared match process forfeits its seat.
- Validation checks syntax, sandbox security, the interface and a 120-tick smoke test from both sides. It rejects failures and a smoke test whose decisions take more than ${limits.validationDecisionBudgetMs / 1000} s in total (wall-clock), not otherwise slow decisions under the hard cap; its report shows decision timings and estimated stalled ticks, not a promise of one decision per tick.`;
}

function iterationGuide(variant: GameVariant, headless: boolean): string {
  const replay = variant === "tactical-fog"
    ? "Use `replay.tacticalArena`, `replay.tacticalRules` and `replay.tacticalFrames`, not the Classic placeholders. The full map and both teams' positions are for offline diagnosis only. Check what was observable in live squad state. `replay.actionTape.ticks[t][tankId]` is `[drive, turn, turretTurn, fire]` or null for IDs 0-3."
    : "Use `replay.arena`, `replay.rules` and `replay.frames`. Distinguish zone eliminations (`cause: \"zone\"`) from self-hits and other hits. `replay.actionTape.ticks[t][seat]` is `[drive, turn, fire]` or null.";
  const source = headless
    ? "This blind environment hides the source of every non-built-in strategy, including your parent in analysis. Improve the registered parent the Runner placed in `./strategy.js`; `./prev-strategy.js` is the same code and must stay unmodified. Diagnose rivals only from the previous round's tournament replays and analysis; do not spar against rival strategies."
    : "Public analysis and strategy endpoints can return source code. Start with `analysis.code` of your selected parent in your isolated folder; do not read rival source or spar against rival strategies. You may inspect all recorded match replays in this public environment to diagnose rivals and field trends.";
  return `## Diagnose before editing
${source} Treat rivals as black boxes and diagnose them from replays only. Use only the assigned match scope.
In your shell, export \`PARENT_ID\` (the parent strategy ID) and, only for a tournament scope, \`TOURNAMENT_ID\`.
- Parent: \`GET {{ENV_API_BASE}}/strategies/$PARENT_ID/analysis\`. For a tournament scope, append \`?tournamentId=$TOURNAMENT_ID\` and read \`GET {{ENV_API_BASE}}/tournaments/$TOURNAMENT_ID\` for \`tournament.standings\`, \`tournament.matrix\` and \`matches\`. For all recorded matches, omit the query parameter.
- Inspect \`analysis.scope\`, \`analysis.summary\` and \`analysis.sampleLossesAndDraws\`. Follow relevant \`replayApiUrl\` links or \`GET {{ENV_API_BASE}}/matches/$MATCH_ID\`. If there are no examples, use sparring to establish a baseline.
- ${replay}
- Frame 0 is the initial state. Applied actions at tick t produce frame t+1 and its \`events\`. Tape fire is 0/1, not the live boolean. Use \`?compact=1\` only if frames are unnecessary; older replays may have frames without a tape.
- Change the parent to address observed weaknesses, staying under the size limit: remove code your changes make obsolete instead of only adding. Record the evidence, changes and comparison in \`iterationNotes\`.`;
}

function sparringGuide(variant: GameVariant, kind: PromptKind, headless: boolean, request: string): string {
  const builtins = getGameVariantMeta(variant).defaultSparringOpponents.map((id) => `\`${id}\``).join(", ");
  const curl = (extra: string) => `\`\`\`bash
curl -sS -X POST {{ENV_API_BASE}}/strategies/sparring \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({ ${request}, ${extra}seeds: [101, 202, 303], swapSeats: true }))')"
\`\`\``;
  const benchmark = `Omit \`opponentIds\`, \`baselineCode\` and \`selfPlay\` to play the built-in benchmarks (${builtins}). Sending \`baselineCode\` or \`selfPlay\` without \`opponentIds\` replaces the benchmarks. \`selfPlay: true\` plays a mirror of your own code: a symmetry check only, never evidence of strength.`;
  const report = "Keep the default match length to exercise the shrinking zone. `report.winRate` is a percentage counting draws as half a win. Check `report.byOpponent` and faults in `report.matches`; tournament standings use Bradley-Terry ratings, not raw kills.";
  const seeds = `Each seed generates a different map and tournaments use seeds you have not tried, so vary \`seeds\` between runs (at most ${MAX_SPARRING_SEEDS} per request) and confirm an improvement on seeds you did not tune on.`;
  const budget = `The server is shared: send one sparring request at a time. A request starts no new game after ${SPARRING_TIME_BUDGET_MS / 1000} s and returns the games it finished (\`report.truncated\`, \`report.requestedGames\`), so spread a large sample over several requests.`;
  const ownRivals = "write one or two rivals of a deliberately different style yourself (for example one that rushes and one that holds back) and spar against each as `baselineCode`";
  const rivalModel = "write a sparring partner that copies the strongest rival's habits you saw in the replays (how it moves, faces its armor and picks shots) and spar against it as `baselineCode`: most entries in the next tournament are rivals, not your parent";
  if (kind === "initial") {
    return `2. **Spar**. ${benchmark} ${report}
${curl("")}
   The benchmarks are only a floor (see Goal), so also ${ownRivals}. ${seeds} ${budget}`;
  }
  const parent = headless
    ? "pass `baselineCode` with the unmodified registered parent in `./prev-strategy.js` (`sparring-baseline` in the report). Rival IDs in `opponentIds` return HTTP 403 in blind environments."
    : "pass only your own parent ID in `opponentIds`, or the parent's code as `baselineCode`. Never pass rival strategy IDs.";
  const rivals = headless
    ? `Rival model: rival sparring is disabled here (rival IDs return HTTP 403), so ${rivalModel}.`
    : `Rival model: rival sparring is not allowed (inspect recorded public replays instead), so ${rivalModel}.`;
  const parentArgs = headless
    ? 'baselineCode: require("fs").readFileSync("prev-strategy.js","utf8"), '
    : "opponentIds: [process.env.PARENT_ID], ";
  return `2. **Spar in separate requests** with identical \`seeds\`, \`swapSeats\` and match length.
   - Benchmark run: ${benchmark}
${curl("")}
   - Parent run: ${parent}
${curl(parentArgs)}
   - ${rivals}
   Before reporting an improvement, confirm in \`report.byOpponent\` that each run played the intended opponents. To compare with the parent against the same opponents, send the parent's code as \`code\` in an otherwise identical request. ${seeds} ${budget} ${report}`;
}

function submissionGuide(kind: PromptKind, headless: boolean): string {
  const iterate = kind === "iterate";
  const metadata = headless
    ? `**Submit ${iterate ? "Linked Child " : ""}Directly (No User Confirmation)** with the exact assigned \`name\`, \`model\`, \`agentHarness\` and \`author: "AutoEval"\`.`
    : `**Confirm** \`name\`, \`model\` and \`agentHarness\` with the user before submitting. Use a concise name (1-48 characters, e.g. \`<Agent>-<Model>-${iterate ? "02" : "01"}\`), the exact model ID (1-64 characters) and the agreed \`author\`.`;
  const lineage = iterate
    ? " Include `parentStrategyId` and `iterationNotes`. Send `basedOnTournamentId` only with the assigned tournament's ID; for all-match iteration omit both the `tournamentId` query parameter and the `basedOnTournamentId` field."
    : "";
  const finish = headless
    ? "Print `receipt.id` and the final sparring results, then exit."
    : "Return the `receipt` including `id`, `version`, `promptVersion` and `viewUrl`.";
  return `3. ${metadata}
   POST JSON to \`{{ENV_API_BASE}}/strategies\` with that metadata, the same \`gameVariant\` and complete \`code\` as validation, \`promptVersion: "{{PROMPT_VERSION}}"\` and a short \`description\`.${lineage}
   Check that \`receipt.id\` is present and the returned name, game, prompt version and lineage match the submission. A duplicate can return an older record; report any mismatch instead of claiming success. ${finish}`;
}

function goalSection(variant: GameVariant, kind: PromptKind, headless: boolean): string {
  const iterate = kind === "iterate";
  const field = headless
    ? iterate
      ? "the other agents' new strategies plus every strategy submitted in the previous round, including your own parent, in this experiment's next round tournament"
      : "the other agents' strategies in this experiment's round tournament"
    : "the other strategies submitted to this environment";
  const ffa = !headless && getGameVariantMeta(variant).supportsFfa
    ? " In a free-for-all the winner beats every other tank and a draw ties every pair."
    : "";
  const board = headless ? "" : " The public leaderboard rates every eligible recorded match the same way.";
  const parent = iterate
    ? " Beating your parent is evidence, not the goal: your child is rated against the field like any other strategy."
    : "";
  return `## Goal
Win as many games as possible against ${field}. Tournaments play several seeds, each generating a map you have not seen, and rank by Bradley-Terry rating, where a draw is half a win for both sides.${ffa}${board} Two strategies that never engage draw, so avoiding fights caps you at half a win against cautious rivals.
The built-in benchmarks are only a floor: strong strategies beat them almost every game, so a high benchmark win rate does not separate a strong strategy from a mediocre one.${parent}`;
}

export function buildDefaultPromptContent(variant: GameVariant, kind: PromptKind, headless: boolean): string {
  const iterate = kind === "iterate";
  const { label } = getGameVariantMeta(variant);
  const required = iterate
    ? "assigned metadata (`name`, `model`, `agentHarness`) and the registered parent in `./strategy.js` and `./prev-strategy.js`"
    : "assigned metadata (`name`, `model`, `agentHarness`)";
  const workspace = headless
    ? `**Autonomous Headless Execution**: Work directly in \`./strategy.js\` in this workspace. Complete an assigned Eval Runner job without questions or waiting for confirmation. It requires ${required}; if any is missing, stop and report what is missing instead of submitting. Use only this environment's API: never fetch strategies from another environment, including \`public\`, or from source repositories.`
    : "Work in your own isolated subfolder using `strategy.js`. Never inspect sibling folders or rival source code.";
  const start = iterate
    ? iterationGuide(variant, headless)
    : "Develop only from the rules, the built-in benchmarks and rivals you write yourself.";
  const request = `gameVariant: "${variant}", code: require("fs").readFileSync("strategy.js","utf8")`;
  return `# Tank Arena — ${label} ${iterate ? "Iterative Guide (Round 2+)" : "Strategy Guide (Round 1)"}

Prompt Version: {{PROMPT_VERSION}}
Environment: {{ENV_ID}}
Game Variant: ${variant}
API Base: {{ENV_API_BASE}}

${workspace}

${goalSection(variant, kind, headless)}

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
${sparringGuide(variant, kind, headless, request)}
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
