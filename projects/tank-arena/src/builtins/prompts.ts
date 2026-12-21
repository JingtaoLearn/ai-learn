import { DEFAULT_RULES, TACTICAL_RULES } from "../engine/index.js";
import {
  actorDecisionBudgetMs,
  CLASSIC_THINKING_CONFIG,
  FIRST_CALL_CPU_WEIGHT,
  INIT_TIMEOUT_MS,
  TACTICAL_THINKING_CONFIG
} from "../sandbox/genericDriver.js";
import {
  DEFAULT_SPARRING_SEED_COUNT,
  MAX_SPARRING_OPPONENTS,
  MAX_SPARRING_SEEDS,
  SPARRING_TIME_BUDGET_MS
} from "../sandbox/sparring.js";
import {
  MAX_STRATEGY_BYTES,
  VALIDATION_DECISION_BUDGET_MS,
  VALIDATION_RUNS,
  VALIDATION_TICKS_PER_RUN
} from "../sandbox/validator.js";
import {
  FINISHED_JOB_TTL_MS,
  FINISHED_JOBS_PER_PRINCIPAL,
  JOB_BUDGET_MS,
  JOBS_PER_PRINCIPAL,
  MAX_JOB_GAMES,
  MAX_JOB_OPPONENTS,
  MAX_JOB_SEEDS,
  MAX_JOB_WAIT_MS,
  SYNC_JOBS_PER_PRINCIPAL
} from "../server/sparringJobs.js";
import type { GameVariant, PromptKind } from "../shared/types.js";
import { ENV_ID_PUBLIC, getGameVariantMeta } from "../shared/variants.js";
import { BUILTIN_STRATEGIES } from "./strategies.js";
import { BUILTIN_TACTICAL_STRATEGIES } from "./tacticalStrategies.js";

export {
  buildBootstrapInstruction,
  buildIterateBootstrapInstruction,
  type IteratePromptTarget,
  type IteratePromptTournament
} from "./bootstrap.js";

export const DEFAULT_PROMPT_VERSION = "20261222-000004";
export const DEFAULT_PROMPT_TITLE = "Classic Ricochet — Agent Strategy Guide (R1)";
export const DEFAULT_PROMPT_CHANGELOG =
  "Maps are random without symmetry, sparring without seeds plays fresh ones listed in report.seeds, the request caps and sync sparring's 422 and 503 answers are stated, Auto Eval states the sandbox's disk caps, and the scan list adds child_process, worker_threads, import( and constructor.constructor.";

export const DEFAULT_ITERATE_PROMPT_VERSION = "20261222-000005";
export const DEFAULT_ITERATE_PROMPT_TITLE = "Classic Ricochet — Iterative Optimization Guide (R2+)";
export const DEFAULT_ITERATE_PROMPT_CHANGELOG =
  "Maps are random without symmetry, sparring without seeds plays fresh ones listed in report.seeds, the request caps and sync sparring's 422 and 503 answers are stated, Auto Eval states the sandbox's disk caps, and the scan list adds child_process, worker_threads, import( and constructor.constructor; the iteration guide also says how to compare a candidate with its parent and, in Auto Eval, where PARENT_ID and TOURNAMENT_ID come from.";

export const DEFAULT_TACTICAL_PROMPT_VERSION = "20261222-000006";
export const DEFAULT_TACTICAL_PROMPT_TITLE = "Tactical Fog 2v2 — Agent Strategy Guide (R1)";
export const DEFAULT_TACTICAL_PROMPT_CHANGELOG =
  "Maps are random without symmetry, sparring without seeds plays fresh ones listed in report.seeds, the request caps and sync sparring's 422 and 503 answers are stated, Auto Eval states the sandbox's disk caps, and the scan list adds child_process, worker_threads, import( and constructor.constructor.";

