export { createPrng } from "./prng.js";
export { clamp, normalizeAngle, intersectRaySegment } from "./geometry.js";
export {
  ARENA_COLS,
  ARENA_ROWS,
  CELL_SIZE,
  ARENA_WIDTH,
  ARENA_HEIGHT,
  createClassicSimulation,
  drawArenaWalls,
  generateArena,
  getSpawnPoints
} from "./maze.js";
export { MAP_REVISION, recordedMapRevision, type MapRevision } from "./mapRevision.js";
export { DEFAULT_RULES, TANK_COLORS, TankSimulation, type ClassicLayout, type SpawnPoint } from "./physics.js";
export {
  TACTICAL_COLS,
  TACTICAL_ROWS,
  TACTICAL_CELL_SIZE,
  TACTICAL_WIDTH,
  TACTICAL_HEIGHT,
  TACTICAL_RULES,
  TACTICAL_RULES_REVISION,
  TEAM_COLORS,
  classifyArmorArc,
  TacticalFogSimulation
} from "./tacticalFog.js";
export { createTacticalSimulation, drawTacticalLayout, generateTacticalArena } from "./tacticalArena.js";
export { compactReplayForStorage, hydrateMatchReplay } from "./hydrateReplay.js";
