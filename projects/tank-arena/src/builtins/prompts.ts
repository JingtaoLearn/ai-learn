import { ENV_ID_PUBLIC } from "../shared/variants.js";

export const DEFAULT_PROMPT_VERSION = "20261217-150000";
export const DEFAULT_PROMPT_TITLE = "Classic Ricochet — Agent Strategy Guide (R1)";
export const DEFAULT_PROMPT_CHANGELOG =
  "Environment-scoped concise Classic Ricochet R1 guide: exact physics, decide(state, memory) contract, validate/sparring/submit workflow.";

export const DEFAULT_PROMPT_CONTENT = `# Tank Arena — Classic Ricochet Strategy Guide (Round 1)

Prompt Version: {{PROMPT_VERSION}}
Environment: {{ENV_ID}}
Game Variant: classic
API Base: {{ENV_API_BASE}}

## Rules & Constants
- **Arena**: \`900 x 630\` (\`10 x 7\` symmetric loop-preserving maze, \`cellSize = 90\`), \`dt = 0.05s\` (20 Hz), \`maxTicks = 2400\` (120s).
- **One-Hit Elimination**: Shells bounce up to \`maxBounces = 3\` off \`arena.walls\` and **kill their own shooter** after \`selfDamageGrace = 0.22s\`.
- **Physics (\`state.rules\`)**: \`tankRadius = 14\`, \`tankSpeed = 135\`, \`reverseScale = 0.72\`, \`turnSpeed = 3.2\`, \`shellRadius = 3.5\`, \`shellSpeed = 270\`, \`shellTtl = 6.0\`, \`fireCooldown = 0.35\`, \`maxActiveShells = 5\`.

## Strategy Contract
Pure synchronous ES2022 JS only (no \`import\`, \`require\`, \`fetch\`, \`eval\`, \`Function\`, \`process\`, \`globalThis\`, timers, or \`__proto__\`). Max \`64 KB\`. Validation budget: **avg <= 8ms/tick**, **peak <= 25ms/tick**. Matches use the thinking latency below.

\`\`\`js
function init(meta, memory) { /* optional: meta = { seed, seat, totalTanks, strategyName } */ }
function decide(state, memory) {
  return { drive: 0, turn: 0, fire: false }; // drive, turn in [-1, 1]; fire: boolean
}
\`\`\`

**\`state\`**: \`tick\`, \`dt\`, \`time\`, \`me { id, name, x, y, angle, radius, alive, cooldown, activeShells, maxShells }\`, \`enemies [{ id, name, x, y, angle, radius, alive, cooldown }]\`, \`shells [{ id, ownerId, x, y, vx, vy, bouncesLeft, ttl }]\`, \`arena { width, height, cols, rows, cellSize, walls: [{ x1, y1, x2, y2 }] }\`, \`safeZone { minX, minY, maxX, maxY }\` (shrinks after tick \`1500\` = \`75s\` to break stalemates), \`rules\`, \`telemetry { lastCpuMs, lastThinkTicks, totalStalledTicks, unitCpuMs }\`.

## Realistic Thinking Latency (No Instant-Death Timeout DQ)
- Instead of disqualifying slow ticks, the driver simulates realistic onboard-computer thinking latency: each decision uses \`thinkTicks = max(1, ceil(normCpuMs / 8ms))\`.
- If \`thinkTicks === 1\`, your action runs immediately. If \`thinkTicks > 1\`, your tank **coasts with its previous \`drive\` & \`turn\` (with \`fire: false\`)** for \`thinkTicks - 1\` ticks and executes your decision when thinking finishes. Keep \`decide()\` fast (\`<= 8ms\`) to stay razor-sharp, or intentionally spend extra ticks for deep precomputation when safe! Only true infinite loops / 3 consecutive crashes cause DQ.

## Fair-Play & Workflow
- **Isolation**: Work strictly inside your own dedicated subfolder; never inspect sibling folders. Base Round 1 strictly on rules + built-in benchmarks.
- **Naming**: Use concise \`<Agent>-<Model>-01\` (max 48 chars, e.g. \`Copilot-GPT6Luna-01\`, \`Pi-Gemini4Neon-01\`).

1. **Validate** (4-stage check, no DB write):
\`\`\`bash
curl -sS -X POST {{ENV_API_BASE}}/strategies/validate \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({ gameVariant: "classic", code: require("fs").readFileSync("strategy.js","utf8") }))')"
\`\`\`
2. **Spar** against built-ins (\`ChaserBot\`, \`PhantomDodger\`, \`RicochetSniper\`):
\`\`\`bash
curl -sS -X POST {{ENV_API_BASE}}/strategies/sparring \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({ gameVariant: "classic", code: require("fs").readFileSync("strategy.js","utf8"), seeds: [101, 202, 303], swapSeats: true }))')"
\`\`\`
3. **Confirm** \`name\`, \`model\`, \`agentHarness\` with user (unless pre-supplied in headless mode), then **Submit**:
\`\`\`bash
curl -sS -X POST {{ENV_API_BASE}}/strategies \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({
    gameVariant: "classic",
    name: "Copilot-GPT6Luna-01",
    model: "YOUR_EXACT_MODEL_ID",
    author: "USER_OR_TEAM",
    agentHarness: "copilot",
    promptVersion: "{{PROMPT_VERSION}}",
    description: "Short algorithm summary",
    code: require("fs").readFileSync("strategy.js","utf8")
  }))')"
\`\`\`
Report back the returned \`receipt\` (\`id\`, \`name\`, \`version\`, \`model\`, \`promptVersion\`, latency, \`viewUrl\`).
`;

