import type vm from "node:vm";
import type { MatchReplay, StrategyRecord } from "../shared/types.js";
import { MAP_REVISION } from "../engine/mapRevision.js";
import { createClassicSimulation } from "../engine/maze.js";
import { DEFAULT_RULES } from "../engine/physics.js";
import { createTacticalSimulation } from "../engine/tacticalArena.js";
import { TACTICAL_RULES, TACTICAL_RULES_REVISION } from "../engine/tacticalFog.js";
import { runClassicMatch } from "./classicMatch.js";
import { realmRandomSeeds } from "./seeds.js";
import { runTacticalMatch } from "./tacticalMatch.js";

type Played = { replay: Omit<MatchReplay, "seed">; durationMs: number };

// The seed and map revision follow the variant, where recorded replays keep them; hydration rebuilds the map from both.
function withSeed({ replay, durationMs }: Played, seed: number): { replay: MatchReplay; durationMs: number } {
  return { replay: { variant: replay.variant, seed, mapRevision: MAP_REVISION, ...replay }, durationMs };
}

/** A Classic Ricochet match on the maze `seed` generates, with each seat's `Math.random` seeded from it. */
export function executeMatchInProcess(
  strategies: StrategyRecord[],
  seed: number,
  maxTicks = DEFAULT_RULES.maxTicks,
  scriptCache?: Map<string, vm.Script>,
  forfeits: ReadonlyArray<string | null | undefined> = []
): { replay: MatchReplay; durationMs: number } {
  const entries = strategies.map((s) => ({ strategyId: s.id, name: s.name }));
  const sim = createClassicSimulation(seed, entries, { ...DEFAULT_RULES, maxTicks }, MAP_REVISION);
  return withSeed(runClassicMatch(strategies, sim, { randomSeeds: realmRandomSeeds(seed, strategies.length), scriptCache, forfeits }), seed);
}

/** A Tactical Fog 2v2 match on the map `seed` generates, with each team's `Math.random` seeded from it. */
export function executeTacticalMatchInProcess(
  strategies: StrategyRecord[],
  seed: number,
  maxTicks = TACTICAL_RULES.maxTicks,
  scriptCache?: Map<string, vm.Script>,
  forfeits: ReadonlyArray<string | null | undefined> = []
): { replay: MatchReplay; durationMs: number } {
  const sim = createTacticalSimulation(seed, { ...TACTICAL_RULES, maxTicks }, TACTICAL_RULES_REVISION, MAP_REVISION);
  return withSeed(runTacticalMatch(strategies, sim, { randomSeeds: realmRandomSeeds(seed, strategies.length), scriptCache, forfeits }), seed);
}
