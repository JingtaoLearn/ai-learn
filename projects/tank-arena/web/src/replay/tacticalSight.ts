import type { MatchReplay, TacticalEvent, TacticalReplayFrame, TacticalSmoke, WallSegment } from "../../../src/shared/types";
import { smokeClearOfSight, wallsClearOfSight } from "../../../src/engine/tacticalFog";

/** What a Tactical Fog team could know in a frame, by the engine's own sight rules. */
export interface TeamSight {
  walls: readonly WallSegment[];
  visionRadius: number;
  revision: number;
  /** Map cell of a point (-1 without a map). */
  cellOf: (x: number, y: number) => number;
}

export function sightOf(replay: MatchReplay): TeamSight {
  const a = replay.tacticalArena;
  return {
    walls: a?.walls ?? [],
    visionRadius: replay.tacticalRules?.visionRadius ?? 360,
    revision: replay.tacticalRulesRevision ?? 1,
    cellOf: (x, y) => !a ? -1 : Math.max(0, Math.min(a.rows - 1, Math.floor(y / a.cellSize))) * a.cols +
      Math.max(0, Math.min(a.cols - 1, Math.floor(x / a.cellSize)))
  };
}

/** The team had enemy tank `id` in sight: its `spotted` list, or a visible cell in frames stored before that list. */
export function teamSpots(s: TeamSight, f: TacticalReplayFrame, team: number, id: number): boolean {
  if (f.spotted) return f.spotted[team].includes(id);
  const t = f.tanks.find((k) => k.id === id);
  return t !== undefined && t.alive && f.visibleCells[team].includes(s.cellOf(t.x, t.y));
}

/** A live tank of `team` sees the point (engine `canTeamSeePoint`). */
export function teamSeesPoint(
  s: TeamSight, frame: TacticalReplayFrame, team: number, x: number, y: number, radius = s.visionRadius
): boolean {
  return frame.tanks.some((a) => a.team === team && a.alive && Math.hypot(x - a.x, y - a.y) <= radius &&
    wallsClearOfSight(s.walls, a.x, a.y, x, y) && smokeClearOfSight(frame.smokes, s.revision, a.x, a.y, x, y));
}

/** The team sees part of the cloud (engine `canTeamSeeSmoke`). */
export function teamSeesSmoke(s: TeamSight, frame: TacticalReplayFrame, team: number, sm: TacticalSmoke): boolean {
  if (s.revision < 2) return teamSeesPoint(s, frame, team, sm.x, sm.y, s.visionRadius + sm.radius);
  for (const a of frame.tanks) {
    if (a.team !== team || !a.alive) continue;
    const d = Math.hypot(sm.x - a.x, sm.y - a.y);
    if (d - sm.radius > s.visionRadius) continue;
    if (d <= sm.radius) return true;
    const k = (d - sm.radius) / d;
    if (wallsClearOfSight(s.walls, a.x, a.y, a.x + (sm.x - a.x) * k, a.y + (sm.y - a.y) * k) ||
      wallsClearOfSight(s.walls, a.x, a.y, sm.x, sm.y)) return true;
  }
  return false;
}

const discoveryCache = new WeakMap<MatchReplay, [number[], number[]]>();

/**
 * Per team, the frame each wall was first discovered in (Infinity if never), replaying the engine's rule: its
 * midpoint within vision radius + 45 px and in line of sight of a live tank, judged after each step.
 */
export function wallDiscoveryFrames(replay: MatchReplay): [number[], number[]] {
  const cached = discoveryCache.get(replay);
  if (cached) return cached;
  const s = sightOf(replay);
  const frames = replay.tacticalFrames || [];
  const reach = s.visionRadius + 45;
  const found: [number[], number[]] = [s.walls.map(() => Infinity), s.walls.map(() => Infinity)];
  for (const team of [0, 1] as const) {
    const pending = new Set(s.walls.map((_, i) => i));
    for (let fi = 0; fi < frames.length && pending.size > 0; fi++) {
      const f = frames[fi];
      const allies = f.tanks.filter((t) => t.team === team && t.alive);
      for (const wi of pending) {
        const w = s.walls[wi];
        const mx = (w.x1 + w.x2) * 0.5;
        const my = (w.y1 + w.y2) * 0.5;
        if (allies.some((a) => Math.hypot(mx - a.x, my - a.y) <= reach &&
          wallsClearOfSight(s.walls, a.x, a.y, mx, my, wi) && smokeClearOfSight(f.smokes, s.revision, a.x, a.y, mx, my))) {
          found[team][wi] = fi;
          pending.delete(wi);
        }
      }
    }
  }
  discoveryCache.set(replay, found);
  return found;
}

/** Tank ids of each team, from the first frame. */
export function teamOfTanks(replay: MatchReplay): Map<number, number> {
  return new Map((replay.tacticalFrames?.[0]?.tanks || []).map((t) => [t.id, t.team]));
}

/**
 * Whether `team` knew of an event in frame `fi`: its own tanks took part, or it could see where it happened just
 * before (a kill's wreck smoke appears in the same step and would hide it), or it had the victim in sight.
 */
export function teamKnowsEvent(
  s: TeamSight, frames: TacticalReplayFrame[], fi: number, ev: TacticalEvent, team: number, teamOf: Map<number, number>
): boolean {
  const own = (id: number | null | undefined) => id !== null && id !== undefined && teamOf.get(id) === team;
  const before = frames[Math.max(0, fi - 1)];
  const spotted = (id: number) => teamSpots(s, before, team, id);
  switch (ev.type) {
    case "fire":
      // The engine pings a team exactly when it cannot see the shooter, so a seen shot is one not heard.
      return ev.team === team || teamSpots(s, frames[fi], team, ev.tankId);
    case "bounce":
      return own(ev.ownerId) || teamSeesPoint(s, before, team, ev.x, ev.y);
    case "hit":
      return own(ev.shooterId) || own(ev.victimId) || spotted(ev.victimId) || teamSeesPoint(s, before, team, ev.x, ev.y);
    case "kill":
      return own(ev.victimId) || own(ev.killerId) || spotted(ev.victimId) || teamSeesPoint(s, before, team, ev.x, ev.y);
    case "ram":
      return own(ev.tankA) || own(ev.tankB) || teamSeesPoint(s, before, team, ev.x, ev.y);
    case "reload":
      // Teams see an enemy's HP but never its ammo.
      return own(ev.tankId);
    case "zone_burn":
      return own(ev.tankId) || spotted(ev.tankId);
    case "fault":
      return ev.team === team;
  }
}
