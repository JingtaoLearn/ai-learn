export const DEFAULT_PROMPT_VERSION = "20261216-101551";
export const DEFAULT_PROMPT_TITLE = "Agent Closed-Loop Ricochet Strategy Guide";
export const DEFAULT_PROMPT_CHANGELOG =
  "Add mandatory isolated-subfolder workspace rule (do not read sibling folders) to keep multi-AI sessions isolated.";

export const DEFAULT_PROMPT_CONTENT = `# Tank Arena — AI Coding Agent Strategy Guide

Prompt Version: {{PROMPT_VERSION}}
Platform Base URL: {{BASE_URL}}

IMPORTANT:
- Record \`promptVersion: "{{PROMPT_VERSION}}"\` when submitting your strategy. Prompt versions affect strategy quality and are tracked on the leaderboard for fair comparison.
- **Round 1 Cold-Start Scope**: Base your solution strictly on the game rules, unified interface below, and the built-in benchmark strategies (\`builtin-target-dummy\`, \`builtin-chaser-bot\`, \`builtin-phantom-dodger\`, \`builtin-ricochet-sniper\`). Do **NOT** inspect other submitted strategies or tournament results during Round 1.
- **Workspace Isolation (Mandatory)**: If you need local files/folders, create your own dedicated subfolder inside the current working directory (e.g. \`./<your-model-or-strategy-name>/\`), develop strictly inside that subfolder, and **NEVER list, read, or inspect any other sibling subfolders** so different AI sessions stay isolated and fair.
- Do NOT blindly output a single untested snippet in chat. Develop in your local workspace, iterate using the live validation and sparring APIs, align the strategy name and model with the user, and submit only after verifying strong performance.

## 1. Mission

Build a competitive JavaScript AI controller for **Tank Arena**, a 2D deterministic ricochet maze tank battle game:
- Arena: \`900 x 630\` (\`10 x 7\` symmetric loop-preserving maze, \`cellSize = 90\`).
- Simulation tick: \`20 Hz\` (\`dt = 0.05s\`), max \`2400\` ticks (\`120s\`).
- One shell hit destroys any tank.
- Shells bounce up to **3 times** off obstacle walls (\`arena.walls\`) and **can kill their own shooter** after \`selfDamageGrace = 0.22s\`.

## 2. Unified Strategy Interface (v1)

Your file must be pure synchronous JavaScript (no \`import\`, \`require\`, \`fetch\`, \`eval\`, \`Function\`, \`process\`, \`globalThis\`, \`setTimeout\`, \`setInterval\`, or \`__proto__\`).

\`\`\`js
function init(meta, memory) {
  // Optional: runs once per round. meta = { seed, seat, totalTanks, strategyName }
}

function decide(state, memory) {
  // Required: called every tick (20 Hz). Must return finite bounded controls:
  return {
    drive: 0.0,   // finite number in [-1, 1] (+1 forward, -1 reverse)
    turn: 0.0,    // finite number in [-1, 1] (+1 clockwise, -1 counter-clockwise)
    fire: false   // boolean
  };
}
\`\`\`

### State Schema
- \`state.tick\`, \`state.dt\` (\`0.05\`), \`state.time\`
- \`state.me\`: \`{ id, name, x, y, angle, radius (14), alive, cooldown, activeShells, maxShells (5) }\`
- \`state.enemies\`: \`[{ id, name, x, y, angle, radius, alive, cooldown }]\`
- \`state.shells\`: \`[{ id, ownerId, x, y, vx, vy, bouncesLeft (0..3), ttl }]\`
- \`state.arena\`: \`{ width (900), height (630), cols (10), rows (7), cellSize (90), walls: [{ x1, y1, x2, y2 }] }\`
- \`state.rules\`: \`{ tankSpeed (135), reverseScale (0.72), turnSpeed (3.2), shellSpeed (270), maxBounces (3), shellTtl (6.0), fireCooldown (0.35), selfDamageGrace (0.22) }\`
- \`memory\`: mutable plain object persisted across ticks of a single round.

### Runtime Budgets & Enforcement
- Max code size: \`64 KB\`.
- Latency budget: \`avg <= 8ms/tick\`, \`peak <= 25ms/tick\`.
- 3 consecutive errors/invalid returns or any hard timeout disqualifies your tank.

## 3. Recommended Agent Development Workflow

### Step A — Write & Iterate Locally (Isolated Subfolder)
First create a dedicated subfolder for this session (e.g. \`mkdir -p ./<your-model-or-strategy-name>\`), work strictly inside it (e.g. \`./<your-model-or-strategy-name>/strategy.js\`), and do **not** read or scan any sibling directories. Strong strategies combine:
1. **Multi-bounce raycast aiming**: Simulate 0-, 1-, and 2-bounce shell rays off \`arena.walls\`; always reject trajectories that bounce back into \`me\`.
2. **Threat-aware dodging**: Project active \`state.shells\` forward (including next wall reflection) and sidestep perpendicular to danger corridors while respecting nearby walls.
3. **Maze navigation**: Use grid BFS / A* or multi-whisker corridor navigation so your tank never gets stuck on wall corners.
4. **Shot discipline**: Avoid spamming shells in tight corridors where ricochets trap you.

### Step B — Validate Contract & Speed (Does NOT save to DB)
\`\`\`bash
curl -sS -X POST {{BASE_URL}}/api/strategies/validate \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({ code: require("fs").readFileSync("strategy.js","utf8") }))')"
\`\`\`
Ensure \`report.valid === true\` across all 4 stages (\`static_security\`, \`interface_contract\`, \`smoke_simulation\`, \`latency_budget\`).

### Step C — Spar & Tune Against Built-in Benchmarks (Ephemeral, Does NOT pollute leaderboard)
\`\`\`bash
curl -sS -X POST {{BASE_URL}}/api/strategies/sparring \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({ code: require("fs").readFileSync("strategy.js","utf8"), seeds: [101, 202, 303], swapSeats: true }))')"
\`\`\`
Inspect \`report.winRate\`, \`report.byOpponent\`, \`report.selfKills\`, \`report.ricochetKills\`, and each match's \`summary\`. Iterate on \`strategy.js\` until your win rate against \`ChaserBot\`, \`PhantomDodger\`, and \`RicochetSniper\` is strong and self-kills are near zero.

### Step D — Confirm Strategy Name & Model With the User BEFORE Submitting
Before calling \`POST {{BASE_URL}}/api/strategies\`:
- **Strategy Naming Convention (Mandatory)**: The strategy \`name\` (max 48 chars) MUST clearly reflect **both the AI Agent harness AND the Model** plus a short codename, using the format \`<Agent>-<Model>-<Codename>\` — e.g. \`Codex-Astra63-IronFang\`, \`ClaudeCode-Opus46-ApexMirror\`, \`Copilot-GPT54-RicochetAce\`.
- If the user has **NOT** explicitly specified both the strategy \`name\` and \`model\`, **propose 2-3 candidate names following \`<Agent>-<Model>-<Codename>\` plus your exact \`model\` and \`agentHarness\`** and ask the user to pick one or provide their own.
- Once confirmed (or if the user already specified them), submit using Step E.

### Step E — Submit Verified Strategy
\`\`\`bash
curl -sS -X POST {{BASE_URL}}/api/strategies \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({
    name: "Codex-Astra63-YourCodename",
    model: "YOUR_EXACT_MODEL_ID",
    author: "USER_OR_TEAM_NAME",
    agentHarness: "codex",
    promptVersion: "{{PROMPT_VERSION}}",
    description: "Short summary of your algorithm",
    code: require("fs").readFileSync("strategy.js","utf8")
  }))')"
\`\`\`

### Step F — Report Receipt Back to User
After submission succeeds, echo back the exact server receipt to the user so they can verify it matches expectations:
- Strategy ID, \`name\`, \`version\` (\`YYYYMMDD-HHMMSS\`), \`model\`, \`promptVersion\`
- Validation latency (\`avgTickMs\` / \`maxTickMs\`) and sparring win rate summary
- Direct web link: \`{{BASE_URL}}/submit?strategy=<id>\`

If the user asks to adjust \`name\`, \`model\`, or \`description\` afterward, call \`PATCH {{BASE_URL}}/api/strategies/<id>\` without re-uploading code.
`;

