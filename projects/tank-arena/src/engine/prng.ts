/**
 * Deterministic Mulberry32 PRNG for reproducible maps and spawns.
 */
export function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Keeps strategies' Math.random streams apart from the engine's createPrng(matchSeed) map stream.
const STRATEGY_RANDOM_SALT = 0x5eed7a4c;

/** Seed of `Math.random` for the strategy in `seat` of a match: the same code, seed and seat draw the same numbers. */
export function strategyRandomSeed(matchSeed: number, seat: number): number {
  const next = createPrng((matchSeed ^ STRATEGY_RANDOM_SALT) + Math.imul(seat + 1, 0x9e3779b9));
  return Math.floor(next() * 4294967296) >>> 0;
}

/**
 * Realm source that replaces `Math.random` with `createPrng`'s generator and defines `__seedRandom(seed)`.
 * A strategy realm holds no host objects, so it runs this copy; tests keep its stream equal to `createPrng`'s.
 */
export const REALM_RANDOM_SOURCE = `const __seedRandom = ((imul) => {
  let state = 0;
  Math.random = { random() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = imul(t ^ (t >>> 15), t | 1);
    t ^= t + imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  } }.random;
  return (seed) => { state = seed >>> 0; };
})(Math.imul);`;
