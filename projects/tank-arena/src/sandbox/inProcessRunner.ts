import type { MatchReplay, StrategyRecord } from "../shared/types.js";
import { MAP_REVISION } from "../engine/mapRevision.js";
import { createClassicSimulation } from "../engine/maze.js";
import { DEFAULT_RULES } from "../engine/physics.js";
import { createTacticalSimulation } from "../engine/tacticalArena.js";
import { TACTICAL_RULES, TACTICAL_RULES_REVISION } from "../engine/tacticalFog.js";
import { classicMatchPlan, runClassicMatch } from "./classicMatch.js";
import { playInSeatProcesses, type SeatProcessPool } from "./seatProcess.js";
import { realmRandomSeeds } from "./seeds.js";
import { runTacticalMatch, tacticalMatchPlan } from "./tacticalMatch.js";

type Played = { replay: Omit<MatchReplay, "seed">; durationMs: number };

// The seed and map revision follow the variant, where recorded replays keep them; hydration rebuilds the map from both.
function withSeed({ replay, durationMs }: Played, seed: number): { replay: MatchReplay; durationMs: number } {
  return { replay: { variant: replay.variant, seed, mapRevision: MAP_REVISION, ...replay }, durationMs };
}

function classicSimulation(strategies: StrategyRecord[], seed: number, maxTicks: number) {
  const entries = strategies.map((s) => ({ strategyId: s.id, name: s.name }));
  return createClassicSimulation(seed, entries, { ...DEFAULT_RULES, maxTicks }, MAP_REVISION);
}

function tacticalSimulation(seed: number, maxTicks: number) {
  return createTacticalSimulation(seed, { ...TACTICAL_RULES, maxTicks }, TACTICAL_RULES_REVISION, MAP_REVISION);
}

/** A Classic Ricochet match on the maze `seed` generates, with each seat's `Math.random` seeded from it, every seat in this thread. */
export function executeMatchInProcess(
  strategies: StrategyRecord[],
  seed: number,
  maxTicks = DEFAULT_RULES.maxTicks
): { replay: MatchReplay; durationMs: number } {
  const sim = classicSimulation(strategies, seed, maxTicks);
  return withSeed(runClassicMatch(strategies, sim, { randomSeeds: realmRandomSeeds(seed, strategies.length) }), seed);
}

/** A Tactical Fog 2v2 match on the map `seed` generates, with each team's `Math.random` seeded from it, every seat in this thread. */
export function executeTacticalMatchInProcess(
  strategies: StrategyRecord[],
  seed: number,
  maxTicks = TACTICAL_RULES.maxTicks
): { replay: MatchReplay; durationMs: number } {
  const sim = tacticalSimulation(seed, maxTicks);
  return withSeed(runTacticalMatch(strategies, sim, { randomSeeds: realmRandomSeeds(seed, strategies.length) }), seed);
}

/**
 * A match as the server plays it: the same map, `Math.random` seeds and driver as the functions above, with every
 * strategy in a process of its own, from `seats` when given. `seatCpuUs` is what those processes spent on it.
 */
export async function playMatchInSeats(
  strategies: StrategyRecord[],
  seed: number,
  maxTicks?: number,
  seats?: SeatProcessPool
): Promise<{ replay: MatchReplay; durationMs: number; seatCpuUs: number }> {
  const randomSeeds = realmRandomSeeds(seed, strategies.length);
  const { result, seatCpuUs } = strategies[0]?.gameVariant === "tactical-fog"
    ? await playInSeatProcesses(tacticalMatchPlan(strategies, tacticalSimulation(seed, maxTicks ?? TACTICAL_RULES.maxTicks), { randomSeeds }), seats)
    : await playInSeatProcesses(classicMatchPlan(strategies, classicSimulation(strategies, seed, maxTicks ?? DEFAULT_RULES.maxTicks), { randomSeeds }), seats);
  return { ...withSeed(result, seed), seatCpuUs };
}