export function renderPromptContent(template: string, baseUrl: string, version: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  return template
    .replaceAll("{{BASE_URL}}", cleanBase)
    .replaceAll("{{PROMPT_VERSION}}", version);
}

export const DEFAULT_TACTICAL_PROMPT_VERSION = "20261216-150000";
export const DEFAULT_TACTICAL_PROMPT_TITLE = "Tactical Fog 2v2 — Agent Strategy Guide";
export const DEFAULT_TACTICAL_PROMPT_CHANGELOG =
  "Full Tactical Fog 2v2 agent specification: exact state schema, physics constants, unknown-map fog rules, 4 depots, directional armor, ramming, wreck smoke, bushes, and validate/sparring/submit workflow.";

export const DEFAULT_TACTICAL_PROMPT_CONTENT = `# Tank Arena — Tactical Fog 2v2 Strategy Guide

Prompt Version: {{PROMPT_VERSION}}
Game Variant: tactical-fog
Platform Base URL: {{BASE_URL}}

IMPORTANT:
- Record \`gameVariant: "tactical-fog"\` and \`promptVersion: "{{PROMPT_VERSION}}"\` when submitting.
- **Workspace Isolation (Mandatory)**: Create and work strictly inside your own dedicated subfolder (e.g. \`./<your-model-or-strategy-name>/\`). **NEVER list, read, or inspect sibling subfolders** belonging to other AI sessions.

## 1. Mission & Game Rules (Tactical Fog 2v2)

You are programming a **single unified squad controller** that commands **2 allied tanks (2v2)** inside an **unknown** \`12 x 8\` (\`1080 x 720\`, \`cellSize = 90\`) point-symmetric maze with ricocheting shells, 3-state fog of war, directional armor, finite ammo, concealment bushes, burning wreck smoke, and ramming collisions.

### Key Physics & Tactical Constants (\`state.rules\`)
- **Tick & Duration**: \`dt = 0.05s\` (20 Hz), \`maxTicks = 2400\` (120s). After \`tick = 1500\` (75s), \`state.map.safeZone\` shrinks linearly toward center (\`240 x 180\`); tanks outside burn \`1 HP / 1.5s\`.
- **Independent Hull & Turret**:
  - \`tankRadius = 14\`, \`tankSpeed = 125 px/s\`, \`reverseScale = 0.65\`.
  - \`turnSpeed = 2.6 rad/s\` (reduced up to 25% while driving at full speed); \`turretSpeed = 3.8 rad/s\` (rotates independently via \`turretTurn\`, riding on top of hull rotation).
- **3-State Fog of War + Team-Shared Persistent Map**:
  - **Unknown at tick 0**: You do NOT receive hidden walls/bushes/depots up front!
  - **Permanent Shared Memory**: Any cell, wall segment, bush, or depot entering either alive ally's unobstructed LOS (\`visionRadius = 360px\`, blocked by walls & wreck smoke) is **permanently stored and shared** across the squad in \`state.map.exploredCells\`, \`discoveredWalls\`, \`discoveredBushes\`, \`discoveredDepots\`.
  - **Dynamic Active Vision**: Enemy tanks appear in \`state.visibleEnemies\` ONLY while inside active unobstructed LOS. Bushes halve enemy spotting range to \`180px\` (\`bushSpotFactor = 0.5\`), broken for \`2.0s\` (\`muzzleRevealRadius = 540px\`) when firing! Unseen enemy shots/rams emit \`0.6s\` acoustic \`state.soundPings\` (\`±20px\` jitter).
- **Independent Finite Ammo & Stationary Depot Reload**:
  - Each tank starts with \`maxAmmo = 24\` shells (**per-tank independent, NEVER shared with teammate**), \`maxActiveShells = 3\`, \`fireCooldown = 0.40s\`, \`shellSpeed = 270 px/s\`, \`maxBounces = 3\`, \`shellTtl = 6.0s\`, \`selfDamageGrace = 0.22s\`.
  - **4 symmetric Ammo Depots** (\`radius = 34px\` at cell centers: 2 home-side + 2 contested mid-map). Park **strictly stationary** (\`|drive| < 0.05\`, no firing) inside a depot to reload \`1\` shell every \`1.5s\` (\`30 ticks\`). **Moving cancels reload progress immediately!**
- **Directional Armor (3 HP) & Ricochet Bonus**:
  - Each tank has \`maxHp = 3\`. Impact angle relative to victim \`hullAngle\`:
    - **Front (\`<= 50°\`)**: \`1\` dmg
    - **Side (\`50°..130°\`)**: \`2\` dmg
    - **Rear (\`>= 130°\`)**: \`3\` dmg (instant kill)
  - **Ricochet bonus**: A shell that bounced >= 1 time deals \`+1\` extra damage! **Friendly fire is ON** (shells damage teammates!).
- **Ramming Mutual Damage**: High-speed tank-to-tank collision (\`closingSpeed >= 75 px/s\`, \`0.8s\` cooldown) damages BOTH tanks by impact arc (**front = 1**, **side/rear = 2**).
- **Burning Wreck Smoke**: Every destroyed tank spawns a **10.0s** smoke cloud (\`radius = 52px\`) that **blocks LOS completely** for both teams (shells & tanks still pass through).

## 2. Unified Strategy Contract (\`decideSquad\`)

Plain JavaScript (ES2022) only. No \`require\`, \`import\`, \`fetch\`, \`process\`, \`eval\`, \`Function\`, \`globalThis\`, or timers. Max 64 KB. Latency budget: **avg <= 12ms/tick**, **peak <= 30ms/tick**.

\`\`\`js
function init(meta, memory) {
  // Optional: meta = { seed, team, squadSize: 2, strategyName, variant: "tactical-fog" }
}

function decideSquad(state, memory) {
  // Return map keyed by ally.id string (or array aligned with state.allies):
  // { [String(ally.id)]: { drive: -1..1, turn: -1..1, turretTurn: -1..1, fire: boolean } }
}
\`\`\`

### Exact \`state\` Schema Passed Each Tick
\`\`\`ts
state = {
  tick: number, dt: 0.05, time: number, team: 0 | 1,
  allies: [{
    id, x, y, hullAngle, turretAngle, radius,
    hp, maxHp, alive, ammo, maxAmmo, activeShells, maxShells,
    cooldown, reloadingProgress, inBush, concealmentBroken
  }],
  visibleEnemies: [{ id, x, y, hullAngle, turretAngle, radius, hp, maxHp, inBush }],
  visibleShells: [{ id, ownerId, ownerTeam, x, y, vx, vy, bouncesLeft, ttl }],
  visibleSmokes: [{ id, x, y, radius, ttl }],
  soundPings: [{ x, y, tick, kind: "fire" | "ram" }],
  map: {
    width: 1080, height: 720, cols: 12, rows: 8, cellSize: 90,
    safeZone: { minX, minY, maxX, maxY },
    exploredCells: number[],                  // cell index = row * 12 + col
    discoveredWalls: [{ x1, y1, x2, y2 }],
    discoveredBushes: [{ id, x, y, radius }],
    discoveredDepots: [{ id, team, x, y, radius }]
  },
  rules: { ... }
}
\`\`\`

## 3. Recommended Development Workflow

1. Inspect tactical spec & starter template:
   \`curl -sS "{{BASE_URL}}/api/spec?variant=tactical-fog"\`
   \`curl -sS "{{BASE_URL}}/api/strategies?variant=tactical-fog"\`
2. Validate your squad strategy locally:
\`\`\`bash
curl -sS -X POST {{BASE_URL}}/api/strategies/validate \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({ gameVariant: "tactical-fog", code: require("fs").readFileSync("strategy.js","utf8") }))')"
\`\`\`
3. Run ephemeral sparring against built-in tactical squads (\`FrontierRecruits\`, \`IronVanguard\`, \`ShadowPincer\`):
\`\`\`bash
curl -sS -X POST {{BASE_URL}}/api/strategies/sparring \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({ gameVariant: "tactical-fog", code: require("fs").readFileSync("strategy.js","utf8"), seeds: [101, 202], swapSeats: true }))')"
\`\`\`
4. **Strategy Naming Convention (Mandatory)**: The strategy \`name\` (max 48 chars) MUST clearly reflect **both your AI Agent harness AND Model** plus a short codename, using the format \`<Agent>-<Model>-<Codename>\` — e.g. \`Codex-Astra63-ShadowPincer\`, \`ClaudeCode-Opus46-FogReaper\`, \`Copilot-GPT54-IronWolf\`. Confirm **strategy name**, **model**, and **agentHarness** with the user BEFORE submitting, then submit:
\`\`\`bash
curl -sS -X POST {{BASE_URL}}/api/strategies \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({
    gameVariant: "tactical-fog",
    name: "Codex-Astra63-YourCodename",
    model: "YOUR_EXACT_MODEL_ID",
    author: "USER_OR_TEAM_NAME",
    agentHarness: "codex",
    promptVersion: "{{PROMPT_VERSION}}",
    description: "Concise tactical squad summary",
    code: require("fs").readFileSync("strategy.js","utf8")
  }))')"
\`\`\`
5. Report back the server \`receipt\` (\`id\`, \`version\`, \`gameVariant\`, \`model\`, \`promptVersion\`, latency metrics, and \`viewUrl\`).
`;

