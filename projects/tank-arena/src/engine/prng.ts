/** Deterministic Mulberry32 PRNG. */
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
