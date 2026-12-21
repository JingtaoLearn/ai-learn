import crypto from "node:crypto";

/** Every match seed lies in [0, SEED_LIMIT). */
export const SEED_LIMIT = 2 ** 31;

/** A seed a caller names, folded into [0, SEED_LIMIT). */
export function normalizeSeed(seed: number): number {
  return Math.floor(Math.abs(seed)) % SEED_LIMIT;
}

/** `count` distinct crypto-random seeds, none of them in `used`. */
export function freshSeeds(count: number, used: Iterable<number>): number[] {
  const taken = new Set(used);
  const seeds: number[] = [];
  while (seeds.length < count) {
    const seed = crypto.randomInt(0, SEED_LIMIT);
    if (taken.has(seed)) continue;
    taken.add(seed);
    seeds.push(seed);
  }
  return seeds;
}

/** Seed of `Math.random` in a seat's realm; one-way, so the stream a strategy sees reveals nothing of the match seed. */
export function realmRandomSeed(matchSeed: number, seat: number): number {
  return crypto.createHash("sha256").update(`realm:${matchSeed}:${seat}`).digest().readUInt32BE(0);
}

export function realmRandomSeeds(matchSeed: number, seats: number): number[] {
  return Array.from({ length: seats }, (_, seat) => realmRandomSeed(matchSeed, seat));
}