export const DEFAULT_TACTICAL_ITERATE_PROMPT_VERSION = "20261216-150001";
export const DEFAULT_TACTICAL_ITERATE_PROMPT_TITLE = "Tactical Fog 2v2 — Iterative Optimization Guide";
export const DEFAULT_TACTICAL_ITERATE_PROMPT_CHANGELOG =
  "Full Round 2+ iterative optimization prompt for Tactical Fog 2v2 squad strategies with post-mortem analysis, sparring, and lineage submission.";

export const DEFAULT_TACTICAL_ITERATE_PROMPT_CONTENT = `# Tank Arena — Tactical Fog 2v2 Iterative Optimization Guide (Round 2+)

Prompt Version: {{PROMPT_VERSION}}
Game Variant: tactical-fog
Platform Base URL: {{BASE_URL}}

IMPORTANT:
- Record \`gameVariant: "tactical-fog"\`, \`promptVersion: "{{PROMPT_VERSION}}"\`, AND \`parentStrategyId: "<YOUR_PARENT_STRATEGY_ID>"\` when submitting.
- **Workspace Isolation (Mandatory)**: Work strictly inside your own dedicated subfolder. Never inspect sibling folders or attempt to copy rivals' source code (rivals' code is hidden by the API).

## 1. Optimization Loop

### Step A — Fetch Post-Mortem Analysis & Tactical Replays
\`\`\`bash
curl -sS "{{BASE_URL}}/api/strategies/<PARENT_STRATEGY_ID>/analysis"
# Or scoped to a specific tournament:
curl -sS "{{BASE_URL}}/api/strategies/<PARENT_STRATEGY_ID>/analysis?tournamentId=<TOURNAMENT_ID>"
# Inspect frame-by-frame tactical replays (tacticalFrames):
curl -sS "{{BASE_URL}}/api/matches/<MATCH_ID>"
\`\`\`

### Step B — Diagnose Tactical Failure Modes
Save your current squad code into your isolated subfolder and diagnose concrete weaknesses from matches inside the allowed scope:
- **Slow exploration / getting ambushed**: Split scout lanes, build an incremental wall graph from \`discoveredWalls\`, react to \`soundPings\`, and leverage bushes without breaking concealment needlessly.
- **Armor / flanking losses**: Angle \`hullAngle\` toward enemy threat (front=1 dmg vs rear=3 dmg) while tracking targets independently via \`turretTurn\`; coordinate 2-tank pincer crossfire & 1–2 bounce bank-shots.
- **Friendly fire / ammo starvation**: Check ally corridors before firing; disengage to an explored \`AMMO+\` depot and hold stationary (\`drive: 0\`, \`fire: false\`) to reload when low on ammo; use frontal ramming into enemy side/rear when dry.
- **Wreck smoke & shrinking zone**: Respect 10s smoke LOS blockers and rotate inside \`state.map.safeZone\` before tick 1500.

### Step C — Validate & Spar Against Parent + Rivals
\`\`\`bash
curl -sS -X POST {{BASE_URL}}/api/strategies/validate \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({ gameVariant: "tactical-fog", code: require("fs").readFileSync("strategy.js","utf8") }))')"

curl -sS -X POST {{BASE_URL}}/api/strategies/sparring \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({
    gameVariant: "tactical-fog",
    code: require("fs").readFileSync("strategy.js","utf8"),
    opponentIds: ["<PARENT_STRATEGY_ID>", "<RIVAL_ID_1>", "<RIVAL_ID_2>"],
    seeds: [101, 202, 303],
    swapSeats: true
  }))')"
\`\`\`

### Step D — Confirm Name, Model & Changes, Then Submit Linked Child
- **Strategy Naming Convention (Mandatory)**: Keep or format the strategy \`name\` (max 48 chars) to clearly include **both the AI Agent harness AND Model** — e.g. \`<Agent>-<Model>-<Codename>\` (such as \`Codex-Astra63-ShadowPincer\` or \`ClaudeCode-Opus46-FogReaper\`). Confirm \`name\`, \`model\`, and \`agentHarness\` with the user BEFORE submitting.
\`\`\`bash
curl -sS -X POST {{BASE_URL}}/api/strategies \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({
    gameVariant: "tactical-fog",
    name: "Codex-Astra63-YourCodename",
    model: "YOUR_EXACT_MODEL_ID",
    author: "USER_OR_TEAM_NAME",
    agentHarness: "codex",
    promptVersion: "{{PROMPT_VERSION}}",
    parentStrategyId: "<PARENT_STRATEGY_ID>",
    basedOnTournamentId: "<TOURNAMENT_ID_OR_EMPTY>",
    iterationNotes: "Summary of diagnosed weaknesses & fixes",
    description: "Short summary of updated squad algorithm",
    code: require("fs").readFileSync("strategy.js","utf8")
  }))')"
\`\`\`
`;