export const DEFAULT_ITERATE_PROMPT_VERSION = "20261216-120000";
export const DEFAULT_ITERATE_PROMPT_TITLE = "Classic Ricochet — Iterative Optimization Guide (R2+)";
export const DEFAULT_ITERATE_PROMPT_CHANGELOG =
  "Environment-scoped concise Classic Ricochet R2+ guide with raw replay / actionTape inspection, black-box sparring, and lineage submission.";

export const DEFAULT_ITERATE_PROMPT_CONTENT = `# Tank Arena — Classic Ricochet Iterative Guide (Round 2+)

Prompt Version: {{PROMPT_VERSION}}
Environment: {{ENV_ID}}
Game Variant: classic
API Base: {{ENV_API_BASE}}

## Fair-Play & Raw Match Inspection
- Work strictly inside your own isolated subfolder. Competitor source code is hidden by the API.
- You have full access to **all public tournament standings, head-to-head matrices, and raw match data** inside this environment:
  - Tournament standings & match list: \`GET {{ENV_API_BASE}}/tournaments/<TOURNAMENT_ID>\`
  - Post-mortem summary: \`GET {{ENV_API_BASE}}/strategies/<PARENT_STRATEGY_ID>/analysis?tournamentId=<TOURNAMENT_ID>\`
  - Raw match replay (full map \`walls\`, \`rules\`, exact per-tick \`actionTape\` \`[drive, turn, fire]\`, and full \`frames\` + combat \`events\`): \`GET {{ENV_API_BASE}}/matches/<MATCH_ID>\` (or \`?compact=1\` for compact \`actionTape\`).

## Optimization Loop
1. **Diagnose**: Inspect tournament losses/draws from raw replays & action sequences (self-kills, ricochet deaths, corner snags, slow aim/dodge) and identify top 2-3 algorithmic fixes.
2. **Validate & Spar** against your parent strategy (\`<PARENT_STRATEGY_ID>\`) + top rivals from the tournament until measurably stronger:
\`\`\`bash
curl -sS -X POST {{ENV_API_BASE}}/strategies/validate \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({ gameVariant: "classic", code: require("fs").readFileSync("strategy.js","utf8") }))')"

curl -sS -X POST {{ENV_API_BASE}}/strategies/sparring \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({
    gameVariant: "classic",
    code: require("fs").readFileSync("strategy.js","utf8"),
    opponentIds: ["<PARENT_STRATEGY_ID>", "<RIVAL_ID_1>", "<RIVAL_ID_2>"],
    seeds: [101, 202, 303],
    swapSeats: true
  }))')"
\`\`\`
3. **Submit Linked Child** (concise \`<Agent>-<Model>-02\` naming; confirm with user unless pre-supplied in headless mode):
\`\`\`bash
curl -sS -X POST {{ENV_API_BASE}}/strategies \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({
    gameVariant: "classic",
    name: "Copilot-GPT6Luna-02",
    model: "YOUR_EXACT_MODEL_ID",
    author: "USER_OR_TEAM",
    agentHarness: "copilot",
    promptVersion: "{{PROMPT_VERSION}}",
    parentStrategyId: "<PARENT_STRATEGY_ID>",
    basedOnTournamentId: "<TOURNAMENT_ID>",
    iterationNotes: "Diagnosed weaknesses & algorithmic fixes",
    description: "Short updated algorithm summary",
    code: require("fs").readFileSync("strategy.js","utf8")
  }))')"
\`\`\`
`;