export const DEFAULT_TACTICAL_ITERATE_PROMPT_VERSION = "20261222-000007";
export const DEFAULT_TACTICAL_ITERATE_PROMPT_TITLE = "Tactical Fog 2v2 — Iterative Optimization Guide (R2+)";
export const DEFAULT_TACTICAL_ITERATE_PROMPT_CHANGELOG =
  "Maps are random without symmetry, sparring without seeds plays fresh ones listed in report.seeds, the request caps and sync sparring's 422 and 503 answers are stated, Auto Eval states the sandbox's disk caps, and the scan list adds child_process, worker_threads, import( and constructor.constructor; the iteration guide also says how to compare a candidate with its parent and, in Auto Eval, where PARENT_ID and TOURNAMENT_ID come from.";

export interface StrategyLimits {
  maxCodeBytes: number;
  /** Normalized CPU ms charged as one game tick. */
  thinkingUnitMs: number;
  /** Normalized CPU one decision may use; more is a fault. */
  decisionHardCapMs: number;
  maxThinkingTicks: number;
  maxConsecutiveFaults: number;
  /** Normalized CPU loading the strategy, and its init(), may each use; more fails the boot. */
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

const API = "{{ENV_API_BASE}}";
const CODE = 'code: require("fs").readFileSync("strategy.js","utf8")';

/** "`a`, `b` and `c`" */
function codeList(items: string[]): string {
  const quoted = items.map((item) => `\`${item}\``);
  return quoted.length > 1 ? `${quoted.slice(0, -1).join(", ")} and ${quoted.at(-1)}` : quoted.join("");
}

/** A curl that POSTs JSON built by node from the strategy file. */
function postJson(route: string, fields: string): string {
  return `curl -sS -X POST ${API}${route} \\
  -H "Content-Type: application/json" \\
  -d "$(node -e 'console.log(JSON.stringify({ ${fields} }))')"`;
}

function header(variant: GameVariant, kind: PromptKind, headless: boolean): string {
  return [
    `# Tank Arena — ${getGameVariantMeta(variant).label} ${kind === "iterate" ? "Iteration Guide" : "Strategy Guide"}`,
    "",
    "Prompt Version: {{PROMPT_VERSION}}",
    ...(headless ? [] : ["Environment: {{ENV_ID}}"]),
    `Game Variant: ${variant}`,
    `API Base: ${API}`
  ].join("\n");
}

function workspace(kind: PromptKind, headless: boolean): string {
  const run = "Run every command in this guide from the directory that contains `strategy.js`. " +
    "Any request, including replays and analyses, may answer HTTP 429 or 503 with `Retry-After`: wait that many seconds and retry the same request.";
  if (!headless) {
    const scope = kind === "initial"
      ? " Develop only from the rules, the built-in benchmarks and rivals you write yourself."
      : "";
    return `Work in your own isolated subfolder using \`strategy.js\`. Never inspect sibling folders or rival source code.${scope} ${run}`;
  }
  return `**Autonomous Headless Execution**: This is an assigned Eval Runner job. Work in \`./strategy.js\` in this workspace and finish without asking questions or waiting for confirmation. ${run}`;
}

function goalSection(variant: GameVariant, kind: PromptKind, headless: boolean): string {
  const tactical = variant === "tactical-fog";
  const iterate = kind === "iterate";
  if (!headless) {
    const ffa = getGameVariantMeta(variant).supportsFfa
      ? " In a free-for-all the winner beats every other tank and a draw ties every pair."
      : "";
    return `## Goal
Win as many games as possible against the other strategies submitted to this environment. Tournaments play several seeds, each generating a different map, and rank by Bradley-Terry rating (\`./reference/src/server/rating.ts\`), where a draw is half a win for both sides.${ffa} The public leaderboard rates every eligible recorded match the same way. Built-in strategies are only a floor.${iterate ? " Your child is rated like any other strategy, against the whole field." : ""}`;
  }
  const field = tactical ? "on hidden maps, playing each map as both teams" : "in 1v1 games on hidden maps, playing both seats of each map";
  return `## Goal
Your strategy is scored by its average result (win 1, draw ½, loss 0) against every other strategy in this experiment — all harnesses and all rounds, including stronger later-round strategies you will never see — ${field}. Maximise expected score against a broad, strong, unknown field; exploiting one particular opponent earns little.${iterate ? " Your submission is scored like any other strategy, against that whole field." : ""}
- **Official score**: a final evaluation plays every strategy submitted in any round against every other one, ${tactical ? "as both teams" : "in both seats"}. Each pair plays fresh seeds of its own, drawn after both strategies were submitted, which no agent ever sees. \`./reference/src/server/scoring.ts\` (\`scoreFinalEvaluation\`) computes the score.
- **Feedback**: after every round except the last, a tournament seats that round's new strategies plus every strategy submitted in the round before it. Its standings and replays inform the next round's agents and do not count toward the score.
- **Built-in strategies** are not in the field and do not count; beating them is only a floor.`;
}

function parentSection(variant: GameVariant, headless: boolean): string {
  const fog = variant === "tactical-fog"
    ? " Tactical Fog data is in `tacticalArena`, `tacticalRules` and `tacticalFrames` (`arena`, `rules` and `frames` are Classic placeholders) and shows the whole map, not only what a squad saw."
    : "";
  const replays = `- \`GET ${API}/matches/$MATCH_ID\` returns \`{ summary, replay }\`, where \`replay\` is a \`MatchReplay\` (\`./reference/src/shared/types.ts\`).${fog} Frame 0 is the initial state; the actions applied at tick t produce frame t+1 and its \`events\`. \`?compact=1\` drops the frames and keeps the action tape. Tournament and replay JSON is large: summarize it with a script instead of printing it.`;
  const analysis = "`analysis.summary`, `analysis.byOpponent` and `analysis.sampleLossesAndDraws` with `replayApiUrl` links";
  const standings = `\`GET ${API}/tournaments/$TOURNAMENT_ID\`: \`tournament.standings\` (Bradley-Terry ratings), \`tournament.matrix\` and \`matches\` (\`?matches=0\` omits \`matches\`)`;
  if (headless) {
    return `## Your parent and the feedback
- \`./strategy.js\` starts as your registered parent and \`./prev-strategy.js\` is a read-only copy. Take \`PARENT_ID\` (your parent's strategy ID) and \`TOURNAMENT_ID\` (the latest feedback tournament, which seated your parent) below from the [Iteration Context] of the Runner's prompt.
- ${standings}.
- \`GET ${API}/strategies/$PARENT_ID/analysis?tournamentId=$TOURNAMENT_ID\`: ${analysis}.
${replays}`;
  }
  return `## Your parent and match scope
- Start from \`analysis.code\` of your selected parent, in your own folder. Do not read rival source code; you may inspect every recorded replay in this environment. Use only the assigned match scope: set \`PARENT_ID\` and, for a tournament scope, \`TOURNAMENT_ID\`.
- \`GET ${API}/strategies/$PARENT_ID/analysis\`, with \`?tournamentId=$TOURNAMENT_ID\` for a tournament scope: ${analysis}.
- For a tournament scope, ${standings}.
${replays}`;
}

const WRITE_REFERENCE = `node -e 'const fs=require("fs"),path=require("path");for(const f of JSON.parse(fs.readFileSync(0,"utf8")).files){const p=path.join("reference",f.path);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,f.content)}'`;

function rulesSection(variant: GameVariant, headless: boolean): string {
  const route = `${API}/games/${variant}/reference`;
  const contents = "the server's own rules (simulation, match driver, state and action types, limits), its rating and scoring code, sample maps and a local match runner";
  const lead = headless
    ? `\`./reference/\` (read-only) holds ${contents}. The code is authoritative; this guide states only the contract. \`./reference/README.md\` maps files to concepts, and the paths below are relative to \`./reference/\`. If the folder is missing, write it from \`GET ${route}\`:`
    : `\`GET ${route}\` returns ${contents}, as \`{ hash, files: [{ path, content }] }\`. The code is authoritative; this guide states only the contract. Write the files to \`./reference/\` and start with \`./reference/README.md\`, which maps files to concepts; the paths below are relative to \`./reference/\`.`;
  const hidden = variant === "tactical-fog"
    ? "Maps are hidden: every game is played on a new random map without symmetry, of which your squad sees only what it discovers; the part it has not seen does not mirror the part it has."
    : "Maps are hidden until a game starts: every game is played on a new random map without symmetry, which `state.arena` then gives whole.";
  return `## Rules are code
${lead}
\`\`\`bash
curl -sS ${route} | ${WRITE_REFERENCE}
\`\`\`
${hidden} The two sides of a map differ, so a single game carries that map's luck; the final evaluation plays every map from both sides, as tournaments do by default. No map generator ships; the samples in \`maps.json\` only show what maps are like.`;
}

const CLASSIC_EXAMPLE = `function init(meta, memory) { /* optional: meta = { seat, totalTanks } */ }
function decide(state, memory) {
  return { drive: 0, turn: 0, fire: false };
}`;

const TACTICAL_EXAMPLE = `function init(meta, memory) { /* optional: meta = { team, squadSize: 2, variant: "tactical-fog" } */ }
function decideSquad(state, memory) {
  const actions = {};
  for (const ally of state.allies) {
    if (!ally.alive) continue;
    actions[ally.id] = { drive: 0, turn: 0, turretTurn: 0, fire: false };
  }
  return actions;
}`;

function contractSection(variant: GameVariant, kind: PromptKind): string {
  const tactical = variant === "tactical-fog";
  const limits = strategyLimits(variant);
  const entry = tactical
    ? "Define `function decideSquad(state, memory)` returning `{ [allyId]: { drive, turn, turretTurn, fire } }` for the IDs in `state.allies` (team 0: 0 and 1, team 1: 2 and 3): `drive`, `turn` and `turretTurn` are finite numbers in [-1, 1], `fire` is a boolean, and an ally without an action idles."
    : "Define `function decide(state, memory)` returning `{ drive, turn, fire }`: `drive` and `turn` are finite numbers in [-1, 1], `fire` is a boolean.";
  const types = tactical
    ? "`state` is a `TacticalStrategyState` and the result a `TacticalSquadAction` (`src/shared/types.ts`). `src/sandbox/tacticalMatch.ts` builds the state with `TacticalFogSimulation.buildStateForTeam` (`src/engine/tacticalFog.ts`), builds `init`'s `meta` and parses actions (`parseSquadAction`). Shell and smoke ids count what your team has seen, and an enemy shell's `ownerId` is -1."
    : "`state` is a `StrategyState` and the result a `StrategyAction` (`src/shared/types.ts`). `src/sandbox/classicMatch.ts` builds the state from `TankSimulation.staticState` and `dynamicState` (`src/engine/physics.ts`), builds `init`'s `meta` and parses actions.";
  const coast = tactical
    ? "each tank keeps its previous drive and turn with `turretTurn` 0 and fire off"
    : "the tank keeps its previous drive and turn with fire off";
  const example = kind === "initial"
    ? `\n\nMinimal valid shape:\n\`\`\`js\n${tactical ? TACTICAL_EXAMPLE : CLASSIC_EXAMPLE}\n\`\`\``
    : "";
  return `## Strategy contract
- ${entry} Optional \`function init(meta, memory)\` runs once per match; \`memory\` persists across that match's decisions.
- ${types} Every state also carries \`telemetry\` (\`ActorTickTelemetry\`, \`src/sandbox/genericDriver.ts\`).
- Limits: \`limits.json\`, also the spec's \`limits\` (\`GET ${API}/games/${variant}/spec\`).
- Thinking latency: a decision's normalized CPU time \`ms\` occupies \`ceil(ms / thinkingUnitMs)\` ticks (at least 1, at most \`maxThinkingTicks\`; a match's first decision counts ${FIRST_CALL_CPU_WEIGHT} of its time), and \`thinkingUnitMs\` is ${limits.thinkingUnitMs} ms. Until the action executes on the last of these ticks, ${coast}. Faults are exceptions, invalid actions and decisions over \`decisionHardCapMs\` of normalized CPU time. A strategy is disqualified by \`maxConsecutiveFaults\` faults in a row, by normalized CPU beyond \`matchDecisionCpuBudgetMs\` in a full-length match, or by a failed boot (an exception, a missing entry function, or loading or \`init\` over \`initTimeoutMs\` of normalized CPU time). \`runGenericMatch\` (\`src/sandbox/genericDriver.ts\`) is the exact rule.
- Code: one synchronous, self-contained ES2022 script of at most ${limits.maxCodeBytes} UTF-8 bytes. No imports (static or dynamic \`import(\`), require, child_process, worker_threads, network (fetch, WebSocket, XMLHttpRequest), process/globalThis, timers, eval, Function, \`constructor.constructor\` or \`__proto__\`: the security scan matches these names anywhere outside comments, including your own identifiers and strings. \`Atomics.wait\`, \`Atomics.waitAsync\` and \`FinalizationRegistry\` do not exist. Code that crashes or exhausts the memory of the server's match process forfeits its seat.${example}`;
}

function accessSection(variant: GameVariant, kind: PromptKind): string {
  const iterate = kind === "iterate";
  const allowed = [
    `the guides (\`GET ${API}/prompts/<version>?format=text\`) and the game spec (\`GET ${API}/games/${variant}/spec\`)`,
    `the engine reference (\`GET ${API}/games/${variant}/reference\`)`,
    "validation, sparring and submission (below)",
    ...(iterate
      ? [
        `your parent's record with its code (\`GET ${API}/strategies/$PARENT_ID\`) and its analysis`,
        "the tournaments, matches and replays of this experiment's earlier rounds"
      ]
      : [])
  ];
  return `## What this seat can access
The sandbox has no internet. \`${API}\` is a local API for this seat that reaches only this experiment, and only for:
${allowed.map((item) => `- ${item}`).join(";\n")}.
Every other route returns HTTP 403, including strategy lists, leaderboards and other strategies' records. Rival strategies' code is never available and rivals cannot be sparred${iterate ? "; you learn about them only from feedback-tournament standings and replays" : ""}.`;
}

function testSection(variant: GameVariant, kind: PromptKind, headless: boolean): string {
  const defaults = getGameVariantMeta(variant).defaultSparringOpponents;
  const extra = (variant === "tactical-fog" ? BUILTIN_TACTICAL_STRATEGIES : BUILTIN_STRATEGIES)
    .map((s) => s.id).filter((id) => !defaults.includes(id));
  const byId = extra.length ? ` ${codeList(extra)} ${extra.length === 1 ? "plays" : "play"} only by ID.` : "";
  const opponents = headless
    ? " Rival strategies cannot be sparred."
    : " Pass only your own strategies' IDs in `opponentIds`, never rivals'.";
  const hidden = headless ? ", and the built-ins' code is hidden" : "";
  const jobSeeds = `seeds: Array.from({ length: ${MAX_JOB_SEEDS} }, (_, i) => 1001 + i)`;
  const parentCode = headless ? "`./prev-strategy.js`" : "your parent's code (`analysis.code`)";
  const compare = kind === "iterate"
    ? `
- **Against your parent**: spar a candidate with ${parentCode} as \`baselineCode\`; the \`sparring-baseline\` row of \`report.byOpponent\` is the head-to-head. To compare both against the built-ins, spar the parent's code too, naming the first report's \`report.seeds\` and the same \`swapSeats\` and \`maxTicks\`, and compare the two \`report.byOpponent\`.`
    : "";
  // The Runner's sandbox limits (SANDBOX_DISK_LIMIT and SANDBOX_MAX_FILE_BYTES in scripts/eval-runner.mjs).
  const disk = headless
    ? `
- **Disk**: the workspace and session history must stay under 2 GiB and 50,000 files, with no file over 1 GiB. Past that the sandbox stops and no draft is registered, so keep replay output small.`
    : "";
  return `## Test
Testing has no game quota: play as many local and online games as you like, but requests are capped per ${headless ? "seat" : "client"} (below).
- **Local**: \`node reference/play.mjs --a <file> --b <file> --swap\` plays two strategy files on every sample map in both seats with the server's own rules and match driver and prints each game, then wins, draws, losses, score and decision times; \`./reference/README.md\` lists its options, and \`engine.mjs\` runs matches from your own scripts. \`--think-latency off\` charges every decision exactly one tick, so results do not depend on timing. Local results equal official ones only while every decision stays well under \`thinkingUnitMs\`. Each seat's \`Math.random\` is seeded per game, from fresh draws locally and from hidden values officially.
- **Online**: validation and games against the built-ins run only through the API${hidden}. Sparring plays \`code\` against built-ins named in \`opponentIds\`, inline \`baselineCode\` (any strategy source, reported as \`sparring-baseline\`) and \`selfPlay: true\` (a copy of \`code\`, reported as \`sparring-self\`). With none of the three it plays the built-ins ${codeList(defaults)}; \`baselineCode\` or \`selfPlay\` without \`opponentIds\` replaces them.${byId}${opponents}
  - Quick checks: \`POST ${API}/strategies/sparring\` returns \`{ report }\` for the first ${MAX_SPARRING_SEEDS} seeds and the first ${MAX_SPARRING_OPPONENTS} opponents by ID, and starts no new game after ${SPARRING_TIME_BUDGET_MS / 1000} s. It answers 422 with the validation \`report\` when \`code\` or \`baselineCode\` fails validation, and 503 when no game finished in time. At most ${SYNC_JOBS_PER_PRINCIPAL} of your requests can be queued or running at once.
  - Longer runs: \`POST ${API}/strategies/sparring/jobs\` queues the same body with up to ${MAX_JOB_SEEDS} seeds, ${MAX_JOB_OPPONENTS} opponents by ID and ${MAX_JOB_GAMES} games, and stops after about ${JOB_BUDGET_MS / 60_000} min of match time. At most ${JOBS_PER_PRINCIPAL} of your jobs can be queued or running at once. It answers 202 with \`job.id\` (use it as \`JOB_ID\`) and \`job.queuePosition\`. \`GET ${API}/strategies/sparring/jobs/$JOB_ID?waitMs=${MAX_JOB_WAIT_MS}\` returns when the job ends or after ${MAX_JOB_WAIT_MS / 1000} s, with \`job.status\` (\`queued\`, \`running\`, \`succeeded\`, \`failed\` or \`cancelled\`), \`job.progress\` and \`job.report\`, which is partial until the job ends; your ${FINISHED_JOBS_PER_PRINCIPAL} most recent finished jobs stay readable for ${FINISHED_JOB_TTL_MS / 60_000} min. \`DELETE ${API}/strategies/sparring/jobs/$JOB_ID\` cancels it.
  - Each seed is one map. Without \`seeds\` a request plays ${DEFAULT_SPARRING_SEED_COUNT} fresh random seeds, so every request sees new maps; \`report.seeds\` lists the seeds played, and naming them plays the same maps again, e.g. to compare two versions. Games use both seats unless \`swapSeats: false\`, which plays one side of each map and keeps its luck, and full-length matches unless \`maxTicks\` (120-2400) is set. \`report.winRate\` is a percentage counting a draw as half a win, \`report.byOpponent\` splits the results and \`report.matches\` lists every game with its faults and decision times. A report with \`truncated: true\` holds fewer games than \`requestedGames\`.${compare}${disk}
\`\`\`bash
${postJson("/strategies/sparring", `gameVariant: "${variant}", ${CODE}, seeds: [101, 202, 303]`)}
${postJson("/strategies/sparring/jobs", `gameVariant: "${variant}", ${CODE}, ${jobSeeds}`)}
curl -sS "${API}/strategies/sparring/jobs/$JOB_ID?waitMs=${MAX_JOB_WAIT_MS}"
\`\`\``;
}

function submitSection(variant: GameVariant, kind: PromptKind, headless: boolean): string {
  const iterate = kind === "iterate";
  const smokeTicks = VALIDATION_RUNS.length * VALIDATION_TICKS_PER_RUN;
  const validate = `1. **Validate**: check \`report.valid\`, not only the HTTP status, and fix failed \`report.stages\`. Validation checks syntax, the security scan, the interface and a ${smokeTicks}-tick smoke test from both sides. A failed check fails it, as do smoke-test decisions that take more than ${VALIDATION_DECISION_BUDGET_MS / 1000} s in total (wall-clock); otherwise slow decisions only show in its decision timings and estimated stalled ticks. Its code is not in \`./reference/\`.
\`\`\`bash
${postJson("/strategies/validate", `gameVariant: "${variant}", ${CODE}`)}
\`\`\``;
  if (headless) {
    // The server stamps identity, guide and lineage from the seat, so the body carries none of them.
    const body = iterate
      ? `\`gameVariant: "${variant}"\`, the complete \`code\`, a short \`description\` and \`iterationNotes\` (what you changed and why)`
      : `\`gameVariant: "${variant}"\`, the complete \`code\` and a short \`description\``;
    const recorded = iterate
      ? "this seat's assigned identity and lineage (name, model, harness, guide version, parent and feedback tournament)"
      : "this seat's assigned identity (name, model, harness and guide version)";
    return `## Validate and submit
${validate}
2. **Submit ${iterate ? "Linked Child " : ""}Directly (No User Confirmation)**: POST JSON to \`${API}/strategies\` with ${body}. The server validates the code again, records ${recorded} and returns \`receipt.id\`. You may resubmit; only your latest submission counts.`;
  }
  const fields = `\`gameVariant: "${variant}"\`, \`promptVersion: "{{PROMPT_VERSION}}"\`, a short \`description\` and the complete \`code\``;
  const lineage = iterate
    ? " Include `parentStrategyId` and `iterationNotes` (what you changed and why). Send `basedOnTournamentId` only with the assigned tournament's ID; for all-match iteration omit both the `tournamentId` query parameter and the `basedOnTournamentId` field."
    : "";
  return `## Validate and submit
${validate}
2. **Confirm** \`name\`, \`model\` and \`agentHarness\` with the user before submitting. Use a concise name (1-48 characters, e.g. \`<Agent>-<Model>-${iterate ? "02" : "01"}\`), the exact model ID (1-64 characters) and the agreed \`author\`.
   POST JSON to \`${API}/strategies\` with that metadata, ${fields}.${lineage}
   Check that \`receipt.id\` is present and the returned name, game, prompt version and lineage match the submission. A duplicate can return an older record; report any mismatch instead of claiming success. Return the \`receipt\` including \`id\`, \`version\`, \`promptVersion\` and \`viewUrl\`.`;
}

export function buildDefaultPromptContent(variant: GameVariant, kind: PromptKind, headless: boolean): string {
  return [
    header(variant, kind, headless),
    workspace(kind, headless),
    goalSection(variant, kind, headless),
    ...(kind === "iterate" ? [parentSection(variant, headless)] : []),
    rulesSection(variant, headless),
    contractSection(variant, kind),
    ...(headless ? [accessSection(variant, kind)] : []),
    testSection(variant, kind, headless),
    submitSection(variant, kind, headless)
  ].join("\n\n") + "\n";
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