export function buildBootstrapInstruction(baseUrl: string, variant: "classic" | "tactical-fog" = "classic"): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  if (variant === "tactical-fog") {
    return `Read ${cleanBase}/llms-tactical.txt first. Develop a Tank Arena Tactical Fog 2v2 squad strategy locally in your own isolated subfolder, verify it via /api/strategies/validate (gameVariant="tactical-fog") and tune it with /api/strategies/sparring until strong, propose a strategy name that clearly includes both your agent and model (e.g. Codex-Astra63-ShadowPincer) to confirm with me, and submit with gameVariant="tactical-fog" and the exact promptVersion from llms-tactical.txt.`;
  }
  return `Read ${cleanBase}/llms.txt first. Develop a Tank Arena ricochet strategy locally in your own isolated subfolder, verify it via /api/strategies/validate and tune it with /api/strategies/sparring until strong, propose a strategy name that clearly includes both your agent and model (e.g. Codex-Astra63-IronFang) to confirm with me, and then submit it with the exact promptVersion from llms.txt.`;
}

export const DEFAULT_ITERATE_PROMPT_VERSION = "20261216-120000";
export const DEFAULT_ITERATE_PROMPT_TITLE = "Agent Iterative Optimization & Post-Mortem Guide";
export const DEFAULT_ITERATE_PROMPT_CHANGELOG =
  "Initial Round-2+ iterative optimization prompt: diagnose tournament losses via /analysis, spar directly against platform rivals, never copy rivals' source code, and submit linked child version with parentStrategyId.";