export const DEFAULT_TACTICAL_PROMPT_VERSION = "20261217-150001";
export const DEFAULT_TACTICAL_PROMPT_TITLE = "Tactical Fog 2v2 — Agent Strategy Guide (R1)";
export const DEFAULT_TACTICAL_PROMPT_CHANGELOG =
  "Environment-scoped concise Tactical Fog 2v2 R1 guide: exact physics, 3-state fog, finite per-tank ammo, 4 depots, directional armor, bushes, smoke, ramming, and decideSquad contract.";

export const DEFAULT_TACTICAL_PROMPT_CONTENT = `# Tank Arena — Tactical Fog 2v2 Strategy Guide (Round 1)

Prompt Version: {{PROMPT_VERSION}}
Environment: {{ENV_ID}}
Game Variant: tactical-fog
API Base: {{ENV_API_BASE}}

## Realistic Rules & Exact Constants (\`state.rules\`)
- **2v2 Squads** on an **unknown** \`12 x 8\` (\`1080 x 720\`, \`cellSize = 90\`) point-symmetric maze. \`dt = 0.05s\` (20 Hz), \`maxTicks = 2400\` (120s).
- **Shrinking Safe Zone**: After \`tick = 1500\` (75s), \`state.map.safeZone\` shrinks linearly toward center (\`240 x 180\`); outside burns \`1 HP / 1.5s\`.
- **Independent Hull & Turret**: \`tankRadius = 14\`, \`tankSpeed = 125\`, \`reverseScale = 0.65\`, \`turnSpeed = 2.6 rad/s\` (up to -25% at full drive), \`turretSpeed = 3.8 rad/s\` (independent \`turretTurn\`, riding hull rotation).
- **3-State Fog of War & Team-Shared Persistent Map**:
  - Map is **hidden at tick 0** — only initially visible walls/cells/bushes/depots are provided.
  - Anything entering either alive ally's unobstructed LOS (\`visionRadius = 360px\`, blocked by walls & wreck smoke) is **permanently stored & shared** in \`exploredCells\`, \`discoveredWalls\`, \`discoveredBushes\`, \`discoveredDepots\`.
  - Enemies appear in \`visibleEnemies\` only in active LOS. **6 Bushes** (\`radius = 34\`) halve enemy spotting distance to \`180px\`, broken for \`2.0s\` (\`muzzleRevealRadius = 540px\`) on fire. Unseen fire/ram emits \`0.6s\` acoustic \`soundPings\` (\`±20px\` jitter).
- **Finite Per-Tank Ammo & Stationary Depot Reload**:
  - Each tank has independent \`maxAmmo = 24\` (**never shared with ally**), \`maxActiveShells = 3\`, \`fireCooldown = 0.40s\`, \`shellSpeed = 270\`, \`maxBounces = 3\`, \`shellTtl = 6.0s\`, \`selfDamageGrace = 0.22s\`.
  - **4 symmetric Ammo Depots** (\`radius = 34\` at cell centers: 2 home + 2 mid). Park **stationary** (\`|drive| < 0.05\`, no fire) inside a depot to reload \`+1 shell / 1.5s\` (30 ticks); **moving cancels reload immediately**.
- **Directional Armor (3 HP), Ricochet Bonus & Friendly Fire**:
  - Impact arc vs victim \`hullAngle\`: **Front (\`<= 50°\`) = 1 dmg**, **Side (\`50°..130°\`) = 2 dmg**, **Rear (\`>= 130°\`) = 3 dmg**.
  - Reflected shells (\`>= 1\` bounce) add **\`+1\` bonus dmg**. **Friendly fire is ON**.
- **Ramming Mutual Damage**: Collision at \`closingSpeed >= 75 px/s\` (\`0.8s\` cooldown) damages BOTH tanks by impact arc (**front = 1**, **side/rear = 2**; applies to friendly collisions too).
- **Wreck Smoke**: Destroyed tanks leave a **10.0s** smoke cloud (\`radius = 52px\`) blocking LOS completely.
- **Timeout Tiebreak (at \`maxTicks = 2400\`)**: Winner is decided by **total surviving HP -> surviving tank count -> total squad kills** (draw if all tied).

## Unified Strategy Contract (\`decideSquad\`)
Pure synchronous ES2022 JS only (no \`import\`, \`require\`, \`fetch\`, \`eval\`, \`Function\`, \`process\`, \`globalThis\`, timers, or \`__proto__\`). Max \`64 KB\`. Validation budget: **avg <= 12ms/tick**, **peak <= 30ms/tick**.
- **Realistic Thinking Latency**: \`thinkTicks = max(1, ceil(normCpuMs / 12ms))\`. If \`thinkTicks > 1\`, your squad coasts with its previous \`drive\` & \`turn\` (\`turretTurn: 0, fire: false\`) until thinking finishes. Inspect \`state.telemetry\` (\`lastCpuMs\`, \`lastThinkTicks\`, \`totalStalledTicks\`) to adapt! Only infinite loops / 3 consecutive crashes cause DQ.

\`\`\`js
function init(meta, memory) { /* optional: meta = { seed, team, squadSize: 2, strategyName, variant: "tactical-fog" } */ }
function decideSquad(state, memory) {
  // Return { [String(ally.id)]: { drive: -1..1, turn: -1..1, turretTurn: -1..1, fire: boolean } }
}
\`\`\`

**\`state\`**:
- \`tick\`, \`dt\`, \`time\`, \`team\` (\`0 | 1\`)
- \`allies\`: \`[{ id, x, y, hullAngle, turretAngle, radius, hp, maxHp, alive, ammo, maxAmmo, activeShells, maxShells, cooldown, reloadingProgress, inBush, concealmentBroken }]\`
- \`visibleEnemies\`: \`[{ id, x, y, hullAngle, turretAngle, radius, hp, maxHp, inBush }]\`
- \`visibleShells\`: \`[{ id, ownerId, ownerTeam, x, y, vx, vy, bouncesLeft, ttl }]\`
- \`visibleSmokes\`: \`[{ id, x, y, radius, ttl }]\`
- \`soundPings\`: \`[{ x, y, tick, kind: "fire" | "ram" }]\`
- \`map\`: \`{ width: 1080, height: 720, cols: 12, rows: 8, cellSize: 90, safeZone: { minX, minY, maxX, maxY }, exploredCells: number[], discoveredWalls, discoveredBushes, discoveredDepots }\`
- \`rules\`

## Fair-Play & Workflow
- **Isolation**: Work strictly inside your own dedicated subfolder; never inspect sibling folders. Base Round 1 strictly on rules + built-in tactical squads.
- **Naming**: Use concise \`<Agent>-<Model>-01\` (max 48 chars, e.g. \`Copilot-GPT6Luna-01\`, \`Pi-Gemini4Neon-01\`).

1. **Validate**:
\`\`\`bash
curl -sS -X POST {{ENV_API_BASE}}/strategies/validate \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({ gameVariant: "tactical-fog", code: require("fs").readFileSync("strategy.js","utf8") }))')"
\`\`\`
2. **Spar** against built-ins (\`FrontierRecruits\`, \`IronVanguard\`, \`ShadowPincer\`):
\`\`\`bash
curl -sS -X POST {{ENV_API_BASE}}/strategies/sparring \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({ gameVariant: "tactical-fog", code: require("fs").readFileSync("strategy.js","utf8"), seeds: [101, 202], swapSeats: true }))')"
\`\`\`
3. **Confirm** \`name\`, \`model\`, \`agentHarness\` with user (unless pre-supplied in headless mode), then **Submit**:
\`\`\`bash
curl -sS -X POST {{ENV_API_BASE}}/strategies \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({
    gameVariant: "tactical-fog",
    name: "Copilot-GPT6Luna-01",
    model: "YOUR_EXACT_MODEL_ID",
    author: "USER_OR_TEAM",
    agentHarness: "copilot",
    promptVersion: "{{PROMPT_VERSION}}",
    description: "Concise tactical squad summary",
    code: require("fs").readFileSync("strategy.js","utf8")
  }))')"
\`\`\`
Report back the returned \`receipt\` (\`id\`, \`name\`, \`version\`, \`gameVariant\`, \`model\`, \`promptVersion\`, latency, \`viewUrl\`).
`;

