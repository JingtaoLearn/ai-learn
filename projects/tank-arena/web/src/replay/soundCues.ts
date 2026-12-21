import type { MatchReplay, TacticalEvent } from "../../../src/shared/types";

export type CueKind =
  | "fire" | "bounce" | "hit" | "ram" | "kill" | "reload" | "burn" | "fault" | "dq" | "zone" | "win" | "draw"
  /** What a team heard but could not see: the engine's sound pings. */
  | "heardFire" | "heardRam";

export interface SoundCue {
  kind: CueKind;
  /** World x for stereo panning; null plays centred. */
  x: number | null;
}

export function endCue(replay: MatchReplay): SoundCue {
  return { kind: replay.outcome === "win" ? "win" : "draw", x: null };
}

/** Sounds for the Classic frames after `from` up to and including `to` (frame indices). */
export function classicCues(replay: MatchReplay, from: number, to: number): SoundCue[] {
  const frames = replay.frames;
  const cues: SoundCue[] = [];
  for (let fi = Math.max(1, Math.floor(from) + 1); fi <= Math.min(to, frames.length - 1); fi++) {
    const f = frames[fi];
    if (f.safeZone && !frames[fi - 1].safeZone) cues.push({ kind: "zone", x: null });
    for (const ev of f.events) {
      if (ev.type === "fire" || ev.type === "bounce" || ev.type === "kill") cues.push({ kind: ev.type, x: ev.x });
      else if (ev.type === "fault") {
        cues.push({ kind: ev.disqualified ? "dq" : "fault", x: f.tanks.find((t) => t.id === ev.tankId)?.x ?? null });
      }
    }
  }
  return cues;
}

const TACTICAL_CUE: Record<TacticalEvent["type"], SoundCue["kind"] | null> = {
  fire: "fire", bounce: "bounce", hit: "hit", ram: "ram", kill: "kill", reload: "reload", zone_burn: "burn", fault: null
};

/**
 * Sounds for the Tactical Fog frames after `from` up to and including `to`. From a team's perspective only events
 * it knew of (`knows(frame, event)`), plus the shots and rams it heard as sound pings.
 */
export function tacticalCues(
  replay: MatchReplay,
  from: number,
  to: number,
  team: number | null,
  knows: (frame: number, ev: TacticalEvent) => boolean
): SoundCue[] {
  const frames = replay.tacticalFrames || [];
  const cues: SoundCue[] = [];
  const z0 = frames[0]?.safeZone;
  for (let fi = Math.max(1, Math.floor(from) + 1); fi <= Math.min(to, frames.length - 1); fi++) {
    const f = frames[fi];
    const prev = frames[fi - 1];
    if (prev.safeZone.minX === z0.minX && prev.safeZone.minY === z0.minY &&
      (f.safeZone.minX !== z0.minX || f.safeZone.minY !== z0.minY)) {
      cues.push({ kind: "zone", x: null });
    }
    const frameStart = cues.length;
    for (const ev of f.events) {
      if (team !== null && !knows(fi, ev)) continue;
      if (ev.type === "fault") cues.push({ kind: ev.disqualified ? "dq" : "fault", x: null });
      else cues.push({ kind: TACTICAL_CUE[ev.type]!, x: ev.x });
    }
    if (team !== null) {
      // A ping is new in the frame whose step emitted it, which ran at the previous frame's tick.
      const rammed = cues.slice(frameStart).some((c) => c.kind === "ram");
      for (const p of f.soundPings) {
        if (p.targetTeam !== team || p.tick < prev.tick || (p.kind === "ram" && rammed)) continue;
        cues.push({ kind: p.kind === "ram" ? "heardRam" : "heardFire", x: p.x });
      }
    }
  }
  return cues;
}
