import type { MatchHighlights, MatchReplay } from "../shared/types.js";

const COUNTS = ["ricochetKills", "selfKills", "zoneKills", "bounces", "shots"] as const;
const TACTICAL_COUNTS = ["rearHits", "ramHits", "resupplies", "ricochetHits"] as const;

/** Accept highlights a remote worker computed only if every count is a non-negative integer. */
export function sanitizeHighlights(raw: unknown, variant: MatchReplay["variant"]): MatchHighlights | null {
  if (!raw || typeof raw !== "object") return null;
  const src = raw as Record<string, unknown>;
  const keys = variant === "tactical-fog" ? [...COUNTS, ...TACTICAL_COUNTS] : COUNTS;
  const out: Record<string, number> = {};
  for (const key of keys) {
    const value = src[key];
    if (!Number.isSafeInteger(value) || (value as number) < 0) return null;
    out[key] = value as number;
  }
  return out as unknown as MatchHighlights;
}

/**
 * Extracts compact combat highlights from a hydrated MatchReplay in a single linear pass.
 * Persisted alongside each MatchSummary so replay lists can filter by match traits without
 * deserializing or hydrating full replay blobs.
 */
export function extractMatchHighlights(replay: MatchReplay): MatchHighlights {
  const out: MatchHighlights = {
    ricochetKills: 0,
    selfKills: 0,
    zoneKills: 0,
    bounces: 0,
    shots: 0
  };

  if (replay.variant === "tactical-fog") {
    out.rearHits = 0;
    out.ramHits = 0;
    out.resupplies = 0;
    out.ricochetHits = 0;
    for (const frame of replay.tacticalFrames ?? []) {
      for (const ev of frame.events) {
        if (ev.type === "fire") out.shots++;
        else if (ev.type === "bounce") out.bounces++;
        else if (ev.type === "reload") out.resupplies!++;
        else if (ev.type === "ram") out.ramHits!++;
        else if (ev.type === "hit") {
          if (ev.ricochet) out.ricochetHits!++;
          if (ev.arc === "rear") out.rearHits!++;
        } else if (ev.type === "kill") {
          if (ev.cause === "zone") out.zoneKills++;
          else if (ev.selfKill) out.selfKills++;
          else if (ev.ricochet) out.ricochetKills++;
        }
      }
    }
    return out;
  }

  for (const frame of replay.frames ?? []) {
    for (const ev of frame.events) {
      if (ev.type === "fire") out.shots++;
      else if (ev.type === "bounce") out.bounces++;
      else if (ev.type === "kill") {
        if (ev.cause === "zone") out.zoneKills++;
        else if (ev.selfKill) out.selfKills++;
        else if (ev.ricochet) out.ricochetKills++;
      }
    }
  }
  return out;
}