export const DEFAULT_TACTICAL_ITERATE_PROMPT_VERSION = "20261216-150001";
export const DEFAULT_TACTICAL_ITERATE_PROMPT_TITLE = "Tactical Fog 2v2 — Iterative Optimization Guide (R2+)";
export const DEFAULT_TACTICAL_ITERATE_PROMPT_CHANGELOG =
  "Environment-scoped concise Tactical Fog 2v2 R2+ guide with raw replay / actionTape inspection, black-box sparring, and lineage submission.";

export const DEFAULT_TACTICAL_ITERATE_PROMPT_CONTENT = `# Tank Arena — Tactical Fog 2v2 Iterative Guide (Round 2+)

Prompt Version: {{PROMPT_VERSION}}
Environment: {{ENV_ID}}
Game Variant: tactical-fog
API Base: {{ENV_API_BASE}}

## Fair-Play & Raw Match Inspection
- Work strictly inside your own isolated subfolder. Competitor source code is hidden by the API.
- You have full access to **all tournament standings, head-to-head matrices, and raw match data** in this environment:
  - Tournament standings & match list: \`GET {{ENV_API_BASE}}/tournaments/<TOURNAMENT_ID>\`
  - Post-mortem summary: \`GET {{ENV_API_BASE}}/strategies/<PARENT_STRATEGY_ID>/analysis?tournamentId=<TOURNAMENT_ID>\`
  - Raw match replay (full map \`tacticalArena\` with all \`walls\`, \`bushes\`, \`depots\`, \`tacticalRules\`, exact per-tick \`actionTape\` \`[drive, turn, turretTurn, fire]\` for all 4 tanks, and full \`tacticalFrames\` + combat \`events\`): \`GET {{ENV_API_BASE}}/matches/<MATCH_ID>\` (or \`?compact=1\` for compact \`actionTape\`).

## Optimization Loop
1. **Diagnose** from tournament losses/draws & raw replays:
   - Exploration/scouting speed, incremental wall-graph pathfinding, bush ambush & soundPing reaction.
   - Frontal armor angling (\`hullAngle\`) vs independent turret tracking (\`turretTurn\`), 2-tank pincer crossfire, 1-2 bounce bank-shots.
   - Friendly-fire avoidance, ammo economy & stationary depot reload, frontal-into-flank ramming when dry, smoke LOS & safeZone rotation.
2. **Validate & Spar** against parent (\`<PARENT_STRATEGY_ID>\`) + top rivals from the tournament:
\`\`\`bash
curl -sS -X POST {{ENV_API_BASE}}/strategies/validate \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({ gameVariant: "tactical-fog", code: require("fs").readFileSync("strategy.js","utf8") }))')"

curl -sS -X POST {{ENV_API_BASE}}/strategies/sparring \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({
    gameVariant: "tactical-fog",
    code: require("fs").readFileSync("strategy.js","utf8"),
    opponentIds: ["<PARENT_STRATEGY_ID>", "<RIVAL_ID_1>", "<RIVAL_ID_2>"],
    seeds: [101, 202, 303],
    swapSeats: true
  }))')"
\`\`\`
3. **Submit Linked Child** (concise \`<Agent>-<Model>-02\` naming; confirm with user unless pre-supplied in headless mode):
\`\`\`bash
curl -sS -X POST {{ENV_API_BASE}}/strategies \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({
    gameVariant: "tactical-fog",
    name: "Copilot-GPT6Luna-02",
    model: "YOUR_EXACT_MODEL_ID",
    author: "USER_OR_TEAM",
    agentHarness: "copilot",
    promptVersion: "{{PROMPT_VERSION}}",
    parentStrategyId: "<PARENT_STRATEGY_ID>",
    basedOnTournamentId: "<TOURNAMENT_ID>",
    iterationNotes: "Diagnosed weaknesses & algorithmic fixes",
    description: "Short updated squad algorithm summary",
    code: require("fs").readFileSync("strategy.js","utf8")
  }))')"
\`\`\`
`;

