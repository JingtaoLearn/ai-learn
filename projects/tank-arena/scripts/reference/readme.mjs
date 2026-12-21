// README.md of a reference bundle: maps files to concepts and shows how to run them, never restates the rules.
const GAMES = {
  classic: {
    label: "Classic Ricochet",
    entry: "decide(state, memory)",
    run: "src/sandbox/classicMatch.ts",
    rows: [
      ["Movement, collisions, firing, shells and bounces, kills, safe zone, end of match", "`src/engine/physics.ts` (`TankSimulation.step`)"],
      ["The state you receive, the action you return, events, replays", "`src/shared/types.ts` (`StrategyState`, `StrategyAction`, `MatchEvent`, `MatchReplay`)"]
    ],
    maps: "Each is a `ClassicLayout` (`src/engine/physics.ts`): the arena and four spawn points, of which a match of n tanks uses the first n.",
    seen: "your strategy gets it whole in `state.arena`",
    simulation: "new TankSimulation(maps[0], seats.map((s) => ({ strategyId: s.id, name: s.name })));",
    imports: "runMatch, TankSimulation"
  },
  "tactical-fog": {
    label: "Tactical Fog 2v2",
    entry: "decideSquad(state, memory)",
    run: "src/sandbox/tacticalMatch.ts",
    rows: [
      ["Movement, turrets, rams and armor, ammo and depots, shells, smoke, sound pings, safe zone, end of match", "`src/engine/tacticalFog.ts` (`TacticalFogSimulation.step`)"],
      ["Vision, fog of war and what your squad observes", "`src/engine/tacticalFog.ts` (`TacticalFogSimulation.buildStateForTeam`)"],
      ["Spawn points, the same on every map", "`src/engine/tacticalFog.ts` (the `TacticalFogSimulation` constructor)"],
      ["The state you receive, the actions you return, events, replays", "`src/shared/types.ts` (`TacticalStrategyState`, `TacticalSquadAction`, `TacticalEvent`, `MatchReplay`)"]
    ],
    maps: "Each is a `TacticalArenaLayout` (`src/shared/types.ts`).",
    seen: "your squad sees only what it discovers",
    simulation: "new TacticalFogSimulation(maps[0], createPrng(3)); // the map, then the sound-ping jitter",
    imports: "createPrng, runMatch, TacticalFogSimulation"
  }
};