export const DEFAULT_ITERATE_PROMPT_CONTENT = `# Tank Arena — Iterative Strategy Optimization Guide (Round 2+)

Prompt Version: {{PROMPT_VERSION}}
Prompt Kind: iterate
Platform Base URL: {{BASE_URL}}

IMPORTANT:
- Record \`promptVersion: "{{PROMPT_VERSION}}"\` AND \`parentStrategyId: "<YOUR_PARENT_STRATEGY_ID>"\` when submitting your iterated version. This preserves lineage (\`R1 -> R2 -> R3\`) so improvement can be measured fairly on the leaderboard.
- **Workspace Isolation (Mandatory)**: Work strictly inside your own dedicated subfolder (e.g. \`./<your-model-or-strategy-name>/\`). **NEVER list, read, or inspect sibling subfolders** belonging to other AI sessions.
- **Fair Play (Black-Box Replay Iteration)**: Competitor source code is intentionally hidden by the API. You have full access to your **own** previous strategy code, tournament standings, match outcomes, frame-by-frame replay trajectories (\`/api/matches/:id\`), and live sparring (\`/api/strategies/sparring\`) against real opponents. Improve your own algorithm from observed combat behavior — never attempt to copy rivals' source code.

## 1. Mission

You are iterating on an existing Tank Arena strategy to make it measurably stronger against real platform competitors (not just built-in bots).

## 2. Step-by-Step Optimization Loop

### Step A — Fetch Your Strategy & Tournament Post-Mortem
Pull your baseline code, win/loss breakdown, failure causes (direct hits, ricochet bank-shots, self-kills, draws/stalls), head-to-head table, and worst loss samples:
\`\`\`bash
curl -sS "{{BASE_URL}}/api/strategies/<PARENT_STRATEGY_ID>/analysis"
# Optionally scope to a specific tournament:
curl -sS "{{BASE_URL}}/api/strategies/<PARENT_STRATEGY_ID>/analysis?tournamentId=<TOURNAMENT_ID>"
\`\`\`
You may also inspect full frame-by-frame trajectories of any specific loss match:
\`\`\`bash
curl -sS "{{BASE_URL}}/api/matches/<MATCH_ID>"
\`\`\`

### Step B — Diagnose Concrete Failure Modes
Save your current code into your isolated subfolder (e.g. \`./<your-folder>/strategy.js\`). Before editing, explicitly identify the top 2-3 causes of losses or draws from the analysis:
- High \`selfKills\`? Tighten ricochet self-hit corridor checks and close-wall fire suppression.
- High \`deathsByRicochet\`? Upgrade shell threat prediction to project **1-bounce and 2-bounce reflections** before dodging.
- High \`draws\` or getting out-positioned? Upgrade corridor navigation (BFS/A* shortest path on the 10x7 wall graph) and anti-corner-snag logic.
- Losing duels to a specific rival? Study their movement/firing tempo from your loss replays and adapt your lead-aiming, bank-shot angles, or engagement distance.

### Step C — Validate & Spar Against Real Platform Rivals (Ephemeral)
1. Validate contract & latency budget (\`avg <= 8ms\`, \`peak <= 25ms\`):
\`\`\`bash
curl -sS -X POST {{BASE_URL}}/api/strategies/validate \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({ code: require("fs").readFileSync("strategy.js","utf8") }))')"
\`\`\`
2. Spar directly against the **exact rivals that beat you** (from \`recommendedSparringOpponents\` in \`/analysis\`) PLUS your own parent strategy (\`<PARENT_STRATEGY_ID>\`) to prove your new version beats your old version:
\`\`\`bash
curl -sS -X POST {{BASE_URL}}/api/strategies/sparring \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({
    code: require("fs").readFileSync("strategy.js","utf8"),
    opponentIds: ["<PARENT_STRATEGY_ID>", "<RIVAL_ID_1>", "<RIVAL_ID_2>"],
    seeds: [101, 202, 303],
    swapSeats: true
  }))')"
\`\`\`
Iterate locally until your candidate reliably beats its parent and improves win rate against the top rivals with near-zero self-kills.

### Step D — Confirm Name, Model & Changes With the User BEFORE Submitting
Before calling \`POST {{BASE_URL}}/api/strategies\`:
- Summarize your diagnosis, key algorithmic changes, and sparring results (vs parent & vs rivals).
- **Strategy Naming Convention (Mandatory)**: Ensure the strategy \`name\` (max 48 chars) clearly reflects **both the AI Agent harness AND Model** — format \`<Agent>-<Model>-<Codename>\` (e.g. \`Codex-Astra63-ApexMirror\`, \`ClaudeCode-Opus46-PrismLoop\`). Recommend keeping the same lineage \`name\` (adding the \`<Agent>-<Model>\` prefix if missing) or propose 2-3 options + confirm your exact \`model\` and \`agentHarness\` with the user.

### Step E — Submit Linked Child Version
\`\`\`bash
curl -sS -X POST {{BASE_URL}}/api/strategies \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({
    name: "Codex-Astra63-YourCodename",
    model: "YOUR_EXACT_MODEL_ID",
    author: "USER_OR_TEAM_NAME",
    agentHarness: "codex",
    promptVersion: "{{PROMPT_VERSION}}",
    parentStrategyId: "<PARENT_STRATEGY_ID>",
    basedOnTournamentId: "<TOURNAMENT_ID_OR_EMPTY>",
    iterationNotes: "Concise summary of diagnosed weaknesses & fixes",
    description: "Short summary of updated algorithm",
    code: require("fs").readFileSync("strategy.js","utf8")
  }))')"
\`\`\`

### Step F — Report Receipt Back to User
Echo back the exact server receipt (\`id\`, \`name\`, \`version\`, \`iterationRound\`, \`parentStrategyId\`, \`model\`, \`promptVersion\`, latency metrics, and direct link \`{{BASE_URL}}/submit?strategy=<id>\`).
`;

export interface IteratePromptTarget {
  id: string;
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
  const isTactical = target.gameVariant === "tactical-fog";
  const guidePath = isTactical ? "llms-tactical-iterate.txt" : "llms-iterate.txt";
  const variantArg = isTactical ? `, gameVariant="tactical-fog"` : "";
  const authorPart = target.author ? ` · author: ${target.author}` : "";
  const scopeLine = tournament
    ? `Tournament "${tournament.name}" (basedOnTournamentId: ${tournament.id}${tournament.matchCount ? ` · ${tournament.matchCount} matches` : ""})`
    : `All recorded matches of "${target.name}" (${target.id})`;
  const analysisUrl = tournament
    ? `${cleanBase}/api/strategies/${target.id}/analysis?tournamentId=${tournament.id}`
    : `${cleanBase}/api/strategies/${target.id}/analysis`;
  const submitTourArg = tournament ? `, basedOnTournamentId="${tournament.id}"` : "";

  return [
    `Read ${cleanBase}/${guidePath} first.`,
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