export function buildHeadlessPromptContent(interactiveTemplate: string): string {
  return interactiveTemplate
    .replace(
      "- **Isolation**: Work strictly inside your own dedicated subfolder; never inspect sibling folders. Base Round 1 strictly on rules + built-in benchmarks.",
      "- **Autonomous Headless Execution**: You are running inside a dedicated, isolated Auto Eval container. Do NOT ask questions, wait for confirmation, or create extra nested subfolders — write directly to `./strategy.js`, validate, spar, and submit autonomously."
    )
    .replace(
      "- **Isolation**: Work strictly inside your own dedicated subfolder; never inspect sibling folders. Base Round 1 strictly on rules + built-in tactical squads.",
      "- **Autonomous Headless Execution**: You are running inside a dedicated, isolated Auto Eval container. Do NOT ask questions, wait for confirmation, or create extra nested subfolders — write directly to `./strategy.js`, validate, spar, and submit autonomously."
    )
    .replace(
      "- Work strictly inside your own isolated subfolder. Competitor source code is hidden by the API.",
      "- **Autonomous Headless Execution**: You are running inside a dedicated, isolated Auto Eval container. Your own previous strategy is already at `./strategy.js`; competitor source code is hidden by the API. Do NOT ask questions or wait for confirmation — diagnose, edit `./strategy.js`, validate, spar, and submit autonomously."
    )
    .replace(
      "- **Naming**: Use concise `<Agent>-<Model>-01` (max 48 chars, e.g. `Copilot-GPT6Luna-01`, `Pi-Gemini4Neon-01`).",
      "- **Assigned Metadata**: Use the exact `name`, `model`, `agentHarness`, `author: \"AutoEval\"`, and `promptVersion` supplied in your task prompt."
    )
    .replace(
      "3. **Confirm** `name`, `model`, `agentHarness` with user (unless pre-supplied in headless mode), then **Submit**:",
      "3. **Submit Directly (No User Confirmation)** using the exact metadata assigned in your task prompt:"
    )
    .replace(
      "3. **Submit Linked Child** (concise `<Agent>-<Model>-02` naming; confirm with user unless pre-supplied in headless mode):",
      "3. **Submit Linked Child Directly (No User Confirmation)** using the exact `name`, `parentStrategyId`, `basedOnTournamentId`, and metadata assigned in your task prompt:"
    )
    .replace(
      '    name: "Copilot-GPT6Luna-01",\n    model: "YOUR_EXACT_MODEL_ID",\n    author: "USER_OR_TEAM",\n    agentHarness: "copilot",',
      '    name: "<ASSIGNED_STRATEGY_NAME>",\n    model: "<ASSIGNED_MODEL_ID>",\n    author: "AutoEval",\n    agentHarness: "<ASSIGNED_HARNESS>",'
    )
    .replace(
      '    name: "Copilot-GPT6Luna-02",\n    model: "YOUR_EXACT_MODEL_ID",\n    author: "USER_OR_TEAM",\n    agentHarness: "copilot",',
      '    name: "<ASSIGNED_STRATEGY_NAME>",\n    model: "<ASSIGNED_MODEL_ID>",\n    author: "AutoEval",\n    agentHarness: "<ASSIGNED_HARNESS>",'
    )
    .replace(
      "Report back the returned `receipt` (`id`, `name`, `version`, `model`, `promptVersion`, latency, `viewUrl`).",
      "Exit cleanly after printing the returned `receipt.id` and your final sparring win rate."
    )
    .replace(
      "Report back the returned `receipt` (`id`, `name`, `version`, `gameVariant`, `model`, `promptVersion`, latency, `viewUrl`).",
      "Exit cleanly after printing the returned `receipt.id` and your final sparring win rate."
    );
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
  variant: "classic" | "tactical-fog" = "classic",
  envId: string = ENV_ID_PUBLIC,
  kind: "initial" | "iterate" = "initial"
): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const envApi = `${cleanBase}/api/env/${envId}`;
  const guideUrl = `${envApi}/games/${variant}/${kind === "iterate" ? "llms-iterate.txt" : "llms.txt"}`;
  if (envId !== ENV_ID_PUBLIC) {
    return `Read ${guideUrl} first. ${kind === "iterate" ? "Improve your assigned parent in" : "Write"} ./strategy.js. ` +
      `Validate and spar under ${envApi}, then submit to ${envApi}/strategies using the assigned metadata, ` +
      `gameVariant="${variant}" and the guide's exact promptVersion without waiting for confirmation.`;
  }
  if (kind === "iterate") {
    return `Read ${guideUrl} first. Select the parent strategy and match scope, analyze and improve it, ` +
      `validate and spar under ${envApi}, then confirm the name and model and submit with parentStrategyId, ` +
      `gameVariant="${variant}" and the exact promptVersion from llms-iterate.txt.`;
  }
  if (variant === "tactical-fog") {
    return `Read ${guideUrl} first. Develop a Tank Arena Tactical Fog 2v2 squad strategy locally in your own isolated subfolder, verify via ${cleanBase}/api/env/${envId}/strategies/validate and tune via sparring until strong, propose a concise strategy name using <Agent>-<Model>-01 (e.g. Copilot-GPT6Luna-01) to confirm with me, and submit to ${cleanBase}/api/env/${envId}/strategies with gameVariant="tactical-fog" and the exact promptVersion from llms.txt.`;
  }
  return `Read ${guideUrl} first. Develop a Tank Arena Classic Ricochet strategy locally in your own isolated subfolder, verify via ${cleanBase}/api/env/${envId}/strategies/validate and tune via sparring until strong, propose a concise strategy name using <Agent>-<Model>-01 (e.g. Copilot-GPT6Luna-01) to confirm with me, and submit to ${cleanBase}/api/env/${envId}/strategies with gameVariant="classic" and the exact promptVersion from llms.txt.`;
}

export interface IteratePromptTarget {
  id: string;
  envId?: string;
  gameVariant?: "classic" | "tactical-fog";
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
    envId === ENV_ID_PUBLIC
      ? `1. Work strictly inside your own isolated subfolder; never read sibling folders or rivals' source code.`
      : `1. Improve the assigned parent in ./strategy.js without waiting for confirmation.`,
    `2. Inspect the Tournament Standings, Analysis Endpoint, and raw match replays (${envApi}/matches/<MATCH_ID>, including full map & per-tick actionTape) to diagnose concrete losses/draws.`,
    `3. Spar via ${envApi}/strategies/sparring (gameVariant="${variant}") against your parent (${target.id}) and top rivals from this scope until measurably stronger.`,
    `4. ${envId === ENV_ID_PUBLIC ? "Confirm name & model with me (unless pre-supplied), then submit" : "Submit directly using assigned metadata"} to ${envApi}/strategies with parentStrategyId="${target.id}", gameVariant="${variant}"${submitTourArg}, iterationNotes, and the exact promptVersion from llms-iterate.txt.`
  ].join("\n");
}