export function readme(variant) {
  const g = GAMES[variant];
  const tactical = variant === "tactical-fog";
  const rows = [
    ...g.rows,
    ["Geometry helpers", "`src/engine/geometry.ts`"],
    ["Sample maps", "`maps.json`"],
    ["How a match runs your code: `init` meta, `memory`, state JSON, action parsing, thinking latency, faults, CPU budget", `\`src/sandbox/genericDriver.ts\` (\`runGenericMatch\`), \`${g.run}\``],
    ["Your code's sandbox, its hard caps and the output limit (`MAX_DECISION_OUTPUT_BYTES`)", "`src/sandbox/seatRuntime.ts` (`StrategySeat`)"],
    ["Normalizing measured CPU time to a reference CPU (`cpuScale`)", "`src/sandbox/cpuCalibration.ts`"],
    ["`Math.random`, a seeded stream per seat", "`src/engine/prng.ts` (`createPrng`, `REALM_RANDOM_SOURCE`)"],
    ["Limits (the spec's `limits`)", "`limits.json`"],
    ["Official score: the final evaluation's mean score (win 1, draw ½, loss 0) against every other strategy of every round, with intervals from a bootstrap of each pair's seeds", "`src/server/scoring.ts` (`scoreFinalEvaluation`)"],
    ["Bradley-Terry ratings: a companion scale; round tournaments are feedback", "`src/server/rating.ts` (`computeRatings`)"],
    ["Tournament schedule", "`src/server/tournamentPlan.ts` (`buildTournamentPlan`)"]
  ];
  return `# Tank Arena engine reference: ${g.label}

The server's own rules, match driver and ranking code for \`${variant}\`, sample maps and a local match runner. The rules are the code; this file only maps files to concepts.

- \`src/\` copies the server's source files at their repository paths. \`src/shared/types.ts\` keeps only the declarations these files use, and \`src/server/tournamentPlan.ts\` is \`buildTournamentPlan\` from the server's \`src/server/compute.ts\`; all other files are verbatim.
- \`engine.mjs\` is \`src/index.ts\` compiled into one dependency-free ES module (Node 22 or later).
- \`limits.json\` holds the values the spec publishes as \`limits\` (\`GET .../games/${variant}/spec\`), without its deprecated aliases.
- \`maps.json\` holds sample maps. ${g.maps}

## Maps

Every game is played on a new map that the server generates and no strategy can know in advance; during the game ${g.seen}. Map generation is not part of this bundle. The samples are illustrative and never played officially: write code for any map, not for these.

Maps are random and have no symmetry: the two sides of a map differ, so a single game carries that map's luck. The final evaluation plays every map from both sides, as tournaments do by default, and \`--swap\` does the same here.

## Where things are

| Concept | Code |
| --- | --- |
${rows.map(([concept, code]) => `| ${concept} | ${code} |`).join("\n")}

## Play local games

\`\`\`bash
node reference/play.mjs --a ./strategy.js --b ./prev-strategy.js --swap
\`\`\`

- \`--a\`, \`--b\`: strategy files defining \`${g.entry}\`. \`--name-a\`, \`--name-b\` set the strategy names a match shows your code (default: the file names).
- \`--maps\`: sample maps by index into \`maps.json\`, as \`7\`, \`0-9\` or \`3,12,20\`, or \`random:N\` for N of them picked at random (default \`all\`). \`--swap\` also plays each map with the seats swapped, as tournaments do.
- \`--max-ticks N\`: shorter matches (default: the full match).
- \`--think-latency off\`: every decision takes exactly one tick and \`telemetry.lastCpuMs\` reads 0, so results do not depend on timing (default \`on\`, as on the server).
- \`--random-seed N\`: draw the maps \`random:N\` picks and each map's \`Math.random\` seeds${tactical ? " and sound-ping jitter" : ""} from N, so a run repeats exactly (default: fresh draws).
- \`--replays DIR\`: write each game as \`{ summary, replay }\`, the shape \`GET .../matches/<id>\` returns, without a seed. In an Auto Eval sandbox the workspace and session history must stay under 2 GiB and 50,000 files, with no file over 1 GiB; past that the sandbox stops and no draft is registered, so keep replay output small.
- \`--json\`: print one JSON report instead of text; each game lists its \`randomSeeds\`${tactical ? " and `pingSeed`" : ""}.

Each game prints its map, winner, ticks and kills. The summary gives A's wins, draws and losses, its score (a draw counts half), kills, and each side's decision times with warnings for stalls, faults and disqualifications.

A game equals what the server's match driver plays on the same map with the same random draws only while every decision stays well under the thinking unit (\`thinkingUnitMs\` in \`limits.json\`): a slower decision stalls the tank for its measured CPU time, and that differs between machines. Official matches run on Linux workers, which count \`decisionHardCapMs\` and \`initTimeoutMs\` in normalized thread CPU, as play.mjs does on Linux; elsewhere play.mjs applies them to wall-clock time. With \`--think-latency off\`, results are timing-independent. Each seat's \`Math.random\` is its own seeded stream; official matches seed it from values no strategy sees, and play.mjs from fresh draws, so code must not count on particular numbers.

Each seat runs in its own \`node:vm\` realm, as on the server, so strategy code has no \`console\`, timers or \`require\` here either. On the server each seat also runs in a process of its own with a 128 MB heap, where running out of memory or crashing disqualifies only that seat; play.mjs runs every seat in one thread, so there such code can stop the whole run.

## Use the engine in your own scripts

\`\`\`js
import crypto from "node:crypto";
import fs from "node:fs";
import { ${g.imports} } from "./reference/engine.mjs";

const maps = JSON.parse(fs.readFileSync("./reference/maps.json", "utf8"));
// codeHash keys the compiled-script cache, so it must change whenever the code does.
const seat = (id, file) => {
  const code = fs.readFileSync(file, "utf8");
  return { id, name: id, code, codeHash: crypto.createHash("sha256").update(code).digest("hex") };
};
const seats = [seat("A", "strategy.js"), seat("B", "prev-strategy.js")];
const sim = ${g.simulation}
const { replay } = runMatch(seats, sim, { randomSeeds: [1, 2] }); // one Math.random seed per seat
console.log(replay.winnerStrategyId, replay.totalTicks);
\`\`\`

A simulation plays one match. \`engine.mjs\` also exports \`RULES\`, \`setThinkingLatency\`, \`scoreFinalEvaluation\`, \`computeRatings\` and \`buildTournamentPlan\`; \`src/index.ts\` lists everything.

## Not included

Map generation and the seeds of official games (maps${tactical ? ", sound-ping jitter" : ""} and \`Math.random\`), validation (its static checks and worker), the server's match worker pool, sparring and the built-in opponents. Validate, spar and submit through the API as before; only the server's final evaluation is official.
`;
}
