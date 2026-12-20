// README.md of a reference bundle: maps files to concepts and shows how to run them, never restates the rules.
const GAMES = {
  classic: {
    label: "Classic Ricochet",
    entry: "decide(state, memory)",
    run: "src/sandbox/inProcessRunner.ts",
    rows: [
      ["Maze and spawn points from a seed", "`src/engine/maze.ts` (`generateArena`, `getSpawnPoints`), `src/engine/prng.ts`"],
      ["Movement, collisions, firing, shells and bounces, kills, safe zone, end of match", "`src/engine/physics.ts` (`TankSimulation.step`)"],
      ["The state you receive, the action you return, events, replays", "`src/shared/types.ts` (`StrategyState`, `StrategyAction`, `MatchEvent`, `MatchReplay`)"]
    ],
    sim: ["TankSimulation", "generateArena"]
  },
  "tactical-fog": {
    label: "Tactical Fog 2v2",
    entry: "decideSquad(state, memory)",
    run: "src/sandbox/tacticalMatch.ts",
    rows: [
      ["Map, bushes and depots from a seed", "`src/engine/tacticalFog.ts` (`generateTacticalArena`), `src/engine/prng.ts`"],
      ["Movement, turrets, rams and armor, ammo and depots, shells, smoke, sound pings, safe zone, end of match", "`src/engine/tacticalFog.ts` (`TacticalFogSimulation.step`)"],
      ["Vision, fog of war and what your squad observes", "`src/engine/tacticalFog.ts` (`TacticalFogSimulation.buildStateForTeam`)"],
      ["Geometry helpers", "`src/engine/physics.ts` (`clamp`, `normalizeAngle`, `intersectRaySegment`); `src/engine/maze.ts` only fills a replay's Classic placeholder `arena`"],
      ["The state you receive, the actions you return, events, replays", "`src/shared/types.ts` (`TacticalStrategyState`, `TacticalSquadAction`, `TacticalEvent`, `MatchReplay`)"]
    ],
    sim: ["TacticalFogSimulation", "generateTacticalArena"]
  }
};

export function readme(variant) {
  const g = GAMES[variant];
  const rows = [
    ...g.rows,
    ["How a match runs your code: `init` meta, `memory`, state JSON, action parsing, thinking latency, faults, CPU budget", `\`src/sandbox/genericDriver.ts\` (\`runGenericMatch\`), \`${g.run}\``],
    ["Normalizing measured CPU time to a reference CPU (`cpuScale`)", "`src/sandbox/cpuCalibration.ts`"],
    ["The seed of each seat's `Math.random`", "`src/engine/prng.ts` (`strategyRandomSeed`)"],
    ["Limits (the spec's `limits`)", "`limits.json`"],
    ["Official score: the final evaluation's mean score (win 1, draw ½, loss 0) against every other strategy of every round, with intervals from a bootstrap of each pair's seeds", "`src/server/scoring.ts` (`scoreFinalEvaluation`)"],
    ["Bradley-Terry ratings: a companion scale; round tournaments are feedback", "`src/server/rating.ts` (`computeRatings`)"],
    ["Tournament schedule", "`src/server/tournamentPlan.ts` (`buildTournamentPlan`)"]
  ];
  return `# Tank Arena engine reference: ${g.label}

The server's own engine, match driver and scoring code for \`${variant}\`, and a local match runner. The rules are the code; this file only maps files to concepts.

- \`src/\` copies the server's source files at their repository paths. \`src/shared/types.ts\` keeps only the declarations these files use, and \`src/server/tournamentPlan.ts\` is \`buildTournamentPlan\` from the server's \`src/server/compute.ts\`; all other files are verbatim.
- \`engine.mjs\` is \`src/index.ts\` compiled into one dependency-free ES module (Node 22 or later).
- \`limits.json\` holds the values the spec publishes as \`limits\` (\`GET .../games/${variant}/spec\`), without its deprecated aliases.

## Where things are

| Concept | Code |
| --- | --- |
${rows.map(([concept, code]) => `| ${concept} | ${code} |`).join("\n")}

## Play local games

\`\`\`bash
node reference/play.mjs --a ./strategy.js --b ./prev-strategy.js --seeds 1-20 --swap
\`\`\`

- \`--a\`, \`--b\`: strategy files defining \`${g.entry}\`. \`--name-a\`, \`--name-b\` set the strategy names a match shows your code (default: the file names).
- \`--seeds\`: seeds as \`7\`, \`1-20\` or \`101,118,135\` (default \`1-10\`). \`--swap\` also plays each seed with the seats swapped, as tournaments do.
- \`--max-ticks N\`: shorter matches (default: the full match).
- \`--think-latency off\`: every decision takes exactly one tick and \`telemetry.lastCpuMs\` reads 0, so results do not depend on timing (default \`on\`, as on the server).
- \`--replays DIR\`: write each game as \`{ summary, replay }\`, the shape \`GET .../matches/<id>\` returns.
- \`--json\`: print one JSON report instead of text.

Each game prints its winner, ticks and kills. The summary gives A's wins, draws and losses, its score (a draw counts half), kills, and each side's decision times with warnings for stalls, faults and disqualifications.

Outcomes equal official ones for the same code, seed and seat only while every decision stays well under the thinking unit (\`thinkingUnitMs\` in \`limits.json\`): a slower decision stalls the tank for its measured CPU time, and that differs between machines. Official matches run on Linux workers, which count \`decisionHardCapMs\` and \`initTimeoutMs\` in normalized thread CPU, as play.mjs does on Linux; elsewhere play.mjs applies them to wall-clock time. With \`--think-latency off\`, results are timing-independent, and they equal official ones for code whose decisions stay under the unit there. \`Math.random\` is seeded from the match seed and the seat, here as in official matches, so it repeats for the same seed and seat.

Each seat runs in its own \`node:vm\` realm, as on the server, so strategy code has no \`console\`, timers or \`require\` here either. The server also runs each match in a memory-capped worker; play.mjs does not.

## Use the engine in your own scripts

\`\`\`js
import crypto from "node:crypto";
import fs from "node:fs";
import { runMatch } from "./reference/engine.mjs";

// codeHash keys the compiled-script cache, so it must change whenever the code does.
const seat = (id, file) => {
  const code = fs.readFileSync(file, "utf8");
  return { id, name: id, code, codeHash: crypto.createHash("sha256").update(code).digest("hex") };
};
const { replay } = runMatch([seat("A", "strategy.js"), seat("B", "prev-strategy.js")], 101); // (seats, seed, maxTicks?)
console.log(replay.winnerStrategyId, replay.totalTicks);
\`\`\`

It also exports the simulation itself (${g.sim.map((name) => `\`${name}\``).join(", ")}), \`setThinkingLatency\`, \`scoreFinalEvaluation\`, \`computeRatings\` and \`buildTournamentPlan\`; \`src/index.ts\` lists everything.

## Not included

Validation (its static checks and worker), the server's match worker pool, sparring and the built-in opponents. Validate, spar and submit through the API as before; only the server's final evaluation is official.
`;
}
